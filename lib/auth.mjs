// 认证：scrypt 口令哈希 + 不透明会话令牌（HttpOnly Cookie）。
// 登录身份只取自受信会话；唯一主管理由 DDL one_admin 索引强制。
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tx, hasAdmin } from "./db.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const SESSION_COOKIE = "jz_session";
const SESSION_DAYS = 7;

// 012 计价数量列：新建库的 schema.sql 已含三列，老库需补列。
// SQLite 的 ADD COLUMN 不支持 IF NOT EXISTS，故先查 table_info 再决定是否 ALTER（幂等）。
export function ensurePricedQtyColumns(db) {
  const cols = db.prepare("PRAGMA table_info(item_line)").all().map((c) => c.name);
  const adds = [
    ["priced_qty_hundredth", "INTEGER CHECK(priced_qty_hundredth>=0)"],
    ["priced_unit", "TEXT"],
    ["price_unit", "TEXT"],
  ];
  for (const [name, type] of adds) {
    if (!cols.includes(name)) db.exec(`ALTER TABLE item_line ADD COLUMN ${name} ${type}`);
  }
}

export function applyMigrations(db) {
  const dir = join(here, "..", "db", "migrations");
  const files = [["001_auth.sql", 1, "auth"], ["002_privacy.sql", 2, "privacy"], ["003_model_preset.sql", 3, "model_preset"], ["004_llm_evidence.sql", 4, "llm_evidence"], ["005_cost_breakdown.sql", 5, "cost_breakdown"], ["006_voice.sql", 6, "voice"], ["007_asr.sql", 7, "asr"], ["008_item_cost.sql", 8, "item_cost"], ["009_flow_keyword.sql", 9, "flow_keyword"], ["010_item_qty.sql", 10, "item_qty"], ["011_draft_status.sql", 11, "draft_status"], ["012_priced_qty.sql", 12, "priced_qty"], ["013_shadow.sql", 13, "shadow"], ["014_settlement_payment.sql", 14, "settlement_payment"], ["015_metric_m17015.sql", 15, "metric_m17015"], ["016_payment_link.sql", 16, "payment_link"], ["017_shadow_async.sql", 17, "shadow_async"], ["018_m24193.sql", 18, "m24193"], ["019_m25923_prepay_flag.sql", 19, "m25923_prepay"], ["020_draft_confirmation_binding.sql", 20, "m27015_draft_confirmation"], ["021_invoice_save_idempotency.sql", 21, "m1207_invoice_save_idempotency"], ["022_v2.sql", 22, "v2_pilot"], ["023_v2_adjustment.sql", 23, "v2_adjustment"], ["024_v2_source_revision.sql", 24, "v2_source_revision"], ["025_v2_policy_triggers.sql", 25, "v2_policy_triggers"], ["026_v2_draft_return_reason.sql", 26, "v2_draft_return_reason"], ["027_v2_m3_accounting.sql", 27, "v2_m3_accounting"], ["028_v2_meta.sql", 28, "v2_meta"], ["029_v2_journal_and_refund.sql", 29, "v2_journal_and_refund"], ["030_v2_refund_reverse_guard.sql", 30, "v2_refund_reverse_guard"], ["031_v2_project_income.sql", 31, "v2_project_income"], ["032_v21_categories_and_lines.sql", 32, "v21_categories_and_lines"], ["033_v21_counterparty_and_agent_pay.sql", 33, "v21_counterparty_and_agent_pay"], ["034_v21_excel_import.sql", 34, "v21_excel_import"], ["035_v21_llm_and_query.sql", 35, "v21_llm_and_query"], ["036_v21_llm_run_owner_audit.sql", 36, "v21_llm_run_owner_audit"]];
  for (const [file, version, name] of files) {
    const done = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migration'").get();
    if (done) {
      const row = db.prepare("SELECT version FROM schema_migration WHERE version=?").get(version);
      if (row) continue;
    }
    tx(db, () => {
      db.exec(readFileSync(join(dir, file), "utf8"));
      if (version === 12) ensurePricedQtyColumns(db);
      if (version === 29) {
        const cols = db.prepare("PRAGMA table_info(v2_items_migration)").all().map((c) => c.name);
        if (!cols.includes("migrated_revision")) {
          db.exec("ALTER TABLE v2_items_migration ADD COLUMN migrated_revision INTEGER");
          db.exec("UPDATE v2_items_migration SET migrated_revision = previous_revision + 1 WHERE migrated_revision IS NULL");
        }
      }
      db.prepare("INSERT OR IGNORE INTO schema_migration(version,name) VALUES(?,?)").run(version, name);
    });
  }
  // 已迁到 12 但列仍缺（历史库手工干预过）时也补齐，调用永远幂等。
  ensurePricedQtyColumns(db);
}

export function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  const hash = scryptSync(password, salt, 64).toString("hex");
  return { salt, hash };
}
export function verifyPassword(password, salt, hash) {
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

// 引导：全系统恰好一名主管理；已有主管理时拒绝。并发由 one_admin 唯一索引兜底。
export function bootstrapAdmin(db, { loginSubject, password, displayName }) {
  if (hasAdmin(db)) { const e = new Error("ADMIN_EXISTS"); e.code = "ADMIN_EXISTS"; throw e; }
  if (!loginSubject || !password || password.length < 8 || !displayName) {
    const e = new Error("BAD_INPUT"); e.code = "BAD_INPUT"; throw e;
  }
  return tx(db, () => {
    if (hasAdmin(db)) { const e = new Error("ADMIN_EXISTS"); e.code = "ADMIN_EXISTS"; throw e; }
    const { salt, hash } = hashPassword(password);
    const info = db.prepare("INSERT INTO app_user(login_subject,display_name,active,global_role) VALUES(?,?,1,'admin')").run(loginSubject, displayName);
    const userId = Number(info.lastInsertRowid);
    db.prepare("INSERT INTO auth_credential(user_id,salt,hash) VALUES(?,?,?)").run(userId, salt, hash);
    db.prepare("INSERT INTO audit_log(request_id,seq,actor_id,action,object_type,object_key,after_json,outcome) VALUES(?,1,?,'bootstrap','app_user',?,?,'ok')")
      .run("bootstrap/" + loginSubject, userId, String(userId), JSON.stringify({ role: "admin", displayName }));
    return userId;
  });
}

export function login(db, { loginSubject, password }) {
  const user = db.prepare("SELECT id,display_name,active,global_role FROM app_user WHERE login_subject=?").get(loginSubject);
  if (!user || !user.active) return null;
  const cred = db.prepare("SELECT salt,hash FROM auth_credential WHERE user_id=?").get(user.id);
  if (!cred || !verifyPassword(password, cred.salt, cred.hash)) return null;
  const token = randomBytes(32).toString("hex");
  const expires = new Date(Date.now() + SESSION_DAYS * 86400e3).toISOString();
  tx(db, () => {
    db.prepare("INSERT INTO auth_session(token,user_id,expires_at) VALUES(?,?,?)").run(token, user.id, expires);
    db.prepare("INSERT INTO audit_log(request_id,seq,actor_id,action,object_type,object_key,outcome) VALUES(?,1,?,'login','app_user',?,'ok')")
      .run("login/" + randomBytes(8).toString("hex"), user.id, String(user.id));
  });
  return { token, expires, user };
}

export function sessionUser(db, token) {
  if (!token) return null;
  const row = db.prepare(
    "SELECT u.id,u.login_subject,u.display_name,u.global_role,u.active,s.expires_at FROM auth_session s JOIN app_user u ON u.id=s.user_id WHERE s.token=?"
  ).get(token);
  if (!row || !row.active) return null;
  if (row.expires_at <= new Date().toISOString()) return null;
  return { id: row.id, loginSubject: row.login_subject, displayName: row.display_name, role: row.global_role };
}

export function logout(db, token) {
  if (!token) return;
  db.prepare("DELETE FROM auth_session WHERE token=?").run(token);
}

export function createUserWithHash(db, admin, { loginSubject, displayName, role, salt, hash }) {
  if (admin.role !== "admin") { const e = new Error("ACTION"); e.code = "ACTION"; throw e; }
  if (!loginSubject || !displayName || !role || !salt || !hash) {
    const e = new Error("BAD_INPUT"); e.code = "BAD_INPUT"; throw e;
  }
  return tx(db, () => {
    const roleRow = db.prepare("SELECT code FROM role WHERE code=?").get(role);
    if (!roleRow) { const e = new Error("BAD_ROLE"); e.code = "BAD_ROLE"; throw e; }
    const info = db.prepare("INSERT INTO app_user(login_subject,display_name,active,global_role) VALUES(?,?,1,?)").run(loginSubject, displayName, role);
    const userId = Number(info.lastInsertRowid);
    db.prepare("INSERT INTO auth_credential(user_id,salt,hash) VALUES(?,?,?)").run(userId, salt, hash);
    db.prepare("INSERT INTO audit_log(request_id,seq,actor_id,action,object_type,object_key,after_json,outcome) VALUES(?,1,?,'create_user','app_user',?,?,'ok')")
      .run("user/" + randomBytes(6).toString("hex"), admin.id, String(userId), JSON.stringify({ loginSubject, role, displayName }));
    return userId;
  });
}

// 主管理创建用户（含口令）；角色必须存在；第二个 admin 由 DDL 拒绝。
export function createUser(db, admin, { loginSubject, password, displayName, role }) {
  if (admin.role !== "admin") { const e = new Error("ACTION"); e.code = "ACTION"; throw e; }
  if (!loginSubject || !password || password.length < 8 || !displayName || !role) {
    const e = new Error("BAD_INPUT"); e.code = "BAD_INPUT"; throw e;
  }
  const { salt, hash } = hashPassword(password);
  return createUserWithHash(db, admin, { loginSubject, displayName, role, salt, hash });
}
