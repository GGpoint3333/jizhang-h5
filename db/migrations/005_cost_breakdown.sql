-- 3.0 T02：metric_def 新增 cost_breakdown（一句摊开每项成本）种子。
-- 生产库已由 db/schema.sql 初始化，但 metric_def 无此条；本迁移 INSERT 之。
INSERT OR IGNORE INTO metric_def(code,title,unit,action_required,template_key) VALUES
 ('cost_breakdown','项目分类成本明细','cent','summary','cost_breakdown_by_category');