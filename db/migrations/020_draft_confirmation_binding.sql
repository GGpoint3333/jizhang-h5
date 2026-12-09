-- m27015 / A1-A3+C1：把「确认时的版本 + 最终字段指纹」持久化。
-- 确认响应丢失后，只有同一草稿、同一确认版本、同一内容的重试才返回原回执；
-- 切项目产生的新草稿用 superseded_by 指向后继，旧草稿不得再确认。
ALTER TABLE entry_draft ADD COLUMN confirmed_revision INTEGER;
ALTER TABLE entry_draft ADD COLUMN confirmation_hash TEXT;
ALTER TABLE entry_draft ADD COLUMN superseded_by INTEGER;
