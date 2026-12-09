-- 迁移 003：大模型预设选择（preset_id）与思考开关（thinking_off）。
-- 兼容已应用 002 的生产库：仅 ADD COLUMN，不动既有数据。
ALTER TABLE model_config ADD COLUMN preset_id TEXT;
ALTER TABLE model_config ADD COLUMN thinking_off INTEGER NOT NULL DEFAULT 0 CHECK(thinking_off IN(0,1));
