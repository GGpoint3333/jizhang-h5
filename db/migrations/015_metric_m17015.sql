-- 迁移 015：m17015 新增两个可落库的指标口径。
-- outflow = 实际付款汇总（按付款业务日期，不含收入与账户间转账）
-- settlement_unpaid = 已确认未付款（已确认结算额 − 明确关联的付款）
-- 说明：澄清类（clarify_cost_vs_paid / clarify_settle）与「无法核对」不新增枚举，
-- 落库时归为 metric_code='unresolved' / result_state='ambiguous' 与 'missing'，
-- 对外返回仍保留真实口径与 pending，详见 lib/gateway.mjs queryAsk 的持久化映射。
INSERT OR IGNORE INTO metric_def(code,title,unit,action_required,template_key) VALUES
 ('outflow','实际付款汇总','cent','summary','actual_payment_outflow'),
 ('settlement_unpaid','已确认未付款','cent','summary','confirmed_settlement_unpaid');
