CREATE TABLE v2_import_batch (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  file_name TEXT NOT NULL CHECK (length(file_name) BETWEEN 6 AND 200),
  file_sha256 TEXT NOT NULL CHECK (length(file_sha256)=64 AND file_sha256 NOT GLOB '*[^0-9a-f]*'),
  uploaded_by INTEGER NOT NULL REFERENCES app_user(id),
  total_rows INTEGER NOT NULL CHECK (total_rows BETWEEN 1 AND 5000),
  error_count INTEGER NOT NULL DEFAULT 0 CHECK (error_count BETWEEN 0 AND total_rows),
  warning_count INTEGER NOT NULL DEFAULT 0 CHECK (warning_count BETWEEN 0 AND total_rows),
  status TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview','committed','rolled_back','expired')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  committed_at TEXT,
  committed_by INTEGER REFERENCES app_user(id),
  CHECK (error_count + warning_count <= total_rows),
  CHECK ((status='committed') = (committed_at IS NOT NULL AND committed_by IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX uniq_import_committed_file
  ON v2_import_batch(project_id, file_sha256) WHERE status='committed';
CREATE UNIQUE INDEX uniq_import_preview_file
  ON v2_import_batch(project_id, file_sha256) WHERE status='preview';

CREATE TABLE v2_import_row (
  id INTEGER PRIMARY KEY,
  batch_id INTEGER NOT NULL REFERENCES v2_import_batch(id),
  row_no INTEGER NOT NULL CHECK (row_no >= 2),
  raw_json TEXT NOT NULL CHECK (json_valid(raw_json)),
  input_json TEXT NOT NULL CHECK (json_valid(input_json)),
  normalized_json TEXT NOT NULL CHECK (json_valid(normalized_json)),
  check_status TEXT NOT NULL CHECK (check_status IN ('ok','warning','error')),
  issues_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(issues_json)),
  user_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (user_confirmed IN (0,1)),
  posted_event_id INTEGER UNIQUE REFERENCES ledger_event(id),
  UNIQUE (batch_id, row_no)
) STRICT;

CREATE TRIGGER v2_import_batch_locked BEFORE UPDATE ON v2_import_batch
WHEN OLD.status<>'preview' OR NEW.id<>OLD.id OR NEW.project_id<>OLD.project_id
  OR NEW.file_name<>OLD.file_name OR NEW.file_sha256<>OLD.file_sha256 OR NEW.uploaded_by<>OLD.uploaded_by
  OR NEW.expires_at<>OLD.expires_at OR NEW.total_rows<>OLD.total_rows
BEGIN
  SELECT RAISE(ABORT,'IMPORT_BATCH_LOCKED');
END;

CREATE TRIGGER v2_import_row_locked BEFORE UPDATE ON v2_import_row
WHEN NOT EXISTS(SELECT 1 FROM v2_import_batch b WHERE b.id=OLD.batch_id AND b.status='preview')
  OR OLD.id<>NEW.id OR OLD.batch_id<>NEW.batch_id OR OLD.row_no<>NEW.row_no OR OLD.raw_json<>NEW.raw_json
BEGIN
  SELECT RAISE(ABORT,'IMPORT_BATCH_LOCKED');
END;
