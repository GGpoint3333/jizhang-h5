CREATE TABLE IF NOT EXISTS v2_adjustment (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  draft_id INTEGER NOT NULL REFERENCES v2_draft(id),
  link_id INTEGER NOT NULL UNIQUE,
  requested_by INTEGER NOT NULL REFERENCES app_user(id),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  reviewed_by INTEGER REFERENCES app_user(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;
CREATE INDEX IF NOT EXISTS v2_adjustment_pending ON v2_adjustment(project_id,status);
CREATE TABLE IF NOT EXISTS v2_query_context (
  user_id INTEGER NOT NULL REFERENCES app_user(id), conversation_id TEXT NOT NULL,
  project_id INTEGER NOT NULL REFERENCES project(id), item TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(user_id,conversation_id)
) STRICT;
