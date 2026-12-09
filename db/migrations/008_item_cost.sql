-- 008_item_cost: 新增「按材料成本」指标（item_cost），用于「防堵网花了多少成本」按材料名聚合成本金额。
INSERT OR IGNORE INTO metric_def (code, title, unit, action_required, template_key)
VALUES ('item_cost', '按材料成本', 'cent', 'summary', 'cost_by_item');