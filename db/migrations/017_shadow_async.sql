-- 迁移 017：m21307 §22 影子评测必须独立于用户响应。
-- 013 的影子是「同步等候选跑完再返回」：候选 20 秒超时就会让用户白等 20 秒，
-- 违反工单「主结果应先返回，候选不得改答案或增加流水」，也无法回答「用户何时看到结果、
-- 候选何时结束」这两个时刻。本迁移只加观测列，不改既有行：
--   user_seen_ms —— 主路径（用户实际看到的答案）产出耗时，与候选无关；
--   done_at      —— 候选真正结束（返回/超时/失败）的时刻，用于与用户时刻做差；
--   state        —— logged 已对齐 / timeout 候选超时 / error 候选失败 / dropped 过载丢弃。
ALTER TABLE llm_shadow_log ADD COLUMN user_seen_ms REAL;
ALTER TABLE llm_shadow_log ADD COLUMN done_at TEXT;
ALTER TABLE llm_shadow_log ADD COLUMN state TEXT NOT NULL DEFAULT 'logged'
  CHECK(state IN('pending','logged','timeout','error','dropped'));
CREATE INDEX ix_shadow_state ON llm_shadow_log(state);
