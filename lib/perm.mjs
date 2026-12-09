// 统一查权：角色动作（role_action）+ 项目成员 + 账户授权 + 本人/分配记录。
// 所有 API、报表、明细钻取、导出、草稿确认、审批都经此层；DDL 触发器是第二道防线。
export class Denied extends Error {
  constructor(code = "DENIED") { super(code); this.code = code; }
}

export function actionsOf(db, role) {
  return new Set(db.prepare("SELECT action FROM role_action WHERE role_code=?").all(role).map((r) => r.action));
}

export function requireAction(db, user, action) {
  if (!actionsOf(db, user.role).has(action)) throw new Denied("ACTION");
}

export function isFullScope(db, user) {
  return user.role === "admin" || user.role === "owner" || user.role === "finance";
}

// 项目可见性：全量角色看全部；现场角色须有 membership。
export function visibleProjects(db, user) {
  if (isFullScope(db, user)) return db.prepare("SELECT id,code,name FROM project WHERE archived=0").all();
  return db.prepare(
    "SELECT p.id,p.code,p.name FROM project p JOIN membership m ON m.project_id=p.id WHERE m.user_id=? AND p.archived=0"
  ).all(user.id);
}
export function requireProject(db, user, projectId) {
  const ok = isFullScope(db, user)
    ? db.prepare("SELECT id FROM project WHERE id=? AND archived=0").get(projectId)
    : db.prepare("SELECT m.project_id FROM membership m JOIN project p ON p.id=m.project_id WHERE m.project_id=? AND m.user_id=? AND p.archived=0").get(projectId, user.id);
  if (!ok) throw new Denied("PROJECT");
}

// 账户登记权：admin/finance 全量；现场须 account_grant.can_post=1。
export function canPostAccount(db, user, projectId, accountId) {
  if (user.role === "admin" || user.role === "finance") {
    return !!db.prepare("SELECT 1 FROM project_account WHERE project_id=? AND account_id=?").get(projectId, accountId);
  }
  if (user.role === "owner") return false;
  return !!db.prepare("SELECT 1 FROM account_grant WHERE project_id=? AND account_id=? AND user_id=? AND can_post=1").get(projectId, accountId, user.id);
}
export function postableAccounts(db, user, projectId) {
  if (user.role === "admin" || user.role === "finance") {
    return db.prepare("SELECT a.id,a.code,a.name,a.kind FROM cash_account a JOIN project_account pa ON pa.account_id=a.id WHERE pa.project_id=?").all(projectId);
  }
  if (user.role === "owner") return [];
  return db.prepare(
    "SELECT a.id,a.code,a.name,a.kind FROM cash_account a JOIN account_grant g ON g.account_id=a.id AND g.project_id=? WHERE g.user_id=? AND g.can_post=1"
  ).all(projectId, user.id);
}
export function canSeeBalance(db, user, projectId, accountId) {
  if (isFullScope(db, user)) return true;
  return !!db.prepare("SELECT 1 FROM account_grant WHERE project_id=? AND account_id=? AND user_id=? AND can_balance=1").get(projectId, accountId, user.id);
}

// 业务域 → 动作映射；待分类不放宽业务域。
export const DOMAIN_ACTION = { material: "post_material", labor: "post_labor", machine: "post_machine", other: "post_other" };
export function requireDomain(db, user, domain) {
  const action = DOMAIN_ACTION[domain];
  if (!action) throw new Denied("DOMAIN");
  requireAction(db, user, action);
}

// 明细可见：全量角色 all_detail；现场 assigned_detail 仅本人或分配记录。
export function canSeeDoc(db, user, doc) {
  if (isFullScope(db, user)) return true;
  if (doc.recorder === user.id) return true;
  return !!db.prepare("SELECT 1 FROM doc_assignee WHERE doc_id=? AND user_id=?").get(doc.id, user.id);
}

// 审批路线（PRD 默认）：现场→财务；财务→主管理；主管理→财务。无独立审批人→保留待审。
export function approvalRoute(db, applicant) {
  const targetRole = applicant.role === "finance" ? "admin" : "finance";
  const candidates = db.prepare("SELECT id,display_name FROM app_user WHERE global_role=? AND active=1 AND id<>?").all(targetRole, applicant.id);
  return { targetRole, candidates };
}

// 业务层审计：与业务同事务追加；拒绝/失败在回滚后独立记录。
export function audit(db, { requestId, seq = 1, actorId = null, projectId = null, action, objectType, objectKey = null, before = null, after = null, reason = null, outcome = "ok" }) {
  db.prepare(
    "INSERT INTO audit_log(request_id,seq,actor_id,project_id,action,object_type,object_key,before_json,after_json,reason,outcome) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
  ).run(requestId, seq, actorId, projectId, action, objectType, objectKey,
    before === null ? null : JSON.stringify(before), after === null ? null : JSON.stringify(after), reason, outcome);
}
export function auditDenied(db, args) {
  // 独立于已回滚的业务事务
  try { audit(db, { ...args, outcome: "denied" }); } catch {}
}
