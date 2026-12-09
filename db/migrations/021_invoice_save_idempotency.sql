-- 1207：发票保存请求幂等。网络重试或双击复用同一 request_key 时，
-- 同一载荷只允许新增一个 invoice_version；同一键不同载荷报 KEY_CONFLICT。
CREATE TABLE IF NOT EXISTS invoice_save_request (
  request_key TEXT PRIMARY KEY,
  actor_id INTEGER NOT NULL REFERENCES app_user,
  project_id INTEGER NOT NULL REFERENCES project,
  invoice_id INTEGER NOT NULL REFERENCES invoice,
  version_id INTEGER NOT NULL REFERENCES invoice_version,
  revision INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE INDEX IF NOT EXISTS idx_invoice_save_project ON invoice_save_request(project_id, created_at);
