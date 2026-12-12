ALTER TABLE model_config ADD COLUMN provider_type TEXT NOT NULL
  DEFAULT 'openai_compatible' CHECK (provider_type='openai_compatible');
ALTER TABLE model_config ADD COLUMN timeout_ms INTEGER NOT NULL
  DEFAULT 5000 CHECK (timeout_ms BETWEEN 1000 AND 5000);

ALTER TABLE v2_query_context ADD COLUMN intent_json TEXT
  CHECK (intent_json IS NULL OR json_valid(intent_json));
ALTER TABLE v2_query_context ADD COLUMN confirmed_at TEXT;

ALTER TABLE llm_run ADD COLUMN latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms>=0);
ALTER TABLE llm_run ADD COLUMN token_in INTEGER CHECK (token_in IS NULL OR token_in>=0);
ALTER TABLE llm_run ADD COLUMN token_out INTEGER CHECK (token_out IS NULL OR token_out>=0);
