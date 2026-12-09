-- m24193：①付款与实际收款方分离（付款日 / 旧单日 / 核销目标）；②确认回执持久化，供断网重试找回。
ALTER TABLE ledger_event ADD COLUMN payee TEXT;

ALTER TABLE entry_draft ADD COLUMN receipt_json TEXT CHECK(receipt_json IS NULL OR json_valid(receipt_json));
ALTER TABLE entry_draft ADD COLUMN confirmed_at TEXT;

-- 付款到期（未结清）原单视图：只列已 posted 且有成本分摊的事件，供「还哪笔旧欠」选择。
-- 成本总额取 allocation.total_cent（basis='cost'），不是 allocation_line.amount_cent。
CREATE VIEW IF NOT EXISTS v_open_doc AS
SELECT a.project_id, e.id AS event_id, d.business_no, e.business_date, d.counterparty, e.payee,
       a.total_cent AS cost_cent,
       (SELECT coalesce(sum(pl.linked_cent),0) FROM payment_link pl WHERE pl.target_event_id=e.id) AS linked_cent
FROM ledger_event e
JOIN business_doc d ON d.id=e.doc_id
JOIN allocation a ON a.event_id=e.id AND a.basis='cost'
WHERE e.state='posted';
