import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { tx } from './db.mjs';
import { createUserWithHash, hashPassword } from './auth.mjs';
import { audit } from './audit.mjs';
import { Denied, scope } from './v2-policy.mjs';
import { project } from './v2-project.mjs';
import { withJournal } from './v2-store.mjs';

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const id = z.number().int().positive();

const createProjSchema = z.strictObject({
  code: z.string().trim().min(1).max(32),
  name: z.string().trim().min(1).max(100),
});
const createAccountSchema = z.strictObject({
  code: z.string().trim().min(1).max(32),
  name: z.string().trim().min(1).max(100),
  kind: z.enum(['personal_managed', 'company']),
  ownerId: id.nullable().optional(),
});
const linkAccountSchema = z.strictObject({
  projectId: id,
  accountId: id,
});
const createUserSchema = z.strictObject({
  loginSubject: z.string().trim().min(2).max(64),
  password: z.string().min(8).max(128),
  displayName: z.string().trim().min(1).max(64),
  role: z.enum(['owner', 'finance', 'material', 'field']),
});
const resetPasswordSchema = z.strictObject({
  userId: id,
  password: z.string().min(8).max(128),
});
const grantSchema = z.strictObject({
  userId: id,
  projectId: id,
  role: z.enum(['owner', 'finance', 'manager', 'site', 'employee']),
});
const revokeSchema = z.strictObject({
  userId: id,
  projectId: id,
});

function parseInput(schema, input) {
  const res = schema.safeParse(input);
  if (!res.success) fail('BAD_INPUT');
  return res.data;
}

function requireAdmin(user) {
  if (!user || user.role !== 'admin') throw new Denied('DENIED');
}

const DEFAULT_CATEGORIES = [
  ['小料', 1], ['广告', 1], ['人工', 1], ['机械', 1], ['工具', 1],
  ['防水费用', 1], ['防水辅助材料', 1], ['项目部其他', 1], ['其他杂费', 1],
  ['备用金', 0], ['保证金', 0],
];

export function adminCreateProject(db, user, input) {
  requireAdmin(user);
  const x = parseInput(createProjSchema, input);
  return withJournal(db, user, 'createProject', `createProject:${x.code}`, x, () => tx(db, () => {
    const info = db.prepare('INSERT INTO project(code,name) VALUES(?,?)').run(x.code, x.name);
    const projectId = Number(info.lastInsertRowid);
    // A previous snapshot can still be opened by the offline migration tests.
    const hasCostFlag = db.prepare("SELECT 1 FROM pragma_table_info('category') WHERE name='is_cost_category'").get();
    if (hasCostFlag) {
      const insert = db.prepare('INSERT INTO category(project_id,code,name,is_cost_category) VALUES(?,?,?,?)');
      for (const [name, isCost] of DEFAULT_CATEGORIES) insert.run(projectId, name, name, isCost);
    } else {
      const insert = db.prepare('INSERT INTO category(project_id,code,name) VALUES(?,?,?)');
      for (const [name] of DEFAULT_CATEGORIES) insert.run(projectId, name, name);
    }
    audit(db, {
      requestId: 'v2/proj/' + randomBytes(6).toString('hex'),
      actorId: user.id,
      projectId,
      action: 'v2_create_project',
      objectType: 'project',
      objectKey: String(projectId),
      after: { code: x.code, name: x.name },
    });
    return { ok: true, projectId };
  }));
}

export function adminCreateAccount(db, user, input) {
  requireAdmin(user);
  const x = parseInput(createAccountSchema, input);
  return withJournal(db, user, 'createAccount', `createAccount:${x.code}`, x, () => tx(db, () => {
    const info = db.prepare('INSERT INTO cash_account(code,name,owner_id,kind) VALUES(?,?,?,?)')
      .run(x.code, x.name, x.ownerId ?? null, x.kind);
    const accountId = Number(info.lastInsertRowid);
    audit(db, {
      requestId: 'v2/acct/' + randomBytes(6).toString('hex'),
      actorId: user.id,
      action: 'v2_create_account',
      objectType: 'cash_account',
      objectKey: String(accountId),
      after: { code: x.code, name: x.name, kind: x.kind },
    });
    return { ok: true, accountId };
  }));
}

export function adminLinkAccount(db, user, input) {
  requireAdmin(user);
  const x = parseInput(linkAccountSchema, input);
  return withJournal(db, user, 'linkAccount', `linkAccount:${x.projectId}:${x.accountId}`, x, () => tx(db, () => {
    db.prepare('INSERT OR IGNORE INTO project_account(project_id,account_id) VALUES(?,?)').run(x.projectId, x.accountId);
    audit(db, {
      requestId: 'v2/link-acct/' + randomBytes(6).toString('hex'),
      actorId: user.id,
      projectId: x.projectId,
      action: 'v2_link_account',
      objectType: 'project_account',
      objectKey: `${x.projectId}/${x.accountId}`,
      after: { projectId: x.projectId, accountId: x.accountId },
    });
    return { ok: true };
  }));
}

export function applyCreateUserWithHash(db, user, payload) {
  requireAdmin(user);
  const userId = createUserWithHash(db, user, payload);
  return { ok: true, userId };
}

export function applyResetPasswordWithHash(db, user, payload) {
  requireAdmin(user);
  const { userId, salt, hash } = payload;
  const target = db.prepare('SELECT id, login_subject, active FROM app_user WHERE id=?').get(Number(userId));
  if (!target) fail('NOT_FOUND');
  return tx(db, () => {
    db.prepare('INSERT INTO auth_credential(user_id,salt,hash) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET salt=excluded.salt, hash=excluded.hash')
      .run(Number(userId), salt, hash);
    db.prepare('DELETE FROM auth_session WHERE user_id=?').run(Number(userId));
    audit(db, {
      requestId: 'v2/reset-pw/' + randomBytes(6).toString('hex'),
      actorId: user.id,
      action: 'v2_reset_password',
      objectType: 'app_user',
      objectKey: String(userId),
      after: { targetLoginSubject: target.login_subject, sessionsInvalidated: true },
    });
    return { ok: true };
  });
}

/**
 * M19 建号（Q-D07）：超管可直接建任意业务账号，无需双人确认，全部留审计；
 * 口令在写 journal 前散列，重做日志只存 salt/hash 不落盘明文口令（ADV-1）。
 */
export function adminCreateUser(db, user, input) {
  requireAdmin(user);
  const x = parseInput(createUserSchema, input);
  const { salt, hash } = hashPassword(x.password);
  const journalPayload = {
    loginSubject: x.loginSubject,
    displayName: x.displayName,
    role: x.role,
    salt,
    hash,
  };
  return withJournal(db, user, 'createUser', `createUser:${x.loginSubject}`, journalPayload, () =>
    applyCreateUserWithHash(db, user, journalPayload)
  );
}

/**
 * M19 重置口令（Q-D07）：超管可直接重置任何账号口令并失效旧会话，全部留审计（不记录口令明文/哈希）。
 */
export function adminResetPassword(db, user, input) {
  requireAdmin(user);
  const x = parseInput(resetPasswordSchema, input);
  const target = db.prepare('SELECT id, login_subject, active FROM app_user WHERE id=?').get(x.userId);
  if (!target) fail('NOT_FOUND');
  const { salt, hash } = hashPassword(x.password);
  const journalPayload = { userId: x.userId, salt, hash };
  return withJournal(db, user, 'resetPassword', `resetPassword:${x.userId}`, journalPayload, () =>
    applyResetPasswordWithHash(db, user, journalPayload)
  );
}

export function adminListUsers(db, user) {
  requireAdmin(user);
  return {
    users: db.prepare('SELECT id, login_subject AS loginSubject, display_name AS displayName, active, global_role AS globalRole FROM app_user ORDER BY id').all(),
    accounts: db.prepare('SELECT id, code, name, kind FROM cash_account ORDER BY id').all(),
    grants: db.prepare(`
      SELECT r.user_id AS userId, r.project_id AS projectId, r.role
      FROM v2_project_role r JOIN project p ON p.id = r.project_id
      WHERE p.archived = 0 ORDER BY r.project_id, r.user_id
    `).all(),
  };
}

/**
 * M19 授权（Q-D07 / K10）：超管可授任意激活用户（含超管自己）任意项目角色（含 finance、owner），不需要双人确认，记录前后角色到审计。
 */
export function grantRole(db, user, data) {
  requireAdmin(user);
  const x = parseInput(grantSchema, data);
  const target = db.prepare('SELECT id, global_role, active FROM app_user WHERE id=?').get(x.userId);
  if (!target?.active) fail('NOT_FOUND');
  if (!db.prepare('SELECT 1 FROM project WHERE id=? AND archived=0').get(x.projectId)) fail('NOT_FOUND');
  const beforeRow = db.prepare('SELECT role FROM v2_project_role WHERE user_id=? AND project_id=?').get(x.userId, x.projectId);
  return withJournal(db, user, 'grant', `grant:${x.userId}:${x.projectId}:${x.role}`, x, () => tx(db, () => {
    db.prepare(
      `INSERT INTO v2_project_role(user_id,project_id,role,granted_by) VALUES(?,?,?,?)
       ON CONFLICT(user_id,project_id) DO UPDATE SET role=excluded.role,granted_by=excluded.granted_by`
    ).run(x.userId, x.projectId, x.role, user.id);
    db.prepare('INSERT OR IGNORE INTO membership(project_id,user_id,role_code) VALUES(?,?,?)')
      .run(x.projectId, x.userId, target.global_role);
    audit(db, {
      requestId: 'v2/grant/' + randomBytes(8).toString('hex'),
      actorId: user.id,
      projectId: x.projectId,
      action: 'v2_grant',
      objectType: 'v2_project_role',
      objectKey: String(x.userId),
      before: { role: beforeRow?.role ?? null },
      after: { role: x.role, targetUserId: x.userId },
    });
    return { ok: true };
  }));
}

export function revokeRole(db, user, data) {
  requireAdmin(user);
  const x = parseInput(revokeSchema, data);
  const beforeRow = db.prepare('SELECT role FROM v2_project_role WHERE user_id=? AND project_id=?').get(x.userId, x.projectId);
  return withJournal(db, user, 'revoke', `revoke:${x.userId}:${x.projectId}`, x, () => tx(db, () => {
    db.prepare('DELETE FROM v2_project_role WHERE user_id=? AND project_id=?').run(x.userId, x.projectId);
    audit(db, {
      requestId: 'v2/revoke/' + randomBytes(8).toString('hex'),
      actorId: user.id,
      projectId: x.projectId,
      action: 'v2_revoke',
      objectType: 'v2_project_role',
      objectKey: String(x.userId),
      before: { role: beforeRow?.role ?? null },
      after: { role: null, targetUserId: x.userId },
    });
    return { ok: true };
  }));
}

/**
 * M18 审计读取（Q-D16）：老板/超管看完整审计，管理看项目内审计但金额经 M14 裁掉，支持 selfApprovedOnly 筛选。
 */
export function listAuditLogs(db, user, projectId, { selfApprovedOnly = false } = {}) {
  const pid = parseInput(id, Number(projectId));
  const { role, ability, rowFilterSql, params } = scope(db, user, pid, 'Audit');
  const rows = db.prepare(
    `SELECT a.* FROM audit_log a WHERE ${rowFilterSql} ORDER BY a.id DESC LIMIT 200`
  ).all(...params);
  let projected = project(ability, role, 'Audit', rows);
  if (selfApprovedOnly) {
    projected = projected.filter((r) => r.selfApproved);
  }
  return { projectId: pid, logs: projected };
}
