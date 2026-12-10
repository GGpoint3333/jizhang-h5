import { createHash, randomBytes } from 'node:crypto';
import { subject } from '@casl/ability';
import { z } from 'zod';
import { tx } from './db.mjs';
import { purchaseQuantity } from './v2-quantity.mjs';
import { units, lineCost } from './money.mjs';
import { purchaseSegments, sourceMaterialEvidence } from './v2-extract.mjs';
import { LedgerWriter } from './ledger-writer.mjs';
import { audit } from './audit.mjs';
import { abilityOf, roleOf, scope, guardInput, requireRole, Denied } from './v2-policy.mjs';
import { project } from './v2-project.mjs';
import { grantRole, revokeRole } from './v2-admin.mjs';

export { abilityOf, roleOf, grantRole, revokeRole };

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const cent = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positive = cent.refine((n) => n > 0);
const id = z.number().int().positive();
const date = z.iso.date();

export const CandidateLine = z.strictObject({
  item: z.string().trim().min(2).max(100),
  spec: z.string().trim().max(100).nullable().optional(),
  quantity: purchaseQuantity,
  unit: z.string().trim().min(1).max(12),
  buyUnitCent: positive.nullable(),
  costCent: positive,
  settlementReferenceCent: cent.nullable(),
  recipient: z.string().trim().max(100).nullable(),
});

export const Candidate = z.strictObject({
  projectId: id,
  businessDate: date,
  item: z.string().trim().min(2).max(100),
  spec: z.string().trim().max(100).nullable().optional(),
  quantity: purchaseQuantity,
  unit: z.string().trim().min(1).max(12),
  buyUnitCent: positive.nullable(),
  costCent: positive,
  paidCent: cent.nullable(),
  supplier: z.string().trim().max(100).nullable(),
  recipient: z.string().trim().max(100).nullable(),
  settlementReferenceCent: cent.nullable(),
  accountId: id.nullable(),
  oldDebt: z.strictObject({
    amountCent: positive,
    targetEventId: id.nullable(),
    payee: z.string().trim().max(100).nullable(),
  }).nullable(),
  prepay: z.strictObject({
    amountCent: positive,
    sourceCashLineId: id.nullable(),
  }).nullable(),
  items: z.array(CandidateLine).min(1).max(50).optional(),
  omittedItems: z.array(z.strictObject({
    item: z.string().min(2).max(100),
    reason: z.string().min(2).max(200),
  })).max(50).optional(),
}).superRefine((c, ctx) => {
  if (!c.items) return;
  const first = c.items[0];
  if (
    c.item !== first.item ||
    (c.spec ?? null) !== (first.spec ?? null) ||
    c.quantity !== first.quantity ||
    c.unit !== first.unit ||
    c.buyUnitCent !== first.buyUnitCent ||
    c.settlementReferenceCent !== first.settlementReferenceCent ||
    c.recipient !== first.recipient ||
    c.items.reduce((n, line) => n + line.costCent, 0) !== c.costCent
  ) {
    ctx.addIssue({ code: 'custom', message: 'ITEM_TOTAL_MISMATCH' });
  }
});

const linesOf = (c) => c.items ?? [{
  item: c.item,
  spec: c.spec ?? null,
  quantity: c.quantity,
  unit: c.unit,
  buyUnitCent: c.buyUnitCent,
  costCent: c.costCent,
  settlementReferenceCent: c.settlementReferenceCent,
  recipient: c.recipient,
}];

const make = z.strictObject({
  kind: z.enum(['purchase', 'reimbursement']),
  candidate: Candidate,
  sourceText: z.string().max(4000).nullable(),
});
const update = z.strictObject({ draftId: id, expectedRevision: id, candidate: Candidate });
const reextract = update.extend({ sourceText: z.string().trim().min(1).max(4000) }).strict();
const draftRef = z.strictObject({ draftId: id, expectedRevision: id, requestKey: z.string().min(8).max(128) });
const decision = draftRef.extend({ approved: z.boolean(), note: z.string().trim().max(500).nullable() }).strict();
const query = z.strictObject({
  projectId: id,
  metric: z.enum(['items', 'cost', 'cash', 'cashNet', 'ownPaid']),
  item: z.string().max(100).nullable(),
  dateFrom: date.optional(),
  dateTo: date.optional(),
  amountCent: positive.optional(),
  sortByAmount: z.boolean().optional(),
});
const grant = z.strictObject({ userId: id, projectId: id, role: z.enum(['owner', 'finance', 'manager', 'site', 'employee']) });
const extract = z.strictObject({ text: z.string().min(1).max(4000), projectId: id, today: date });
const oldDocs = z.strictObject({
  projectId: id,
  payee: z.string().trim().max(100).nullable().optional(),
  businessDate: date.optional(),
  amountCent: positive.nullable().optional(),
});
const undoRequest = z.strictObject({ draftId: id, reason: z.string().trim().min(2).max(500), requestKey: z.string().min(8).max(128) });
const undoDecision = z.strictObject({
  adjustmentId: id,
  approved: z.boolean(),
  note: z.string().trim().max(500).nullable(),
  requestKey: z.string().min(8).max(128),
});

export const Input = { make, update, reextract, draftRef, decision, query, grant, extract, oldDocs, undoRequest, undoDecision };

export function parse(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) fail('BAD_INPUT');
  return result.data;
}

const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

function ownDraft(db, user, draftId, action) {
  const row = db.prepare('SELECT * FROM v2_draft WHERE id=?').get(draftId);
  if (!row) fail('NOT_FOUND');
  requireRole(db, user, row.project_id, action, 'Draft', { ownerId: row.owner_id, status: row.status });
  return row;
}

function once(db, user, action, key, payload, work) {
  const hash = sha(payload);
  return tx(db, () => {
    const prior = db.prepare('SELECT * FROM v2_request WHERE actor_id=? AND action=? AND request_key=?').get(user.id, action, key);
    if (prior) {
      if (prior.payload_hash !== hash) fail('KEY_CONFLICT');
      return { ...JSON.parse(prior.response_json), replay: true };
    }
    const response = work();
    db.prepare('INSERT INTO v2_request(actor_id,action,request_key,payload_hash,response_json) VALUES(?,?,?,?,?)')
      .run(user.id, action, key, hash, JSON.stringify(response));
    return response;
  });
}

export function projects(db, user) {
  const accountsFor = (pid) =>
    db.prepare('SELECT a.id,a.name FROM project_account pa JOIN cash_account a ON a.id=pa.account_id WHERE pa.project_id=?').all(pid);

  if (user.role === 'admin') {
    return db.prepare('SELECT id, name FROM project WHERE archived=0 ORDER BY id').all().map((p) => ({
      id: p.id,
      name: p.name,
      role: 'owner',
      accounts: accountsFor(p.id),
    }));
  }

  return db.prepare(
    `SELECT p.id,p.name,v.role FROM project p JOIN v2_project_role v ON v.project_id=p.id
     WHERE v.user_id=? AND p.archived=0 ORDER BY p.id`
  ).all(user.id).map((p) => ({
    ...p,
    accounts: ['owner', 'site', 'employee', 'finance'].includes(p.role) ? accountsFor(p.id) : [],
  }));
}

/**
 * M10 旧欠原单列表（Q-D15 / RG06）：
 * 授权项目内的 owner / finance / site / employee 均可查且返回 payableCent；
 * 未授权项目或 manager 一律 403。
 */
export function openOldDocs(db, user, input) {
  const x = parse(oldDocs, input);
  const { role, ability } = abilityOf(db, user, x.projectId);
  guardInput(role, ability, 'openOldDocs', x);

  const rows = db.prepare(
    `SELECT d.event_id,d.business_no,d.business_date,d.counterparty,d.payee,
      d.cost_cent-d.linked_cent AS payable_cent
     FROM v_open_doc d
     WHERE d.project_id=? AND d.cost_cent>d.linked_cent
     ORDER BY d.business_date DESC,d.event_id DESC LIMIT 100`
  ).all(x.projectId);

  const filtered = rows
    .filter((r) =>
      (!x.amountCent || r.payable_cent >= x.amountCent) &&
      (!x.businessDate || r.business_date === x.businessDate) &&
      (!x.payee || r.payee === x.payee || r.counterparty === x.payee)
    )
    .map((r) => ({
      eventId: r.event_id,
      businessNo: r.business_no,
      businessDate: r.business_date,
      counterparty: r.counterparty,
      payee: r.payee,
      payableCent: r.payable_cent,
    }));

  return {
    projectId: x.projectId,
    docs: project(ability, role, 'OpenOldDoc', filtered),
  };
}

export function createDraft(db, user, input) {
  const x = parse(make, input);
  const c = x.candidate;
  validateSourceLines(c, x.sourceText);
  const { role } = requireRole(db, user, c.projectId, 'create', 'Draft');
  if (role === 'site' && x.kind !== 'purchase') throw new Denied('DENIED');
  if (role === 'employee' && x.kind !== 'reimbursement') throw new Denied('DENIED');
  return tx(db, () => {
    const r = db.prepare(
      `INSERT INTO v2_draft(owner_id,project_id,kind,candidate_json,source_text) VALUES(?,?,?,?,?)`
    ).run(user.id, c.projectId, x.kind, JSON.stringify(c), x.sourceText);
    return { draftId: Number(r.lastInsertRowid), revision: 1, status: 'editing', candidate: c, sourceText: x.sourceText };
  });
}

export function readDraft(db, user, { draftId }) {
  const r = db.prepare('SELECT * FROM v2_draft WHERE id=?').get(Number(draftId));
  if (!r) fail('NOT_FOUND');
  const { role, ability } = abilityOf(db, user, r.project_id);
  const isAssignee = r.receipt_json ? checkAssignee(db, r.receipt_json, user.id) : false;
  if (!role || !ability.can('read', subject('Draft', { ownerId: r.owner_id, status: r.status, isAssignee }))) {
    throw new Denied('DENIED');
  }
  return {
    draftId: r.id,
    revision: r.revision,
    status: r.status,
    candidate: JSON.parse(r.candidate_json),
    sourceText: r.source_text,
    returnReason: r.return_reason ?? null,
    returnedBy: r.returned_by ?? null,
    returnedAt: r.returned_at ?? null,
    sourceRevisionCount: r.source_revision_count ?? 0,
    receipt: r.receipt_json ? JSON.parse(r.receipt_json) : null,
  };
}

export function myDrafts(db, user, projectId) {
  const pid = parse(id, projectId);
  const { role } = abilityOf(db, user, pid);
  if (!['owner', 'site', 'employee'].includes(role)) fail('DENIED');
  return db.prepare(
    `SELECT id,revision,status,candidate_json,return_reason FROM v2_draft WHERE project_id=? AND owner_id=?
     ORDER BY id DESC LIMIT 30`
  ).all(pid, user.id).map((r) => ({
    draftId: r.id,
    revision: r.revision,
    status: r.status,
    item: JSON.parse(r.candidate_json).item,
    returnReason: r.return_reason ?? null,
  }));
}

export function editDraft(db, user, input) {
  const x = parse(update, input);
  const r = ownDraft(db, user, x.draftId, 'edit');
  if (r.status !== 'editing' && r.status !== 'returned') fail('ALREADY_DECIDED');
  if (r.revision !== x.expectedRevision) fail('VERSION');
  if (x.candidate.projectId !== r.project_id) fail('PROJECT_MISMATCH');
  validateSourceLines(x.candidate, r.source_text);
  return tx(db, () => {
    const changed = db.prepare(
      `UPDATE v2_draft SET candidate_json=?, revision=revision+1, status='editing'
       WHERE id=? AND revision=? AND status IN ('editing','returned')`
    ).run(JSON.stringify(x.candidate), r.id, r.revision);
    if (!changed.changes) fail('VERSION');
    return {
      draftId: r.id,
      revision: r.revision + 1,
      status: 'editing',
      candidate: x.candidate,
      sourceText: r.source_text,
      returnReason: r.return_reason ?? null,
      sourceRevisionCount: r.source_revision_count ?? 0,
    };
  });
}

export function reextractDraft(db, user, input) {
  const x = parse(reextract, input);
  const r = ownDraft(db, user, x.draftId, 'edit');
  if (!['editing', 'returned'].includes(r.status)) fail('ALREADY_DECIDED');
  if (r.revision !== x.expectedRevision) fail('VERSION');
  if (x.candidate.projectId !== r.project_id) fail('PROJECT_MISMATCH');
  validateSourceLines(x.candidate, x.sourceText);
  return tx(db, () => {
    db.prepare(
      `INSERT INTO v2_source_revision(draft_id,revision,source_text,candidate_json,replaced_by)
       VALUES(?,?,?,?,?)`
    ).run(r.id, r.revision, r.source_text, r.candidate_json, user.id);
    const changed = db.prepare(
      `UPDATE v2_draft SET candidate_json=?,source_text=?,revision=revision+1,status='editing',source_revision_count=source_revision_count+1
       WHERE id=? AND revision=? AND status IN ('editing','returned')`
    ).run(JSON.stringify(x.candidate), x.sourceText, r.id, r.revision);
    if (!changed.changes) fail('VERSION');
    return {
      draftId: r.id,
      revision: r.revision + 1,
      status: 'editing',
      candidate: x.candidate,
      sourceText: x.sourceText,
      returnReason: r.return_reason ?? null,
      sourceRevisionCount: (r.source_revision_count ?? 0) + 1,
    };
  });
}

function validateApproval(c) {
  for (const line of linesOf(c)) {
    if (line.buyUnitCent !== null && lineCost(units(line.quantity), line.buyUnitCent) !== line.costCent) fail('LINE_SUM');
  }
  if (c.paidCent !== null && c.paidCent > 0 && !c.accountId) fail('NEED_ACCOUNT');
  if (c.oldDebt && (!c.oldDebt.targetEventId || !c.accountId)) fail('NEED_TARGET');
  if (c.prepay && !c.prepay.sourceCashLineId) fail('NEED_TARGET');
  if (c.prepay && c.prepay.amountCent > c.costCent - (c.paidCent ?? 0)) fail('COST_CONFLICT');
}

function validateSourceLines(c, sourceText) {
  const found = purchaseSegments(sourceText);
  const lines = linesOf(c);
  const omitted = c.omittedItems || [];
  const independent = sourceMaterialEvidence(sourceText);
  for (const material of independent) {
    const covered = lines.some((line) => line.item === material.item && line.quantity === material.quantity && line.unit === material.unit) ||
      omitted.some((line) => line.item === material.item);
    if (!covered) fail('MULTI_ITEM_REQUIRES_REVIEW');
  }
  if (!found.multiple) return;
  if (lines.length + omitted.length < found.lines.length) fail('MULTI_ITEM_REQUIRES_REVIEW');
  for (const fragment of found.lines) {
    const named = fragment.line?.item;
    if (named && !lines.some((line) => line.item === named) && !omitted.some((o) => o.item === named)) {
      fail('MULTI_ITEM_REQUIRES_REVIEW');
    }
  }
}

export function submitDraft(db, user, input) {
  const x = parse(draftRef, input);
  return once(db, user, 'submit', x.requestKey, x, () => {
    const r = ownDraft(db, user, x.draftId, 'submit');
    if (r.revision !== x.expectedRevision) fail('VERSION');
    if (r.status !== 'editing' && r.status !== 'returned') fail('ALREADY_DECIDED');
    const c = parse(Candidate, JSON.parse(r.candidate_json));
    validateSourceLines(c, r.source_text);
    validateApproval(c);
    db.prepare(
      `UPDATE v2_draft SET status='pending',revision=revision+1,submitted_at=CURRENT_TIMESTAMP
       WHERE id=? AND revision=?`
    ).run(r.id, r.revision);
    return { draftId: r.id, revision: r.revision + 1, status: 'pending' };
  });
}

function postedReceipt(db, r, actor) {
  const c = parse(Candidate, JSON.parse(r.candidate_json));
  validateSourceLines(c, r.source_text);
  const projectId = r.project_id;
  let oldDebtTarget = null;
  if (c.oldDebt) {
    oldDebtTarget = db.prepare(
      `SELECT d.project_id,d.counterparty,e.payee,v.payable_cent
       FROM v_payable v JOIN ledger_event e ON e.id=v.target_event_id JOIN business_doc d ON d.id=e.doc_id
       WHERE v.target_event_id=? AND e.state='posted'`
    ).get(c.oldDebt.targetEventId);
    if (
      !oldDebtTarget ||
      oldDebtTarget.project_id !== projectId ||
      oldDebtTarget.payable_cent < c.oldDebt.amountCent ||
      (c.oldDebt.payee && oldDebtTarget.counterparty !== c.oldDebt.payee && oldDebtTarget.payee !== c.oldDebt.payee)
    ) {
      fail('NEED_TARGET');
    }
  }

  const lines = linesOf(c);
  const posted = LedgerWriter.post(db, actor, {
    type: 'PostPurchase',
    draftId: r.id,
    projectId,
    kind: r.kind,
    candidate: c,
    lines,
    oldDebtTarget,
  });

  return {
    draftId: r.id,
    projectId,
    receipts: posted.receipts,
    businessNo: posted.businessNo,
    costCent: c.costCent,
    itemCount: lines.length,
    paidCent: c.paidCent ?? 0,
    oldDebtCent: c.oldDebt?.amountCent ?? 0,
    prepayCent: c.prepay?.amountCent ?? 0,
  };
}

export function decideDraft(db, user, input) {
  const x = parse(decision, input);
  return once(db, user, 'decide', x.requestKey, x, () => {
    const r = db.prepare('SELECT * FROM v2_draft WHERE id=?').get(x.draftId);
    if (!r) fail('NOT_FOUND');
    const { role } = requireRole(db, user, r.project_id, 'approve', 'Draft');
    // Q-D08: 财务不得自审本人提交的单据；老板/超管可自审自己创建的普通草稿
    if (role === 'finance' && r.owner_id === user.id) fail('DENIED');
    if (r.revision !== x.expectedRevision) fail('VERSION');
    if (r.status !== 'pending') fail('ALREADY_DECIDED');
    const selfApproved = r.owner_id === user.id ? 1 : 0;

    if (!x.approved) {
      if (!x.note || !x.note.trim()) fail('BAD_INPUT');
      db.prepare(
        `UPDATE v2_draft SET status='returned',revision=revision+1,reviewer_id=?,return_reason=?,returned_by=?,returned_at=CURRENT_TIMESTAMP WHERE id=? AND revision=?`
      ).run(user.id, x.note.trim(), user.id, r.id, r.revision);
      audit(db, {
        requestId: 'v2/return/' + r.id,
        actorId: user.id,
        projectId: r.project_id,
        action: 'v2_return',
        objectType: 'v2_draft',
        objectKey: String(r.id),
        reason: x.note.trim(),
      });
      return { draftId: r.id, revision: r.revision + 1, status: 'returned', returnReason: x.note.trim() };
    }

    const receipt = postedReceipt(db, r, user);
    db.prepare(`UPDATE v2_draft SET status='approved',revision=revision+1,reviewer_id=?,receipt_json=? WHERE id=? AND revision=?`)
      .run(user.id, JSON.stringify(receipt), r.id, r.revision);
    audit(db, {
      requestId: 'v2/approve/' + r.id,
      actorId: user.id,
      projectId: r.project_id,
      action: 'v2_approve',
      objectType: 'v2_draft',
      objectKey: String(r.id),
      after: { businessNo: receipt.businessNo, costCent: receipt.costCent, self_approved: selfApproved },
    });
    return { status: 'approved', revision: r.revision + 1, ...receipt };
  });
}

export function pending(db, user, { projectId }) {
  const pid = Number(projectId);
  const { role } = requireRole(db, user, pid, 'approve', 'Draft');
  const rows = role === 'finance'
    ? db.prepare(`SELECT id,revision,kind,candidate_json,owner_id FROM v2_draft WHERE project_id=? AND status='pending' AND owner_id<>? ORDER BY id`).all(pid, user.id)
    : db.prepare(`SELECT id,revision,kind,candidate_json,owner_id FROM v2_draft WHERE project_id=? AND status='pending' ORDER BY id`).all(pid);
  return rows.map((r) => ({
    draftId: r.id,
    revision: r.revision,
    kind: r.kind,
    candidate: JSON.parse(r.candidate_json),
    ownerId: r.owner_id,
  }));
}

export function requestPrepayUndo(db, user, input) {
  const x = parse(undoRequest, input);
  const row = db.prepare("SELECT * FROM v2_draft WHERE id=? AND status='approved'").get(x.draftId);
  if (!row) fail('NOT_FOUND');
  requireRole(db, user, row.project_id, 'request', 'Adjustment');
  const receipt = JSON.parse(row.receipt_json);
  const linkId = receipt.receipts.find((r) => r.role === 'prepay')?.linkId;
  if (!linkId || !db.prepare('SELECT 1 FROM payment_link WHERE id=? AND project_id=? AND target_event_id=?').get(linkId, row.project_id, receipt.receipts[0].eventId)) {
    fail('NOT_FOUND');
  }
  return once(db, user, 'requestPrepayUndo', x.requestKey, x, () => {
    if (db.prepare('SELECT 1 FROM v2_adjustment WHERE link_id=?').get(linkId)) fail('ALREADY_DECIDED');
    const info = db.prepare('INSERT INTO v2_adjustment(project_id,draft_id,link_id,requested_by,reason) VALUES(?,?,?,?,?)')
      .run(row.project_id, row.id, linkId, user.id, x.reason);
    audit(db, {
      requestId: 'v2/undo-request/' + info.lastInsertRowid,
      actorId: user.id,
      projectId: row.project_id,
      action: 'v2_prepay_undo_request',
      objectType: 'v2_adjustment',
      objectKey: String(info.lastInsertRowid),
      reason: x.reason,
    });
    return { adjustmentId: Number(info.lastInsertRowid), draftId: row.id, status: 'pending', businessNo: receipt.businessNo };
  });
}

export function pendingPrepayUndo(db, user, projectId) {
  const pid = parse(id, Number(projectId));
  requireRole(db, user, pid, 'approve', 'Adjustment');
  return db.prepare(
    `SELECT a.id adjustmentId,a.draft_id draftId,a.reason,a.requested_by requestedBy,
      json_extract(d.receipt_json,'$.businessNo') businessNo
     FROM v2_adjustment a JOIN v2_draft d ON d.id=a.draft_id
     WHERE a.project_id=? AND a.status='pending' ORDER BY a.id`
  ).all(pid);
}

export function decidePrepayUndo(db, user, input) {
  const x = parse(undoDecision, input);
  const row = db.prepare('SELECT * FROM v2_adjustment WHERE id=?').get(x.adjustmentId);
  if (!row) fail('NOT_FOUND');
  // Q-D17: 调整单只有老板或超管可以审批（可自批），财务审批返回 403
  requireRole(db, user, row.project_id, 'approve', 'Adjustment');
  const selfApproved = row.requested_by === user.id ? 1 : 0;

  return once(db, user, 'decidePrepayUndo', x.requestKey, x, () => {
    const current = db.prepare('SELECT status FROM v2_adjustment WHERE id=?').get(row.id);
    if (current.status !== 'pending') fail('ALREADY_DECIDED');
    if (!x.approved && !x.note) fail('BAD_INPUT');
    if (x.approved) {
      LedgerWriter.post(db, user, { type: 'Unlink', linkId: row.link_id });
    }
    db.prepare('UPDATE v2_adjustment SET status=?,reviewed_by=? WHERE id=?').run(x.approved ? 'approved' : 'rejected', user.id, row.id);
    const receipt = JSON.parse(db.prepare('SELECT receipt_json FROM v2_draft WHERE id=?').get(row.draft_id).receipt_json);
    const payable = db.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(receipt.receipts[0].eventId);
    audit(db, {
      requestId: 'v2/undo-decision/' + row.id,
      actorId: user.id,
      projectId: row.project_id,
      action: 'v2_prepay_undo_decision',
      objectType: 'v2_adjustment',
      objectKey: String(row.id),
      after: { approved: x.approved, businessNo: receipt.businessNo, self_approved: selfApproved },
    });
    return {
      adjustmentId: row.id,
      draftId: row.draft_id,
      status: x.approved ? 'approved' : 'rejected',
      businessNo: receipt.businessNo,
      payableCent: payable?.payable_cent ?? null,
      cashDeltaCent: 0,
      selfApproved: Boolean(selfApproved),
    };
  });
}

function checkAssignee(db, receiptJson, userId) {
  try {
    const receipt = JSON.parse(receiptJson);
    const eventId = receipt?.receipts?.[0]?.eventId;
    if (!eventId) return false;
    const row = db.prepare(
      `SELECT 1 FROM ledger_event e JOIN doc_assignee da ON da.doc_id = e.doc_id
       WHERE e.id = ? AND da.user_id = ?`
    ).get(eventId, userId);
    return !!row;
  } catch {
    return false;
  }
}

export function factQuery(db, user, input) {
  const x = parse(query, input);
  // L2 + L4 行级范围（K05 / K06）
  const { role, ability, rowFilterSql, params } = scope(db, user, x.projectId, 'Fact');
  guardInput(role, ability, 'query', x);

  const rows = db.prepare(
    `SELECT v.id,v.project_id,v.owner_id,v.status,v.candidate_json,v.receipt_json
     FROM v2_draft v WHERE ${rowFilterSql} AND v.status='approved' ORDER BY v.id`
  ).all(...params);

  const rawFacts = [];
  const docOwnerMap = new Map();
  for (const row of rows) {
    const c = JSON.parse(row.candidate_json);
    const receipt = JSON.parse(row.receipt_json);
    if (x.dateFrom && c.businessDate < x.dateFrom) continue;
    if (x.dateTo && c.businessDate > x.dateTo) continue;
    const isAssignee = role === 'site' ? checkAssignee(db, row.receipt_json, user.id) : false;
    docOwnerMap.set(row.id, { ownerId: row.owner_id, isAssignee });

    for (const [lineIndex, line] of linesOf(c).entries()) {
      if (x.item && !line.item.includes(x.item)) continue;
      rawFacts.push({
        id: row.id,
        lineIndex,
        projectId: row.project_id,
        ownerId: row.owner_id,
        isAssignee,
        businessDate: c.businessDate,
        item: line.item,
        spec: line.spec ?? null,
        quantity: line.quantity,
        unit: line.unit,
        status: row.status,
        businessNo: receipt.businessNo,
        costCent: line.costCent,
        paidCent: null,
        paymentAllocation: receipt.paidCent > 0 ? 'unallocated' : null,
        buyUnitCent: line.buyUnitCent,
        settlementReferenceCent: line.settlementReferenceCent,
        supplier: c.supplier,
        recipient: line.recipient,
      });
    }
  }

  // L4 唯一字段投影点 M14
  const selected = project(ability, role, 'Fact', rawFacts);

  const rawDocs = [...new Set(selected.map((r) => r.id))].map((draftId) => {
    const row = rows.find((r) => r.id === draftId);
    const receipt = JSON.parse(row.receipt_json);
    const docId = db.prepare('SELECT doc_id FROM ledger_event WHERE id=?').get(receipt.receipts[0].eventId)?.doc_id ?? null;
    const prepayLinkId = receipt.receipts.find((r) => r.role === 'prepay')?.linkId ?? null;
    const prepayActive = prepayLinkId ? !!db.prepare('SELECT 1 FROM payment_link WHERE id=?').get(prepayLinkId) : false;
    const meta = docOwnerMap.get(draftId) || { ownerId: row.owner_id, isAssignee: false };
    return {
      draftId,
      businessNo: receipt.businessNo,
      docId,
      ownerId: meta.ownerId,
      isAssignee: meta.isAssignee,
      paidCent: receipt.paidCent,
      oldDebtCent: receipt.oldDebtCent,
      prepayCent: prepayActive ? receipt.prepayCent : 0,
      ...(prepayActive && prepayLinkId ? { prepayLinkId } : {}),
    };
  });
  const documents = project(ability, role, 'DocSummary', rawDocs);

  if (x.metric === 'items') return { projectId: x.projectId, items: selected, documents };

  let totalCent = x.metric === 'cost'
    ? selected.reduce((s, r) => s + (r.costCent || 0), 0)
    : [...new Set(selected.map((r) => r.id))].reduce((s, draftId) => {
        const receipt = JSON.parse(rows.find((row) => row.id === draftId).receipt_json);
        return s + (receipt.paidCent || 0) + (x.metric === 'ownPaid' ? 0 : (receipt.oldDebtCent || 0));
      }, 0);

  if (!x.item && ['cost', 'cash', 'cashNet'].includes(x.metric)) {
    const base = x.metric === 'cost' ? 'posted_allocation' : 'posted_cash';
    const clauses = ['p.project_id=?'];
    const args = [x.projectId];
    if (x.metric === 'cost') clauses.push("p.basis='cost'");
    if (x.metric === 'cash') clauses.push('p.amount_cent<0');
    if (x.dateFrom) { clauses.push('e.business_date>=?'); args.push(x.dateFrom); }
    if (x.dateTo) { clauses.push('e.business_date<=?'); args.push(x.dateTo); }
    totalCent = db.prepare(`SELECT COALESCE(SUM(p.amount_cent),0) n FROM ${base} p JOIN ledger_event e ON e.id=p.event_id WHERE ${clauses.join(' AND ')}`).get(...args).n;
    if (x.metric === 'cash') totalCent = -totalCent;
  }

  return {
    projectId: x.projectId,
    metric: x.metric,
    totalCent: x.item && x.metric !== 'cost' ? null : totalCent,
    items: selected,
    documents,
    ...(x.item && x.metric !== 'cost' ? { unallocated: true } : {}),
  };
}
