-- m25923：把「预付款」与普通「仅支付」区分开。
-- 之前 v_prepay_paid 把每一笔 pay_only 都当成预付款，导致「还有多少预付款可以抵扣」把
-- 还旧欠、付结算款也算进去。这里给事件加显式标记，只有标记为预付的现金行才进可用额。
ALTER TABLE ledger_event ADD COLUMN is_prepay INTEGER NOT NULL DEFAULT 0 CHECK (is_prepay IN (0,1));

DROP VIEW IF EXISTS v_prepay_paid;
CREATE VIEW v_prepay_paid AS
SELECT c.project_id, c.id AS cash_line_id, c.event_id, c.amount_cent,
  (-c.amount_cent) - COALESCE(SUM(l.linked_cent), 0) AS unapplied_cent
FROM posted_cash c
JOIN ledger_event e ON e.id = c.event_id
LEFT JOIN payment_link l ON l.cash_line_id = c.id
WHERE e.is_prepay = 1
GROUP BY c.id;
