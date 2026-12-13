import { createHash, randomBytes } from 'node:crypto';
import { subject } from '@casl/ability';
import { z } from 'zod';
import { tx } from './db.mjs';
import { purchaseQuantity } from './v2-quantity.mjs';
import { units, lineCost, lineCostMilli } from './money.mjs';
import { detectAdjustmentDirection, purchaseSegments, sourceMaterialEvidence } from './v2-extract.mjs';
import { LedgerWriter } from './ledger-writer.mjs';
import { audit, auditDenied } from './audit.mjs';
import { abilityOf, roleOf, scope, guardInput, requireRole, Denied } from './v2-policy.mjs';
import { project } from './v2-project.mjs';
import { grantRole, revokeRole } from './v2-admin.mjs';
import { bumpHwmForWrite, recordCreatedDraftHwm, withJournal } from './v2-store.mjs';

export { abilityOf, roleOf, grantRole, revokeRole };

const fail = (code, projectId = null) => {
  const e = new Error(code);
  e.code = code;
  if (projectId != null) e.projectId = projectId;
  throw e;
};
const failVersion = (r) => {
  const e = new Error('VERSION');
  e.code = 'VERSION';
  if (r) {
    if (r.project_id != null) e.projectId = r.project_id;
    e.detail = {
      server: {
        draftId: r.id,
        revision: r.revision,
        status: r.status,
        candidate: JSON.parse(r.candidate_json),
        sourceText: r.source_text ?? null,
      },
    };
  }
  throw e;
};
const cent = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positive = cent.refine((n) => n > 0);
const id = z.number().int().positive();
const date = z.iso.date();

const lineFields = {
  item: z.string().trim().min(2).max(100),
  spec: z.string().trim().max(100).nullable().optional(),
  quantity: purchaseQuantity,
  unit: z.string().trim().min(1).max(12),
  buyUnitCent: positive.nullable(),
  buyUnitMilli: cent.nullable().optional(),
  settleUnitMilli: cent.nullable().optional(),
  costCent: cent,
  recipient: z.string().trim().max(100).nullable(),
  categoryName: z.string().trim().min(1).max(100).nullable().optional(),
  workPart: z.string().trim().max(100).nullable().optional(),
  shiftNote: z.string().trim().max(200).nullable().optional(),
  isZeroMemo: z.boolean().optional(),
};

export const CandidateLine = z.strictObject({
  ...lineFields,
  settlementReferenceCent: cent.nullable(),
});

export const Candidate = z.strictObject({
  ...lineFields,
  projectId: id,
  businessDate: date,
  paidCent: cent.nullable(),
  supplier: z.string().trim().max(100).nullable(),
  recipient: z.string().trim().max(100).nullable(),
  settlementReferenceCent: cent.nullable(),
  accountId: id.nullable(),
  agentPayer: z.string().trim().min(1).max(100).nullable().optional(),
  oldDebt: z.strictObject({
    amountCent: positive,
    targetEventId: id.nullable(),
    payee: z.string().trim().max(100).nullable(),
  }).nullable(),
  prepay: z.strictObject({
    amountCent: positive,
    sourceCashLineId: id.nullable(),
  }).nullable(),
  items: z.array(CandidateLine).min(1).max(100).optional(),
  mergeSourceLines: z.literal(true).optional(),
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
    c.recipient !== first.recipient ||
    c.items.reduce((n, line) => n + line.costCent, 0) !== c.costCent
  ) {
    ctx.addIssue({ code: 'custom', message: 'ITEM_TOTAL_MISMATCH' });
  }
});

const linesOf = (c) => c.items ?? [c];

function checkCostCategories(db, c) {
  const explicit = linesOf(c).filter((line) => line.categoryName != null);
  if (!explicit.length) return;
  const lookup = db.prepare('SELECT 1 FROM category WHERE project_id=? AND name=? AND is_cost_category=1');
  for (const line of explicit) {
    if (!lookup.get(c.projectId, line.categoryName)) fail('CATEGORY', c.projectId);
  }
}

function draftCategoryValues(db, candidate) {
  if (!db.prepare('SELECT 1 FROM schema_migration WHERE version=32').get()) return [];
  const names = linesOf(candidate).map((line) => line.categoryName ?? null);
  const categoryName = names.every((name) => name === names[0]) ? names[0] : null;
  return [categoryName, categoryName ? 'manual' : null];
}

const make = z.strictObject({
  kind: z.enum(['purchase', 'reimbursement']),
  candidate: Candidate,
  sourceText: z.string().max(4000).nullable(),
  requestKey: z.string().min(8).max(128).optional(),
});
const createAndSubmitInput = make.extend({
  requestKey: z.string().min(8).max(128),
  duplicateConfirmed: z.literal(true).optional(),
});
const update = z.strictObject({ draftId: id, expectedRevision: id, candidate: Candidate });
const reextract = update.extend({ sourceText: z.string().trim().min(1).max(4000) }).strict();
const draftRef = z.strictObject({ draftId: id, expectedRevision: id, requestKey: z.string().min(8).max(128) });
const decision = draftRef.extend({ approved: z.boolean(), note: z.string().trim().max(500).nullable() }).strict();
const query = z.strictObject({
  projectId: id,
  metric: z.enum(['items', 'cost', 'cash', 'cashNet', 'ownPaid']),
  item: z.string().max(100).nullable(),
  businessNo: z.string().max(64).nullable().optional(),
  dateFrom: date.optional(),
  dateTo: date.optional(),
  amountCent: positive.optional(),
  sortByAmount: z.boolean().optional(),
  keyword: z.string().trim().max(100).optional(),
  categoryName: z.string().trim().min(1).max(100).optional(),
  spec: z.string().trim().min(1).max(100).optional(),
  supplier: z.string().trim().max(100).optional(),
  kind: z.enum(['purchase', 'reimbursement', 'income', 'refund', 'prepay', 'standalone_payment', 'counterparty_out', 'counterparty_return', 'agent_repay']).optional(),
  browse: z.boolean().optional(),
});
const grant = z.strictObject({ userId: id, projectId: id, role: z.enum(['owner', 'finance', 'manager', 'site', 'employee']) });
const extract = z.strictObject({ text: z.string().min(1).max(2000).refine((value) => value.trim().length > 0), projectId: id, today: date.optional(), ctxToken: z.string().max(256).optional(), allowLlm: z.boolean().optional() });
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
const counterpartyKinds = ['counterparty_out', 'counterparty_return', 'agent_repay'];
const paymentKinds = ['prepay', 'standalone', 'standalone_payment', 'refund', 'income', ...counterpartyKinds];
const counterpartyFields = {
  contractTotalCent: positive.nullable().optional(),
  itemSummary: z.string().trim().max(200).nullable().optional(),
  lotKind: z.enum(['deposit_out', 'bond_out', 'loan_out']).optional(),
  lotId: id.optional(),
  dueDate: date.nullable().optional(),
  repayTo: z.string().trim().max(100).nullable().optional(),
  agentPayer: z.string().trim().min(1).max(100).nullable().optional(),
};
const registerPaymentInput = z.strictObject({
  kind: z.enum(paymentKinds),
  ...counterpartyFields,
  projectId: id,
  amountCent: positive,
  accountId: id.optional(),
  payDate: date,
  targetEventId: id.nullable().optional(),
  sourceCashLineId: id.nullable().optional(),
  counterparty: z.string().trim().max(100).nullable().optional(),
  payee: z.string().trim().max(100).nullable().optional(),
  reason: z.string().trim().min(2).max(500).optional(),
  requestKey: z.string().min(8).max(128),
});
const requestAdjustmentInput = z.strictObject({
  kind: z.enum(['prepay_undo', 'writeoff_undo', 'reversal']),
  projectId: id,
  targetEventId: id.nullable().optional(),
  linkId: id.nullable().optional(),
  draftId: id.nullable().optional(),
  reason: z.string().trim().min(2).max(500),
  requestKey: z.string().min(8).max(128),
});
const decideAdjustmentInput = z.strictObject({
  adjustmentId: id,
  approved: z.boolean(),
  note: z.string().trim().max(500).nullable(),
  requestKey: z.string().min(8).max(128),
});
const requestAndApproveInput = z.strictObject({
  kind: z.enum(['prepay_undo', 'writeoff_undo', 'reversal', ...paymentKinds]),
  ...counterpartyFields,
  projectId: id,
  targetEventId: id.nullable().optional(),
  linkId: id.nullable().optional(),
  draftId: id.nullable().optional(),
  sourceCashLineId: id.nullable().optional(),
  amountCent: positive.optional(),
  accountId: id.optional(),
  payDate: date.optional(),
  counterparty: z.string().trim().max(100).nullable().optional(),
  payee: z.string().trim().max(100).nullable().optional(),
  reason: z.string().trim().min(2).max(500),
  note: z.string().trim().max(500).nullable().optional(),
  requestKey: z.string().min(8).max(128),
});

export const Input = {
  make, update, reextract, draftRef, decision, query, grant, extract, oldDocs,
  undoRequest, undoDecision,
  registerPayment: registerPaymentInput,
  requestAdjustment: requestAdjustmentInput,
  decideAdjustment: decideAdjustmentInput,
  requestAndApprove: requestAndApproveInput,
};

export function parse(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) fail('BAD_INPUT');
  return result.data;
}

const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

function ownDraft(db, user, draftId, action) {
  const row = db.prepare('SELECT * FROM v2_draft WHERE id=?').get(draftId);
  if (!row) fail('NOT_FOUND');
  if (!roleOf(db, user, row.project_id)) {
    auditDenied(db, {
      actorId: user.id,
      projectId: row.project_id,
      action: `v2_${action}_cross_project`,
      objectType: 'v2_draft',
      objectKey: String(row.id),
      reason: 'cross_project_not_found',
    });
    fail('NOT_FOUND');
  }
  requireRole(db, user, row.project_id, action, 'Draft', { ownerId: row.owner_id, status: row.status });
  return row;
}

export function once(db, user, action, key, payload, work) {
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
  const categoriesFor = (pid) => db.prepare(
    'SELECT DISTINCT name FROM category WHERE project_id=? AND is_cost_category=1 ORDER BY name'
  ).all(pid).map(({ name }) => name);
  const accountsFor = (pid) =>
    db.prepare('SELECT a.id,a.name FROM project_account pa JOIN cash_account a ON a.id=pa.account_id WHERE pa.project_id=?').all(pid);

  if (user.role === 'admin') {
    return db.prepare('SELECT id, name FROM project WHERE archived=0 ORDER BY id').all().map((p) => ({
      id: p.id,
      name: p.name,
      role: 'owner',
      accounts: accountsFor(p.id),
      categories: categoriesFor(p.id),
    }));
  }

  return db.prepare(
    `SELECT p.id,p.name,v.role FROM project p JOIN v2_project_role v ON v.project_id=p.id
     WHERE v.user_id=? AND p.archived=0 ORDER BY p.id`
  ).all(user.id).map((p) => ({
    ...p,
    categories: categoriesFor(p.id),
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

function authorizeNewDraft(db, user, x) {
  const { role } = requireRole(db, user, x.candidate.projectId, 'create', 'Draft');
  if ((role === 'site' && x.kind !== 'purchase') || (role === 'employee' && x.kind !== 'reimbursement')) {
    throw Object.assign(new Denied('DENIED'), { projectId: x.candidate.projectId });
  }
  return role;
}

function insertDraft(db, user, x, status) {
  const c = x.candidate;
  const category = draftCategoryValues(db, c);
  const result = db.prepare(
    `INSERT INTO v2_draft(owner_id,project_id,kind,candidate_json,source_text,status,submitted_at${category.length ? ',category_name,category_source' : ''})
     VALUES(?,?,?,?,?,?,CASE WHEN ?='pending' THEN CURRENT_TIMESTAMP END${category.length ? ',?,?' : ''})`
  ).run(user.id, c.projectId, x.kind, JSON.stringify(c), x.sourceText, status, status, ...category);
  const draftId = Number(result.lastInsertRowid);
  let revision = 1;
  if (status === 'pending') {
    revision = bumpHwmForWrite(db, draftId, 0);
    if (revision > 1) db.prepare('UPDATE v2_draft SET revision=? WHERE id=?').run(revision, draftId);
  } else {
    recordCreatedDraftHwm(db, draftId, revision);
  }
  return { draftId, revision, status, candidate: c, sourceText: x.sourceText };
}

export function createDraft(db, user, input) {
  const x = parse(make, input);
  const c = x.candidate;
  validateSourceLines(c, x.sourceText);
  authorizeNewDraft(db, user, x);
  const work = () => tx(db, () => {
    checkCostCategories(db, c);
    return insertDraft(db, user, x, 'editing');
  });
  if (x.requestKey) {
    return withJournal(db, user, 'create', x.requestKey, x, () => once(db, user, 'create', x.requestKey, x, work));
  }
  return withJournal(db, user, 'create', `create:${user.id}:${c.projectId}:${c.item}`, x, work);
}

export function createAndSubmitDraft(db, user, input) {
  const x = parse(createAndSubmitInput, input);
  const c = x.candidate;
  authorizeNewDraft(db, user, x);
  requireRole(db, user, c.projectId, 'submit', 'Draft', { ownerId: user.id });
  return withJournal(db, user, 'createAndSubmit', x.requestKey, x, () => once(db, user, 'createAndSubmit', x.requestKey, x, () => {
    const role = authorizeNewDraft(db, user, x);
    requireRole(db, user, c.projectId, 'submit', 'Draft', { ownerId: user.id });
    validateDraftSubmission(db, c, x.sourceText, c.projectId);
    if (!x.duplicateConfirmed && findRecentDuplicate(db, user, role, c.projectId, 0, c)) {
      fail('DUPLICATE_CONFIRMATION', c.projectId);
    }
    const draft = insertDraft(db, user, x, 'pending');
    return { ...draft, projectId: c.projectId };
  }));
}

export function readDraft(db, user, { draftId }) {
  const r = db.prepare('SELECT * FROM v2_draft WHERE id=?').get(Number(draftId));
  if (!r) fail('NOT_FOUND');
  const { role, ability } = abilityOf(db, user, r.project_id);
  if (!role) {
    auditDenied(db, {
      actorId: user.id,
      projectId: r.project_id,
      action: 'v2_read_cross_project',
      objectType: 'v2_draft',
      objectKey: String(r.id),
      reason: 'cross_project_not_found',
    });
    fail('NOT_FOUND');
  }
  const isAssignee = r.receipt_json ? checkAssignee(db, r.receipt_json, user.id) : false;
  if (!ability.can('read', subject('Draft', { ownerId: r.owner_id, status: r.status, isAssignee }))) {
    throw Object.assign(new Denied('DENIED'), { projectId: r.project_id });
  }
  const candidate = JSON.parse(r.candidate_json);
  const manualDiffs = computeSourceDiffs(r.source_text, candidate);
  return {
    draftId: r.id,
    revision: r.revision,
    status: r.status,
    kind: r.kind,
    candidate,
    sourceText: r.source_text,
    manualEdited: manualDiffs.length > 0,
    manualDiffs,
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
    `SELECT id,revision,status,json_extract(candidate_json,'$.item') AS item,
        json_extract(candidate_json,'$.businessDate') AS businessDate,return_reason
     FROM v2_draft WHERE project_id=? AND owner_id=?
     ORDER BY id DESC LIMIT 30`
  ).all(pid, user.id).map((r) => ({
    draftId: r.id,
    revision: r.revision,
    status: r.status,
    item: r.item,
    businessDate: r.businessDate,
    returnReason: r.return_reason ?? null,
  }));
}

export function editDraft(db, user, input) {
  const x = parse(update, input);
  return withJournal(db, user, 'edit', `edit:${x.draftId}:${x.expectedRevision}`, x, () => {
    const r = ownDraft(db, user, x.draftId, 'edit');
    if (r.status !== 'editing' && r.status !== 'returned') fail('ALREADY_DECIDED');
    if (r.revision !== x.expectedRevision) failVersion(r);
    if (x.candidate.projectId !== r.project_id) fail('PROJECT_MISMATCH');
    validateSourceLines(x.candidate, r.source_text);
    checkCostCategories(db, x.candidate);
    const nextRev = bumpHwmForWrite(db, r.id, r.revision);
    const manualDiffs = computeSourceDiffs(r.source_text, x.candidate);
    return tx(db, () => {
      const category = draftCategoryValues(db, x.candidate);
      const changed = db.prepare(
        `UPDATE v2_draft SET candidate_json=?, revision=?, status='editing'${category.length ? ', category_name=?, category_source=?' : ''}
         WHERE id=? AND revision=? AND status IN ('editing','returned')`
      ).run(JSON.stringify(x.candidate), nextRev, ...category, r.id, r.revision);
      if (!changed.changes) {
        const latest = db.prepare('SELECT * FROM v2_draft WHERE id=?').get(r.id);
        failVersion(latest);
      }
      audit(db, {
        requestId: `v2/edit/${r.id}/rev/${nextRev}`,
        actorId: user.id,
        projectId: r.project_id,
        action: 'v2_draft_edit',
        objectType: 'v2_draft',
        objectKey: String(r.id),
        after: {
          revision: nextRev,
          manualEdited: manualDiffs.length > 0,
          manualDiffs,
        },
      });
      return {
        draftId: r.id,
        revision: nextRev,
        status: 'editing',
        candidate: x.candidate,
        sourceText: r.source_text,
        manualEdited: manualDiffs.length > 0,
        manualDiffs,
        returnReason: r.return_reason ?? null,
        sourceRevisionCount: r.source_revision_count ?? 0,
      };
    });
  });
}

export function reextractDraft(db, user, input) {
  const x = parse(reextract, input);
  return withJournal(db, user, 'reextract', `reextract:${x.draftId}:${x.expectedRevision}`, x, () => {
    const r = ownDraft(db, user, x.draftId, 'edit');
    if (!['editing', 'returned'].includes(r.status)) fail('ALREADY_DECIDED');
    if (r.revision !== x.expectedRevision) failVersion(r);
    if (x.candidate.projectId !== r.project_id) fail('PROJECT_MISMATCH');
    validateSourceLines(x.candidate, x.sourceText);
    checkCostCategories(db, x.candidate);
    const nextRev = bumpHwmForWrite(db, r.id, r.revision);
    return tx(db, () => {
      db.prepare(
        `INSERT INTO v2_source_revision(draft_id,revision,source_text,candidate_json,replaced_by)
         VALUES(?,?,?,?,?)`
      ).run(r.id, r.revision, r.source_text, r.candidate_json, user.id);
      const category = draftCategoryValues(db, x.candidate);
      const changed = db.prepare(
        `UPDATE v2_draft SET candidate_json=?,source_text=?,revision=?,status='editing',source_revision_count=source_revision_count+1${category.length ? ', category_name=?, category_source=?' : ''}
         WHERE id=? AND revision=? AND status IN ('editing','returned')`
      ).run(JSON.stringify(x.candidate), x.sourceText, nextRev, ...category, r.id, r.revision);
      if (!changed.changes) {
        const latest = db.prepare('SELECT * FROM v2_draft WHERE id=?').get(r.id);
        failVersion(latest);
      }
      return {
        draftId: r.id,
        revision: nextRev,
        status: 'editing',
        candidate: x.candidate,
        sourceText: x.sourceText,
        returnReason: r.return_reason ?? null,
        sourceRevisionCount: (r.source_revision_count ?? 0) + 1,
      };
    });
  });
}

const normParty = (s) => String(s || '').trim();

function validatePrepayTarget(db, projectId, c) {
  if (!c.prepay) return;
  if (!c.prepay.sourceCashLineId) fail('NEED_TARGET');
  const row = db.prepare(
    `SELECT v.project_id, v.unapplied_cent, d.counterparty, e.payee
     FROM v_prepay_paid v
     JOIN ledger_event e ON e.id = v.event_id
     JOIN business_doc d ON d.id = e.doc_id
     WHERE v.cash_line_id = ?`
  ).get(c.prepay.sourceCashLineId);
  if (!row || row.project_id !== projectId) fail('NEED_TARGET');
  if (row.unapplied_cent < c.prepay.amountCent) fail('PAYMENT_OVERAPPLY');
  const srcParty = normParty(row.counterparty) || normParty(row.payee);
  const dstParty = normParty(c.supplier);
  if (srcParty && dstParty && srcParty !== dstParty) fail('COUNTERPARTY_MISMATCH');
}

function validateApproval(c) {
  for (const line of linesOf(c)) {
    const qty = units(line.quantity);
    if (line.buyUnitMilli != null && line.buyUnitCent != null) fail('BAD_INPUT');
    const computedCost = line.buyUnitMilli != null ? lineCostMilli(qty, line.buyUnitMilli)
      : line.buyUnitCent != null ? lineCost(qty, line.buyUnitCent) : null;
    if (computedCost != null && computedCost !== line.costCent) fail('LINE_SUM');
    const computedSettle = line.settleUnitMilli == null ? null : lineCostMilli(qty, line.settleUnitMilli);
    if (computedSettle != null && line.settlementReferenceCent != null && computedSettle !== line.settlementReferenceCent) fail('LINE_SUM');
    const hasZero = line.costCent === 0 || line.settlementReferenceCent === 0 || computedSettle === 0;
    if (hasZero && line.isZeroMemo !== true) fail('ZERO_MEMO_CONFIRMATION');
    if (!hasZero && line.isZeroMemo === true) fail('BAD_INPUT');
  }
  if (c.agentPayer && (c.costCent <= 0 || c.paidCent > 0 || c.prepay)) fail('COST_CONFLICT');
  if (c.costCent === 0 && c.paidCent > 0) fail('COST_CONFLICT');
  if (c.paidCent !== null && c.paidCent > 0 && !c.accountId) fail('NEED_ACCOUNT');
  if (c.oldDebt && (!c.oldDebt.targetEventId || !c.accountId)) fail('NEED_TARGET');
  if (c.prepay && !c.prepay.sourceCashLineId) fail('NEED_TARGET');
  if (c.prepay) {
    const remaining = c.paidCent === null ? c.costCent : c.costCent - c.paidCent;
    if (c.prepay.amountCent > remaining) fail('COST_CONFLICT');
  }
}

function computeSourceDiffs(sourceText, candidate) {
  if (!sourceText) return [];
  const evidence = sourceMaterialEvidence(sourceText);
  const lines = linesOf(candidate);
  const diffs = [];
  const count = Math.min(evidence.length, lines.length);
  for (let i = 0; i < count; i++) {
    const src = evidence[i];
    const dst = lines[i];
    for (const field of ['item', 'quantity', 'unit']) {
      if (src[field] != null && String(src[field]) !== String(dst[field] ?? '')) {
        diffs.push({ lineIndex: i, field, from: src[field], to: dst[field] ?? null });
      }
    }
    if ((src.spec ?? null) !== (dst.spec ?? null) && (src.spec != null || dst.spec != null)) {
      diffs.push({ lineIndex: i, field: 'spec', from: src.spec ?? null, to: dst.spec ?? null });
    }
    if (src.costCent != null && src.costCent !== dst.costCent) {
      diffs.push({ lineIndex: i, field: 'costCent', from: src.costCent, to: dst.costCent });
    }
  }
  return diffs;
}

function validateSourceLines(c, sourceText) {
  if (!sourceText) return;
  if (detectAdjustmentDirection(sourceText)) fail('USE_ADJUSTMENT', c.projectId);
  if (/(?<![不未非])代付/u.test(sourceText) && !c.agentPayer) fail('NEED_AGENT');
  const found = purchaseSegments(sourceText);
  const lines = linesOf(c);
  if (c.mergeSourceLines && lines.length === 1) return;
  const omitted = c.omittedItems || [];
  const independent = sourceMaterialEvidence(sourceText);
  const expectedCount = Math.max(independent.length, found.multiple ? found.lines.length : 0);
  if ((expectedCount > 1 || found.multiple) && lines.length + omitted.length < expectedCount) {
    fail('MULTI_ITEM_REQUIRES_REVIEW');
  }
}

function validateDraftSubmission(db, candidate, sourceText, projectId) {
  validateSourceLines(candidate, sourceText);
  validateApproval(candidate);
  checkCostCategories(db, candidate);
  validatePrepayTarget(db, projectId, candidate);
}

export function submitDraft(db, user, input) {
  const x = parse(draftRef, input);
  return withJournal(db, user, 'submit', x.requestKey, x, () => once(db, user, 'submit', x.requestKey, x, () => {
    const r = ownDraft(db, user, x.draftId, 'submit');
    if (r.revision !== x.expectedRevision) failVersion(r);
    if (r.status !== 'editing' && r.status !== 'returned') fail('ALREADY_DECIDED');
    const c = parse(Candidate, JSON.parse(r.candidate_json));
    validateDraftSubmission(db, c, r.source_text, r.project_id);
    const nextRev = bumpHwmForWrite(db, r.id, r.revision);
    db.prepare(
      `UPDATE v2_draft SET status='pending',revision=?,submitted_at=CURRENT_TIMESTAMP
       WHERE id=? AND revision=?`
    ).run(nextRev, r.id, r.revision);
    return { draftId: r.id, revision: nextRev, status: 'pending' };
  }));
}

function postedReceipt(db, r, actor) {
  const c = parse(Candidate, JSON.parse(r.candidate_json));
  validateSourceLines(c, r.source_text);
  validateApproval(c);
  checkCostCategories(db, c);
  validatePrepayTarget(db, r.project_id, c);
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
    paidCent: c.paidCent === null ? null : c.paidCent,
    oldDebtCent: c.oldDebt ? c.oldDebt.amountCent : null,
    prepayCent: c.prepay ? c.prepay.amountCent : null,
  };
}

export function decideDraft(db, user, input) {
  const x = parse(decision, input);
  return withJournal(db, user, 'decide', x.requestKey, x, () => once(db, user, 'decide', x.requestKey, x, () => {
    const r = db.prepare('SELECT * FROM v2_draft WHERE id=?').get(x.draftId);
    if (!r) fail('NOT_FOUND');
    if (!roleOf(db, user, r.project_id)) {
      auditDenied(db, {
        actorId: user.id,
        projectId: r.project_id,
        action: 'v2_decide_cross_project',
        objectType: 'v2_draft',
        objectKey: String(r.id),
        reason: 'cross_project_not_found',
      });
      fail('NOT_FOUND');
    }
    const { role } = requireRole(db, user, r.project_id, 'approve', 'Draft');
    // Q-D08: 财务不得自审本人提交的单据；老板/超管可自审自己创建的普通草稿
    if (role === 'finance' && r.owner_id === user.id) fail('DENIED', r.project_id);
    if (r.revision !== x.expectedRevision) failVersion(r);
    if (r.status !== 'pending') fail('ALREADY_DECIDED', r.project_id);
    const selfApproved = r.owner_id === user.id ? 1 : 0;

    if (!x.approved) {
      if (!x.note || !x.note.trim()) fail('BAD_INPUT');
      const nextRev = bumpHwmForWrite(db, r.id, r.revision);
      db.prepare(
        `UPDATE v2_draft SET status='returned',revision=?,reviewer_id=?,return_reason=?,returned_by=?,returned_at=CURRENT_TIMESTAMP WHERE id=? AND revision=?`
      ).run(nextRev, user.id, x.note.trim(), user.id, r.id, r.revision);
      audit(db, {
        requestId: 'v2/return/' + r.id + '/rev/' + nextRev,
        actorId: user.id,
        projectId: r.project_id,
        action: 'v2_return',
        objectType: 'v2_draft',
        objectKey: String(r.id),
        reason: x.note.trim(),
      });
      return { draftId: r.id, revision: nextRev, status: 'returned', returnReason: x.note.trim() };
    }

    const nextRev = bumpHwmForWrite(db, r.id, r.revision);
    const receipt = postedReceipt(db, r, user);
    db.prepare(`UPDATE v2_draft SET status='approved',revision=?,reviewer_id=?,receipt_json=? WHERE id=? AND revision=?`)
      .run(nextRev, user.id, JSON.stringify(receipt), r.id, r.revision);
    audit(db, {
      requestId: 'v2/approve/' + r.id + '/rev/' + nextRev,
      actorId: user.id,
      projectId: r.project_id,
      action: 'v2_approve',
      objectType: 'v2_draft',
      objectKey: String(r.id),
      after: { businessNo: receipt.businessNo, costCent: receipt.costCent, self_approved: selfApproved },
    });
    return { status: 'approved', revision: nextRev, ...receipt };
  }));
}

export function pending(db, user, { projectId }) {
  const pid = Number(projectId);
  const { role } = requireRole(db, user, pid, 'approve', 'Draft');
  const rows = role === 'finance'
    ? db.prepare(`SELECT id,revision,kind,candidate_json,owner_id FROM v2_draft WHERE project_id=? AND status='pending' AND owner_id<>? ORDER BY id`).all(pid, user.id)
    : db.prepare(`SELECT id,revision,kind,candidate_json,owner_id FROM v2_draft WHERE project_id=? AND status='pending' ORDER BY id`).all(pid);
  return rows.map((r) => {
    const candidate = JSON.parse(r.candidate_json);
    const oldDebtBusinessNo = candidate.oldDebt?.targetEventId
      ? db.prepare('SELECT d.business_no FROM ledger_event e JOIN business_doc d ON d.id = e.doc_id WHERE e.id = ?')
          .get(candidate.oldDebt.targetEventId)?.business_no ?? null
      : null;
    return {
      draftId: r.id,
      revision: r.revision,
      kind: r.kind,
      candidate,
      oldDebtBusinessNo,
      ownerId: r.owner_id,
    };
  });
}

export function lookupReceipt(db, user, { requestKey }) {
  const k = String(requestKey || '').trim();
  if (!k || k.length < 8 || k.length > 128) fail('BAD_INPUT');
  const row = db.prepare(
    `SELECT action, response_json FROM v2_request WHERE actor_id=? AND request_key=? ORDER BY rowid DESC LIMIT 1`
  ).get(user.id, k);
  if (!row) fail('NOT_FOUND');
  const res = JSON.parse(row.response_json);
  if (res.projectId && !roleOf(db, user, res.projectId)) fail('DENIED');
  return { ...res, replay: true, action: row.action, requestKey: k };
}

function normalizeAdjKind(kind) {
  return kind === 'standalone' ? 'standalone_payment' : kind;
}

function createAdjustmentRecord(db, user, opts) {
  const { projectId, kind, draftId = null, targetEventId = null, linkId = null, sourceCashLineId = null, amountCent = null, accountId = null, payDate = null, counterparty = null, payee = null, reason } = opts;
  const metadata = [
    ['contract_total_cent', opts.contractTotalCent], ['item_summary', opts.itemSummary],
    ['counterparty_kind', opts.lotKind], ['counterparty_lot_id', opts.lotId],
    ['due_date', opts.dueDate], ['repay_to', opts.repayTo], ['agent_payer', opts.agentPayer],
  ].filter(([, value]) => value != null);
  const info = db.prepare(
    `INSERT INTO v2_adjustment(
      project_id, kind, draft_id, target_event_id, link_id, source_cash_line_id,
      amount_cent, account_id, pay_date, counterparty, payee,
      requested_by, reason${metadata.map(([col]) => ', ' + col).join('')}
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?${',?'.repeat(metadata.length)})`
  ).run(
    projectId, kind, draftId, targetEventId, linkId, sourceCashLineId,
    amountCent, accountId, payDate, counterparty, payee,
    user.id, reason, ...metadata.map(([, value]) => value)
  );
  const adjustmentId = Number(info.lastInsertRowid);
  audit(db, {
    requestId: 'v2/adj-request/' + adjustmentId,
    actorId: user.id,
    projectId,
    action: 'v2_adjustment_request',
    objectType: 'v2_adjustment',
    objectKey: String(adjustmentId),
    after: { kind, draftId, targetEventId, linkId, sourceCashLineId, amountCent, accountId, payDate },
    reason,
  });
  return adjustmentId;
}

function executeAdjustmentDecision(db, user, row, { approved, note }) {
  const current = db.prepare('SELECT status FROM v2_adjustment WHERE id=?').get(row.id);
  if (!current || current.status !== 'pending') fail('ALREADY_DECIDED');
  if (!approved && (!note || !note.trim())) fail('BAD_INPUT');

  const reviewerRole = user.role === 'admin' ? 'admin' : 'owner';
  const selfApproved = row.requested_by === user.id ? 1 : 0;
  let ledgerReceipt = null;

  if (approved) {
    if (row.kind === 'prepay_undo' || row.kind === 'writeoff_undo') {
      LedgerWriter.post(db, user, { type: 'Unlink', linkId: row.link_id, adjustmentId: row.id });
      const targetLink = db.prepare('SELECT target_event_id FROM payment_link WHERE id=?').get(row.link_id);
      const payable = targetLink
        ? db.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(targetLink.target_event_id)
        : null;
      const draftReceipt = row.draft_id
        ? db.prepare('SELECT receipt_json FROM v2_draft WHERE id=?').get(row.draft_id)?.receipt_json
        : null;
      ledgerReceipt = {
        businessNo: draftReceipt ? JSON.parse(draftReceipt).businessNo : null,
        payableCent: payable?.payable_cent ?? null,
        cashDeltaCent: 0,
      };
    } else if (row.kind === 'reversal') {
      const draftBundle = row.draft_id == null ? null : approvedReversalDraft(db, row.project_id, row.draft_id, row.target_event_id);
      const events = (draftBundle?.receipts || [])
        .filter((leg) => ['paid', 'oldDebt'].includes(leg.role) && leg.eventId)
        .map((leg) => leg.eventId);
      events.push(row.target_event_id);
      const eventIds = [];
      const revokedLinkIds = [];
      for (const eventId of new Set(events)) {
        if (eventId !== row.target_event_id && db.prepare("SELECT 1 FROM ledger_event WHERE reverses=? AND state='posted'").get(eventId)) continue;
        const res = LedgerWriter.post(db, user, {
          type: 'Reverse',
          targetEventId: eventId,
          requestKey: 'v2/adj/' + row.id + '/rev' + (eventId === row.target_event_id ? '' : '/' + eventId),
          reason: row.reason,
          adjustmentId: row.id,
        });
        eventIds.push(...res.eventIds);
        revokedLinkIds.push(...(res.revokedLinkIds || []));
      }
      ledgerReceipt = { eventIds, revokedLinkIds };
    } else if (counterpartyKinds.includes(row.kind)) {
      ledgerReceipt = LedgerWriter.post(db, user, {
        type: { counterparty_out: 'PostCounterpartyOut', counterparty_return: 'PostCounterpartyReturn', agent_repay: 'PostAgentRepay' }[row.kind],
        projectId: row.project_id, accountId: row.account_id, businessDate: row.pay_date,
        amountCent: row.amount_cent, lotKind: row.counterparty_kind, lotId: row.counterparty_lot_id,
        counterparty: row.counterparty, payee: row.payee, dueDate: row.due_date, repayTo: row.repay_to, agentPayer: row.agent_payer,
        description: row.reason, requestKey: 'v2/adj/' + row.id + '/counterparty',
      });
    } else if (row.kind === 'prepay') {
      const res = LedgerWriter.post(db, user, {
        type: 'PostPrepay',
        projectId: row.project_id,
        businessDate: row.pay_date,
        direction: 'out',
        kind: 'pay_only',
        isPrepay: 1,
        amountCent: row.amount_cent,
        accountId: row.account_id,
        counterparty: row.counterparty ?? undefined,
        payee: row.payee ?? undefined,
        targetEventId: row.target_event_id ?? undefined,
        description: row.reason,
        requestKey: 'v2/adj/' + row.id + '/prepay',
      });
      ledgerReceipt = {
        eventIds: res.eventIds,
        cashLineIds: res.cashLineIds,
        businessNo: res.businessNo,
        amountCent: row.amount_cent,
      };
    } else if (['standalone_payment', 'income'].includes(row.kind)) {
      const incoming = row.kind === 'income';
      const res = LedgerWriter.post(db, user, {
        type: 'PostPayment',
        projectId: row.project_id,
        businessDate: row.pay_date,
        direction: incoming ? 'in' : 'out',
        kind: incoming ? 'income' : 'pay_only',
        isPrepay: 0,
        amountCent: row.amount_cent,
        accountId: row.account_id,
        counterparty: row.counterparty ?? undefined,
        payee: row.payee ?? undefined,
        targetEventId: row.target_event_id ?? undefined,
        description: row.reason,
        requestKey: 'v2/adj/' + row.id + (incoming ? '/income' : '/pay'),
      });
      ledgerReceipt = {
        eventIds: res.eventIds,
        cashLineIds: res.cashLineIds,
        businessNo: res.businessNo,
        amountCent: row.amount_cent,
      };
    } else if (row.kind === 'refund') {
      const res = LedgerWriter.post(db, user, {
        type: 'PostRefund',
        adjustmentId: row.id,
        sourceCashLineId: row.source_cash_line_id,
        projectId: row.project_id,
        businessDate: row.pay_date,
        amountCent: row.amount_cent,
        accountId: row.account_id,
        counterparty: row.counterparty ?? undefined,
        payee: row.payee ?? undefined,
        description: row.reason,
        requestKey: 'v2/adj/' + row.id + '/refund',
      });
      ledgerReceipt = {
        eventIds: res.eventIds,
        cashLineIds: res.cashLineIds,
        businessNo: res.businessNo,
        amountCent: row.amount_cent,
      };
    } else {
      fail('BAD_ACTION');
    }
  }

  db.prepare(
    `UPDATE v2_adjustment
     SET status=?, reviewed_by=?, reviewer_role=?, self_approved=?, review_note=?, receipt_json=?, reviewed_at=CURRENT_TIMESTAMP
     WHERE id=?`
  ).run(
    approved ? 'approved' : 'rejected',
    user.id,
    reviewerRole,
    selfApproved,
    note ?? null,
    ledgerReceipt ? JSON.stringify(ledgerReceipt) : null,
    row.id
  );

  audit(db, {
    requestId: 'v2/adj-decision/' + row.id,
    actorId: user.id,
    projectId: row.project_id,
    action: 'v2_adjustment_decision',
    objectType: 'v2_adjustment',
    objectKey: String(row.id),
    after: {
      approved,
      kind: row.kind,
      businessNo: ledgerReceipt?.businessNo ?? null,
      amountCent: row.amount_cent ?? null,
      self_approved: selfApproved,
      reviewer_role: reviewerRole,
    },
    reason: note ?? row.reason,
  });

  return {
    adjustmentId: row.id,
    draftId: row.draft_id ?? null,
    projectId: row.project_id,
    kind: row.kind,
    status: approved ? 'approved' : 'rejected',
    selfApproved: Boolean(selfApproved),
    reviewerRole,
    ...(ledgerReceipt || {}),
  };
}

function validatePaymentInput(db, x) {
  const dbKind = normalizeAdjKind(x.kind);
  if (dbKind === 'income' && (x.targetEventId != null || x.sourceCashLineId != null)) fail('BAD_INPUT');
  const newPayment = counterpartyKinds.includes(dbKind);
  const original = dbKind === 'counterparty_out';
  const fundedBond = original && x.lotKind === 'bond_out' && Boolean(x.agentPayer);
  if (!x.amountCent || !x.payDate) fail('BAD_INPUT');
  if (x.agentPayer && !fundedBond) fail('BAD_INPUT');
  if (newPayment && (x.targetEventId != null || x.sourceCashLineId != null)) fail('BAD_INPUT');
  if (dbKind !== 'prepay' && (x.contractTotalCent != null || x.itemSummary != null)) fail('BAD_INPUT');
  if (!original && (x.lotKind || x.dueDate || x.repayTo)) fail('BAD_INPUT');
  if (!newPayment && x.lotId) fail('BAD_INPUT');
  if (!fundedBond) {
    if (!x.accountId) fail('NEED_ACCOUNT');
    if (!db.prepare('SELECT 1 FROM project_account WHERE project_id=? AND account_id=?').get(x.projectId, x.accountId)) fail('ACCOUNT');
  } else if (x.accountId) fail('BAD_INPUT');
  if (original && (!x.lotKind || !x.counterparty || x.lotId)) fail('BAD_INPUT');
  if (newPayment && !original) {
    if (!x.lotId) fail('NEED_TARGET');
    const direction = dbKind === 'agent_repay' ? 'payable' : 'receivable';
    const lot = db.prepare('SELECT * FROM v2_counterparty_balance WHERE id=? AND project_id=? AND direction=?')
      .get(x.lotId, x.projectId, direction);
    if (!lot) fail('NOT_FOUND', x.projectId);
    if (x.amountCent > lot.outstanding_cent) fail('COUNTERPARTY_OVERAPPLY', x.projectId);
    if (x.counterparty && x.counterparty !== lot.counterparty) fail('COUNTERPARTY_MISMATCH', x.projectId);
    return { dbKind, counterparty: lot.counterparty, payee: lot.repay_to ?? lot.counterparty, sourceCashLineId: null };
  }
  let counterparty = x.counterparty ?? null;
  let payee = x.payee ?? null;
  if (x.targetEventId != null) {
    const ev = db.prepare(
      `SELECT e.id, e.project_id, e.state, d.counterparty, e.payee
       FROM ledger_event e
       JOIN business_doc d ON d.id = e.doc_id
       WHERE e.id=? AND e.project_id=? AND e.state='posted'`
    ).get(x.targetEventId, x.projectId);
    if (!ev) fail('NOT_FOUND', x.projectId);
    const dstParty = normParty(ev.counterparty) || normParty(ev.payee);
    const reqParty = normParty(counterparty) || normParty(payee);
    if (dstParty && reqParty && dstParty !== reqParty) fail('COUNTERPARTY_MISMATCH', x.projectId);
    if (!counterparty && ev.counterparty) counterparty = ev.counterparty;
    if (!payee && ev.payee) payee = ev.payee;
  }
  const sourceCashLineId = x.sourceCashLineId ?? null;
  if (dbKind === 'refund') {
    if (!sourceCashLineId) fail('BAD_INPUT');
    const src = db.prepare(
      `SELECT v.project_id, v.unapplied_cent, d.counterparty, e.payee
       FROM v_prepay_paid v
       JOIN ledger_event e ON e.id = v.event_id
       JOIN business_doc d ON d.id = e.doc_id
       WHERE v.cash_line_id = ? AND v.project_id = ?`
    ).get(sourceCashLineId, x.projectId);
    if (!src) fail('NOT_FOUND', x.projectId);
    if (src.unapplied_cent < x.amountCent) fail('PAYMENT_OVERAPPLY', x.projectId);
    const srcParty = normParty(src.counterparty) || normParty(src.payee);
    const reqParty = normParty(counterparty) || normParty(payee);
    if (srcParty && reqParty && srcParty !== reqParty) fail('COUNTERPARTY_MISMATCH', x.projectId);
    if (!counterparty && src.counterparty) counterparty = src.counterparty;
    if (!payee && src.payee) payee = src.payee;
  }
  return { dbKind, counterparty, payee, sourceCashLineId };
}

function approvedReversalDraft(db, projectId, draftId, eventId) {
  const row = db.prepare("SELECT receipt_json FROM v2_draft WHERE id=? AND project_id=? AND status='approved'")
    .get(draftId, projectId);
  const receipt = row?.receipt_json ? JSON.parse(row.receipt_json) : null;
  if (receipt?.receipts?.find((leg) => leg.role === 'cost')?.eventId !== eventId) fail('NOT_FOUND', projectId);
  return receipt;
}

function validateAdjustmentInput(db, x) {
  if (x.kind === 'reversal') {
    if (!x.targetEventId) fail('BAD_INPUT');
    const ev = db.prepare("SELECT id, project_id, state, kind FROM ledger_event WHERE id=? AND project_id=? AND state='posted' AND kind<>'reverse'").get(x.targetEventId, x.projectId);
    if (!ev) fail('NOT_FOUND', x.projectId);
    if (x.draftId != null) approvedReversalDraft(db, x.projectId, x.draftId, x.targetEventId);
    const already = db.prepare("SELECT 1 FROM ledger_event WHERE reverses=? AND state='posted'").get(x.targetEventId);
    if (already) fail('ALREADY_REVERSED', x.projectId);
    const hasActiveRefund = db.prepare(
      `SELECT 1 FROM cash_line c
       JOIN v2_prepay_refund pr ON pr.source_cash_line_id = c.id
       WHERE c.event_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM ledger_event r WHERE r.reverses = pr.refund_event_id AND r.state = 'posted'
         )`
    ).get(x.targetEventId);
    if (hasActiveRefund) fail('REFUND_EXISTS', ev.project_id);
    return { draftId: x.draftId ?? null, targetEventId: x.targetEventId, linkId: null };
  }

  let linkId = x.linkId ?? null;
  let draftId = x.draftId ?? null;
  if (!linkId && draftId) {
    const dr = db.prepare("SELECT id, project_id, receipt_json FROM v2_draft WHERE id=? AND project_id=? AND status='approved'").get(draftId, x.projectId);
    if (!dr) fail('NOT_FOUND', x.projectId);
    const rec = JSON.parse(dr.receipt_json);
    const wantedRole = x.kind === 'prepay_undo' ? 'prepay' : 'oldDebt';
    linkId = rec.receipts?.find((r) => r.role === wantedRole)?.linkId ?? null;
    if (!linkId && x.kind === 'writeoff_undo') {
      linkId = db.prepare(
        `SELECT pl.id FROM payment_link pl
         JOIN cash_line cl ON cl.id = pl.cash_line_id
         JOIN ledger_event pe ON pe.id = cl.event_id
         WHERE pe.request_key = ? AND pl.project_id = ?
         ORDER BY pl.id ASC LIMIT 1`
      ).get(`v2/${dr.id}/old`, x.projectId)?.id ?? null;
    }
  }
  if (!linkId) fail('NEED_TARGET', x.projectId);
  const link = db.prepare('SELECT id, project_id, revoked_at FROM payment_link WHERE id=? AND project_id=?').get(linkId, x.projectId);
  if (!link) fail('NOT_FOUND', x.projectId);
  if (link.revoked_at) fail('ALREADY_DECIDED', x.projectId);
  return { draftId, targetEventId: null, linkId };
}

/**
 * M12 预付、独立付款、退款登记（发起人：财务/老板/超管；审批：老板/超管）
 */
export function registerPayment(db, user, input) {
  const x = parse(registerPaymentInput, input);
  requireRole(db, user, x.projectId, 'request', 'Adjustment');
  if (normalizeAdjKind(x.kind) === 'refund' && !x.sourceCashLineId) fail('BAD_INPUT');

  return withJournal(db, user, 'registerPayment', x.requestKey, x, () => once(db, user, 'registerPayment', x.requestKey, x, () => {
    const { dbKind, counterparty, payee, sourceCashLineId } = validatePaymentInput(db, x);
    const reason = x.reason || ({ prepay: '预付登记', refund: '退款登记', income: '项目收款',
      counterparty_out: '往来支出', counterparty_return: '往来退回', agent_repay: '偿还代付款' }[dbKind] || '独立付款登记');
    const adjustmentId = createAdjustmentRecord(db, user, {
      ...x,
      projectId: x.projectId,
      kind: dbKind,
      targetEventId: x.targetEventId ?? null,
      sourceCashLineId,
      amountCent: x.amountCent,
      accountId: x.accountId,
      payDate: x.payDate,
      counterparty,
      payee,
      reason,
    });
    return {
      adjustmentId,
      projectId: x.projectId,
      kind: dbKind,
      status: 'pending',
      amountCent: x.amountCent,
      accountId: x.accountId,
      payDate: x.payDate,
    };
  }));
}

/**
 * M11 红字冲销 / 撤销预付抵扣 / 撤销旧欠核销申请
 */
export function requestAdjustment(db, user, input) {
  const x = parse(requestAdjustmentInput, input);
  requireRole(db, user, x.projectId, 'request', 'Adjustment');
  const resolved = validateAdjustmentInput(db, x);

  return withJournal(db, user, 'requestAdjustment', x.requestKey, x, () => once(db, user, 'requestAdjustment', x.requestKey, x, () => {
    if (resolved.linkId && db.prepare("SELECT 1 FROM v2_adjustment WHERE link_id=? AND status IN ('pending','approved')").get(resolved.linkId)) {
      fail('ALREADY_DECIDED');
    }
    const adjustmentId = createAdjustmentRecord(db, user, {
      projectId: x.projectId,
      kind: x.kind,
      draftId: resolved.draftId,
      targetEventId: resolved.targetEventId,
      linkId: resolved.linkId,
      reason: x.reason,
    });
    return {
      adjustmentId,
      projectId: x.projectId,
      kind: x.kind,
      status: 'pending',
      targetEventId: resolved.targetEventId,
      linkId: resolved.linkId,
    };
  }));
}

/**
 * M11/M12/Q-D17 调整单审批：仅老板或超管可批准/拒绝（可自批），财务调用返回 403
 */
export function decideAdjustment(db, user, input) {
  const x = parse(decideAdjustmentInput, input);
  const row = db.prepare('SELECT * FROM v2_adjustment WHERE id=?').get(x.adjustmentId);
  if (!row) fail('NOT_FOUND');
  if (!roleOf(db, user, row.project_id)) {
    auditDenied(db, {
      actorId: user.id,
      projectId: row.project_id,
      action: 'v2_decideAdjustment_cross_project',
      objectType: 'v2_adjustment',
      objectKey: String(row.id),
      reason: 'cross_project_not_found',
    });
    fail('NOT_FOUND');
  }
  requireRole(db, user, row.project_id, 'approve', 'Adjustment');

  return withJournal(db, user, 'decideAdjustment', x.requestKey, x, () => once(db, user, 'decideAdjustment', x.requestKey, x, () => {
    const fresh = db.prepare('SELECT * FROM v2_adjustment WHERE id=?').get(row.id);
    return executeAdjustmentDecision(db, user, fresh, { approved: x.approved, note: x.note });
  }));
}

/**
 * M11/Q-D17 老板或超管一步申请并自批（自批审计标 self_approved=1）
 */
export function requestAndApprove(db, user, input) {
  const x = parse(requestAndApproveInput, input);
  requireRole(db, user, x.projectId, 'request', 'Adjustment');
  requireRole(db, user, x.projectId, 'approve', 'Adjustment');

  const isPayment = paymentKinds.includes(x.kind);
  if (normalizeAdjKind(x.kind) === 'refund' && !x.sourceCashLineId) fail('BAD_INPUT');

  return withJournal(db, user, 'requestAndApprove', x.requestKey, x, () => once(db, user, 'requestAndApprove', x.requestKey, x, () => {
    let opts;
    if (isPayment) {
      const { dbKind, counterparty, payee, sourceCashLineId } = validatePaymentInput(db, x);
      opts = {
        ...x,
        projectId: x.projectId,
        kind: dbKind,
        targetEventId: x.targetEventId ?? null,
        sourceCashLineId,
        amountCent: x.amountCent,
        accountId: x.accountId,
        payDate: x.payDate,
        counterparty,
        payee,
        reason: x.reason,
      };
    } else {
      const resolved = validateAdjustmentInput(db, x);
      opts = {
        projectId: x.projectId,
        kind: x.kind,
        draftId: resolved.draftId,
        targetEventId: resolved.targetEventId,
        linkId: resolved.linkId,
        reason: x.reason,
      };
    }
    if (opts.linkId && db.prepare("SELECT 1 FROM v2_adjustment WHERE link_id=? AND status IN ('pending','approved')").get(opts.linkId)) {
      fail('ALREADY_DECIDED');
    }
    const adjustmentId = createAdjustmentRecord(db, user, opts);
    const created = db.prepare('SELECT * FROM v2_adjustment WHERE id=?').get(adjustmentId);
    return executeAdjustmentDecision(db, user, created, { approved: true, note: x.note ?? null });
  }));
}

export function pendingAdjustments(db, user, projectId) {
  const pid = parse(id, Number(projectId));
  const { ability } = requireRole(db, user, pid, 'request', 'Adjustment');
  const canApprove = ability.can('approve', 'Adjustment');
  const rows = db.prepare(
    `SELECT a.*, d.business_no AS target_business_no, vd.receipt_json AS draft_receipt_json,
       ad.id AS adj_doc_id, ad.business_no AS adj_business_no
     FROM v2_adjustment a
     LEFT JOIN ledger_event te ON te.id = a.target_event_id
     LEFT JOIN business_doc d ON d.id = te.doc_id
     LEFT JOIN v2_draft vd ON vd.id = a.draft_id
     LEFT JOIN business_doc ad ON ad.project_id = a.project_id
       AND ad.business_no = json_extract(a.receipt_json, '$.businessNo')
     WHERE a.project_id=?
     ORDER BY CASE WHEN a.status='pending' THEN 0 ELSE 1 END, a.id DESC
     LIMIT 50`
  ).all(pid);
  return rows.map((r) => ({
    adjustmentId: r.id,
    projectId: r.project_id,
    kind: r.kind,
    draftId: r.draft_id,
    targetEventId: r.target_event_id,
    targetBusinessNo: r.target_business_no || (r.draft_receipt_json ? JSON.parse(r.draft_receipt_json).businessNo : null),
    docId: paymentKinds.includes(r.kind) ? (r.adj_doc_id ?? null) : null,
    businessNo: paymentKinds.includes(r.kind) ? (r.adj_business_no ?? null) : null,
    linkId: r.link_id,
    amountCent: r.amount_cent,
    accountId: r.account_id,
    payDate: r.pay_date,
    counterparty: r.counterparty,
    payee: r.payee,
    requestedBy: r.requested_by,
    reason: r.reason,
    ...(r.contract_total_cent != null ? { contractTotalCent: r.contract_total_cent, contractGapCent: r.contract_total_cent - r.amount_cent } : {}),
    ...(r.item_summary ? { itemSummary: r.item_summary } : {}),
    ...(r.counterparty_kind ? { lotKind: r.counterparty_kind, dueDate: r.due_date, repayTo: r.repay_to } : {}),
    status: r.status,
    selfApproved: Boolean(r.self_approved),
    canApprove,
    createdAt: r.created_at,
  }));
}

export function counterpartyBalances(db, user, projectId) {
  const pid = parse(id, Number(projectId));
  const { role } = abilityOf(db, user, pid);
  if (!['owner', 'finance'].includes(role)) fail('DENIED', pid);
  const costSummary = db.prepare(`WITH docs AS (
    SELECT e.id, a.total_cent AS cost_cent,
      COALESCE(m.settlement_reference_cent, (
        SELECT CASE WHEN COUNT(*)=COUNT(i.line_settle_cent) THEN SUM(i.line_settle_cent) END
        FROM item_line i WHERE i.event_id=e.id
      )) AS reference_cent
    FROM ledger_event e JOIN allocation a ON a.event_id=e.id AND a.basis='cost'
    LEFT JOIN v2_doc_meta m ON m.event_id=e.id
    WHERE e.project_id=? AND e.state='posted' AND e.kind IN ('expense','cost_only')
      AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses=e.id AND r.state='posted')
      AND NOT EXISTS (SELECT 1 FROM v2_counterparty_lot l WHERE l.source_event_id=e.id AND l.lot_kind='bond_out')
  )
  SELECT COALESCE(SUM(cost_cent),0) AS costCent,
    CASE WHEN COUNT(*)=COUNT(reference_cent) THEN SUM(reference_cent) END AS settlementReferenceCent
  FROM docs`).get(pid);
  const totals = db.prepare(`SELECT direction, SUM(outstanding_cent) AS cents FROM v2_counterparty_balance
    WHERE project_id=? GROUP BY direction`).all(pid);
  const lots = db.prepare(`SELECT b.id,b.lot_no AS lotNo,b.lot_kind AS lotKind,b.direction,b.counterparty,
      b.due_date AS dueDate,b.repay_to AS repayTo,b.principal_cent AS principalCent,b.outstanding_cent AS outstandingCent,
      d.business_no AS businessNo,b.status
    FROM v2_counterparty_balance b JOIN ledger_event e ON e.id=b.source_event_id JOIN business_doc d ON d.id=e.doc_id
    WHERE b.project_id=? ORDER BY b.status, b.due_date IS NULL, b.due_date, b.id DESC`).all(pid);
  // 预付单列，不能用仅返回最近 50 条的来源选择列表求和。
  const { prepayUnappliedCent } = db.prepare(`SELECT COALESCE(SUM(unapplied_cent), 0) AS prepayUnappliedCent
    FROM v_prepay_paid WHERE project_id=? AND unapplied_cent>0`).get(pid);
  return { projectId: pid, ...costSummary, prepayUnappliedCent,
    settlementGapCent: costSummary.settlementReferenceCent == null ? null : costSummary.settlementReferenceCent - costSummary.costCent,
    receivableCent: totals.find((r) => r.direction === 'receivable')?.cents ?? 0,
    agentPayableCent: totals.find((r) => r.direction === 'payable')?.cents ?? 0, lots };
}

export function prepaySources(db, user, projectId) {
  const pid = parse(id, Number(projectId));
  const { role, ability } = abilityOf(db, user, pid);
  if (!role || !ability.can('read', 'PrepaySource')) fail('DENIED', pid);
  const rows = db.prepare(
    `SELECT p.cash_line_id, p.event_id, d.business_no, e.business_date, d.counterparty, e.payee, p.unapplied_cent
     FROM v_prepay_paid p
     JOIN ledger_event e ON e.id = p.event_id
     JOIN business_doc d ON d.id = e.doc_id
     WHERE p.project_id=? AND p.unapplied_cent > 0
     ORDER BY e.business_date DESC, p.cash_line_id DESC LIMIT 50`
  ).all(pid);
  const mapped = rows.map((r) => ({
    cashLineId: r.cash_line_id,
    eventId: r.event_id,
    businessNo: r.business_no,
    businessDate: r.business_date,
    counterparty: r.counterparty,
    payee: r.payee,
    unappliedCent: r.unapplied_cent,
  }));
  return {
    projectId: pid,
    sources: project(ability, role, 'PrepaySource', mapped),
  };
}

export function requestPrepayUndo(db, user, input) {
  const x = parse(undoRequest, input);
  const row = db.prepare("SELECT * FROM v2_draft WHERE id=? AND status='approved'").get(x.draftId);
  if (!row) fail('NOT_FOUND');
  if (!roleOf(db, user, row.project_id)) {
    auditDenied(db, {
      actorId: user.id,
      projectId: row.project_id,
      action: 'v2_requestPrepayUndo_cross_project',
      objectType: 'v2_draft',
      objectKey: String(row.id),
      reason: 'cross_project_not_found',
    });
    fail('NOT_FOUND');
  }
  requireRole(db, user, row.project_id, 'request', 'Adjustment');
  const receipt = JSON.parse(row.receipt_json);
  const linkId = receipt.receipts.find((r) => r.role === 'prepay')?.linkId;
  if (!linkId || !db.prepare('SELECT 1 FROM payment_link WHERE id=? AND project_id=? AND target_event_id=? AND revoked_at IS NULL').get(linkId, row.project_id, receipt.receipts[0].eventId)) {
    fail('NOT_FOUND');
  }
  return withJournal(db, user, 'requestPrepayUndo', x.requestKey, x, () => once(db, user, 'requestPrepayUndo', x.requestKey, x, () => {
    if (db.prepare("SELECT 1 FROM v2_adjustment WHERE link_id=? AND status IN ('pending','approved')").get(linkId)) fail('ALREADY_DECIDED', row.project_id);
    const adjustmentId = createAdjustmentRecord(db, user, {
      projectId: row.project_id,
      kind: 'prepay_undo',
      draftId: row.id,
      linkId,
      reason: x.reason,
    });
    return { adjustmentId, draftId: row.id, status: 'pending', businessNo: receipt.businessNo };
  }));
}

export function pendingPrepayUndo(db, user, projectId) {
  const pid = parse(id, Number(projectId));
  requireRole(db, user, pid, 'approve', 'Adjustment');
  return db.prepare(
    `SELECT a.id adjustmentId,a.draft_id draftId,a.reason,a.requested_by requestedBy,
      json_extract(d.receipt_json,'$.businessNo') businessNo
     FROM v2_adjustment a JOIN v2_draft d ON d.id=a.draft_id
     WHERE a.project_id=? AND a.kind='prepay_undo' AND a.status='pending' ORDER BY a.id`
  ).all(pid);
}

export function decidePrepayUndo(db, user, input) {
  const x = parse(undoDecision, input);
  const row = db.prepare('SELECT * FROM v2_adjustment WHERE id=?').get(x.adjustmentId);
  if (!row) fail('NOT_FOUND');
  if (!roleOf(db, user, row.project_id)) {
    auditDenied(db, {
      actorId: user.id,
      projectId: row.project_id,
      action: 'v2_decidePrepayUndo_cross_project',
      objectType: 'v2_adjustment',
      objectKey: String(row.id),
      reason: 'cross_project_not_found',
    });
    fail('NOT_FOUND');
  }
  // Q-D17: 调整单只有老板或超管可以审批（可自批），财务审批返回 403
  requireRole(db, user, row.project_id, 'approve', 'Adjustment');

  return withJournal(db, user, 'decidePrepayUndo', x.requestKey, x, () => once(db, user, 'decidePrepayUndo', x.requestKey, x, () => {
    const fresh = db.prepare('SELECT * FROM v2_adjustment WHERE id=?').get(row.id);
    return executeAdjustmentDecision(db, user, fresh, { approved: x.approved, note: x.note });
  }));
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

function qtyFromHundredth(h) {
  if (h == null) return '1';
  const whole = Math.floor(h / 100);
  const rem = h % 100;
  if (rem === 0) return String(whole);
  return `${whole}.${String(rem).padStart(2, '0').replace(/0+$/, '')}`;
}

/**
 * M15 查账服务（K06 / K09 / C6 / A07）：
 * 明细、汇总与来源单据全部读取正式账本表（item_line / ledger_event / cash_line / payment_link / v2_doc_meta），
 * 不读 v2_draft.candidate_json 或 receipt_json；自动排除已冲销原单使明细与总账一致。
 */
function cashBrowseRows(db, x, role) {
  if (!['owner', 'finance'].includes(role) || ['purchase', 'reimbursement'].includes(x.kind)) return [];
  const kind = "COALESCE(a.kind, CASE WHEN r.id IS NULL THEN 'income' ELSE 'refund' END)";
  const migrated = db.prepare('SELECT 1 FROM schema_migration WHERE version=33').get();
  const metadata = migrated ? `, a.contract_total_cent AS contractTotalCent,
      CASE WHEN a.kind='prepay' THEN a.contract_total_cent + c.amount_cent END AS contractGapCent,
      COALESCE(a.item_summary,a.reason) AS itemSummary` : '';
  const rows = db.prepare(
    `SELECT e.id AS eventId, d.id AS docId, d.business_no AS businessNo, e.business_date AS businessDate,
       ${kind} AS kind, d.counterparty AS supplier, c.amount_cent AS amountCent${metadata}
     FROM posted_cash c JOIN ledger_event e ON e.id = c.event_id
     JOIN business_doc d ON d.id = e.doc_id
     LEFT JOIN v2_prepay_refund r ON r.refund_event_id = e.id
     LEFT JOIN v2_adjustment a ON a.project_id = e.project_id AND a.status = 'approved'
       AND a.kind IN ('prepay', 'standalone_payment', 'income', 'refund', 'counterparty_out', 'counterparty_return', 'agent_repay')
       AND e.id = json_extract(a.receipt_json, '$.eventIds[0]')
     WHERE e.project_id = ?
       AND (e.kind = 'income' OR (e.kind = 'pay_only' AND a.id IS NOT NULL))
       AND NOT EXISTS (SELECT 1 FROM ledger_event v WHERE v.reverses=e.id AND v.state='posted')
       AND (? IS NULL OR e.business_date >= ?) AND (? IS NULL OR e.business_date <= ?)
       AND (? IS NULL OR d.business_no = ?)
       AND (? IS NULL OR instr(d.business_no, ?) > 0 OR instr(COALESCE(d.counterparty,''), ?) > 0
         OR instr(COALESCE(a.reason,d.description,''), ?) > 0
         OR instr(COALESCE(a.counterparty,''), ?) > 0)
       AND (? IS NULL OR instr(COALESCE(d.counterparty,''), ?) > 0)
       AND (? IS NULL OR ${kind} = ?)
     ORDER BY e.business_date DESC, e.id DESC`
  ).all(x.projectId, x.dateFrom ?? null, x.dateFrom ?? null, x.dateTo ?? null, x.dateTo ?? null,
    x.businessNo ?? null, x.businessNo ?? null,
    x.keyword ?? null, x.keyword ?? null, x.keyword ?? null,
    x.keyword ?? null, x.keyword ?? null, x.supplier ?? null, x.supplier ?? null,
    x.kind ?? null, x.kind ?? null);
  return rows;
}

export function ledgerDetail(db, user, { projectId, businessNo }) {
  const x = parse(query, { projectId, businessNo, metric: 'items', item: null, browse: true });
  const { role } = scope(db, user, x.projectId, 'Fact');
  const result = factQuery(db, user, x);
  const items = result.items.filter((item) => item.businessNo === x.businessNo);
  const cash = result.cashRecords.find((entry) => entry.businessNo === x.businessNo);
  const doc = result.documents.find((entry) => entry.businessNo === x.businessNo);
  if (!items.length && !cash) fail('NOT_FOUND', x.projectId);
  const target = db.prepare(
    `SELECT e.id AS eventId, e.business_date AS businessDate, d.id AS docId, d.description,
            COALESCE(v.kind, 'purchase') AS kind
     FROM ledger_event e JOIN business_doc d ON d.id=e.doc_id
     LEFT JOIN v2_doc_meta m ON m.event_id=e.id
     LEFT JOIN v2_draft v ON v.id=m.draft_id
     WHERE e.project_id=? AND d.business_no=? AND e.state='posted'
       AND (e.kind IN ('expense','cost_only','income') OR e.id=?) ORDER BY e.id DESC LIMIT 1`
  ).get(x.projectId, x.businessNo, cash?.eventId ?? null);
  if (!target) fail('NOT_FOUND', x.projectId);
  const canReverse = ['owner', 'finance'].includes(role);
  return {
    projectId: x.projectId, businessNo: x.businessNo, businessDate: target.businessDate,
    docId: target.docId, kind: cash?.kind || target.kind, supplier: cash?.supplier ?? items[0]?.supplier,
    items, ...(cash && 'amountCent' in cash ? { amountCent: cash.amountCent, contractTotalCent: cash.contractTotalCent, contractGapCent: cash.contractGapCent, itemSummary: cash.itemSummary } : {}),
    ...(doc && 'paidCent' in doc ? { paidCent: doc.paidCent } : {}),
    ...(role !== 'manager' ? { note: target.description ?? null } : {}),
    ...(canReverse ? { targetEventId: target.eventId, ...(doc?.draftId && db.prepare("SELECT 1 FROM v2_draft WHERE id=? AND project_id=? AND status='approved'").get(doc.draftId, x.projectId) ? { draftId: doc.draftId } : {}) } : {}),
  };
}

export function recentDuplicate(db, user, draftId) {
  const draft = db.prepare('SELECT id, project_id, owner_id, candidate_json FROM v2_draft WHERE id=?').get(parse(id, draftId));
  if (!draft) fail('NOT_FOUND');
  const { role } = requireRole(db, user, draft.project_id, 'submit', 'Draft', { ownerId: draft.owner_id });
  const candidate = JSON.parse(draft.candidate_json);
  return { duplicate: findRecentDuplicate(db, user, role, draft.project_id, draft.id, candidate) };
}

function findRecentDuplicate(db, user, role, projectId, draftId, candidate) {
  if (!candidate.item || candidate.costCent == null) return false;
  const scoped = ['owner', 'finance'].includes(role);
  const match = db.prepare(
    `SELECT 1 FROM v2_draft v
     WHERE v.project_id=? AND v.id<>? AND v.status IN ('pending','approved')
       AND (? OR v.owner_id=?)
       AND json_extract(v.candidate_json,'$.businessDate') BETWEEN date('now','+8 hours','-6 days') AND date('now','+8 hours')
       AND trim(json_extract(v.candidate_json,'$.item'))=? AND json_extract(v.candidate_json,'$.costCent')=?
       AND (v.status='pending' OR NOT EXISTS (
         SELECT 1 FROM ledger_event e WHERE e.reverses=json_extract(v.receipt_json,'$.receipts[0].eventId') AND e.state='posted'
       ))
     LIMIT 1`
  ).get(projectId, draftId, Number(scoped), user.id, candidate.item.trim(), candidate.costCent);
  return Boolean(match);
}

export function factQuery(db, user, input) {
  const x = parse(query, input);
  const { role, ability } = scope(db, user, x.projectId, 'Fact');
  guardInput(role, ability, 'query', x);
  if (x.categoryName && !['items', 'cost'].includes(x.metric)) fail('BAD_INPUT');
  const categoryId = x.categoryName ? db.prepare('SELECT id FROM category WHERE project_id=? AND name=?')
    .get(x.projectId, x.categoryName)?.id : null;

  const clauses = [
    'e.project_id = ?',
    "e.state = 'posted'",
    "e.kind IN ('expense', 'cost_only')",
    "NOT EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses = e.id AND r.state = 'posted')",
  ];
  const sqlParams = [user.id, x.projectId];

  if (role === 'site') {
    clauses.push('(COALESCE(vd.owner_id, d.recorder) = ? OR EXISTS(SELECT 1 FROM doc_assignee da WHERE da.doc_id = e.doc_id AND da.user_id = ?))');
    sqlParams.push(user.id, user.id);
  } else if (role === 'employee') {
    clauses.push('COALESCE(vd.owner_id, d.recorder) = ?');
    sqlParams.push(user.id);
  }

  if (x.dateFrom) { clauses.push('e.business_date >= ?'); sqlParams.push(x.dateFrom); }
  if (x.dateTo) { clauses.push('e.business_date <= ?'); sqlParams.push(x.dateTo); }

  if (x.keyword) {
    clauses.push("(instr(il.item_name, ?) > 0 OR instr(d.business_no, ?) > 0 OR instr(COALESCE(d.counterparty,''), ?) > 0)");
    sqlParams.push(x.keyword, x.keyword, x.keyword);
  }
  if (x.spec) { clauses.push("instr(COALESCE(il.spec,''), ?) > 0"); sqlParams.push(x.spec); }
  if (x.categoryName) { clauses.push('cv.category_id = ?'); sqlParams.push(categoryId ?? -1); }
  if (x.supplier) { clauses.push("instr(COALESCE(d.counterparty,''), ?) > 0"); sqlParams.push(x.supplier); }
  if (['purchase', 'reimbursement'].includes(x.kind)) {
    clauses.push("COALESCE(vd.kind, 'purchase') = ?");
    sqlParams.push(x.kind);
  }
  if (paymentKinds.includes(x.kind)) clauses.push('0');

  const lineRows = db.prepare(
    `SELECT il.id AS item_line_id, il.event_id, il.item_name, il.spec, il.unit,
       il.qty_hundredth, il.buy_unit_cent, il.buy_unit_milli, il.settle_unit_milli,
       il.work_part, il.shift_note, il.is_zero_memo, il.line_cost_cent, il.line_settle_cent, il.recipient,
       cat.name AS category_name, cv.amount_cent AS category_cost_cent,
       cv.item_line_id IS NULL AND EXISTS (
         SELECT 1 FROM v_v2_cost_by_category hc WHERE hc.event_id=e.id AND hc.item_line_id IS NULL
       ) AS history_split,
       e.project_id, e.business_date, e.kind AS event_kind, e.doc_id, e.request_key,
       d.business_no, d.counterparty, d.recorder,
       dm.draft_id, dm.paid_state, dm.declared_paid_cent, dm.settlement_reference_cent,
       COALESCE(vd.owner_id, d.recorder) AS doc_owner_id,
       EXISTS(SELECT 1 FROM doc_assignee da WHERE da.doc_id = e.doc_id AND da.user_id = ?) AS is_assignee,
       (SELECT a.total_cent FROM allocation a WHERE a.event_id = e.id AND a.basis = 'cost' LIMIT 1) AS event_cost_cent
     FROM item_line il
     JOIN ledger_event e ON e.id = il.event_id
     JOIN business_doc d ON d.id = e.doc_id
     LEFT JOIN v_v2_cost_by_category cv ON cv.event_id=e.id AND cv.item_line_id=il.id
     LEFT JOIN category cat ON cat.id=cv.category_id
     LEFT JOIN v2_doc_meta dm ON dm.event_id = e.id
     LEFT JOIN v2_draft vd ON vd.id = dm.draft_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY e.business_date DESC, e.id DESC, il.id`
  ).all(...sqlParams);

  const docPaymentCache = new Map();
  const resolveDocPayment = (row) => {
    if (docPaymentCache.has(row.event_id)) return docPaymentCache.get(row.event_id);
    const did = row.draft_id == null ? null : Number(row.draft_id);
    const paidKey = did != null ? `v2/${did}/paid` : null;
    const oldKey = did != null ? `v2/${did}/old` : null;

    const directCent = db.prepare(
      `SELECT COALESCE(SUM(pl.linked_cent), 0) AS s
       FROM payment_link pl
       JOIN cash_line cl ON cl.id = pl.cash_line_id
       JOIN ledger_event pe ON pe.id = cl.event_id
       WHERE pl.target_event_id = ?
         AND pl.revoked_at IS NULL
         AND pe.state = 'posted'
         AND NOT EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses = pe.id AND r.state = 'posted')
         AND pe.is_prepay = 0
         AND (? IS NULL OR pe.request_key <> ?)
         AND pe.request_key NOT LIKE 'v2/%/old'
         AND NOT EXISTS(
           SELECT 1 FROM payment_link prev
           WHERE prev.cash_line_id = cl.id AND prev.revoked_at IS NOT NULL AND prev.id < pl.id
         )`
    ).get(row.event_id, paidKey, paidKey).s;

    let docPaidCent = null;
    if (did != null) {
      const ownPaidRows = db.prepare(
        `SELECT
           CASE
             WHEN EXISTS(SELECT 1 FROM payment_link pl WHERE pl.cash_line_id = c.id)
             THEN COALESCE((SELECT SUM(pl.linked_cent) FROM payment_link pl WHERE pl.cash_line_id = c.id AND pl.target_event_id = ? AND pl.revoked_at IS NULL), 0)
             ELSE -c.amount_cent
           END AS amt
         FROM cash_line c
         JOIN ledger_event pe ON pe.id = c.event_id
         WHERE pe.request_key = ? AND pe.state = 'posted'
           AND NOT EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses = pe.id AND r.state = 'posted')`
      ).all(row.event_id, paidKey);
      const ownPaidActive = ownPaidRows.reduce((s, r) => s + r.amt, 0);
      const hadOwnPaidEvent = Boolean(
        db.prepare("SELECT 1 FROM ledger_event WHERE request_key = ? AND state = 'posted'").get(paidKey)
      );
      if (ownPaidActive + directCent > 0) {
        docPaidCent = ownPaidActive + directCent;
      } else if (hadOwnPaidEvent) {
        docPaidCent = 0;
      } else if (row.paid_state === 'known') {
        docPaidCent = 0;
      } else {
        docPaidCent = null;
      }
    } else if (row.event_kind === 'expense') {
      const ownCash = db.prepare(
        `SELECT -c.amount_cent AS amt
         FROM cash_line c
         JOIN ledger_event pe ON pe.id = c.event_id
         WHERE pe.id = ? AND pe.state = 'posted'
           AND NOT EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses = pe.id AND r.state = 'posted')`
      ).get(row.event_id);
      docPaidCent = (ownCash ? ownCash.amt : 0) + directCent;
    } else if (directCent > 0) {
      docPaidCent = directCent;
    }

    let oldDebtCent = null;
    if (oldKey) {
      const oldLinks = db.prepare(
        `SELECT pl.linked_cent, pl.revoked_at
         FROM ledger_event pe
         JOIN cash_line cl ON cl.event_id = pe.id
         JOIN payment_link pl ON pl.cash_line_id = cl.id
         WHERE pe.request_key = ? AND pe.state = 'posted'
           AND NOT EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses = pe.id AND r.state = 'posted')
         ORDER BY pl.id ASC LIMIT 1`
      ).all(oldKey);
      if (oldLinks.length > 0) {
        oldDebtCent = oldLinks.filter((l) => l.revoked_at == null).reduce((s, l) => s + l.linked_cent, 0);
      } else if (db.prepare("SELECT 1 FROM ledger_event WHERE request_key = ? AND state = 'posted'").get(oldKey)) {
        oldDebtCent = 0;
      }
    }

    const prepayRows = db.prepare(
      `SELECT pl.id, pl.linked_cent, pl.revoked_at
       FROM payment_link pl
       JOIN cash_line cl ON cl.id = pl.cash_line_id
       JOIN ledger_event pe ON pe.id = cl.event_id
       WHERE pl.target_event_id = ?
         AND pe.state = 'posted'
         AND NOT EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses = pe.id AND r.state = 'posted')
         AND (? IS NULL OR pe.request_key <> ?)
         AND (
           pe.is_prepay = 1
           OR EXISTS(
             SELECT 1 FROM payment_link prev
             WHERE prev.cash_line_id = cl.id AND prev.revoked_at IS NOT NULL AND prev.id < pl.id
           )
         )
       ORDER BY pl.id ASC`
    ).all(row.event_id, paidKey, paidKey);
    const activePrepays = prepayRows.filter((p) => p.revoked_at == null);
    let prepayCent = null;
    let prepayLinkId = null;
    let prepayLinkIds = [];
    if (activePrepays.length > 0) {
      prepayCent = activePrepays.reduce((s, p) => s + p.linked_cent, 0);
      prepayLinkId = activePrepays[0].id;
      prepayLinkIds = activePrepays.map((p) => p.id);
    } else if (prepayRows.length > 0) {
      prepayCent = 0;
    }

    const info = {
      draftId: did ?? row.event_id,
      eventId: row.event_id,
      businessNo: row.business_no,
      docId: row.doc_id,
      ownerId: row.doc_owner_id,
      isAssignee: Boolean(row.is_assignee),
      paidCent: docPaidCent,
      oldDebtCent,
      prepayCent,
      settlementReferenceCent: row.settlement_reference_cent ?? null,
      prepayLinkId,
      prepayLinkIds,
    };
    docPaymentCache.set(row.event_id, info);
    return info;
  };

  const lineIndexByEvent = new Map();
  const rawFacts = [];
  for (const row of lineRows) {
    const idx = lineIndexByEvent.get(row.event_id) ?? 0;
    lineIndexByEvent.set(row.event_id, idx + 1);
    const docInfo = resolveDocPayment(row);
    if (x.businessNo && !row.business_no.includes(x.businessNo)) continue;
    if (x.item && !row.item_name.includes(x.item) && !row.business_no.includes(x.item)) continue;
    rawFacts.push({
      id: docInfo.draftId,
      lineIndex: idx,
      projectId: row.project_id,
      ownerId: docInfo.ownerId,
      isAssignee: docInfo.isAssignee,
      businessDate: row.business_date,
      item: row.item_name,
      spec: row.spec ?? null,
      quantity: qtyFromHundredth(row.qty_hundredth),
      unit: row.unit ?? '个',
      status: 'approved',
      businessNo: row.business_no,
      categoryName: row.category_name ?? null,
      historySplit: Boolean(row.history_split),
      workPart: row.work_part ?? null,
      shiftNote: row.shift_note ?? null,
      costCent: row.category_cost_cent ?? row.line_cost_cent ?? row.event_cost_cent,
      paidCent: null,
      paymentAllocation: docInfo.paidCent !== null && docInfo.paidCent > 0 ? 'unallocated' : null,
      buyUnitCent: row.buy_unit_cent ?? null,
      buyUnitMilli: row.buy_unit_milli ?? null,
      settleUnitMilli: row.settle_unit_milli ?? null,
      isZeroMemo: Boolean(row.is_zero_memo),
      settlementReferenceCent: row.line_settle_cent ?? null,
      supplier: row.counterparty ?? null,
      recipient: row.recipient ?? null,
    });
  }

  // L4 唯一字段投影点 M14
  const selected = project(ability, role, 'Fact', rawFacts);

  const seenDraftIds = new Set(selected.map((r) => r.id));
  const rawDocs = [...docPaymentCache.values()]
    .filter((d) => seenDraftIds.has(d.draftId))
    .map((d) => ({
      draftId: d.draftId,
      businessNo: d.businessNo,
      docId: d.docId,
      ownerId: d.ownerId,
      isAssignee: d.isAssignee,
      paidCent: d.paidCent,
      oldDebtCent: d.oldDebtCent,
      prepayCent: d.prepayCent,
      settlementReferenceCent: d.settlementReferenceCent,
      ...(d.prepayLinkId ? { prepayLinkId: d.prepayLinkId, prepayLinkIds: d.prepayLinkIds } : {}),
    }));
  const documents = project(ability, role, 'DocSummary', rawDocs);

  if (x.metric === 'items') {
    if (x.sortByAmount) selected.sort((a, b) => (b.costCent ?? -1) - (a.costCent ?? -1) || b.businessDate.localeCompare(a.businessDate));
    return { projectId: x.projectId, items: selected, documents, ...(x.browse ? { cashRecords: x.categoryName || x.spec ? [] : cashBrowseRows(db, x, role) } : {}) };
  }

  let totalCent = null;
  let cashBreakdown;
  if ((x.item || x.businessNo) && x.metric !== 'cost') {
    totalCent = null;
  } else if (x.metric === 'cost') {
    if (!x.item && !x.spec && !x.businessNo && !x.keyword && !x.supplier && !x.kind) {
      const cClauses = ['project_id=?'];
      const cArgs = [x.projectId];
      if (x.categoryName) { cClauses.push('category_id=?'); cArgs.push(categoryId ?? -1); }
      if (x.dateFrom) { cClauses.push('business_date >= ?'); cArgs.push(x.dateFrom); }
      if (x.dateTo) { cClauses.push('business_date <= ?'); cArgs.push(x.dateTo); }
      totalCent = db.prepare(`SELECT COALESCE(SUM(amount_cent),0) n FROM v_v2_cost_by_category WHERE ${cClauses.join(' AND ')}`).get(...cArgs).n;
    } else {
      totalCent = selected.reduce((s, r) => s + r.costCent, 0);
    }
  } else if (x.metric === 'cash') {
    const cClauses = ['c.project_id=?'];
    const cArgs = [x.projectId];
    if (x.dateFrom) { cClauses.push('e.business_date >= ?'); cArgs.push(x.dateFrom); }
    if (x.dateTo) { cClauses.push('e.business_date <= ?'); cArgs.push(x.dateTo); }
    totalCent = db.prepare(
      `SELECT COALESCE(SUM(
         CASE
           WHEN c.amount_cent < 0 AND e.kind <> 'reverse' THEN -c.amount_cent
           WHEN e.kind = 'reverse' AND c.amount_cent > 0 AND EXISTS(SELECT 1 FROM cash_line orig WHERE orig.event_id = e.reverses AND orig.amount_cent < 0) THEN -c.amount_cent
           ELSE 0
         END
       ), 0) AS n
       FROM posted_cash c JOIN ledger_event e ON e.id = c.event_id
       WHERE ${cClauses.join(' AND ')}`
    ).get(...cArgs).n;
  } else if (x.metric === 'cashNet') {
    const cClauses = ['c.project_id=?'];
    const cArgs = [x.projectId];
    if (x.dateFrom) { cClauses.push('e.business_date >= ?'); cArgs.push(x.dateFrom); }
    if (x.dateTo) { cClauses.push('e.business_date <= ?'); cArgs.push(x.dateTo); }
    const cash = db.prepare(
      `SELECT COALESCE(SUM(c.amount_cent), 0) AS n,
        COALESCE(SUM(CASE
          WHEN c.amount_cent < 0 AND e.kind <> 'reverse' THEN -c.amount_cent
          WHEN e.kind = 'reverse' AND c.amount_cent > 0
            AND EXISTS(SELECT 1 FROM cash_line orig WHERE orig.event_id = e.reverses AND orig.amount_cent < 0)
          THEN -c.amount_cent ELSE 0 END), 0) AS outflowCent
       FROM posted_cash c JOIN ledger_event e ON e.id = c.event_id
       WHERE ${cClauses.join(' AND ')}`
    ).get(...cArgs);
    totalCent = cash.n;
    cashBreakdown = { outflowCent: cash.outflowCent, inflowCent: totalCent + cash.outflowCent };
  } else if (x.metric === 'ownPaid') {
    const knownPaidDocs = rawDocs.filter((d) => d.paidCent !== null);
    totalCent = knownPaidDocs.length === 0 ? null : knownPaidDocs.reduce((s, d) => s + d.paidCent, 0);
  }

  return {
    projectId: x.projectId,
    metric: x.metric,
    totalCent,
    ...cashBreakdown,
    items: selected,
    documents,
    ...((x.item || x.businessNo) && x.metric !== 'cost' ? { unallocated: true } : {}),
  };
}
