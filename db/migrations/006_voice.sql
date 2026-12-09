-- 006_voice：语音优先会话（3.0 T03/T04）。
-- 会话承载「说账/补充分段/纠错/回读/确认」状态机；事件按客户端标识去重。
-- 语音识别/播报资源若为受控自有服务则在此登记；未配置时不冒充语音交付（见 lib/voice.mjs）。

CREATE TABLE IF NOT EXISTS voice_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  provider TEXT,
  asr_endpoint TEXT,
  asr_key_ref TEXT,
  tts_endpoint TEXT,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1))
);

CREATE TABLE IF NOT EXISTS voice_session (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES app_user(id),
  project_id INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'record' CHECK(mode IN ('record','query')),
  state TEXT NOT NULL DEFAULT 'listening'
    CHECK(state IN ('waiting_input','listening','transcribing','parsing','awaiting_supplement','readback','awaiting_confirm','submitting','done','paused','failed','cancelled')),
  active_draft_id INTEGER REFERENCES entry_draft(id),
  query_context_json TEXT,
  event_seq INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS voice_event (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES voice_session(id),
  seq INTEGER NOT NULL,
  client_event_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'segment'
    CHECK(kind IN ('segment','supplement','correction','confirm_request','readback')),
  text_redacted TEXT NOT NULL DEFAULT '',
  fields_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(session_id, client_event_id),
  UNIQUE(session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_voice_session_user ON voice_session(user_id);
CREATE INDEX IF NOT EXISTS idx_voice_event_session ON voice_event(session_id, seq);