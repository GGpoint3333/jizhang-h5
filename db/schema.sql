-- 工程记账 H5 数据库 v1。首次建库用；单机服务端，本地 SQLite >= 3.38。
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
BEGIN IMMEDIATE;
CREATE TABLE app_user (
 id INTEGER PRIMARY KEY, login_subject TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
 active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)), global_role TEXT NOT NULL REFERENCES role(code), UNIQUE(id,global_role), CHECK(global_role<>'admin' OR active=1)
) STRICT;
CREATE TABLE project (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN(0,1))) STRICT;
CREATE TABLE role (code TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE) STRICT;
CREATE TABLE role_action (role_code TEXT NOT NULL REFERENCES role, action TEXT NOT NULL, PRIMARY KEY(role_code,action)) STRICT;
CREATE TABLE membership (project_id INTEGER NOT NULL REFERENCES project, user_id INTEGER NOT NULL REFERENCES app_user, role_code TEXT NOT NULL REFERENCES role, PRIMARY KEY(project_id,user_id), FOREIGN KEY(user_id,role_code) REFERENCES app_user(id,global_role)) STRICT;
CREATE TABLE cash_account (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, owner_id INTEGER REFERENCES app_user, kind TEXT NOT NULL CHECK(kind IN('personal_managed','company'))) STRICT;
CREATE TABLE project_account (project_id INTEGER NOT NULL REFERENCES project, account_id INTEGER NOT NULL REFERENCES cash_account, PRIMARY KEY(project_id,account_id)) STRICT;
CREATE TABLE account_grant (project_id INTEGER NOT NULL, account_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
 can_post INTEGER NOT NULL CHECK(can_post IN(0,1)), can_balance INTEGER NOT NULL CHECK(can_balance IN(0,1)),
 PRIMARY KEY(project_id,account_id,user_id), FOREIGN KEY(project_id,account_id) REFERENCES project_account, FOREIGN KEY(project_id,user_id) REFERENCES membership) STRICT;
CREATE TABLE category (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES project, code TEXT NOT NULL, name TEXT NOT NULL, UNIQUE(project_id,code), UNIQUE(project_id,id)) STRICT;
CREATE TABLE class_rule (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, category_id INTEGER NOT NULL, rule_version INTEGER NOT NULL CHECK(rule_version>0),
 match_field TEXT NOT NULL CHECK(match_field IN('description','counterparty')), match_value TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),
 FOREIGN KEY(project_id,category_id) REFERENCES category(project_id,id)) STRICT;
CREATE TABLE source_batch (id INTEGER PRIMARY KEY, sha256 TEXT NOT NULL, version TEXT NOT NULL, file_name TEXT NOT NULL, imported_by INTEGER NOT NULL REFERENCES app_user, imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(sha256,version)) STRICT;
CREATE TABLE source_row (id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL REFERENCES source_batch, sheet TEXT NOT NULL, address TEXT NOT NULL, raw_json TEXT NOT NULL CHECK(json_valid(raw_json)), UNIQUE(batch_id,sheet,address)) STRICT;
CREATE TABLE business_doc (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES project, recorder INTEGER NOT NULL REFERENCES app_user, business_no TEXT NOT NULL UNIQUE,
 description TEXT NOT NULL, location TEXT, counterparty TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(project_id,id)) STRICT;
CREATE TABLE doc_source (doc_id INTEGER NOT NULL REFERENCES business_doc, source_id INTEGER NOT NULL REFERENCES source_row, purpose TEXT NOT NULL, PRIMARY KEY(doc_id,source_id,purpose)) STRICT;
CREATE TABLE source_post (source_id INTEGER PRIMARY KEY REFERENCES source_row, doc_id INTEGER NOT NULL REFERENCES business_doc) STRICT;
CREATE TABLE doc_assignee (project_id INTEGER NOT NULL, doc_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY(doc_id,user_id),
 FOREIGN KEY(project_id,doc_id) REFERENCES business_doc(project_id,id), FOREIGN KEY(project_id,user_id) REFERENCES membership) STRICT;
CREATE TABLE attachment (id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL REFERENCES business_doc, object_key TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, uploader INTEGER NOT NULL REFERENCES app_user, media_type TEXT NOT NULL) STRICT;
CREATE TABLE receivable_lot (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES project, kind TEXT NOT NULL CHECK(kind IN('deposit','loan_out')),
 counterparty TEXT NOT NULL, lot_no TEXT NOT NULL, UNIQUE(project_id,lot_no), UNIQUE(project_id,id)) STRICT;
CREATE TABLE ledger_event (id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL, project_id INTEGER NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 kind TEXT NOT NULL CHECK(kind IN('expense','income','cost_only','pay_only','opening','transfer','advance','recovery','reclass','reverse')),
 state TEXT NOT NULL DEFAULT 'draft' CHECK(state IN('draft','posted')), business_date TEXT NOT NULL CHECK(length(business_date)=10 AND date(business_date) IS business_date),
 entry_domain TEXT NOT NULL DEFAULT 'other' CHECK(entry_domain IN('material','labor','machine','other')), request_key TEXT NOT NULL UNIQUE, payload_hash TEXT NOT NULL, actor_id INTEGER NOT NULL REFERENCES app_user,
 reverses INTEGER UNIQUE REFERENCES ledger_event, posted_at TEXT,
 FOREIGN KEY(project_id,doc_id) REFERENCES business_doc(project_id,id), UNIQUE(doc_id,revision), UNIQUE(project_id,id),
 CHECK((state='posted')=(posted_at IS NOT NULL)), CHECK((kind='reverse')=(reverses IS NOT NULL))) STRICT;
CREATE TABLE cash_line (id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES ledger_event, project_id INTEGER NOT NULL, account_id INTEGER NOT NULL,
 amount_cent INTEGER NOT NULL CHECK(amount_cent<>0), UNIQUE(event_id,project_id,account_id),
 FOREIGN KEY(project_id,account_id) REFERENCES project_account) STRICT;
CREATE TABLE allocation (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, event_id INTEGER NOT NULL, basis TEXT NOT NULL CHECK(basis IN('cost','payment')),
 total_cent INTEGER NOT NULL, method TEXT NOT NULL CHECK(method IN('manual','rule','weight','unclassified','reversal')), rule_id INTEGER REFERENCES class_rule,
 FOREIGN KEY(project_id,event_id) REFERENCES ledger_event(project_id,id), UNIQUE(event_id,basis), UNIQUE(project_id,id)) STRICT;
CREATE TABLE allocation_line (group_id INTEGER NOT NULL, project_id INTEGER NOT NULL, line_key TEXT NOT NULL, category_id INTEGER NOT NULL, amount_cent INTEGER NOT NULL,
 weight INTEGER CHECK(weight>0), PRIMARY KEY(group_id,line_key), FOREIGN KEY(project_id,group_id) REFERENCES allocation(project_id,id),
 FOREIGN KEY(project_id,category_id) REFERENCES category(project_id,id)) STRICT;
CREATE TABLE lot_line (project_id INTEGER NOT NULL, event_id INTEGER NOT NULL, lot_id INTEGER NOT NULL, amount_cent INTEGER NOT NULL CHECK(amount_cent<>0),
 PRIMARY KEY(event_id,lot_id), FOREIGN KEY(project_id,event_id) REFERENCES ledger_event(project_id,id), FOREIGN KEY(project_id,lot_id) REFERENCES receivable_lot(project_id,id)) STRICT;
CREATE TABLE item_line (id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES ledger_event, item_name TEXT NOT NULL, spec TEXT, unit TEXT, qty_hundredth INTEGER CHECK(qty_hundredth>=0),
 buy_unit_cent INTEGER CHECK(buy_unit_cent>=0), settle_unit_cent INTEGER CHECK(settle_unit_cent>=0), line_cost_cent INTEGER, line_settle_cent INTEGER,
 recipient TEXT, location TEXT, priced_qty_hundredth INTEGER CHECK(priced_qty_hundredth>=0), priced_unit TEXT, price_unit TEXT, extra_json TEXT CHECK(extra_json IS NULL OR json_valid(extra_json))) STRICT;
CREATE TABLE settlement (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, category_id INTEGER NOT NULL, UNIQUE(project_id,category_id),
 FOREIGN KEY(project_id,category_id) REFERENCES category(project_id,id)) STRICT;
CREATE TABLE settlement_version (id INTEGER PRIMARY KEY, settlement_id INTEGER NOT NULL REFERENCES settlement, revision INTEGER NOT NULL CHECK(revision>0),
 effective_date TEXT NOT NULL, reference_cent INTEGER, confirmed_cent INTEGER NOT NULL, reason TEXT NOT NULL CHECK(length(trim(reason))>0),
 source_id INTEGER REFERENCES source_row, actor_id INTEGER NOT NULL REFERENCES app_user, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(settlement_id,revision)) STRICT;
CREATE TABLE invoice (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES project, internal_no TEXT NOT NULL, UNIQUE(project_id,internal_no), UNIQUE(project_id,id)) STRICT;
CREATE TABLE invoice_version (id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoice, revision INTEGER NOT NULL CHECK(revision>0), invoice_date TEXT NOT NULL,
 company TEXT NOT NULL, invoice_class TEXT, billed_cent INTEGER NOT NULL CHECK(billed_cent>=0), payment_date TEXT, paid_cent INTEGER NOT NULL CHECK(paid_cent>=0),
 fee_cent INTEGER NOT NULL DEFAULT 0 CHECK(fee_cent>=0), manual_rate_bp INTEGER CHECK(manual_rate_bp>=0), note TEXT, source_id INTEGER REFERENCES source_row,
 actor_id INTEGER NOT NULL REFERENCES app_user, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(invoice_id,revision)) STRICT;
CREATE TABLE invoice_match (id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoice, cash_line_id INTEGER NOT NULL REFERENCES cash_line,
 linked_cent INTEGER NOT NULL CHECK(linked_cent>0), actor_id INTEGER NOT NULL REFERENCES app_user, UNIQUE(invoice_id,cash_line_id)) STRICT;
-- 1207：发票保存幂等键（老库由 021_invoice_save_idempotency.sql 补齐）。
CREATE TABLE invoice_save_request (
 request_key TEXT PRIMARY KEY,
 actor_id INTEGER NOT NULL REFERENCES app_user,
 project_id INTEGER NOT NULL REFERENCES project,
 invoice_id INTEGER NOT NULL REFERENCES invoice,
 version_id INTEGER NOT NULL REFERENCES invoice_version,
 revision INTEGER NOT NULL,
 payload_hash TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;
CREATE INDEX idx_invoice_save_project ON invoice_save_request(project_id, created_at);
CREATE TABLE approval (id INTEGER PRIMARY KEY, applicant INTEGER NOT NULL REFERENCES app_user, assigned_to INTEGER NOT NULL REFERENCES app_user,
 doc_id INTEGER REFERENCES business_doc, settlement_id INTEGER REFERENCES settlement, expected_version INTEGER NOT NULL CHECK(expected_version>=0),
 change_json TEXT NOT NULL CHECK(json_valid(change_json)), reason TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN('pending','approved','returned')),
 decided_by INTEGER REFERENCES app_user, decision_note TEXT, decided_at TEXT,
 result_event_id INTEGER UNIQUE REFERENCES ledger_event, result_settlement_version INTEGER UNIQUE REFERENCES settlement_version,
 CHECK((doc_id IS NULL)<>(settlement_id IS NULL)), CHECK(assigned_to<>applicant),
 CHECK((status='pending' AND decided_by IS NULL AND decided_at IS NULL) OR (status<>'pending' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND decided_by=assigned_to)),
 CHECK(status<>'returned' OR length(trim(coalesce(decision_note,'')))>0),
 CHECK((status='approved' AND ((doc_id IS NOT NULL AND result_event_id IS NOT NULL AND result_settlement_version IS NULL) OR (settlement_id IS NOT NULL AND result_settlement_version IS NOT NULL AND result_event_id IS NULL))) OR (status<>'approved' AND result_event_id IS NULL AND result_settlement_version IS NULL))) STRICT;
CREATE UNIQUE INDEX pending_doc ON approval(doc_id) WHERE status='pending';
CREATE UNIQUE INDEX pending_settlement ON approval(settlement_id) WHERE status='pending';
CREATE TABLE llm_run (id INTEGER PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL REFERENCES app_user, project_id INTEGER REFERENCES project,
 mode TEXT NOT NULL CHECK(mode IN('record','query')), model_version TEXT NOT NULL, prompt_version TEXT NOT NULL, template_version TEXT,
 parent_run_id INTEGER REFERENCES llm_run, input_redacted TEXT, intent_json TEXT CHECK(intent_json IS NULL OR json_valid(intent_json)), status TEXT NOT NULL CHECK(status IN('started','parsed','needs_input','answered','failed','denied')), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
CREATE TABLE entry_draft (id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL UNIQUE REFERENCES llm_run, owner_id INTEGER NOT NULL REFERENCES app_user, project_id INTEGER NOT NULL REFERENCES project,
 fields_json TEXT NOT NULL CHECK(json_valid(fields_json)), revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0), state TEXT NOT NULL CHECK(state IN('editing','confirmed','discarded')),
 posted_event INTEGER UNIQUE REFERENCES ledger_event, expires_at TEXT, CHECK((state='confirmed')=(posted_event IS NOT NULL))) STRICT;
CREATE TABLE query_answer (id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES llm_run, metric_code TEXT NOT NULL REFERENCES metric_def,
 scope_json TEXT NOT NULL CHECK(json_valid(scope_json)), period_start TEXT, period_end TEXT, as_of TEXT NOT NULL, result_state TEXT NOT NULL CHECK(result_state IN('value','ambiguous','missing','denied','error')),
 value_scaled INTEGER, value_unit TEXT, detail_json TEXT CHECK(detail_json IS NULL OR json_valid(detail_json)), UNIQUE(run_id,metric_code), CHECK((result_state='value' AND (value_scaled IS NOT NULL OR (detail_json IS NOT NULL AND json_type(detail_json)='array' AND json_array_length(detail_json)>0))) OR (result_state<>'value' AND value_scaled IS NULL))) STRICT;
CREATE TABLE answer_evidence (id INTEGER PRIMARY KEY, answer_id INTEGER NOT NULL REFERENCES query_answer, event_id INTEGER REFERENCES ledger_event,
 source_id INTEGER REFERENCES source_row, settlement_version_id INTEGER REFERENCES settlement_version, invoice_version_id INTEGER REFERENCES invoice_version,
 CHECK((event_id IS NOT NULL)+(source_id IS NOT NULL)+(settlement_version_id IS NOT NULL)+(invoice_version_id IS NOT NULL)=1)) STRICT;
CREATE TABLE audit_log (id INTEGER PRIMARY KEY, request_id TEXT NOT NULL, seq INTEGER NOT NULL, actor_id INTEGER REFERENCES app_user, project_id INTEGER REFERENCES project,
 action TEXT NOT NULL, object_type TEXT NOT NULL, object_key TEXT, before_json TEXT CHECK(before_json IS NULL OR json_valid(before_json)),
 after_json TEXT CHECK(after_json IS NULL OR json_valid(after_json)), reason TEXT, outcome TEXT NOT NULL CHECK(outcome IN('ok','denied','error','conflict')),
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(request_id,seq)) STRICT;
CREATE INDEX event_scope ON ledger_event(project_id,business_date,state);
CREATE INDEX cash_scope ON cash_line(project_id,account_id,event_id);
CREATE INDEX cost_scope ON allocation_line(project_id,category_id,group_id);
CREATE INDEX lot_scope ON lot_line(lot_id,event_id);
CREATE INDEX material_price ON item_line(item_name,unit,event_id);
CREATE INDEX audit_object ON audit_log(object_type,object_key,created_at);
CREATE INDEX llm_user_date ON llm_run(user_id,created_at);
CREATE INDEX doc_actor ON business_doc(project_id,recorder);
CREATE VIEW posted_cash AS SELECT c.*,e.business_date,e.doc_id,e.kind FROM cash_line c JOIN ledger_event e ON e.id=c.event_id WHERE e.state='posted';
CREATE VIEW posted_allocation AS SELECT l.*,a.basis,e.business_date,e.doc_id,e.id AS event_id FROM allocation_line l JOIN allocation a ON a.id=l.group_id JOIN ledger_event e ON e.id=a.event_id WHERE e.state='posted';
CREATE VIEW receivable_balance AS SELECT project_id,lot_id,SUM(amount_cent) AS outstanding_cent FROM
 (SELECT l.project_id,l.lot_id,l.amount_cent FROM lot_line l JOIN ledger_event e ON e.id=l.event_id WHERE e.state='posted'
 UNION ALL SELECT project_id,lot_id,amount_cent FROM lot_opening) GROUP BY project_id,lot_id;
CREATE VIEW latest_settlement AS SELECT v.* FROM settlement_version v WHERE NOT EXISTS(SELECT 1 FROM settlement_version n WHERE n.settlement_id=v.settlement_id AND n.revision>v.revision);
CREATE VIEW latest_invoice AS SELECT v.* FROM invoice_version v WHERE NOT EXISTS(SELECT 1 FROM invoice_version n WHERE n.invoice_id=v.invoice_id AND n.revision>v.revision);
CREATE TRIGGER event_start BEFORE INSERT ON ledger_event WHEN NEW.state<>'draft' BEGIN SELECT RAISE(ABORT,'start as draft'); END;
CREATE TRIGGER event_locked BEFORE UPDATE ON ledger_event WHEN OLD.state='posted' BEGIN SELECT RAISE(ABORT,'immutable posted event'); END;
CREATE TRIGGER event_no_delete BEFORE DELETE ON ledger_event WHEN OLD.state='posted' BEGIN SELECT RAISE(ABORT,'immutable posted event'); END;
CREATE TRIGGER check_post BEFORE UPDATE OF state ON ledger_event WHEN NEW.state='posted' BEGIN
 SELECT CASE WHEN NEW.kind='transfer' AND (
   (SELECT count(*) FROM cash_line WHERE event_id=NEW.id)<>2 OR
   (SELECT count(DISTINCT account_id) FROM cash_line WHERE event_id=NEW.id)<>2 OR
   (SELECT sum(amount_cent) FROM cash_line WHERE event_id=NEW.id)<>0 OR
   NOT EXISTS(SELECT 1 FROM cash_line WHERE event_id=NEW.id AND amount_cent<0 AND project_id=NEW.project_id)
 ) THEN RAISE(ABORT,'transfer requires two distinct balanced accounts') END;
 SELECT CASE WHEN NEW.kind NOT IN ('transfer','reverse') AND EXISTS(SELECT 1 FROM cash_line WHERE event_id=NEW.id AND project_id<>NEW.project_id) THEN RAISE(ABORT,'cash project mismatch') END;
 SELECT CASE WHEN NEW.kind IN ('expense','income','pay_only','opening','advance','recovery') AND
 (SELECT count(*) FROM cash_line WHERE event_id=NEW.id)<>1 THEN RAISE(ABORT,'one cash line required') END;
 SELECT CASE WHEN (NEW.kind IN ('cost_only','reclass') AND EXISTS(SELECT 1 FROM cash_line WHERE event_id=NEW.id)) OR
 (NEW.kind IN ('expense','pay_only','advance') AND EXISTS(SELECT 1 FROM cash_line WHERE event_id=NEW.id AND amount_cent>=0)) OR
 (NEW.kind IN ('income','recovery') AND EXISTS(SELECT 1 FROM cash_line WHERE event_id=NEW.id AND amount_cent<=0)) THEN RAISE(ABORT,'cash direction') END;
 SELECT CASE WHEN NEW.kind IN ('advance','recovery') AND
 ((SELECT count(*) FROM lot_line WHERE event_id=NEW.id)<>1 OR
 (SELECT sum(amount_cent) FROM lot_line WHERE event_id=NEW.id)<>-(SELECT sum(amount_cent) FROM cash_line WHERE event_id=NEW.id)) THEN RAISE(ABORT,'lot linkage amount') END;
 SELECT CASE WHEN NEW.kind NOT IN ('advance','recovery','reverse') AND EXISTS(SELECT 1 FROM lot_line WHERE event_id=NEW.id) THEN RAISE(ABORT,'unexpected lot') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM lot_line l LEFT JOIN receivable_balance b ON b.lot_id=l.lot_id WHERE l.event_id=NEW.id AND coalesce(b.outstanding_cent,0)+l.amount_cent<0) THEN RAISE(ABORT,'excess return') END;
 SELECT CASE WHEN NEW.kind IN ('income','advance','recovery','opening','transfer') AND EXISTS(SELECT 1 FROM allocation WHERE event_id=NEW.id) THEN RAISE(ABORT,'allocation not permitted') END;
 SELECT CASE WHEN NEW.kind IN ('expense','cost_only','reclass') AND NOT EXISTS(SELECT 1 FROM allocation WHERE event_id=NEW.id AND basis='cost') THEN RAISE(ABORT,'missing cost allocation') END;
 SELECT CASE WHEN (NEW.kind='pay_only' AND EXISTS(SELECT 1 FROM allocation WHERE event_id=NEW.id AND basis='cost')) OR
 (NEW.kind='cost_only' AND EXISTS(SELECT 1 FROM allocation WHERE event_id=NEW.id AND basis='payment')) THEN RAISE(ABORT,'unexpected basis') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM allocation a WHERE a.event_id=NEW.id AND
 (NOT EXISTS(SELECT 1 FROM allocation_line WHERE group_id=a.id) OR a.total_cent<>(SELECT sum(amount_cent) FROM allocation_line WHERE group_id=a.id)
 OR (a.basis='payment' AND NEW.kind IN ('expense','pay_only') AND a.total_cent<>-(SELECT sum(amount_cent) FROM cash_line WHERE event_id=NEW.id))
 OR (NEW.kind='reclass' AND a.total_cent<>0))) THEN RAISE(ABORT,'allocation total') END;
 SELECT CASE WHEN NEW.kind IN ('expense','cost_only','pay_only') AND EXISTS(SELECT 1 FROM allocation_line l JOIN allocation a ON a.id=l.group_id WHERE a.event_id=NEW.id AND l.amount_cent<0) THEN RAISE(ABORT,'negative original split') END;
 SELECT CASE WHEN NEW.kind='reverse' AND NOT EXISTS(SELECT 1 FROM ledger_event e WHERE e.id=NEW.reverses AND e.doc_id=NEW.doc_id AND e.state='posted' AND e.kind<>'reverse') THEN RAISE(ABORT,'invalid reversed event') END;
END;
CREATE TRIGGER llm_draft_scope BEFORE INSERT ON entry_draft WHEN NOT EXISTS(SELECT 1 FROM llm_run WHERE id=NEW.run_id AND mode='record' AND user_id=NEW.owner_id AND project_id=NEW.project_id) BEGIN SELECT RAISE(ABORT,'record run required'); END;
CREATE TRIGGER llm_answer_scope BEFORE INSERT ON query_answer WHEN NOT EXISTS(SELECT 1 FROM llm_run WHERE id=NEW.run_id AND mode='query') BEGIN SELECT RAISE(ABORT,'query run required'); END;
CREATE TRIGGER draft_origin BEFORE UPDATE ON entry_draft WHEN OLD.state<>'editing' OR NEW.project_id<>OLD.project_id OR NEW.owner_id<>OLD.owner_id OR NEW.run_id<>OLD.run_id BEGIN SELECT RAISE(ABORT,'immutable draft origin'); END;
CREATE TRIGGER draft_new BEFORE INSERT ON entry_draft WHEN NEW.state<>'editing' BEGIN SELECT RAISE(ABORT,'start editing'); END;
CREATE TRIGGER draft_commit BEFORE UPDATE ON entry_draft WHEN NEW.state='confirmed' AND NOT EXISTS(SELECT 1 FROM ledger_event WHERE id=NEW.posted_event AND state='posted' AND actor_id=OLD.owner_id AND project_id=OLD.project_id) BEGIN SELECT RAISE(ABORT,'confirmed event mismatch'); END;
CREATE TRIGGER approval_new BEFORE INSERT ON approval WHEN NEW.status<>'pending' BEGIN SELECT RAISE(ABORT,'start pending'); END;
CREATE TRIGGER approval_once BEFORE UPDATE ON approval WHEN OLD.status<>'pending' OR OLD.doc_id IS NOT NEW.doc_id OR OLD.settlement_id IS NOT NEW.settlement_id OR OLD.applicant<>NEW.applicant OR OLD.expected_version<>NEW.expected_version OR OLD.change_json<>NEW.change_json BEGIN SELECT RAISE(ABORT,'approval version immutable'); END;
CREATE TRIGGER approval_result BEFORE UPDATE ON approval WHEN NEW.status='approved' AND
 ((NEW.doc_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ledger_event WHERE id=NEW.result_event_id AND doc_id=NEW.doc_id AND state='posted')) OR
 (NEW.settlement_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM settlement_version WHERE id=NEW.result_settlement_version AND settlement_id=NEW.settlement_id))) BEGIN SELECT RAISE(ABORT,'approval target mismatch'); END;
CREATE TRIGGER match_cash BEFORE INSERT ON invoice_match WHEN NOT EXISTS(SELECT 1 FROM invoice i JOIN posted_cash c ON c.project_id=i.project_id WHERE i.id=NEW.invoice_id AND c.id=NEW.cash_line_id AND c.amount_cent>0 AND c.kind='income')
 OR NEW.linked_cent+coalesce((SELECT sum(linked_cent) FROM invoice_match WHERE cash_line_id=NEW.cash_line_id),0)>(SELECT amount_cent FROM cash_line WHERE id=NEW.cash_line_id)
 OR NEW.linked_cent+coalesce((SELECT sum(linked_cent) FROM invoice_match WHERE invoice_id=NEW.invoice_id),0)>coalesce((SELECT paid_cent FROM latest_invoice WHERE invoice_id=NEW.invoice_id),0)
 BEGIN SELECT RAISE(ABORT,'invoice match exceeds authorized receipt or invoice'); END;
CREATE TRIGGER lock_cash_line_INSERT BEFORE INSERT ON cash_line WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=NEW.event_id AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_cash_line_DELETE BEFORE DELETE ON cash_line WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=OLD.event_id AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_cash_line_UPDATE BEFORE UPDATE ON cash_line WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=OLD.event_id AND state='posted') OR EXISTS(SELECT 1 FROM ledger_event WHERE id=NEW.event_id AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_allocation_INSERT BEFORE INSERT ON allocation WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=NEW.event_id AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_allocation_DELETE BEFORE DELETE ON allocation WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=OLD.event_id AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_allocation_UPDATE BEFORE UPDATE ON allocation WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=OLD.event_id AND state='posted') OR EXISTS(SELECT 1 FROM ledger_event WHERE id=NEW.event_id AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_allocation_line_INSERT BEFORE INSERT ON allocation_line WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=(SELECT event_id FROM allocation WHERE id=NEW.group_id) AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_allocation_line_DELETE BEFORE DELETE ON allocation_line WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=(SELECT event_id FROM allocation WHERE id=OLD.group_id) AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_allocation_line_UPDATE BEFORE UPDATE ON allocation_line WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=(SELECT event_id FROM allocation WHERE id=OLD.group_id) AND state='posted') OR EXISTS(SELECT 1 FROM ledger_event WHERE id=(SELECT event_id FROM allocation WHERE id=NEW.group_id) AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_lot_line_INSERT BEFORE INSERT ON lot_line WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=NEW.event_id AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_lot_line_DELETE BEFORE DELETE ON lot_line WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=OLD.event_id AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_lot_line_UPDATE BEFORE UPDATE ON lot_line WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=OLD.event_id AND state='posted') OR EXISTS(SELECT 1 FROM ledger_event WHERE id=NEW.event_id AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_item_line_INSERT BEFORE INSERT ON item_line WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=NEW.event_id AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_item_line_DELETE BEFORE DELETE ON item_line WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=OLD.event_id AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER lock_item_line_UPDATE BEFORE UPDATE ON item_line WHEN EXISTS(SELECT 1 FROM ledger_event WHERE id=OLD.event_id AND state='posted') OR EXISTS(SELECT 1 FROM ledger_event WHERE id=NEW.event_id AND state='posted') BEGIN SELECT RAISE(ABORT,'posted lines immutable'); END;
CREATE TRIGGER append_audit_log_UPDATE BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER append_audit_log_DELETE BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER append_settlement_version_UPDATE BEFORE UPDATE ON settlement_version BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER append_settlement_version_DELETE BEFORE DELETE ON settlement_version BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER append_invoice_version_UPDATE BEFORE UPDATE ON invoice_version BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER append_invoice_version_DELETE BEFORE DELETE ON invoice_version BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER append_source_row_UPDATE BEFORE UPDATE ON source_row BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER append_source_row_DELETE BEFORE DELETE ON source_row BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER append_source_post_UPDATE BEFORE UPDATE ON source_post BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER append_source_post_DELETE BEFORE DELETE ON source_post BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER next_settlement_version BEFORE INSERT ON settlement_version WHEN NEW.revision<>1+coalesce((SELECT max(revision) FROM settlement_version WHERE settlement_id=NEW.settlement_id),0) BEGIN SELECT RAISE(ABORT,'stale snapshot'); END;
CREATE TRIGGER next_invoice_version BEFORE INSERT ON invoice_version WHEN NEW.revision<>1+coalesce((SELECT max(revision) FROM invoice_version WHERE invoice_id=NEW.invoice_id),0) BEGIN SELECT RAISE(ABORT,'stale snapshot'); END;
CREATE TRIGGER receipt_guard BEFORE INSERT ON invoice_version WHEN NEW.paid_cent<coalesce((SELECT sum(linked_cent) FROM invoice_match WHERE invoice_id=NEW.invoice_id),0) BEGIN SELECT RAISE(ABORT,'unlink receipts before reducing paid amount'); END;
CREATE TRIGGER match_replace BEFORE UPDATE ON invoice_match BEGIN SELECT RAISE(ABORT,'unlink and relink atomically'); END;
CREATE TRIGGER mirror_cash BEFORE UPDATE OF state ON ledger_event WHEN NEW.state='posted' AND NEW.kind='reverse' AND (EXISTS(SELECT project_id,account_id,-amount_cent FROM cash_line WHERE event_id=NEW.reverses EXCEPT SELECT project_id,account_id,amount_cent FROM cash_line WHERE event_id=NEW.id) OR EXISTS(SELECT project_id,account_id,amount_cent FROM cash_line WHERE event_id=NEW.id EXCEPT SELECT project_id,account_id,-amount_cent FROM cash_line WHERE event_id=NEW.reverses)) BEGIN SELECT RAISE(ABORT,'reversal must mirror cash'); END;
CREATE TRIGGER mirror_lot BEFORE UPDATE OF state ON ledger_event WHEN NEW.state='posted' AND NEW.kind='reverse' AND (EXISTS(SELECT project_id,lot_id,-amount_cent FROM lot_line WHERE event_id=NEW.reverses EXCEPT SELECT project_id,lot_id,amount_cent FROM lot_line WHERE event_id=NEW.id) OR EXISTS(SELECT project_id,lot_id,amount_cent FROM lot_line WHERE event_id=NEW.id EXCEPT SELECT project_id,lot_id,-amount_cent FROM lot_line WHERE event_id=NEW.reverses)) BEGIN SELECT RAISE(ABORT,'reversal must mirror lot'); END;
CREATE TRIGGER mirror_alloc BEFORE UPDATE OF state ON ledger_event WHEN NEW.state='posted' AND NEW.kind='reverse' AND (EXISTS(SELECT a.basis,l.line_key,l.category_id,-l.amount_cent FROM allocation_line l JOIN allocation a ON a.id=l.group_id WHERE a.event_id=NEW.reverses EXCEPT SELECT a.basis,l.line_key,l.category_id,l.amount_cent FROM allocation_line l JOIN allocation a ON a.id=l.group_id WHERE a.event_id=NEW.id) OR EXISTS(SELECT a.basis,l.line_key,l.category_id,l.amount_cent FROM allocation_line l JOIN allocation a ON a.id=l.group_id WHERE a.event_id=NEW.id EXCEPT SELECT a.basis,l.line_key,l.category_id,-l.amount_cent FROM allocation_line l JOIN allocation a ON a.id=l.group_id WHERE a.event_id=NEW.reverses)) BEGIN SELECT RAISE(ABORT,'reversal must mirror alloc'); END;
CREATE TRIGGER transfer_source_match BEFORE UPDATE OF state ON ledger_event WHEN NEW.state='posted' AND NEW.kind='reverse' AND EXISTS(SELECT 1 FROM invoice_match m JOIN cash_line c ON m.cash_line_id=c.id WHERE c.event_id=NEW.reverses) BEGIN SELECT RAISE(ABORT,'unlink matched receipt first'); END;
INSERT INTO role VALUES('admin','主管理');
INSERT INTO role_action VALUES ('admin','summary'),('admin','all_detail'),('admin','balance'),('admin','query'),('admin','post_material'),('admin','post_labor'),('admin','post_machine'),('admin','post_other'),('admin','classify'),('admin','request_change'),('admin','approve_change'),('admin','approve_settlement'),('admin','invoice'),('admin','submit_settlement'),('admin','cross_transfer'),('admin','audit'),('admin','import_stage'),('admin','activate_cutover'),('admin','manage_business'),('admin','manage_users'),('admin','manage_roles'),('admin','manage_model');
INSERT INTO role VALUES('owner','老板');
INSERT INTO role_action VALUES ('owner','summary'),('owner','all_detail'),('owner','balance'),('owner','query');
INSERT INTO role VALUES('material','材料员');
INSERT INTO role_action VALUES ('material','assigned_detail'),('material','post_material'),('material','classify_own'),('material','request_change'),('material','query');
INSERT INTO role VALUES('field','施工员');
INSERT INTO role_action VALUES ('field','assigned_detail'),('field','post_labor'),('field','post_machine'),('field','classify_own'),('field','request_change'),('field','query');
INSERT INTO role VALUES('finance','财务');
INSERT INTO role_action VALUES ('finance','summary'),('finance','all_detail'),('finance','balance'),('finance','query'),('finance','post_material'),('finance','post_labor'),('finance','post_machine'),('finance','post_other'),('finance','classify'),('finance','request_change'),('finance','approve_change'),('finance','approve_settlement'),('finance','invoice'),('finance','submit_settlement'),('finance','cross_transfer'),('finance','audit'),('finance','import_stage'),('finance','manage_business');

CREATE TABLE migration_cutover (project_id INTEGER NOT NULL, account_id INTEGER NOT NULL,
 cutoff_date TEXT NOT NULL CHECK(date(cutoff_date) IS cutoff_date), batch_id INTEGER NOT NULL REFERENCES source_batch,
 expected_cent INTEGER, approved_by INTEGER NOT NULL REFERENCES app_user, PRIMARY KEY(project_id,account_id),
 FOREIGN KEY(project_id,account_id) REFERENCES project_account) STRICT;
CREATE TABLE metric_def (code TEXT PRIMARY KEY, title TEXT NOT NULL, unit TEXT NOT NULL, action_required TEXT NOT NULL, template_key TEXT NOT NULL UNIQUE) STRICT;
INSERT INTO metric_def VALUES
 ('project_cost','项目已确认成本','cent','summary','cost_by_project'),
 ('category_cost','项目分类成本','cent','summary','cost_by_category'),
 ('unit_price','材料进货与结算单价','cent_per_unit','detail_scope','materials_by_unit'),
 ('settlement','已确认结算额','cent','summary','confirmed_settlement'),
 ('invoice_paid','票上登记支付','cent','summary','manual_invoice_paid'),
 ('supplier_paid','关联供应商实付','cent','summary','linked_supplier_payment'),
 ('managed_balance','实际账户余额','cent','balance','managed_cash'),
 ('unresolved','口径待选择','none','query','clarify_metric'),
 ('cost_breakdown','项目分类成本明细','cent','summary','cost_breakdown_by_category'),
 ('item_cost','按材料成本','cent','summary','cost_by_item'),
 ('item_qty','材料采购数量','qty','summary','qty_by_item'),
 ('flow_keyword','按名目现金收支','cent','summary','cash_flow_by_keyword'),
 ('draft_status','草稿入账状态','none','query','draft_status');
CREATE TRIGGER model_identity BEFORE UPDATE ON llm_run WHEN OLD.mode<>NEW.mode OR OLD.user_id<>NEW.user_id OR OLD.project_id IS NOT NEW.project_id OR OLD.request_id<>NEW.request_id BEGIN SELECT RAISE(ABORT,'immutable model origin'); END;
CREATE TRIGGER approval_keep BEFORE DELETE ON approval BEGIN SELECT RAISE(ABORT,'keep decision history'); END;
CREATE TRIGGER finalized_revision BEFORE UPDATE OF state ON ledger_event WHEN NEW.state='posted' AND NEW.revision<>coalesce((SELECT max(revision) FROM ledger_event WHERE doc_id=NEW.doc_id AND state='posted'),0)+1 BEGIN SELECT RAISE(ABORT,'unexpected event revision'); END;
CREATE TRIGGER protect_doc BEFORE UPDATE ON business_doc WHEN EXISTS(SELECT 1 FROM ledger_event WHERE doc_id=OLD.id AND state='posted') BEGIN SELECT RAISE(ABORT,'change posted facts by revision'); END;
CREATE TRIGGER draft_revision BEFORE UPDATE ON entry_draft WHEN NEW.revision<>OLD.revision+1 BEGIN SELECT RAISE(ABORT,'draft revision'); END;


CREATE TABLE supplier_payment (cash_line_id INTEGER PRIMARY KEY REFERENCES cash_line, supplier_ref TEXT NOT NULL, evidence_doc_id INTEGER NOT NULL REFERENCES business_doc, verified_by INTEGER NOT NULL REFERENCES app_user, verified_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
CREATE TRIGGER supplier_cash BEFORE INSERT ON supplier_payment WHEN NOT EXISTS(SELECT 1 FROM posted_cash c JOIN business_doc d ON d.id=NEW.evidence_doc_id AND d.project_id=c.project_id WHERE c.id=NEW.cash_line_id AND c.amount_cent<0 AND c.kind IN('pay_only','expense'))
 BEGIN SELECT RAISE(ABORT,'supplier needs verified outgoing payment'); END;
CREATE TRIGGER supplier_replace BEFORE UPDATE ON supplier_payment BEGIN SELECT RAISE(ABORT,'replace verified mapping in audited transaction'); END;
CREATE TRIGGER no_repost_source BEFORE INSERT ON source_post WHEN EXISTS(
 SELECT 1 FROM source_row n JOIN source_batch nb ON nb.id=n.batch_id JOIN source_batch ob ON ob.sha256=nb.sha256 JOIN source_row o ON o.batch_id=ob.id AND o.sheet=n.sheet AND o.address=n.address JOIN source_post sp ON sp.source_id=o.id WHERE n.id=NEW.source_id)
 BEGIN SELECT RAISE(ABORT,'source row already posted'); END;
CREATE TRIGGER rule_identity BEFORE UPDATE ON class_rule WHEN OLD.project_id<>NEW.project_id OR OLD.category_id<>NEW.category_id OR OLD.rule_version<>NEW.rule_version OR OLD.match_field<>NEW.match_field OR OLD.match_value<>NEW.match_value BEGIN SELECT RAISE(ABORT,'create new rule version'); END;
CREATE TRIGGER track_post AFTER UPDATE OF state ON ledger_event WHEN NEW.state='posted' BEGIN
 INSERT INTO audit_log(request_id,seq,actor_id,project_id,action,object_type,object_key,before_json,after_json,outcome)
 VALUES('event/'||NEW.request_key,0,NEW.actor_id,NEW.project_id,'post','ledger_event',CAST(NEW.id AS TEXT),json_object('state','draft'),json_object('state','posted','revision',NEW.revision,'doc',NEW.doc_id),'ok');
END;
CREATE TRIGGER draft_project BEFORE UPDATE ON ledger_event WHEN NEW.doc_id<>OLD.doc_id OR NEW.project_id<>OLD.project_id OR NEW.request_key<>OLD.request_key OR NEW.payload_hash<>OLD.payload_hash OR NEW.actor_id<>OLD.actor_id OR NEW.revision<>OLD.revision OR NEW.id<>OLD.id OR NEW.kind<>OLD.kind OR NEW.reverses IS NOT OLD.reverses BEGIN SELECT RAISE(ABORT,'immutable event identity'); END;
CREATE TRIGGER immutable_answer BEFORE UPDATE ON query_answer BEGIN SELECT RAISE(ABORT,'create fresh answer for new run'); END;
CREATE TRIGGER match_draft_version BEFORE UPDATE ON approval WHEN OLD.status='pending' AND (OLD.reason<>NEW.reason OR OLD.assigned_to<>NEW.assigned_to) BEGIN SELECT RAISE(ABORT,'immutable application'); END;

CREATE UNIQUE INDEX one_admin ON app_user(global_role) WHERE global_role='admin';
CREATE TRIGGER retain_admin_delete BEFORE DELETE ON app_user WHEN OLD.global_role='admin' BEGIN SELECT RAISE(ABORT,'administrator required'); END;
CREATE TRIGGER retain_admin_role BEFORE UPDATE OF global_role ON app_user WHEN OLD.global_role='admin' AND NEW.global_role<>'admin' BEGIN SELECT RAISE(ABORT,'transfer login via local admin handover'); END;
CREATE TABLE lot_opening (project_id INTEGER NOT NULL,lot_id INTEGER PRIMARY KEY,cutoff_date TEXT NOT NULL,
 amount_cent INTEGER NOT NULL CHECK(amount_cent>=0),source_id INTEGER NOT NULL REFERENCES source_row,approved_by INTEGER NOT NULL REFERENCES app_user,
 FOREIGN KEY(project_id,lot_id) REFERENCES receivable_lot(project_id,id)) STRICT;
CREATE TABLE archive_fact (id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL REFERENCES project,source_id INTEGER NOT NULL REFERENCES source_row,
 metric TEXT NOT NULL,dimension_key TEXT NOT NULL DEFAULT '',date_text TEXT,amount_text TEXT,unit TEXT,quality TEXT NOT NULL CHECK(quality IN('verified','review')),
 UNIQUE(project_id,source_id,metric,dimension_key)) STRICT;
CREATE TRIGGER posting_domain BEFORE INSERT ON ledger_event WHEN
 NOT EXISTS(SELECT 1 FROM app_user WHERE id=NEW.actor_id AND active=1 AND global_role<>'owner')
 BEGIN SELECT RAISE(ABORT,'read-only or inactive'); END;
CREATE TRIGGER opening_admin BEFORE INSERT ON migration_cutover WHEN
 NOT EXISTS(SELECT 1 FROM app_user WHERE id=NEW.approved_by AND global_role='admin' AND active=1)
 BEGIN SELECT RAISE(ABORT,'cutover admin only'); END;
CREATE TRIGGER lot_open_admin BEFORE INSERT ON lot_opening WHEN
 NOT EXISTS(SELECT 1 FROM app_user WHERE id=NEW.approved_by AND global_role='admin' AND active=1)
 BEGIN SELECT RAISE(ABORT,'lot opening admin only'); END;
CREATE TRIGGER cutover_post BEFORE UPDATE OF state ON ledger_event WHEN NEW.state='posted' BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM cash_line c JOIN migration_cutover m USING(project_id,account_id) WHERE c.event_id=NEW.id AND NEW.kind<>'opening' AND NEW.business_date<=m.cutoff_date)
 THEN RAISE(ABORT,'archived date') END;
 SELECT CASE WHEN NEW.kind='opening' AND NOT EXISTS(SELECT 1 FROM cash_line c JOIN migration_cutover m USING(project_id,account_id)
 WHERE c.event_id=NEW.id AND NEW.business_date=m.cutoff_date AND c.amount_cent=m.expected_cent AND NEW.actor_id=m.approved_by
 AND NOT EXISTS(SELECT 1 FROM posted_cash pc WHERE pc.kind='opening' AND pc.project_id=c.project_id AND pc.account_id=c.account_id))
 THEN RAISE(ABORT,'unverified or duplicate opening') END;
END;
CREATE TRIGGER approval_roles BEFORE INSERT ON approval WHEN
 NOT EXISTS(SELECT 1 FROM app_user WHERE id=NEW.applicant AND active=1 AND global_role<>'owner') OR
 NOT EXISTS(SELECT 1 FROM app_user WHERE id=NEW.assigned_to AND active=1 AND global_role IN('admin','finance'))
 BEGIN SELECT RAISE(ABORT,'invalid approval route'); END;
CREATE TRIGGER deny_boss_record BEFORE INSERT ON llm_run WHEN NEW.mode='record' AND EXISTS(SELECT 1 FROM app_user WHERE id=NEW.user_id AND global_role='owner')
 BEGIN SELECT RAISE(ABORT,'read only'); END;
CREATE TRIGGER keep_lot_opening_UPDATE BEFORE UPDATE ON lot_opening BEGIN SELECT RAISE(ABORT,'immutable history'); END;
CREATE TRIGGER keep_lot_opening_DELETE BEFORE DELETE ON lot_opening BEGIN SELECT RAISE(ABORT,'immutable history'); END;
CREATE TRIGGER keep_archive_fact_UPDATE BEFORE UPDATE ON archive_fact BEGIN SELECT RAISE(ABORT,'immutable history'); END;
CREATE TRIGGER keep_archive_fact_DELETE BEFORE DELETE ON archive_fact BEGIN SELECT RAISE(ABORT,'immutable history'); END;


CREATE TRIGGER check_poster_role BEFORE UPDATE OF state ON ledger_event WHEN NEW.state='posted' AND NOT EXISTS(
 SELECT 1 FROM app_user u WHERE u.id=NEW.actor_id AND u.active=1 AND (u.global_role IN('admin','finance') OR
 (NEW.kind IN('expense','reclass') AND ((u.global_role='material' AND NEW.entry_domain='material') OR (u.global_role='field' AND NEW.entry_domain IN('labor','machine')))
 AND ((NEW.kind='reclass' AND EXISTS(SELECT 1 FROM business_doc d JOIN membership m ON m.project_id=d.project_id AND m.user_id=NEW.actor_id WHERE d.id=NEW.doc_id AND d.recorder=NEW.actor_id)) OR EXISTS(SELECT 1 FROM account_grant g JOIN cash_line c ON c.project_id=g.project_id AND c.account_id=g.account_id WHERE c.event_id=NEW.id AND g.user_id=u.id AND g.can_post=1)))))
 BEGIN SELECT RAISE(ABORT,'posting role or domain denied'); END;
CREATE TRIGGER cutoff_project_date BEFORE INSERT ON migration_cutover WHEN EXISTS(SELECT 1 FROM migration_cutover WHERE project_id=NEW.project_id AND cutoff_date<>NEW.cutoff_date)
 BEGIN SELECT RAISE(ABORT,'one project cutoff date'); END;
CREATE TRIGGER cutoff_project_closed BEFORE UPDATE OF state ON ledger_event WHEN NEW.state='posted' AND NEW.kind<>'opening' AND EXISTS(SELECT 1 FROM migration_cutover m WHERE m.project_id=NEW.project_id AND NEW.business_date<=m.cutoff_date)
 BEGIN SELECT RAISE(ABORT,'archive closed'); END;
CREATE TRIGGER cutoff_no_delete BEFORE DELETE ON migration_cutover BEGIN SELECT RAISE(ABORT,'cutover retained'); END;
CREATE TRIGGER cutoff_fix BEFORE UPDATE ON migration_cutover WHEN NOT (OLD.expected_cent IS NULL AND NEW.expected_cent IS NOT NULL AND NEW.project_id=OLD.project_id AND NEW.account_id=OLD.account_id AND NEW.cutoff_date=OLD.cutoff_date AND NEW.batch_id=OLD.batch_id AND NEW.approved_by=OLD.approved_by)
 BEGIN SELECT RAISE(ABORT,'cutover immutable except verifying unknown balance'); END;

COMMIT;
