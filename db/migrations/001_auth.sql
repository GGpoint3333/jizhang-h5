-- 迁移 001：应用层认证表（基线 schema.sql 之外的版本化增量，先备份再执行）。
-- 凭证与会话不属于账务事实，独立成表；禁止明文密码。
CREATE TABLE IF NOT EXISTS auth_credential (
  user_id INTEGER PRIMARY KEY REFERENCES app_user(id),
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;
CREATE TABLE IF NOT EXISTS auth_session (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES app_user(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS auth_session_user ON auth_session(user_id);
CREATE TABLE IF NOT EXISTS schema_migration (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;
