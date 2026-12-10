-- 029: 重做日志确认表 v2_journal_applied、迁移目标版本列、整单结算参考列与预付退款绑定视图/触发器

CREATE TABLE IF NOT EXISTS v2_journal_applied (
  seq INTEGER PRIMARY KEY,
  action TEXT NOT NULL,
  request_key TEXT NOT NULL,
  result_json TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS v2_items_migration (
  draft_id INTEGER PRIMARY KEY,
  previous_json TEXT NOT NULL,
  migrated_json TEXT NOT NULL,
  previous_revision INTEGER NOT NULL,
  migrated_revision INTEGER
) STRICT;

ALTER TABLE v2_doc_meta ADD COLUMN settlement_reference_cent INTEGER CHECK(settlement_reference_cent IS NULL OR settlement_reference_cent >= 0);

ALTER TABLE v2_adjustment ADD COLUMN source_cash_line_id INTEGER REFERENCES cash_line(id);

DROP TRIGGER IF EXISTS v2_adj_once;
CREATE TRIGGER v2_adj_once
BEFORE UPDATE ON v2_adjustment
WHEN OLD.status <> 'pending'
  OR NEW.status NOT IN ('approved', 'rejected')
  OR NEW.id <> OLD.id
  OR NEW.project_id <> OLD.project_id
  OR NEW.kind <> OLD.kind
  OR NEW.draft_id IS NOT OLD.draft_id
  OR NEW.target_event_id IS NOT OLD.target_event_id
  OR NEW.link_id IS NOT OLD.link_id
  OR NEW.source_cash_line_id IS NOT OLD.source_cash_line_id
  OR NEW.amount_cent IS NOT OLD.amount_cent
  OR NEW.account_id IS NOT OLD.account_id
  OR NEW.pay_date IS NOT OLD.pay_date
  OR NEW.requested_by <> OLD.requested_by
  OR NEW.reason <> OLD.reason
BEGIN
  SELECT RAISE(ABORT, 'v2_adjustment immutable after decision');
END;

CREATE TABLE IF NOT EXISTS v2_prepay_refund (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  adjustment_id INTEGER NOT NULL UNIQUE REFERENCES v2_adjustment(id),
  source_cash_line_id INTEGER NOT NULL REFERENCES cash_line(id),
  refund_event_id INTEGER NOT NULL UNIQUE REFERENCES ledger_event(id),
  amount_cent INTEGER NOT NULL CHECK(amount_cent > 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

DROP VIEW IF EXISTS v_prepay_paid;
CREATE VIEW v_prepay_paid AS
SELECT c.project_id, c.id AS cash_line_id, c.event_id, c.amount_cent,
  (-c.amount_cent)
  - COALESCE((SELECT SUM(l.linked_cent) FROM payment_link l WHERE l.cash_line_id = c.id AND l.revoked_at IS NULL), 0)
  - COALESCE((SELECT SUM(pr.amount_cent) FROM v2_prepay_refund pr
              WHERE pr.source_cash_line_id = c.id
                AND NOT EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses = pr.refund_event_id AND r.state = 'posted')), 0) AS unapplied_cent
FROM posted_cash c
JOIN ledger_event e ON e.id = c.event_id
WHERE c.amount_cent < 0
  AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses = c.event_id AND r.state = 'posted')
  AND (
    e.is_prepay = 1
    OR EXISTS (SELECT 1 FROM payment_link rl WHERE rl.cash_line_id = c.id AND rl.revoked_at IS NOT NULL)
  );

DROP TRIGGER IF EXISTS payment_link_cash;
CREATE TRIGGER payment_link_cash
BEFORE INSERT ON payment_link
WHEN NOT EXISTS (
  SELECT 1 FROM posted_cash c
  JOIN ledger_event e ON e.id = c.event_id
  WHERE c.id = NEW.cash_line_id AND c.project_id = NEW.project_id AND c.amount_cent < 0
    AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses = c.event_id AND r.state = 'posted')
)
OR EXISTS (SELECT 1 FROM ledger_event t WHERE t.id = NEW.target_event_id AND t.project_id <> NEW.project_id)
OR (
  (SELECT COALESCE(SUM(l.linked_cent), 0) FROM payment_link l WHERE l.cash_line_id = NEW.cash_line_id AND l.revoked_at IS NULL)
  + COALESCE((SELECT SUM(pr.amount_cent) FROM v2_prepay_refund pr
              WHERE pr.source_cash_line_id = NEW.cash_line_id
                AND NOT EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses = pr.refund_event_id AND r.state = 'posted')), 0)
  + NEW.linked_cent
) > (
  SELECT -c.amount_cent FROM cash_line c WHERE c.id = NEW.cash_line_id
)
BEGIN
  SELECT RAISE(ABORT, 'payment link exceeds outgoing payment or project');
END;

CREATE TRIGGER IF NOT EXISTS v2_prepay_refund_guard
BEFORE INSERT ON v2_prepay_refund
WHEN NOT EXISTS (
  SELECT 1 FROM v_prepay_paid vp
  WHERE vp.cash_line_id = NEW.source_cash_line_id
    AND vp.project_id = NEW.project_id
    AND vp.unapplied_cent >= NEW.amount_cent
)
BEGIN
  SELECT RAISE(ABORT, 'prepay refund exceeds unapplied balance');
END;
