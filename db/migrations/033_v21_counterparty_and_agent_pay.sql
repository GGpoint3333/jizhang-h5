CREATE TABLE v2_counterparty_lot (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  lot_no TEXT NOT NULL,
  lot_kind TEXT NOT NULL CHECK (lot_kind IN ('deposit_out','bond_out','loan_out','agent_payable')),
  direction TEXT NOT NULL CHECK (direction = CASE WHEN lot_kind='agent_payable' THEN 'payable' ELSE 'receivable' END),
  counterparty TEXT NOT NULL CHECK (length(trim(counterparty)) > 0),
  due_date TEXT CHECK (due_date IS NULL OR (length(due_date)=10 AND date(due_date) IS due_date)),
  repay_to TEXT,
  source_event_id INTEGER NOT NULL REFERENCES ledger_event(id),
  principal_cent INTEGER NOT NULL CHECK (principal_cent BETWEEN 1 AND 9007199254740991),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','settled')),
  created_by INTEGER NOT NULL REFERENCES app_user(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (project_id, lot_no),
  UNIQUE (project_id, id)
) STRICT;

CREATE INDEX idx_v2_cp_lot_source ON v2_counterparty_lot(source_event_id);

-- 扩展调整单类型和单笔预付参考信息，保留调整单、预付退款和账本关联。
CREATE TEMP TABLE migration_033_refunds AS SELECT * FROM v2_prepay_refund;
DROP TRIGGER payment_link_cash;
DROP TRIGGER v2_reverse_prepay_refund_guard;
DROP VIEW v_prepay_paid;
DROP TABLE v2_prepay_refund;

CREATE TABLE v2_adjustment_new (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  kind TEXT NOT NULL DEFAULT 'prepay_undo' CHECK(kind IN ('prepay_undo','writeoff_undo','reversal','prepay','standalone_payment','refund','income','counterparty_out','counterparty_return','agent_repay')),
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
  source_cash_line_id INTEGER REFERENCES cash_line(id),
  contract_total_cent INTEGER CHECK (contract_total_cent IS NULL OR (kind='prepay' AND contract_total_cent > 0)),
  item_summary TEXT CHECK (item_summary IS NULL OR kind='prepay'),
  counterparty_kind TEXT CHECK (counterparty_kind IS NULL OR counterparty_kind IN ('deposit_out','bond_out','loan_out')),
  counterparty_lot_id INTEGER REFERENCES v2_counterparty_lot(id),
  due_date TEXT CHECK (due_date IS NULL OR (length(due_date)=10 AND date(due_date) IS due_date)),
  repay_to TEXT,
  agent_payer TEXT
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
  OR NEW.contract_total_cent IS NOT OLD.contract_total_cent
  OR NEW.item_summary IS NOT OLD.item_summary
  OR NEW.counterparty_kind IS NOT OLD.counterparty_kind
  OR NEW.counterparty_lot_id IS NOT OLD.counterparty_lot_id
  OR NEW.due_date IS NOT OLD.due_date
  OR NEW.repay_to IS NOT OLD.repay_to
  OR NEW.agent_payer IS NOT OLD.agent_payer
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
FROM migration_033_refunds;
DROP TABLE migration_033_refunds;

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

CREATE TABLE v2_counterparty_settle (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  lot_id INTEGER NOT NULL,
  settle_event_id INTEGER NOT NULL UNIQUE REFERENCES ledger_event(id),
  amount_cent INTEGER NOT NULL CHECK (amount_cent BETWEEN 1 AND 9007199254740991),
  created_by INTEGER NOT NULL REFERENCES app_user(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (project_id, lot_id) REFERENCES v2_counterparty_lot(project_id, id)
) STRICT;

CREATE INDEX idx_v2_cp_settle_lot ON v2_counterparty_settle(project_id, lot_id);

CREATE VIEW v2_counterparty_balance AS
SELECT lot.*,
  lot.principal_cent - COALESCE((
    SELECT SUM(s.amount_cent)
    FROM v2_counterparty_settle s
    WHERE s.project_id=lot.project_id AND s.lot_id=lot.id
      AND NOT EXISTS (
        SELECT 1 FROM ledger_event r WHERE r.reverses=s.settle_event_id AND r.state='posted'
      )
  ), 0) AS outstanding_cent
FROM v2_counterparty_lot lot
WHERE NOT EXISTS (
  SELECT 1 FROM ledger_event r WHERE r.reverses=lot.source_event_id AND r.state='posted'
);

CREATE TRIGGER v2_cp_lot_guard
BEFORE INSERT ON v2_counterparty_lot
BEGIN
  SELECT CASE WHEN NEW.status <> 'open' OR NOT EXISTS (
    SELECT 1 FROM ledger_event e
    WHERE e.id=NEW.source_event_id AND e.project_id=NEW.project_id AND e.state='posted' AND e.kind<>'reverse'
      AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses=e.id AND r.state='posted')
  ) THEN RAISE(ABORT, 'COUNTERPARTY_SOURCE') END;
  SELECT CASE WHEN NEW.direction='receivable' AND (
    EXISTS(SELECT 1 FROM v2_counterparty_lot b WHERE b.source_event_id=NEW.source_event_id AND b.direction='receivable')
    OR NOT EXISTS (
      SELECT 1 FROM ledger_event e WHERE e.id=NEW.source_event_id AND (
        (e.kind='pay_only' AND NOT EXISTS(SELECT 1 FROM allocation a WHERE a.event_id=e.id AND a.basis='cost')
          AND -NEW.principal_cent=COALESCE((SELECT SUM(c.amount_cent) FROM posted_cash c WHERE c.event_id=e.id),0))
        OR (e.kind='cost_only' AND NEW.lot_kind='bond_out'
          AND NOT EXISTS(SELECT 1 FROM item_line i WHERE i.event_id=e.id)
          AND EXISTS(SELECT 1 FROM allocation a WHERE a.event_id=e.id AND a.basis='cost' AND a.total_cent=0))
      )
    )
  ) THEN RAISE(ABORT, 'COUNTERPARTY_SOURCE') END;
  SELECT CASE WHEN NEW.lot_kind='agent_payable' AND NEW.principal_cent > (
    COALESCE((SELECT SUM(a.total_cent) FROM allocation a
              WHERE a.event_id=NEW.source_event_id AND a.basis='cost'), 0)
    + COALESCE((SELECT SUM(b.principal_cent) FROM v2_counterparty_lot b
                WHERE b.source_event_id=NEW.source_event_id AND b.lot_kind='bond_out'
                  AND EXISTS(SELECT 1 FROM ledger_event e WHERE e.id=b.source_event_id AND e.kind='cost_only')
                  AND NOT EXISTS(SELECT 1 FROM item_line i WHERE i.event_id=b.source_event_id)), 0)
    - COALESCE((SELECT SUM(l.linked_cent) FROM payment_link l WHERE l.target_event_id=NEW.source_event_id AND l.revoked_at IS NULL), 0)
    - COALESCE((SELECT SUM(l.principal_cent) FROM v2_counterparty_lot l
                WHERE l.source_event_id=NEW.source_event_id AND l.lot_kind='agent_payable'), 0)
  ) THEN RAISE(ABORT, 'COUNTERPARTY_AGENT_LIMIT') END;
END;

CREATE TRIGGER v2_cp_settle_guard
BEFORE INSERT ON v2_counterparty_settle
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM v2_counterparty_balance b
    JOIN ledger_event e ON e.id=NEW.settle_event_id AND e.project_id=b.project_id
    WHERE b.id=NEW.lot_id AND b.project_id=NEW.project_id AND e.state='posted'
      AND e.kind<>'reverse' AND e.id<>b.source_event_id
      AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses=e.id AND r.state='posted')
      AND NEW.amount_cent=COALESCE((SELECT SUM(c.amount_cent)
        FROM posted_cash c WHERE c.event_id=e.id AND c.project_id=b.project_id), 0)
        * CASE WHEN b.direction='receivable' THEN 1 ELSE -1 END
      AND NOT EXISTS (SELECT 1 FROM allocation a WHERE a.event_id=e.id AND a.basis='cost')
      AND NOT EXISTS (SELECT 1 FROM payment_link pl JOIN cash_line c ON c.id=pl.cash_line_id
        WHERE c.event_id=e.id AND pl.revoked_at IS NULL)
  ) THEN RAISE(ABORT, 'COUNTERPARTY_SETTLEMENT_SOURCE') END;
  SELECT CASE WHEN NEW.amount_cent > (
    SELECT outstanding_cent FROM v2_counterparty_balance WHERE id=NEW.lot_id AND project_id=NEW.project_id
  ) THEN RAISE(ABORT, 'COUNTERPARTY_OVERAPPLY') END;
END;

CREATE TRIGGER v2_cp_settle_status
AFTER INSERT ON v2_counterparty_settle
BEGIN
  UPDATE v2_counterparty_lot SET status=CASE WHEN (
    SELECT outstanding_cent FROM v2_counterparty_balance WHERE id=NEW.lot_id
  )=0 THEN 'settled' ELSE 'open' END
  WHERE id=NEW.lot_id;
END;

CREATE TRIGGER v2_cp_reverse_settle
AFTER UPDATE OF state ON ledger_event
WHEN OLD.state<>'posted' AND NEW.state='posted' AND NEW.kind='reverse'
BEGIN
  UPDATE v2_counterparty_lot SET status='open' WHERE id IN (
    SELECT lot_id FROM v2_counterparty_settle WHERE settle_event_id=NEW.reverses
  );
END;

CREATE TRIGGER v2_cp_reverse_source_guard
BEFORE UPDATE OF state ON ledger_event
WHEN OLD.state<>'posted' AND NEW.state='posted' AND NEW.kind='reverse' AND EXISTS (
  SELECT 1 FROM v2_counterparty_lot lot
  JOIN v2_counterparty_settle s ON s.project_id=lot.project_id AND s.lot_id=lot.id
  WHERE lot.source_event_id=NEW.reverses
    AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses=s.settle_event_id AND r.state='posted')
)
BEGIN
  SELECT RAISE(ABORT, 'COUNTERPARTY_SETTLEMENT_EXISTS');
END;

CREATE TRIGGER v2_cp_settle_no_update
BEFORE UPDATE ON v2_counterparty_settle
BEGIN
  SELECT RAISE(ABORT, 'COUNTERPARTY_IMMUTABLE');
END;

CREATE TRIGGER v2_cp_settle_no_delete
BEFORE DELETE ON v2_counterparty_settle
BEGIN
  SELECT RAISE(ABORT, 'COUNTERPARTY_IMMUTABLE');
END;

CREATE TRIGGER v2_cp_lot_no_update
BEFORE UPDATE ON v2_counterparty_lot
WHEN NEW.id<>OLD.id OR NEW.project_id<>OLD.project_id OR NEW.lot_no<>OLD.lot_no
  OR NEW.lot_kind<>OLD.lot_kind OR NEW.direction<>OLD.direction OR NEW.counterparty<>OLD.counterparty
  OR NEW.due_date IS NOT OLD.due_date OR NEW.repay_to IS NOT OLD.repay_to
  OR NEW.source_event_id<>OLD.source_event_id OR NEW.principal_cent<>OLD.principal_cent
  OR NEW.created_by<>OLD.created_by OR NEW.created_at<>OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'COUNTERPARTY_IMMUTABLE');
END;

CREATE TRIGGER v2_cp_lot_no_delete
BEFORE DELETE ON v2_counterparty_lot
BEGIN
  SELECT RAISE(ABORT, 'COUNTERPARTY_IMMUTABLE');
END;

DROP TRIGGER payment_link_target;
CREATE TRIGGER payment_link_target
BEFORE INSERT ON payment_link
WHEN NOT EXISTS (
  SELECT 1 FROM ledger_event t
  JOIN posted_allocation a ON a.event_id = t.id AND a.basis = 'cost'
  WHERE t.id = NEW.target_event_id AND t.state = 'posted'
    AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses = t.id AND r.state = 'posted')
)
OR (
  SELECT COALESCE(SUM(l.linked_cent), 0) FROM payment_link l WHERE l.target_event_id = NEW.target_event_id AND l.revoked_at IS NULL
) + NEW.linked_cent > (
  SELECT COALESCE((SELECT payable_cent + written_off_cent FROM v_payable WHERE target_event_id=NEW.target_event_id), 0)
)
BEGIN
  SELECT RAISE(ABORT, 'payment link exceeds target cost or target reversed/not posted');
END;

-- 2. 重建视图，仅计有效关联（revoked_at IS NULL），并排除已冲销原单
DROP VIEW v_payable;
CREATE VIEW v_payable AS
SELECT t.project_id, t.id AS target_event_id, t.business_date, d.business_no, d.counterparty,
  (SELECT COALESCE(SUM(a.amount_cent),0) FROM posted_allocation a WHERE a.event_id=t.id AND a.basis='cost') AS cost_cent,
  (SELECT COALESCE(SUM(l.linked_cent),0) FROM payment_link l WHERE l.target_event_id=t.id AND l.revoked_at IS NULL) AS written_off_cent,
  (SELECT COALESCE(SUM(a.amount_cent),0) FROM posted_allocation a WHERE a.event_id=t.id AND a.basis='cost')
    - (SELECT COALESCE(SUM(l.linked_cent),0) FROM payment_link l WHERE l.target_event_id=t.id AND l.revoked_at IS NULL) - COALESCE((SELECT SUM(cp.principal_cent) FROM v2_counterparty_lot cp
        WHERE cp.source_event_id=t.id AND cp.lot_kind='agent_payable'),0) AS payable_cent
FROM ledger_event t
JOIN business_doc d ON d.id = t.doc_id
JOIN posted_allocation a0 ON a0.event_id = t.id AND a0.basis = 'cost'
WHERE t.state = 'posted'
  AND t.kind IN ('expense', 'cost_only')
  AND NOT EXISTS (SELECT 1 FROM v2_counterparty_lot cp WHERE cp.source_event_id=t.id AND cp.lot_kind='bond_out' AND cp.direction='receivable')
  AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses = t.id AND r.state = 'posted')
GROUP BY t.id;

DROP VIEW IF EXISTS v_open_doc;
CREATE VIEW v_open_doc AS
SELECT a.project_id, e.id AS event_id, d.business_no, e.business_date, d.counterparty, e.payee,
       a.total_cent AS cost_cent,
       (SELECT COALESCE(SUM(pl.linked_cent),0) FROM payment_link pl WHERE pl.target_event_id=e.id AND pl.revoked_at IS NULL)  + COALESCE((SELECT SUM(cp.principal_cent) FROM v2_counterparty_lot cp
           WHERE cp.source_event_id=e.id AND cp.lot_kind='agent_payable'),0) AS linked_cent
FROM ledger_event e
JOIN business_doc d ON d.id=e.doc_id
JOIN allocation a ON a.event_id=e.id AND a.basis='cost'
WHERE e.state='posted'
  AND e.kind IN ('expense', 'cost_only')
  AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses = e.id AND r.state = 'posted');

-- 往来退回使用正向现金事件，业务性质仍由核销关系决定，不能用于收入发票。
CREATE TRIGGER v2_cp_invoice_guard BEFORE INSERT ON invoice_match
WHEN EXISTS (
  SELECT 1 FROM cash_line c JOIN v2_counterparty_settle s ON s.settle_event_id=c.event_id
  WHERE c.id=NEW.cash_line_id
)
BEGIN
  SELECT RAISE(ABORT, 'COUNTERPARTY_SETTLEMENT_SOURCE');
END;

CREATE TRIGGER v2_cp_payment_link_guard BEFORE INSERT ON payment_link
WHEN EXISTS (
  SELECT 1 FROM cash_line c
  WHERE c.id=NEW.cash_line_id AND (
    EXISTS(SELECT 1 FROM v2_counterparty_settle s WHERE s.settle_event_id=c.event_id)
    OR EXISTS(SELECT 1 FROM v2_counterparty_lot b WHERE b.source_event_id=c.event_id AND b.direction='receivable')
  )
)
BEGIN
  SELECT RAISE(ABORT, 'COUNTERPARTY_SETTLEMENT_SOURCE');
END;
