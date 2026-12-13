import { subject } from '@casl/ability';
import { permittedFieldsOf } from '@casl/ability/extra';
import { z } from 'zod';

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const cent = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const id = z.number().int().positive();
const date = z.iso.date();

const FactFullDto = z.strictObject({
  id,
  lineIndex: z.number().int().nonnegative().optional(),
  projectId: id,
  businessDate: date,
  item: z.string(),
  spec: z.string().nullable().optional(),
  quantity: z.string(),
  unit: z.string(),
  status: z.literal('approved'),
  businessNo: z.string(),
  categoryName: z.string().nullable().optional(),
  historySplit: z.boolean().optional(),
  workPart: z.string().nullable().optional(),
  shiftNote: z.string().nullable().optional(),
  costCent: cent,
  paidCent: cent.nullable(),
  paymentAllocation: z.literal('unallocated').nullable(),
  buyUnitCent: cent.nullable(),
  buyUnitMilli: cent.nullable().optional(),
  settleUnitMilli: cent.nullable().optional(),
  isZeroMemo: z.boolean().optional(),
  settlementReferenceCent: cent.nullable(),
  supplier: z.string().nullable(),
  recipient: z.string().nullable(),
});

// 管理角色严格 DTO：schema 中根本不存在任何金额键（K06/R44/Q-D28）
const FactManagerDto = z.strictObject({
  id,
  lineIndex: z.number().int().nonnegative().optional(),
  projectId: id,
  businessDate: date,
  item: z.string(),
  spec: z.string().nullable().optional(),
  quantity: z.string(),
  unit: z.string(),
  status: z.literal('approved'),
  businessNo: z.string(),
  categoryName: z.string().nullable().optional(),
  historySplit: z.boolean().optional(),
  workPart: z.string().nullable().optional(),
  shiftNote: z.string().nullable().optional(),
  supplier: z.string().nullable(),
  recipient: z.string().nullable(),
});

const DocSummaryFullDto = z.strictObject({
  draftId: id,
  businessNo: z.string(),
  docId: id.nullable(),
  paidCent: cent.nullable(),
  oldDebtCent: cent.nullable(),
  prepayCent: cent.nullable(),
  settlementReferenceCent: cent.nullable().optional(),
  prepayLinkId: id.optional(),
  prepayLinkIds: z.array(id).optional(),
});

const DocSummaryManagerDto = z.strictObject({
  draftId: id,
  businessNo: z.string(),
  docId: id.nullable(),
});

const OldDocDto = z.strictObject({
  eventId: id,
  businessNo: z.string(),
  businessDate: date,
  counterparty: z.string().nullable(),
  payee: z.string().nullable(),
  payableCent: cent,
});

const PrepaySourceDto = z.strictObject({
  cashLineId: id,
  eventId: id,
  businessNo: z.string(),
  businessDate: date,
  counterparty: z.string().nullable(),
  payee: z.string().nullable(),
  unappliedCent: cent,
});

const AuditDto = z.strictObject({
  id,
  requestId: z.string(),
  seq: z.number().int(),
  actorId: id.nullable(),
  projectId: id.nullable(),
  action: z.string(),
  objectType: z.string(),
  objectKey: z.string().nullable(),
  beforeJson: z.unknown().nullable(),
  afterJson: z.unknown().nullable(),
  reason: z.string().nullable(),
  outcome: z.string(),
  selfApproved: z.boolean(),
  createdAt: z.string(),
});

export const MONEY_KEYS = new Set([
  'costCent', 'buyUnitCent', 'buyUnitMilli', 'settleUnitMilli', 'isZeroMemo', 'paidCent', 'settlementReferenceCent',
  'payableCent', 'oldDebtCent', 'prepayCent', 'totalCent',
  'settlementGapCent', 'contractTotalCent', 'contractGapCent', 'principalCent', 'outstandingCent', 'receivableCent', 'agentPayableCent',
  'amountCent', 'linkedCent', 'billedCent', 'feeCent', 'cent',
  'cashOutflowCent', 'cashDeltaCent', 'inflowCent', 'outflowCent', 'unappliedCent', 'prepayUnappliedCent', 'lineCostCent', 'lineSettleCent',
]);

export function stripMoneyKeys(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripMoneyKeys);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (MONEY_KEYS.has(k)) continue;
    out[k] = stripMoneyKeys(v);
  }
  return out;
}

/**
 * M14 唯一字段投影点（K05/K06/R30/R31/R44）。
 * 所有查账明细、来源单据、旧欠列表、审计记录均由此输出严格角色 DTO。
 * 任何 schema 校验失败一律抛 500 INTERNAL，绝不放行未投影字段。
 */
export function project(ability, role, subjectType, rows) {
  if (subjectType === 'Fact') {
    const schema = role === 'manager' ? FactManagerDto : FactFullDto;
    const out = [];
    for (const row of rows) {
      const subj = subject('Fact', row);
      if (!ability.can('read', subj)) continue;
      const allowed = permittedFieldsOf(ability, 'read', subj, { fieldsFrom: (r) => r.fields || [] });
      const view = Object.fromEntries(
        allowed.filter((k) => row[k] !== undefined && k !== 'ownerId' && k !== 'isAssignee').map((k) => [k, row[k]])
      );
      const parsed = schema.safeParse(view);
      if (!parsed.success) fail('INTERNAL');
      out.push(parsed.data);
    }
    return out;
  }

  if (subjectType === 'DocSummary') {
    const schema = role === 'manager' ? DocSummaryManagerDto : DocSummaryFullDto;
    const out = [];
    for (const row of rows) {
      const subj = subject('DocSummary', row);
      if (!ability.can('read', subj)) continue;
      const allowed = permittedFieldsOf(ability, 'read', subj, { fieldsFrom: (r) => r.fields || [] });
      const view = Object.fromEntries(
        allowed.filter((k) => row[k] !== undefined && k !== 'ownerId' && k !== 'isAssignee').map((k) => [k, row[k]])
      );
      const parsed = schema.safeParse(view);
      if (!parsed.success) fail('INTERNAL');
      out.push(parsed.data);
    }
    return out;
  }

  if (subjectType === 'OpenOldDoc') {
    if (!ability.can('read', 'OpenOldDoc')) fail('DENIED');
    const allowed = permittedFieldsOf(ability, 'read', 'OpenOldDoc', { fieldsFrom: (r) => r.fields || [] });
    return rows.map((row) => {
      const view = Object.fromEntries(allowed.filter((k) => row[k] !== undefined).map((k) => [k, row[k]]));
      const parsed = OldDocDto.safeParse(view);
      if (!parsed.success) fail('INTERNAL');
      return parsed.data;
    });
  }

  if (subjectType === 'PrepaySource') {
    if (!ability.can('read', 'PrepaySource')) fail('DENIED');
    const allowed = permittedFieldsOf(ability, 'read', 'PrepaySource', { fieldsFrom: (r) => r.fields || [] });
    return rows.map((row) => {
      const view = Object.fromEntries(allowed.filter((k) => row[k] !== undefined).map((k) => [k, row[k]]));
      const parsed = PrepaySourceDto.safeParse(view);
      if (!parsed.success) fail('INTERNAL');
      return parsed.data;
    });
  }

  if (subjectType === 'Audit') {
    if (!ability.can('read', 'Audit')) fail('DENIED');
    return rows.map((row) => {
      let before = row.before_json ? JSON.parse(row.before_json) : null;
      let after = row.after_json ? JSON.parse(row.after_json) : null;
      if (role === 'manager') {
        before = stripMoneyKeys(before);
        after = stripMoneyKeys(after);
      }
      const parsed = AuditDto.safeParse({
        id: row.id,
        requestId: row.request_id,
        seq: row.seq,
        actorId: row.actor_id ?? null,
        projectId: row.project_id ?? null,
        action: row.action,
        objectType: row.object_type,
        objectKey: row.object_key ?? null,
        beforeJson: before,
        afterJson: after,
        reason: row.reason ?? null,
        outcome: row.outcome,
        selfApproved: Boolean(after && after.self_approved === 1),
        createdAt: row.created_at,
      });
      if (!parsed.success) fail('INTERNAL');
      return parsed.data;
    });
  }

  fail('INTERNAL');
}
