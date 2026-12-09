-- 迁移 013：影子模式（m14807 规格第四节）。
-- 影子模式下新解析（模型+规则+校验）只在后台算一遍并把「旧答案 vs 新答案」落日志，
-- 不改变用户看到的答案、也不写任何账本；用于上线前对照，确认新解析确有改善再切换。
ALTER TABLE model_config ADD COLUMN shadow INTEGER NOT NULL DEFAULT 0 CHECK(shadow IN(0,1));

-- 影子对照日志：一条解析请求一行，记录两套输出的关键字段对比与耗时。
CREATE TABLE llm_shadow_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  project_id INTEGER,
  actor_id INTEGER,
  mode TEXT NOT NULL CHECK(mode IN('record','query')),
  text_redacted TEXT NOT NULL,
  old_source TEXT NOT NULL,
  new_source TEXT NOT NULL,
  old_fields TEXT NOT NULL CHECK(json_valid(old_fields)),
  new_fields TEXT NOT NULL CHECK(json_valid(new_fields)),
  agree INTEGER NOT NULL CHECK(agree IN(0,1)),
  diff_json TEXT CHECK(diff_json IS NULL OR json_valid(diff_json)),
  old_ms REAL,
  new_ms REAL
) STRICT;
CREATE INDEX ix_shadow_at ON llm_shadow_log(at);
