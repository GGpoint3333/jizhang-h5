CREATE TABLE IF NOT EXISTS v2_project_role (
  user_id INTEGER NOT NULL REFERENCES app_user(id), project_id INTEGER NOT NULL REFERENCES project(id),
  role TEXT NOT NULL CHECK(role IN ('owner','finance','manager','site','employee')),
  granted_by INTEGER NOT NULL REFERENCES app_user(id),
  PRIMARY KEY(user_id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS v2_draft (
  id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL REFERENCES app_user(id),
  project_id INTEGER NOT NULL REFERENCES project(id), revision INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL CHECK(kind IN ('purchase','reimbursement')),
  status TEXT NOT NULL DEFAULT 'editing' CHECK(status IN ('editing','pending','returned','approved')),
  candidate_json TEXT NOT NULL, source_text TEXT, submitted_at TEXT,
  reviewer_id INTEGER REFERENCES app_user(id), receipt_json TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;
CREATE INDEX IF NOT EXISTS v2_draft_pending ON v2_draft(project_id,status);
CREATE TABLE IF NOT EXISTS v2_request (
  actor_id INTEGER NOT NULL REFERENCES app_user(id), action TEXT NOT NULL, request_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL, response_json TEXT NOT NULL,
  PRIMARY KEY(actor_id,action,request_key)
) STRICT;
CREATE TABLE IF NOT EXISTS v2_cutover_map (
  original_business_no TEXT PRIMARY KEY, receiving_business_no TEXT NOT NULL UNIQUE,
  original_request_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;
