-- 007_asr：真实语音闭环（3.0 复验整改）。
-- voice_config 增加本机 ASR 服务的 host/port；已有 006 库需补列（CREATE IF NOT EXISTS 不会给旧表加列）。
ALTER TABLE voice_config ADD COLUMN asr_host TEXT NOT NULL DEFAULT '127.0.0.1';
ALTER TABLE voice_config ADD COLUMN asr_port TEXT NOT NULL DEFAULT '5888';