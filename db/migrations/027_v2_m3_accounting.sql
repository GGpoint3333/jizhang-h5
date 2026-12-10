-- M3 迁移：
-- 1) payment_link 改为只增不删（禁止 DELETE，保留历史解除留痕 revoked_at/revoked_by/revoke_adjustment_id）
-- 2) 重建 v_payable / v_open_doc / v_prepay_paid（仅计未解除关联，排除已冲销事件；Q-D29 被冲销采购单的关联付款转为可用预付）
-- 3) v2_doc_meta 记录已过账单据的四态实付状态（known vs unstated，避免 K04/C6 压平与 K09 读 JSON）
-- 4) v2_adjustment 扩展支持 prepay_undo/writeoff_undo/reversal/prepay/standalone_payment/refund，仅老板/超管可审批（Q-D17）

-- 1. 先卸依赖视图，再将 payment_link 改为只增不删
DROP VIEW IF EXISTS v_payable;
DROP VIEW IF EXISTS v_open_doc;
DROP VIEW IF EXISTS v_prepay_paid;
DROP TRIGGER IF EXISTS payment_link_cash;
DROP TRIGGER IF EXISTS payment_link_target;
DROP TRIGGER IF EXISTS payment_link_immutable;
DROP TRIGGER IF EXISTS payment_link_no_delete;
DROP INDEX IF EXISTS idx_payment_link_target;
DROP INDEX IF EXISTS idx_payment_link_cash;

CREATE TABLE payment_link_new (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  cash_line_id INTEGER NOT NULL REFERENCES cash_line(id),
  target_event_id INTEGER NOT NULL REFERENCES ledger_event(id),
  linked_cent INTEGER NOT NULL CHECK(linked_cent > 0),
  actor_id INTEGER NOT NULL REFERENCES app_user(id),
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by INTEGER REFERENCES app_user(id),
  revoke_adjustment_id INTEGER
) STRICT;

INSERT INTO payment_link_new(id, project_id, cash_line_id, target_event_id, linked_cent, actor_id, created_at)
SELECT id, project_id, cash_line_id, target_event_id, linked_cent, actor_id, created_at FROM payment_link;

DROP TABLE payment_link;
ALTER TABLE payment_link_new RENAME TO payment_link;

CREATE UNIQUE INDEX uniq_payment_link_active ON payment_link(cash_line_id, target_event_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_payment_link_target ON payment_link(target_event_id);
CREATE INDEX idx_payment_link_cash ON payment_link(cash_line_id);

CREATE TRIGGER payment_link_no_delete
BEFORE DELETE ON payment_link
BEGIN
  SELECT RAISE(ABORT, 'payment_link is append-only');
END;

CREATE TRIGGER payment_link_immutable
BEFORE UPDATE ON payment_link
WHEN OLD.id <> NEW.id
  OR OLD.project_id <> NEW.project_id
  OR OLD.cash_line_id <> NEW.cash_line_id
  OR OLD.target_event_id <> NEW.target_event_id
  OR OLD.linked_cent <> NEW.linked_cent
  OR OLD.actor_id <> NEW.actor_id
  OR OLD.created_at <> NEW.created_at
  OR OLD.revoked_at IS NOT NULL
  OR NEW.revoked_at IS NULL
  OR NEW.revoked_by IS NULL
BEGIN
  SELECT RAISE(ABORT, 'payment link immutable except single revocation');
END;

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
  SELECT COALESCE(SUM(l.linked_cent), 0) FROM payment_link l WHERE l.cash_line_id = NEW.cash_line_id AND l.revoked_at IS NULL
) + NEW.linked_cent > (
  SELECT -c.amount_cent FROM cash_line c WHERE c.id = NEW.cash_line_id
)
BEGIN
  SELECT RAISE(ABORT, 'payment link exceeds outgoing payment or project');
END;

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
  SELECT COALESCE(SUM(a.amount_cent), 0) FROM posted_allocation a WHERE a.event_id = NEW.target_event_id AND a.basis = 'cost'
)
BEGIN
  SELECT RAISE(ABORT, 'payment link exceeds target cost or target reversed/not posted');
END;

-- 2. 重建视图，仅计有效关联（revoked_at IS NULL），并排除已冲销原单
CREATE VIEW v_payable AS
SELECT t.project_id, t.id AS target_event_id, t.business_date, d.business_no, d.counterparty,
  (SELECT COALESCE(SUM(a.amount_cent),0) FROM posted_allocation a WHERE a.event_id=t.id AND a.basis='cost') AS cost_cent,
  (SELECT COALESCE(SUM(l.linked_cent),0) FROM payment_link l WHERE l.target_event_id=t.id AND l.revoked_at IS NULL) AS written_off_cent,
  (SELECT COALESCE(SUM(a.amount_cent),0) FROM posted_allocation a WHERE a.event_id=t.id AND a.basis='cost')
    - (SELECT COALESCE(SUM(l.linked_cent),0) FROM payment_link l WHERE l.target_event_id=t.id AND l.revoked_at IS NULL) AS payable_cent
FROM ledger_event t
JOIN business_doc d ON d.id = t.doc_id
JOIN posted_allocation a0 ON a0.event_id = t.id AND a0.basis = 'cost'
WHERE t.state = 'posted'
  AND t.kind IN ('expense', 'cost_only')
  AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses = t.id AND r.state = 'posted')
GROUP BY t.id;

DROP VIEW IF EXISTS v_open_doc;
CREATE VIEW v_open_doc AS
SELECT a.project_id, e.id AS event_id, d.business_no, e.business_date, d.counterparty, e.payee,
       a.total_cent AS cost_cent,
       (SELECT COALESCE(SUM(pl.linked_cent),0) FROM payment_link pl WHERE pl.target_event_id=e.id AND pl.revoked_at IS NULL) AS linked_cent
FROM ledger_event e
JOIN business_doc d ON d.id=e.doc_id
JOIN allocation a ON a.event_id=e.id AND a.basis='cost'
WHERE e.state='posted'
  AND e.kind IN ('expense', 'cost_only')
  AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses = e.id AND r.state = 'posted');

DROP VIEW IF EXISTS v_prepay_paid;
CREATE VIEW v_prepay_paid AS
SELECT c.project_id, c.id AS cash_line_id, c.event_id, c.amount_cent,
  (-c.amount_cent) - COALESCE(SUM(CASE WHEN l.revoked_at IS NULL THEN l.linked_cent ELSE 0 END), 0) AS unapplied_cent
FROM posted_cash c
JOIN ledger_event e ON e.id = c.event_id
LEFT JOIN payment_link l ON l.cash_line_id = c.id
WHERE c.amount_cent < 0
  AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses = c.event_id AND r.state = 'posted')
  AND (
    e.is_prepay = 1
    OR EXISTS (SELECT 1 FROM payment_link rl WHERE rl.cash_line_id = c.id AND rl.revoked_at IS NOT NULL)
  )
GROUP BY c.id;

-- 3. 正式账单四态实付元数据（只读关系列，不读草稿 JSON）
CREATE TABLE IF NOT EXISTS v2_doc_meta (
  event_id INTEGER PRIMARY KEY REFERENCES ledger_event(id),
  draft_id INTEGER REFERENCES v2_draft(id),
  paid_state TEXT NOT NULL CHECK(paid_state IN ('known', 'unstated')),
  declared_paid_cent INTEGER CHECK(declared_paid_cent IS NULL OR declared_paid_cent >= 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

-- 为已存在的过账单据回填 v2_doc_meta（仅迁移历史已过账行）
INSERT OR IGNORE INTO v2_doc_meta(event_id, draft_id, paid_state, declared_paid_cent)
SELECT
  CAST(json_extract(d.receipt_json, '$.receipts[0].eventId') AS INTEGER),
  d.id,
  CASE WHEN json_type(d.candidate_json, '$.paidCent') = 'null' OR json_extract(d.candidate_json, '$.paidCent') IS NULL THEN 'unstated' ELSE 'known' END,
  CASE WHEN json_type(d.candidate_json, '$.paidCent') = 'null' OR json_extract(d.candidate_json, '$.paidCent') IS NULL THEN NULL ELSE CAST(json_extract(d.candidate_json, '$.paidCent') AS INTEGER) END
FROM v2_draft d
WHERE d.status = 'approved'
  AND json_extract(d.receipt_json, '$.receipts[0].eventId') IS NOT NULL;

-- 4. 统一调整单表 v2_adjustment（Q-D17: 老板/超管审批，可自批，只增不删，状态不可逆）
DROP INDEX IF EXISTS v2_adjustment_pending;
CREATE TABLE v2_adjustment_new (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  kind TEXT NOT NULL DEFAULT 'prepay_undo' CHECK(kind IN ('prepay_undo','writeoff_undo','reversal','prepay','standalone_payment','refund')),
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
  reviewed_at TEXT
) STRICT;

INSERT INTO v2_adjustment_new(id, project_id, kind, draft_id, link_id, requested_by, reason, status, reviewed_by, reviewer_role, self_approved, created_at)
SELECT
  a.id, a.project_id, 'prepay_undo', a.draft_id, a.link_id, a.requested_by, a.reason, a.status, a.reviewed_by,
  CASE
    WHEN a.reviewed_by IS NULL THEN NULL
    WHEN EXISTS(SELECT 1 FROM app_user u WHERE u.id = a.reviewed_by AND u.global_role = 'admin') THEN 'admin'
    ELSE 'owner'
  END,
  CASE WHEN a.reviewed_by IS NOT NULL AND a.reviewed_by = a.requested_by THEN 1 ELSE 0 END,
  a.created_at
FROM v2_adjustment a;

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
