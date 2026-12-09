-- 011_draft_status：草稿入账状态查询指标（m09371 ③「刚才这条入账了吗」）。
INSERT OR IGNORE INTO metric_def(code,title,unit,action_required,template_key)
VALUES ('draft_status','草稿入账状态','none','query','draft_status');
