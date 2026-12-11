-- 扩展调整单类型。迁移事务内保留原调整单、退款绑定及账本关联。
CREATE TEMP TABLE migration_031_refunds AS SELECT * FROM v2_prepay_refund;
DROP TRIGGER payment_link_cash;
DROP TRIGGER v2_reverse_prepay_refund_guard;
DROP VIEW v_prepay_paid;
DROP TABLE v2_prepay_refund;

CREATE TABLE v2_adjustment_new (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  kind TEXT NOT NULL DEFAULT 'prepay_undo' CHECK(kind IN ('prepay_undo','writeoff_undo','reversal','prepay','standalone_payment','refund','income')),
  draft_id INTEGER REFERENCES v2_draft(id),
  target_event_id INTEGER REFERENCES ledger_event(id),
  link_id INTEGER REFERENCES payment_link(id),
  amount_cent INTEGER CHECK(amount_cent IS NULL OR amount_cent > 0),
  account_id INTEGER REFERENCES cash_account(id),
  pay_date TEXT CHECK(pay_date IS NULL OR (length(pay_date)=10 AND date(pay_date) IS pay_date)),
  counterparty TEXT,
  payee TEXT,
  requested_by INTEGER NOT NULL REFERENCES app_user(id),
  reason TEXT NOT NULL CHECK(length(trim(reason)) > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  reviewed_by INTEGER REFERENCES app_user(id),
  reviewer_role TEXT CHECK(reviewer_role IS NULL OR reviewer_role IN ('owner','admin')),
  self_approved INTEGER NOT NULL DEFAULT 0 CHECK(self_approved IN (0,1)),
  review_note TEXT,
  receipt_json TEXT CHECK(receipt_json IS NULL OR json_valid(receipt_json)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT,
  source_cash_line_id INTEGER REFERENCES cash_line(id)
) STRICT;

INSERT INTO v2_adjustment_new (
  id, project_id, kind, draft_id, target_event_id, link_id, amount_cent, account_id, pay_date,
  counterparty, payee, requested_by, reason, status, reviewed_by, reviewer_role, self_approved,
  review_note, receipt_json, created_at, reviewed_at, source_cash_line_id
)
SELECT id, project_id, kind, draft_id, target_event_id, link_id, amount_cent, account_id, pay_date,
  counterparty, payee, requested_by, reason, status, reviewed_by, reviewer_role, self_approved,
  review_note, receipt_json, created_at, reviewed_at, source_cash_line_id
FROM v2_adjustment;
DROP TABLE v2_adjustment;
ALTER TABLE v2_adjustment_new RENAME TO v2_adjustment;

CREATE INDEX v2_adjustment_pending ON v2_adjustment(project_id, status);
CREATE UNIQUE INDEX uniq_adj_pending_rev ON v2_adjustment(kind, target_event_id) WHERE status = 'pending' AND target_event_id IS NOT NULL;
CREATE UNIQUE INDEX uniq_adj_link ON v2_adjustment(link_id) WHERE link_id IS NOT NULL AND status IN ('pending', 'approved');

CREATE TRIGGER v2_adj_no_delete
BEFORE DELETE ON v2_adjustment
BEGIN
  SELECT RAISE(ABORT, 'v2_adjustment is append-only');
END;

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

CREATE TRIGGER v2_adj_approver
BEFORE UPDATE OF status ON v2_adjustment
WHEN NEW.status IN ('approved', 'rejected') AND (
  NEW.reviewed_by IS NULL
  OR NEW.reviewer_role NOT IN ('owner', 'admin')
  OR (NEW.reviewer_role = 'admin' AND NOT EXISTS(SELECT 1 FROM app_user u WHERE u.id = NEW.reviewed_by AND u.global_role = 'admin' AND u.active = 1))
  OR (NEW.reviewer_role = 'owner' AND NOT EXISTS(SELECT 1 FROM v2_project_role r WHERE r.user_id = NEW.reviewed_by AND r.project_id = NEW.project_id AND r.role = 'owner'))
  OR NEW.self_approved <> (CASE WHEN NEW.reviewed_by = OLD.requested_by THEN 1 ELSE 0 END)
)
BEGIN
  SELECT RAISE(ABORT, 'only owner or admin can decide adjustment');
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

INSERT INTO v2_prepay_refund (id, project_id, adjustment_id, source_cash_line_id, refund_event_id, amount_cent, created_at)
SELECT id, project_id, adjustment_id, source_cash_line_id, refund_event_id, amount_cent, created_at
FROM migration_031_refunds;
DROP TABLE migration_031_refunds;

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

-- 030: V4-NEW-1 禁止在存在有效预付退款（refund_event_id 未冲销）时直接冲销源预付单

CREATE TRIGGER IF NOT EXISTS v2_reverse_prepay_refund_guard
BEFORE INSERT ON ledger_event
WHEN NEW.kind = 'reverse' AND NEW.reverses IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM cash_line c
    JOIN v2_prepay_refund pr ON pr.source_cash_line_id = c.id
    WHERE c.event_id = NEW.reverses
      AND NOT EXISTS (
        SELECT 1 FROM ledger_event r
        WHERE r.reverses = pr.refund_event_id AND r.state = 'posted'
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'REFUND_EXISTS: reverse active prepay refund before reversing source prepay');
END;
