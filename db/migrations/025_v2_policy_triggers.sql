-- M1 (Q-D07/Q-D08/Q-D17): 允许由 M13/v2_project_role 授权的项目老板(owner)或项目财务(finance)以及超管(admin)作为 ledger_event.actor_id 过账。
-- 保留原 schema.sql 逐字节不变，通过迁移更新触发器；非授权角色(manager/site/employee)仍被数据库触发器拒绝。

DROP TRIGGER IF EXISTS posting_domain;
CREATE TRIGGER posting_domain BEFORE INSERT ON ledger_event WHEN
  NOT EXISTS(
    SELECT 1 FROM app_user u
    WHERE u.id = NEW.actor_id AND u.active = 1
      AND (
        u.global_role <> 'owner'
        OR EXISTS(
          SELECT 1 FROM v2_project_role r
          WHERE r.user_id = u.id AND r.project_id = NEW.project_id AND r.role IN ('owner', 'finance')
        )
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'read-only or inactive');
END;

DROP TRIGGER IF EXISTS check_poster_role;
CREATE TRIGGER check_poster_role BEFORE UPDATE OF state ON ledger_event WHEN NEW.state = 'posted' AND NOT EXISTS(
  SELECT 1 FROM app_user u
  WHERE u.id = NEW.actor_id AND u.active = 1
    AND (
      u.global_role IN ('admin', 'finance')
      OR EXISTS(
        SELECT 1 FROM v2_project_role r
        WHERE r.user_id = u.id AND r.project_id = NEW.project_id AND r.role IN ('owner', 'finance')
      )
      OR (
        NEW.kind IN ('expense', 'reclass')
        AND ((u.global_role = 'material' AND NEW.entry_domain = 'material') OR (u.global_role = 'field' AND NEW.entry_domain IN ('labor', 'machine')))
        AND (
          (NEW.kind = 'reclass' AND EXISTS(SELECT 1 FROM business_doc d JOIN membership m ON m.project_id = d.project_id AND m.user_id = NEW.actor_id WHERE d.id = NEW.doc_id AND d.recorder = NEW.actor_id))
          OR EXISTS(SELECT 1 FROM account_grant g JOIN cash_line c ON c.project_id = g.project_id AND c.account_id = g.account_id WHERE c.event_id = NEW.id AND g.user_id = u.id AND g.can_post = 1)
        )
      )
    )
)
BEGIN
  SELECT RAISE(ABORT, 'posting role or domain denied');
END;
