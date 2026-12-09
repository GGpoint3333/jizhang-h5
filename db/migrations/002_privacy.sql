-- 迁移 002：人员脱敏映射（仅本地受控，出站前替换为请求范围代号）。
-- 基线 schema.sql 不含此表；映射永不离开本机，界面按当前用户权限恢复显示。
CREATE TABLE IF NOT EXISTS person_alias (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,          -- 真实姓名/称呼/别名/自然人账户名
  kind TEXT NOT NULL CHECK(kind IN('person','account','counterparty')),
  created_by INTEGER NOT NULL REFERENCES app_user(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;
CREATE TABLE IF NOT EXISTS model_config (
  id INTEGER PRIMARY KEY CHECK(id=1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN(0,1)),
  endpoint TEXT,                      -- 模型网关地址（隔离环境用本地模拟网关）
  api_key_ref TEXT,                   -- 密钥引用（环境变量名），不存明文密钥
  model_version TEXT NOT NULL DEFAULT 'mock-v1',
  prompt_version TEXT NOT NULL DEFAULT 'p1',
  updated_by INTEGER REFERENCES app_user(id),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;
INSERT OR IGNORE INTO model_config(id,enabled) VALUES(1,0);
