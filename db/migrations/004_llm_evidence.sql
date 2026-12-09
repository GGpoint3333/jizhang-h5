-- 工单整改：单次请求的解析来源与回退原因（页面上用 requestId 串联可查证据）
ALTER TABLE llm_run ADD COLUMN parse_source TEXT;      -- model | mock | fallback
ALTER TABLE llm_run ADD COLUMN fallback_reason TEXT;   -- ok | MODEL_GATEWAY | MODEL_PARSE
