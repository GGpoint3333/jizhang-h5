CREATE TABLE IF NOT EXISTS v2_source_revision (
  draft_id INTEGER NOT NULL REFERENCES v2_draft(id),
  revision INTEGER NOT NULL,
  source_text TEXT,
  candidate_json TEXT NOT NULL,
  replaced_by INTEGER NOT NULL REFERENCES app_user(id),
  replaced_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(draft_id,revision)
) STRICT;
