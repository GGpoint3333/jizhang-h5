-- 迁移 016：m21307 §12 付款核销关联 + §16 草稿确认防重。
-- 1) payment_link：把「一笔实际付款现金行」关联到「被核销的原单事件」。
--    付款记录保存现金事实（cash_line 不变），核销记录说明这笔钱抵了哪张单（本表）。
--    一次付款可分给多张单（多行不同 target），一张单可分次支付（多行不同 cash_line）。
--    解除关联＝删本表行，绝不动 cash_line（撤销核销不再改变现金）。
-- 2) ledger_event.draft_id：由草稿确认产生的事件绑定草稿 id，用唯一（部分）索引保证
--    「同一草稿最多入账一次」，堵住「同一草稿不同 requestKey 并发双写」的洞（request_key 只按 key 去重）。
--    SQLite 不能对已建表 ADD COLUMN 直接加 UNIQUE，故建唯一索引。
-- 3) 视图 v_payable/v_prepay_paid：原单待核销额、预付已抵扣额，供查账与核销前校验。
-- 语义蓝本参考 ERPNext payment_entry_reference.allocated_amount / outstanding_amount（GPL-3.0，仅借语义不搬代码）。

CREATE TABLE IF NOT EXISTS payment_link (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  cash_line_id INTEGER NOT NULL REFERENCES cash_line(id),
  target_event_id INTEGER NOT NULL REFERENCES ledger_event(id),
  linked_cent INTEGER NOT NULL CHECK(linked_cent > 0),
  actor_id INTEGER NOT NULL REFERENCES app_user(id),
  created_at TEXT NOT NULL,
  UNIQUE(cash_line_id, target_event_id)
) STRICT;

-- 关联的现金行必须是「本项目、已入账、向外付款」（amount_cent<0）；且与目标单同项目。
-- 校验付款侧剩余额：同一现金行累计关联不得超过该笔付款额。
CREATE TRIGGER IF NOT EXISTS payment_link_cash
BEFORE INSERT ON payment_link
WHEN NOT EXISTS (
  SELECT 1 FROM posted_cash c
  JOIN ledger_event e ON e.id = c.event_id
  WHERE c.id = NEW.cash_line_id AND c.project_id = NEW.project_id AND c.amount_cent < 0
)
OR EXISTS (SELECT 1 FROM ledger_event t WHERE t.id = NEW.target_event_id AND t.project_id <> NEW.project_id)
OR (
  SELECT COALESCE(SUM(l.linked_cent), 0) FROM payment_link l WHERE l.cash_line_id = NEW.cash_line_id
) + NEW.linked_cent > (
  SELECT -c.amount_cent FROM cash_line c WHERE c.id = NEW.cash_line_id
)
BEGIN
  SELECT RAISE(ABORT, 'payment link exceeds outgoing payment or project');
END;

-- 目标必须是已入账、含成本口径的事件；核销前校验原单待核销额（成本 − 已关联付款）。
-- 只有明确给出应付依据（成本>0）的单才能被核销，且累计关联不得超过成本。
CREATE TRIGGER IF NOT EXISTS payment_link_target
BEFORE INSERT ON payment_link
WHEN NOT EXISTS (
  SELECT 1 FROM ledger_event t
  JOIN posted_allocation a ON a.event_id = t.id AND a.basis = 'cost'
  WHERE t.id = NEW.target_event_id AND t.state = 'posted'
)
OR (
  SELECT COALESCE(SUM(l.linked_cent), 0) FROM payment_link l WHERE l.target_event_id = NEW.target_event_id
) + NEW.linked_cent > (
  SELECT COALESCE(SUM(a.amount_cent), 0) FROM posted_allocation a WHERE a.event_id = NEW.target_event_id AND a.basis = 'cost'
)
BEGIN
  SELECT RAISE(ABORT, 'payment link exceeds target cost or target not posted/cost-bearing');
END;

-- 关联不可改（要改先删后插），防止核销额被悄悄篡改；删除走服务层带审计。
CREATE TRIGGER IF NOT EXISTS payment_link_immutable
BEFORE UPDATE ON payment_link
BEGIN
  SELECT RAISE(ABORT, 'payment link immutable, delete and re-link in audited transaction');
END;

CREATE INDEX IF NOT EXISTS idx_payment_link_target ON payment_link(target_event_id);
CREATE INDEX IF NOT EXISTS idx_payment_link_cash ON payment_link(cash_line_id);

-- ledger_event.draft_id：草稿确认产生的事件绑定草稿 id。已建表无法 ADD COLUMN 直接加 UNIQUE，
-- 用「部分唯一索引」保证同一非空 draft_id 的同一槽位只能有一条入账事件（NULL 不受约束，兼容直接 API 入账）。
-- m21307 §11：一句话可含多笔独立业务，主业务槽位 'main'，其余独立付款业务 'pay0'/'pay1'…
-- 唯一键取 (draft_id, draft_slot)：既允许同草稿多笔各入账一次，又挡住同槽位重复入账。
ALTER TABLE ledger_event ADD COLUMN draft_id INTEGER REFERENCES entry_draft(id);
ALTER TABLE ledger_event ADD COLUMN draft_slot TEXT NOT NULL DEFAULT 'main';
CREATE UNIQUE INDEX IF NOT EXISTS uniq_event_draft ON ledger_event(draft_id, draft_slot) WHERE draft_id IS NOT NULL;

-- 原单待核销视图：成本口径总额、已核销（关联付款）额、剩余应付。无成本口径的单不出现。
CREATE VIEW IF NOT EXISTS v_payable AS
SELECT t.project_id, t.id AS target_event_id, t.business_date, d.business_no, d.counterparty,
  (SELECT COALESCE(SUM(a.amount_cent),0) FROM posted_allocation a WHERE a.event_id=t.id AND a.basis='cost') AS cost_cent,
  (SELECT COALESCE(SUM(l.linked_cent),0) FROM payment_link l WHERE l.target_event_id=t.id) AS written_off_cent,
  (SELECT COALESCE(SUM(a.amount_cent),0) FROM posted_allocation a WHERE a.event_id=t.id AND a.basis='cost')
    - (SELECT COALESCE(SUM(l.linked_cent),0) FROM payment_link l WHERE l.target_event_id=t.id) AS payable_cent
FROM ledger_event t
JOIN business_doc d ON d.id = t.doc_id
JOIN posted_allocation a0 ON a0.event_id = t.id AND a0.basis = 'cost'
WHERE t.state = 'posted'
GROUP BY t.id;

-- 付款现金行的抵扣去向：一张付款可分给多张原单，剩余额即未分配（预付可用额）。
CREATE VIEW IF NOT EXISTS v_prepay_paid AS
SELECT c.project_id, c.id AS cash_line_id, c.event_id, c.amount_cent,
  (-c.amount_cent) - COALESCE(SUM(l.linked_cent), 0) AS unapplied_cent
FROM posted_cash c
LEFT JOIN payment_link l ON l.cash_line_id = c.id
WHERE c.kind = 'pay_only' AND c.amount_cent < 0
GROUP BY c.id;
