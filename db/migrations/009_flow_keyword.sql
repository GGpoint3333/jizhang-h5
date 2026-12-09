-- 009_flow_keyword: 新增「按名目现金收支」指标（flow_keyword），用于「竞标报名费支出多少钱」按名目聚合现金收支。
INSERT OR IGNORE INTO metric_def (code, title, unit, action_required, template_key)
VALUES ('flow_keyword', '按名目现金收支', 'cent', 'summary', 'cash_flow_by_keyword');