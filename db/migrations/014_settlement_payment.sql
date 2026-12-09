-- 迁移 014：结算关联付款（m17015 第二节 B-qry-15）。
-- 「已确认未付款」必须由「已确认结算额 − 明确关联到该结算的付款」算出；
-- 没有关联行时不能拿全项目付款冲减，也不能把未确认参考额当成欠款。
CREATE TABLE settlement_payment (
  id INTEGER PRIMARY KEY,
  settlement_id INTEGER NOT NULL REFERENCES settlement,
  cash_line_id INTEGER NOT NULL REFERENCES cash_line,
  linked_cent INTEGER NOT NULL CHECK(linked_cent>0),
  actor_id INTEGER NOT NULL REFERENCES app_user,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(settlement_id,cash_line_id)
) STRICT;
CREATE INDEX ix_settle_pay ON settlement_payment(settlement_id);
