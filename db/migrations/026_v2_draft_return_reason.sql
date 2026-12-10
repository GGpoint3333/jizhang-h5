-- M2 (M06 / C10): v2_draft 持久化退回原因、退回人、退回时间、原文修订次数，以及版本号单调递增/归属不可变触发器。
ALTER TABLE v2_draft ADD COLUMN return_reason TEXT;
ALTER TABLE v2_draft ADD COLUMN returned_by INTEGER REFERENCES app_user(id);
ALTER TABLE v2_draft ADD COLUMN returned_at TEXT;
ALTER TABLE v2_draft ADD COLUMN source_revision_count INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER IF NOT EXISTS v2_draft_rev_mono
BEFORE UPDATE ON v2_draft
WHEN NEW.revision <= OLD.revision
BEGIN
  SELECT RAISE(ABORT, 'v2_draft revision must monotonically increase');
END;

CREATE TRIGGER IF NOT EXISTS v2_draft_origin_immutable
BEFORE UPDATE ON v2_draft
WHEN NEW.project_id <> OLD.project_id OR NEW.owner_id <> OLD.owner_id
BEGIN
  SELECT RAISE(ABORT, 'v2_draft project_id and owner_id are immutable');
END;

CREATE TRIGGER IF NOT EXISTS v2_draft_return_reason_required
BEFORE UPDATE OF status ON v2_draft
WHEN NEW.status = 'returned' AND length(trim(coalesce(NEW.return_reason, ''))) = 0
BEGIN
  SELECT RAISE(ABORT, 'return_reason is required when status is returned');
END;
