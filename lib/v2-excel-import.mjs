import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit } from './audit.mjs';
import { tx } from './db.mjs';
import { LedgerWriter } from './ledger-writer.mjs';
import { lineCostMilli, money, money4, units, units4 } from './money.mjs';
import { once, parse } from './v2.mjs';
import { roleOf } from './v2-policy.mjs';
import { withJournal } from './v2-store.mjs';
import { parseImportWorkbook } from './v2-xlsx.mjs';

const id = z.number().int().positive();
const dateSchema = z.iso.date();
const cents = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable();
const requestKey = z.string().min(8).max(128);
const lookup = z.strictObject({ projectId: id, batchId: id });
const finalize = lookup.extend({ requestKey });
const maxText = (length) => z.string().trim().max(length).nullable();
const editInput = lookup.extend({
  rowNo: z.number().int().min(2),
  userConfirmed: z.boolean().optional(),
  patch: z.strictObject({
    businessDate: maxText(32), categoryName: maxText(100), item: maxText(100), spec: maxText(100),
    unit: maxText(12), quantity: maxText(32), buyUnitMilli: cents, costCent: cents,
    settlementReferenceCent: cents, isZeroCostMemo: z.boolean(),
    supplier: maxText(100), recipient: maxText(100), workPart: maxText(100), shiftNote: maxText(200),
  }).partial(),
});

function fail(code, projectId) {
  throw Object.assign(new Error(code), { code, projectId });
}

export function requireImportRole(db, user, projectId) {
  if (!['owner', 'finance'].includes(roleOf(db, user, projectId))) fail('DENIED', projectId);
}

function summary(b) {
  return { projectId: b.project_id, batchId: b.id, fileName: b.file_name, fileSha256: b.file_sha256,
    status: b.status, expiresAt: b.expires_at, totalRows: b.total_rows, errorCount: b.error_count, warningCount: b.warning_count };
}

function inspect(db, { projectId, batchId }) {
  const b = db.prepare('SELECT * FROM v2_import_batch WHERE id=? AND project_id=?').get(batchId, projectId);
  if (!b) fail('NOT_FOUND', projectId);
  return b;
}

function expire(db, { projectId, batchId }, at) {
  db.prepare(`UPDATE v2_import_batch SET status='expired'
    WHERE id=? AND project_id=? AND status='preview' AND expires_at<=?`).run(batchId, projectId, at);
}

const rowDto = (r) => ({
  rowNo: r.row_no, raw: JSON.parse(r.raw_json), input: JSON.parse(r.input_json), normalized: JSON.parse(r.normalized_json),
  checkStatus: r.check_status, issues: JSON.parse(r.issues_json), userConfirmed: Boolean(r.user_confirmed),
  postedEventId: r.posted_event_id,
});
function rowsFor(db, batchId) {
  return db.prepare('SELECT * FROM v2_import_row WHERE batch_id=? ORDER BY row_no').all(batchId).map(rowDto);
}

export function getImportBatch(db, user, input) {
  const x = parse(lookup, input);
  requireImportRole(db, user, x.projectId);
  expire(db, x, new Date().toISOString());
  return { ...summary(inspect(db, x)), rows: rowsFor(db, x.batchId) };
}

const empty = (value) => value == null || value === '';
const identity = (row) => JSON.stringify([row.businessDate, row.item, row.costCent]);

function validateRows(db, projectId, rows, at) {
  const today = new Date(at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const categoryNames = new Set(db.prepare('SELECT name FROM category WHERE project_id=? AND is_cost_category=1')
    .all(projectId).map(({ name }) => name));
  const relevant = new Set(db.prepare(`SELECT e.business_date AS businessDate,i.item_name AS item,i.line_cost_cent AS costCent
    FROM item_line i JOIN ledger_event e ON e.id=i.event_id WHERE e.project_id=? AND e.state='posted'
    AND NOT EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses=e.id AND r.state='posted')`).all(projectId).map(identity));
  const normalized = rows.map((row) => {
    const raw = row.input;
    const issues = [];
    const issue = (code, field, message, severity = 'error') => issues.push({ code, field, message, severity });
    const text = (field, limit, required = false) => {
      const value = raw[field];
      if (empty(value) && !required) return null;
      if (typeof value !== 'string' || !value.trim() || value.trim().length > limit) {
        issue('IMP-01', field, '文字为空、超长或单元格类型有误');
        return null;
      }
      return value.trim();
    };
    const decimal = (field, precision, required = false) => {
      const value = raw[field];
      if (empty(value) && !required) return null;
      const rawText = typeof value === 'number' ? String(value) : value;
      if (typeof rawText !== 'string' || !/^\d+(?:\.\d+)?$/u.test(rawText)) {
        issue('IMP-01', field, '请填写十进制数字');
        return null;
      }
      if ((rawText.split('.')[1]?.length ?? 0) > precision) {
        issue('IMP-03', field, `最多 ${precision} 位小数`);
        return null;
      }
      try {
        return (precision === 4 ? units4 : units)(rawText);
      } catch {
        issue('IMP-03', field, '数字超出安全范围');
        return null;
      }
    };
    let businessDate = typeof raw.businessDate === 'string' ? raw.businessDate.trim().replace(/[/.]/g, '-') : '';
    businessDate = businessDate.replace(/^(\d{4})-(\d{1,2})-(\d{1,2})$/u, (_, y, m, d) => `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`);
    if (!dateSchema.safeParse(businessDate).success || businessDate > today) {
      issue('IMP-02', 'businessDate', '日期无效或晚于今天');
      businessDate = null;
    } else if (businessDate < '2018-01-01') issue('IMP-02', 'businessDate', '早于 2018 年，请核对原账', 'warning');
    if (raw.extraCells) issue('IMP-01', 'row', '有数据落在表头之外，请修正文件并重传');
    const categoryName = text('categoryName', 100, true);
    if (categoryName && !categoryNames.has(categoryName)) issue('IMP-07', 'categoryName', '请选用本项目的成本大类', 'warning');
    const item = text('item', 100, true);
    const qtyHundredth = decimal('quantity', 2, true);
    if (qtyHundredth === 0) issue('IMP-01', 'quantity', '数量须大于零');
    const buyUnitMilli = decimal('buyUnit', 4);
    const costCent = decimal('cost', 2, true);
    const settlementReferenceCent = decimal('settlementReference', 2);
    if (qtyHundredth > 0 && buyUnitMilli != null && costCent != null) {
      try {
        if (lineCostMilli(qtyHundredth, buyUnitMilli) !== costCent) issue('IMP-04', 'costCent', '成本与数量乘进货单价不符');
      } catch {
        issue('IMP-04', 'costCent', '计价超出安全范围');
      }
    }
    const isZeroCostMemo = raw.isZeroCostMemo === true && (costCent === 0 || settlementReferenceCent === 0);
    if ((costCent === 0 || settlementReferenceCent === 0) && !isZeroCostMemo) issue('IMP-05', 'isZeroCostMemo', '请勾选零成本结算或备忘确认', 'warning');
    return { ...row, issues, normalized: { businessDate, categoryName, item, spec: text('spec', 100),
      unit: text('unit', 12, true), qtyHundredth, buyUnitMilli, costCent, settlementReferenceCent, isZeroCostMemo,
      supplier: text('supplier', 100), recipient: text('recipient', 100), workPart: text('workPart', 100), shiftNote: text('shiftNote', 200) } };
  });
  const counts = new Map();
  for (const { normalized: row } of normalized) {
    if (row.businessDate && row.item && row.costCent != null) {
      const k = identity(row);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  }
  for (const row of normalized) {
    const k = identity(row.normalized);
    if (relevant.has(k) || counts.get(k) > 1) {
      row.issues.push({ code: 'IMP-06', field: 'item', severity: 'warning', message: '本批或已过账账本有同日同品同金额的记录' });
    }
    row.checkStatus = row.issues.some((i) => i.severity === 'error') ? 'error' : row.issues.length ? 'warning' : 'ok';
  }
  return normalized;
}

function countsFor(rows) {
  return { errorCount: rows.filter((r) => r.checkStatus === 'error').length,
    warningCount: rows.filter((r) => r.checkStatus === 'warning').length };
}

function logImport(db, user, batch, action, extra = {}) {
  audit(db, { actorId: user.id, projectId: batch.project_id, action,
    objectType: 'v2_import_batch', objectKey: String(batch.id),
    after: { fileName: batch.file_name, fileSha256: batch.file_sha256, totalRows: batch.total_rows, ...extra } });
}

export function recordImportPreview(db, user, payload) {
  const { projectId, fileName, fileSha256, rows, at } = payload;
  requireImportRole(db, user, projectId);
  return withJournal(db, user, 'recordImportPreview', fileSha256, payload, () => tx(db, () => {
    const prior = db.prepare(`SELECT * FROM v2_import_batch WHERE project_id=? AND file_sha256=? AND status='committed'`).get(projectId, fileSha256);
    if (prior) fail('DUPLICATE_IMPORT_FILE', projectId);
    db.prepare(`UPDATE v2_import_batch SET status='expired'
      WHERE project_id=? AND file_sha256=? AND status='preview' AND expires_at<=?`).run(projectId, fileSha256, at);
    const active = db.prepare(`SELECT * FROM v2_import_batch WHERE project_id=? AND file_sha256=? AND status='preview'`).get(projectId, fileSha256);
    if (active) return { ...summary(active), rows: rowsFor(db, active.id) };
    const checked = validateRows(db, projectId, rows.map(({ rowNo, raw }) => ({ rowNo, raw, input: raw })), at);
    const { errorCount, warningCount } = countsFor(checked);
    const expiresAt = new Date(Date.parse(at) + 24 * 3600000).toISOString();
    const batchId = Number(db.prepare(`INSERT INTO v2_import_batch
      (project_id,file_name,file_sha256,uploaded_by,total_rows,error_count,warning_count,expires_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(projectId, fileName, fileSha256, user.id, rows.length, errorCount, warningCount, expiresAt).lastInsertRowid);
    const insert = db.prepare(`INSERT INTO v2_import_row
      (batch_id,row_no,raw_json,input_json,normalized_json,check_status,issues_json) VALUES(?,?,?,?,?,?,?)`);
    for (const r of checked) {
      insert.run(batchId, r.rowNo, JSON.stringify(r.raw), JSON.stringify(r.input), JSON.stringify(r.normalized), r.checkStatus, JSON.stringify(r.issues));
    }
    const b = inspect(db, { projectId, batchId });
    logImport(db, user, b, 'v2_import_preview', { errorCount, warningCount });
    return { ...summary(b), rows: rowsFor(db, batchId) };
  }));
}

export async function previewImport(db, user, { projectId, fileName, buffer }) {
  projectId = parse(id, projectId);
  requireImportRole(db, user, projectId);
  if (!/^[^/\\\x00-\x1f]{1,195}\.xlsx$/iu.test(fileName)) fail('IMPORT_INVALID_FILE', projectId);
  const rows = await parseImportWorkbook(buffer);
  return recordImportPreview(db, user, { projectId, fileName, rows,
    fileSha256: createHash('sha256').update(buffer).digest('hex'), at: new Date().toISOString() });
}

function requirePreview(db, x, at) {
  const b = inspect(db, x);
  if (b.status === 'expired' || (b.status === 'preview' && b.expires_at <= at)) fail('IMPORT_BATCH_EXPIRED', x.projectId);
  if (b.status !== 'preview') fail('IMPORT_BATCH_LOCKED', x.projectId);
  return b;
}

function patchedInput(input, patch) {
  const updated = { ...input };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'buyUnitMilli') updated.buyUnit = value == null ? null : money4(value);
    else if (key === 'costCent') updated.cost = value == null ? null : money(value);
    else if (key === 'settlementReferenceCent') updated.settlementReference = value == null ? null : money(value);
    else updated[key] = value;
  }
  return updated;
}

export function editImportRow(db, user, input, at = new Date().toISOString()) {
  const x = parse(editInput, input);
  requireImportRole(db, user, x.projectId);
  expire(db, x, at);
  return withJournal(db, user, 'editImportRow', randomUUID(), { x, at }, () => tx(db, () => {
    const b = requirePreview(db, x, at);
    const previous = rowsFor(db, x.batchId);
    const selected = previous.find((r) => r.rowNo === x.rowNo);
    if (!selected) fail('NOT_FOUND', x.projectId);
    selected.input = patchedInput(selected.input, x.patch);
    const checked = validateRows(db, x.projectId, previous, at);
    const update = db.prepare(`UPDATE v2_import_row SET input_json=?, normalized_json=?, check_status=?, issues_json=?, user_confirmed=?
      WHERE batch_id=? AND row_no=?`);
    for (const [index, r] of checked.entries()) {
      const old = previous[index];
      const sameIssues = JSON.stringify(old.issues) === JSON.stringify(r.issues);
      const confirmed = r.rowNo === x.rowNo ? x.userConfirmed === true : sameIssues && old.userConfirmed;
      update.run(JSON.stringify(r.input), JSON.stringify(r.normalized), r.checkStatus, JSON.stringify(r.issues),
        Number(confirmed && r.checkStatus !== 'error'), x.batchId, r.rowNo);
    }
    const { errorCount, warningCount } = countsFor(checked);
    db.prepare('UPDATE v2_import_batch SET error_count=?,warning_count=? WHERE id=?').run(errorCount, warningCount, x.batchId);
    logImport(db, user, b, 'v2_import_edit', { rowNo: x.rowNo, fields: Object.keys(x.patch), userConfirmed: x.userConfirmed === true });
    return { batchId: x.batchId, ...rowDto(db.prepare('SELECT * FROM v2_import_row WHERE batch_id=? AND row_no=?')
      .get(x.batchId, x.rowNo)), batchSummary: summary(inspect(db, x)) };
  }));
}

function finishImport(db, user, input, at, commit) {
  const x = parse(finalize, input);
  requireImportRole(db, user, x.projectId);
  expire(db, x, at);
  const action = commit ? 'commitImport' : 'rollbackImport';
  return withJournal(db, user, action, x.requestKey, { x, at }, () => once(db, user, action, x.requestKey, x, () => {
    const b = requirePreview(db, x, at);
    if (!commit) {
      db.prepare("UPDATE v2_import_batch SET status='rolled_back' WHERE id=?").run(x.batchId);
      logImport(db, user, b, 'v2_import_rollback');
      return { ...summary(inspect(db, x)), receipts: [] };
    }
    const stored = rowsFor(db, x.batchId);
    const checked = validateRows(db, x.projectId, stored, at);
    if (checked.some((r, index) => r.checkStatus === 'error' || r.issues.some((i) => ['IMP-05', 'IMP-07'].includes(i.code)) ||
      (r.checkStatus === 'warning' && (!stored[index].userConfirmed || JSON.stringify(stored[index].issues) !== JSON.stringify(r.issues))))) {
      fail('IMPORT_VALIDATION_FAILED', x.projectId);
    }
    if (db.prepare(`SELECT 1 FROM v2_import_batch WHERE project_id=? AND file_sha256=? AND status='committed'`)
      .get(x.projectId, b.file_sha256)) fail('DUPLICATE_IMPORT_FILE', x.projectId);
    const receipts = LedgerWriter.post(db, user, { type: 'PostExcelBatch', batchId: x.batchId, projectId: x.projectId, rows: checked });
    const link = db.prepare('UPDATE v2_import_row SET posted_event_id=? WHERE batch_id=? AND row_no=?');
    for (const { rowNo, eventId } of receipts) link.run(eventId, x.batchId, rowNo);
    const { errorCount, warningCount } = countsFor(checked);
    db.prepare(`UPDATE v2_import_batch SET status='committed',committed_at=?,committed_by=?,error_count=?,warning_count=?
      WHERE id=?`).run(at, user.id, errorCount, warningCount, x.batchId);
    logImport(db, user, b, 'v2_import_commit', { postedRows: receipts.length });
    return { ...summary(inspect(db, x)), receipts };
  }));
}

export const commitImport = (db, user, input, at = new Date().toISOString()) => finishImport(db, user, input, at, true);
export const rollbackImport = (db, user, input, at = new Date().toISOString()) => finishImport(db, user, input, at, false);
