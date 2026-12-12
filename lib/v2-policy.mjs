import { AbilityBuilder, createMongoAbility, subject } from '@casl/ability';
import { audit } from './audit.mjs';

export { audit };

export class Denied extends Error {
  constructor(code = 'DENIED') {
    super(code);
    this.code = code;
  }
}

const fail = (code) => { throw new Denied(code); };

const COMMON_FACT_FIELDS = [
  'id', 'lineIndex', 'projectId', 'businessDate', 'item', 'spec',
  'quantity', 'unit', 'status', 'businessNo', 'categoryName', 'historySplit', 'workPart', 'shiftNote',
];
const ALL_FACT_FIELDS = [
  ...COMMON_FACT_FIELDS,
  'costCent', 'paidCent', 'paymentAllocation', 'buyUnitCent', 'buyUnitMilli', 'settleUnitMilli', 'isZeroMemo',
  'settlementReferenceCent', 'supplier', 'recipient',
];
const MANAGER_FACT_FIELDS = [
  ...COMMON_FACT_FIELDS,
  'supplier', 'recipient',
];

/**
 * M13 唯一角色判定：绝不跨请求缓存，撤权后下一次请求立即生效（R32）。
 * Q-D07：超管（user.role === 'admin'）在所有未归档项目上自动派生为老板（'owner'）能力，不依赖 v2_project_role 行。
 */
export function roleOf(db, user, projectId) {
  if (!user || !projectId) return null;
  const activeUser = db.prepare('SELECT id, active, global_role FROM app_user WHERE id=?').get(user.id);
  if (!activeUser || !activeUser.active) return null;
  const proj = db.prepare('SELECT id, archived FROM project WHERE id=?').get(Number(projectId));
  if (!proj || proj.archived !== 0) return null;
  if (activeUser.global_role === 'admin') return 'owner';
  const row = db.prepare('SELECT role FROM v2_project_role WHERE project_id=? AND user_id=?').get(Number(projectId), user.id);
  return row?.role || null;
}

export function abilityOf(db, user, projectId) {
  const role = roleOf(db, user, projectId);
  const { can, build } = new AbilityBuilder(createMongoAbility);
  const isAdmin = user?.role === 'admin';

  if (role === 'owner' || role === 'finance') {
    can('read', 'Fact', ALL_FACT_FIELDS);
    can('read', 'DocSummary', ['draftId', 'businessNo', 'docId', 'paidCent', 'oldDebtCent', 'prepayCent', 'prepayLinkId', 'prepayLinkIds', 'settlementReferenceCent']);
    can('read', 'OpenOldDoc', ['eventId', 'businessNo', 'businessDate', 'counterparty', 'payee', 'payableCent']);
    can('read', 'PrepaySource', ['cashLineId', 'eventId', 'businessNo', 'businessDate', 'counterparty', 'payee', 'unappliedCent']);
    can('filterByAmount', 'OpenOldDoc');
    can('queryMetric', 'Fact');
    can('approve', 'Draft');
    can('request', 'Adjustment');
    can('read', 'Attachment');
    can('write', 'Attachment');
    can('read', 'Draft', { status: 'pending' });
    can('read', 'Draft', { status: 'approved' });
    can('read', 'Draft', { status: 'returned' });
  }

  if (role === 'owner') {
    // Q-D08: 老板与超管也可建草稿和审批；Q-D17: 老板与超管可审批调整单（可自批）
    can('create', 'Draft');
    can('edit', 'Draft', { ownerId: user.id });
    can('submit', 'Draft', { ownerId: user.id });
    can('read', 'Draft', { ownerId: user.id });
    can('approve', 'Adjustment');
    can('read', 'Audit');
  }

  if (role === 'manager') {
    // Q-D28: 项目管理可见供应商名；Q-D16: 可看附件（只读）和审计（裁掉金额）
    can('read', 'Fact', MANAGER_FACT_FIELDS);
    can('read', 'DocSummary', ['draftId', 'businessNo', 'docId']);
    can('read', 'Attachment');
    can('read', 'Audit');
  }

  if (role === 'site') {
    // Q-D16b: 现场查看本人或明确分配（doc_assignee）的单据时，金额直接可见
    can('read', 'Fact', ALL_FACT_FIELDS, { ownerId: user.id });
    can('read', 'Fact', ALL_FACT_FIELDS, { isAssignee: true });
    can('read', 'DocSummary', ['draftId', 'businessNo', 'docId', 'paidCent', 'oldDebtCent', 'prepayCent', 'settlementReferenceCent'], { ownerId: user.id });
    can('read', 'DocSummary', ['draftId', 'businessNo', 'docId', 'paidCent', 'oldDebtCent', 'prepayCent', 'settlementReferenceCent'], { isAssignee: true });
    can('create', 'Draft');
    can('edit', 'Draft', { ownerId: user.id });
    can('submit', 'Draft', { ownerId: user.id });
    can('read', 'Draft', { ownerId: user.id });
    // Q-D15: 现场可看授权项目内的旧欠列表和余额，可按金额筛选
    can('read', 'OpenOldDoc', ['eventId', 'businessNo', 'businessDate', 'counterparty', 'payee', 'payableCent']);
    can('read', 'PrepaySource', ['cashLineId', 'eventId', 'businessNo', 'businessDate', 'counterparty', 'payee', 'unappliedCent']);
    can('filterByAmount', 'OpenOldDoc');
    can('read', 'Attachment', { ownerId: user.id });
    can('read', 'Attachment', { isAssignee: true });
    can('write', 'Attachment', { ownerId: user.id });
  }

  if (role === 'employee') {
    can('read', 'Fact', ALL_FACT_FIELDS, { ownerId: user.id });
    can('read', 'DocSummary', ['draftId', 'businessNo', 'docId', 'paidCent', 'oldDebtCent', 'prepayCent', 'settlementReferenceCent'], { ownerId: user.id });
    can('create', 'Draft');
    can('edit', 'Draft', { ownerId: user.id });
    can('submit', 'Draft', { ownerId: user.id });
    can('read', 'Draft', { ownerId: user.id });
    // Q-D15: 员工可看授权项目内的旧欠列表和余额，可按金额筛选
    can('read', 'OpenOldDoc', ['eventId', 'businessNo', 'businessDate', 'counterparty', 'payee', 'payableCent']);
    can('read', 'PrepaySource', ['cashLineId', 'eventId', 'businessNo', 'businessDate', 'counterparty', 'payee', 'unappliedCent']);
    can('filterByAmount', 'OpenOldDoc');
    can('read', 'Attachment', { ownerId: user.id });
    can('write', 'Attachment', { ownerId: user.id });
  }

  if (isAdmin) {
    can('manage', 'Admin');
    can('read', 'Audit');
  }

  return { role, ability: build(), isAdmin };
}

export function scope(db, user, projectId, subjectType) {
  const { role, ability, isAdmin } = abilityOf(db, user, projectId);
  if (!role) throw Object.assign(new Denied('DENIED'), { projectId: Number(projectId) || null });

  if (subjectType === 'Draft' || subjectType === 'Fact') {
    if (['owner', 'finance', 'manager'].includes(role)) {
      return { role, ability, isAdmin, rowFilterSql: 'v.project_id = ?', params: [Number(projectId)] };
    }
    if (role === 'site') {
      return {
        role,
        ability,
        isAdmin,
        rowFilterSql: `v.project_id = ? AND (v.owner_id = ? OR EXISTS(
          SELECT 1 FROM ledger_event e JOIN doc_assignee da ON da.doc_id = e.doc_id
          WHERE e.id = CAST(json_extract(v.receipt_json, '$.receipts[0].eventId') AS INTEGER)
            AND da.user_id = ?
        ))`,
        params: [Number(projectId), user.id, user.id],
      };
    }
    if (role === 'employee') {
      return {
        role,
        ability,
        isAdmin,
        rowFilterSql: 'v.project_id = ? AND v.owner_id = ?',
        params: [Number(projectId), user.id],
      };
    }
  }

  if (subjectType === 'Audit') {
    if (!ability.can('read', 'Audit')) throw Object.assign(new Denied('DENIED'), { projectId: Number(projectId) || null });
    if (isAdmin) {
      return { role, ability, isAdmin, rowFilterSql: '(a.project_id = ? OR a.project_id IS NULL)', params: [Number(projectId)] };
    }
    return { role, ability, isAdmin, rowFilterSql: 'a.project_id = ?', params: [Number(projectId)] };
  }

  return { role, ability, isAdmin, rowFilterSql: 'project_id = ?', params: [Number(projectId)] };
}

/**
 * L2 入参守卫（K05 / Q-D12 / Q-D15）：
 * 对调用者不可见的字段，禁止作为筛选、排序、分页、聚合条件。
 */
export function guardInput(role, ability, action, input) {
  const pid = Number(input?.projectId) || null;
  if (!role) throw Object.assign(new Denied('DENIED'), { projectId: pid });
  if (action === 'query') {
    if (input.metric !== 'items' && !ability.can('queryMetric', 'Fact')) {
      throw Object.assign(new Denied('DENIED'), { projectId: pid });
    }
    if (input.amountCent !== undefined || input.sortByAmount || input.minCostCent !== undefined || input.maxCostCent !== undefined) {
      if (!ability.can('queryMetric', 'Fact')) {
        throw Object.assign(new Denied(role === 'manager' ? 'DENIED' : 'FILTER_FORBIDDEN'), { projectId: pid });
      }
    }
  }
  if (action === 'openOldDocs') {
    if (!ability.can('read', 'OpenOldDoc')) throw Object.assign(new Denied('DENIED'), { projectId: pid });
    if (input.amountCent != null && !ability.can('filterByAmount', 'OpenOldDoc')) {
      throw Object.assign(new Denied('FILTER_FORBIDDEN'), { projectId: pid });
    }
  }
}

export function requireRole(db, user, projectId, action, type, data = {}) {
  const { role, ability } = abilityOf(db, user, projectId);
  if (!role || !ability.can(action, subject(type, data))) {
    throw Object.assign(new Denied('DENIED'), { projectId: Number(projectId) || null });
  }
  return { role, ability };
}

// ── 供保留底座 ledger.mjs / payment.mjs / invoice.mjs 使用的兼容适配器（退役 perm.mjs） ──
export function requireProject(db, user, projectId) {
  if (!roleOf(db, user, Number(projectId))) fail('PROJECT');
}

export function requireAction(db, user, action) {
  if (!user) fail('UNAUTHORIZED');
  if (user.role === 'admin' || user._v2Authorized === true) return;
  const has = db.prepare('SELECT 1 FROM role_action WHERE role_code=? AND action=?').get(user.role, action);
  if (!has) fail('ACTION');
}

export function requireDomain(db, user, domain) {
  if (user?.role === 'admin' || user?._v2Authorized === true) return;
  const map = { material: 'post_material', labor: 'post_labor', machine: 'post_machine', other: 'post_other' };
  const action = map[domain];
  if (!action) fail('DOMAIN');
  requireAction(db, user, action);
}

export function canPostAccount(db, user, projectId, accountId) {
  const pid = Number(projectId);
  const aid = Number(accountId);
  const linked = !!db.prepare('SELECT 1 FROM project_account WHERE project_id=? AND account_id=?').get(pid, aid);
  if (!linked) return false;
  const role = roleOf(db, user, pid);
  return ['owner', 'finance', 'site', 'employee'].includes(role);
}
