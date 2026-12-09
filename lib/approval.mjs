// 审批与更正：已入账金额/账户/日期/方向/专户/撤销/结算调额 → 独立审批。
// 路线：现场→财务；财务→主管理；主管理→财务。无独立审批人→保留待审（assigned 仍须有人，DDL 强制）。
// 批准时复验原版本；同一单据只允许一个待审变更（DDL pending_doc/pending_settlement 唯一索引）。
import { randomBytes } from "node:crypto";
import { tx } from "./db.mjs";
import { units, require, apportion, manualSplit, lineCost } from "./money.mjs";
import { requireProject, requireAction, audit, approvalRoute, Denied } from "./perm.mjs";
import { payloadHash, reverseEvent, postEntry, assertItemCostMatches } from "./ledger.mjs";

function err(code) { const e = new Error(code); e.code = code; return e; }

// 申请更正：change = {op:'correct'|'reverse', amount?, accountId?, businessDate?, direction?, reason}
// correct 通过「镜像旧事件 + 新事件」实现：批准时先 reverse 原事件，再按新字段 postEntry（同 doc 新 revision 由新 doc 承载会破坏业务号一致——
// 因此更正采用：reverse 原事件 + 以原 doc 关联的新事件入账。为保持 business_doc 1:N ledger_event 与 finalized_revision，
// 新事件挂在原 doc 上，revision=max+1。）
export function requestChange(db, user, { docId, change, reason }) {
  require(reason && reason.trim().length > 0, "BAD_INPUT");
  const doc = db.prepare("SELECT * FROM business_doc WHERE id=?").get(docId);
  if (!doc) throw err("NOT_FOUND");
  requireProject(db, user, doc.project_id);
  requireAction(db, user, "request_change");
  const posted = db.prepare("SELECT * FROM ledger_event WHERE doc_id=? AND state='posted' ORDER BY revision DESC LIMIT 1").get(docId);
  if (!posted) throw err("NOT_FOUND");
  if (change.op === "correct") {
    if (change.amount != null) require(units(change.amount) > 0, "AMOUNT");
    if (change.businessDate != null) require(/^\d{4}-\d{2}-\d{2}$/.test(change.businessDate), "BAD_INPUT");
  } else if (change.op !== "reverse") throw err("BAD_INPUT");

  const route = approvalRoute(db, user);
  if (route.candidates.length === 0) throw err("NO_REVIEWER");
  const assigned = route.candidates[0];
  return tx(db, () => {
    const info = db.prepare(
      "INSERT INTO approval(applicant,assigned_to,doc_id,expected_version,change_json,reason,status) VALUES(?,?,?,?,?,?,'pending')"
    ).run(user.id, assigned.id, docId, posted.revision, JSON.stringify(change), reason);
    const id = Number(info.lastInsertRowid);
    audit(db, { requestId: "appr/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: doc.project_id, action: "request_change", objectType: "approval", objectKey: String(id), after: { change, expectedVersion: posted.revision }, reason });
    return { approvalId: id, assignedTo: assigned.id, assignedName: assigned.display_name, status: "pending" };
  });
}

// 结算调额申请：财务提交→主管理；主管理提交→财务
export function requestSettlement(db, user, { projectId, category, confirmed, reference, reason, effectiveDate }) {
  require(reason && reason.trim().length > 0, "BAD_INPUT");
  requireProject(db, user, projectId);
  requireAction(db, user, "submit_settlement");
  const confirmedCent = units(confirmed);
  const referenceCent = reference != null ? units(reference) : null;
  const cat = db.prepare("SELECT id FROM category WHERE project_id=? AND (name=? OR code=?)").get(projectId, category, category);
  if (!cat) throw err("CATEGORY");
  let settlement = db.prepare("SELECT id FROM settlement WHERE project_id=? AND category_id=?").get(projectId, cat.id);
  const route = approvalRoute(db, user);
  const targetRole = user.role === "admin" ? "finance" : "admin";
  const reviewers = db.prepare("SELECT id,display_name FROM app_user WHERE global_role=? AND active=1 AND id<>?").all(targetRole, user.id);
  if (reviewers.length === 0) throw err("NO_REVIEWER");
  return tx(db, () => {
    if (!settlement) {
      const si = db.prepare("INSERT INTO settlement(project_id,category_id) VALUES(?,?)").run(projectId, cat.id);
      settlement = { id: Number(si.lastInsertRowid) };
    }
    const latest = db.prepare("SELECT coalesce(max(revision),0) AS n FROM settlement_version WHERE settlement_id=?").get(settlement.id).n;
    const info = db.prepare(
      "INSERT INTO approval(applicant,assigned_to,settlement_id,expected_version,change_json,reason,status) VALUES(?,?,?,?,?,?,'pending')"
    ).run(user.id, reviewers[0].id, settlement.id, latest, JSON.stringify({ confirmedCent, referenceCent, effectiveDate: effectiveDate || new Date().toISOString().slice(0, 10), categoryId: cat.id }), reason);
    const id = Number(info.lastInsertRowid);
    audit(db, { requestId: "settle/" + randomBytes(6).toString("hex"), actorId: user.id, projectId, action: "request_settlement", objectType: "approval", objectKey: String(id), after: { confirmedCent, expectedVersion: latest }, reason });
    return { approvalId: id, assignedTo: reviewers[0].id, status: "pending" };
  });
}

// 审批决定：approve / return。并发两人同时批准同一版本 → 只生效一次（approval_once + 版本复验）。
export function decide(db, user, { approvalId, decision, note }) {
  require(decision === "approve" || decision === "return", "BAD_INPUT");
  if (decision === "return") require(note && note.trim().length > 0, "BAD_INPUT");
  const ap = db.prepare("SELECT * FROM approval WHERE id=?").get(approvalId);
  if (!ap) throw err("NOT_FOUND");
  if (ap.status !== "pending") throw err("ALREADY_DECIDED");
  if (ap.assigned_to !== user.id) throw new Denied("ASSIGNEE");
  if (ap.applicant === user.id) throw new Denied("SELF");
  requireAction(db, user, ap.settlement_id ? "approve_settlement" : "approve_change");
  // 复验审批人当前角色仍可审批
  const me = db.prepare("SELECT global_role,active FROM app_user WHERE id=?").get(user.id);
  if (!me.active || !["admin", "finance"].includes(me.global_role)) throw new Denied("ROLE");

  return tx(db, () => {
    if (decision === "return") {
      db.prepare("UPDATE approval SET status='returned', decided_by=?, decision_note=?, decided_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'")
        .run(user.id, note, approvalId);
      audit(db, { requestId: "decide/" + randomBytes(6).toString("hex"), actorId: user.id, action: "return", objectType: "approval", objectKey: String(approvalId), reason: note });
      return { approvalId, status: "returned" };
    }
    const change = JSON.parse(ap.change_json);
    // 以申请人身份生效（DDL check_poster_role 按事件 actor 查权；审批人只作决定）
    const applicant = db.prepare("SELECT id,global_role,display_name FROM app_user WHERE id=?").get(ap.applicant);
    const actor = { id: applicant.id, role: applicant.global_role };
    if (ap.settlement_id) {
      const latest = db.prepare("SELECT coalesce(max(revision),0) AS n FROM settlement_version WHERE settlement_id=?").get(ap.settlement_id).n;
      if (latest !== ap.expected_version) throw err("VERSION");
      const vi = db.prepare(
        "INSERT INTO settlement_version(settlement_id,revision,effective_date,reference_cent,confirmed_cent,reason,actor_id) VALUES(?,?,?,?,?,?,?)"
      ).run(ap.settlement_id, latest + 1, change.effectiveDate, change.referenceCent ?? null, change.confirmedCent, ap.reason, actor.id);
      const versionId = Number(vi.lastInsertRowid);
      db.prepare("UPDATE approval SET status='approved', decided_by=?, decision_note=?, decided_at=CURRENT_TIMESTAMP, result_settlement_version=? WHERE id=? AND status='pending'")
        .run(user.id, note ?? null, versionId, approvalId);
      audit(db, { requestId: "decide/" + randomBytes(6).toString("hex"), actorId: user.id, action: "approve_settlement", objectType: "settlement_version", objectKey: String(versionId), after: { confirmedCent: change.confirmedCent } });
      return { approvalId, status: "approved", settlementVersionId: versionId };
    }
    // 业务更正：冲销/更正事件以审批人身份入账（DDL check_poster_role：现场角色只能录 expense/reclass，
    // reverse 等须 admin/finance；申请人身份与原始分录保留在 audit_log 与 approval.applicant）。
    const posted = db.prepare("SELECT * FROM ledger_event WHERE doc_id=? AND state='posted' ORDER BY revision DESC LIMIT 1").get(ap.doc_id);
    if (!posted || posted.revision !== ap.expected_version) throw err("VERSION");
    const decider = { id: user.id, role: user.role };
    let resultEventId;
    if (change.op === "reverse") {
      const r = reverseEvent(db, decider, { targetEvent: posted.id, requestKey: "appr-rev/" + approvalId, reason: ap.reason });
      resultEventId = r.eventId;
    } else {
      // correct：镜像旧事件（reverse），再按更正后字段在原 doc 上写新 revision。
      // 结果指向更正事件；冲销事件同 doc 留痕。
      reverseEvent(db, decider, { targetEvent: posted.id, requestKey: "appr-rev/" + approvalId, reason: ap.reason });
      const newInput = buildCorrectedInput(db, posted, change);
      const e = postEntryOnDoc(db, decider, ap.doc_id, newInput, "appr-fix/" + approvalId);
      resultEventId = e.eventId;
    }
    db.prepare("UPDATE approval SET status='approved', decided_by=?, decision_note=?, decided_at=CURRENT_TIMESTAMP, result_event_id=? WHERE id=? AND status='pending'")
      .run(user.id, note ?? null, resultEventId, approvalId);
    audit(db, { requestId: "decide/" + randomBytes(6).toString("hex"), actorId: user.id, action: "approve_change", objectType: "approval", objectKey: String(approvalId), after: { resultEventId } });
    return { approvalId, status: "approved", resultEventId };
  });
}

// 从原事件+变更构造新输入（保留原分类拆分/明细行，只改金额/账户/日期/方向）
function buildCorrectedInput(db, posted, change) {
  const cash = db.prepare("SELECT account_id,amount_cent FROM cash_line WHERE event_id=?").all(posted.id);
  const costLines = db.prepare("SELECT l.category_id,l.amount_cent,c.name FROM allocation_line l JOIN allocation a ON a.id=l.group_id JOIN category c ON c.id=l.category_id WHERE a.event_id=? AND a.basis='cost'").all(posted.id);
  const oldAmountCent = cash.length ? Math.abs(cash[0].amount_cent) : costLines.reduce((s, a) => s + a.amount_cent, 0);
  const amountCent = change.amount != null ? units(change.amount) : oldAmountCent;
  const direction = change.direction || (cash[0]?.amount_cent > 0 ? "in" : "out");
  const accountId = change.accountId != null ? Number(change.accountId) : cash[0]?.account_id;
  const kind = posted.kind === "cost_only" ? "cost_only" : posted.kind === "pay_only" ? "pay_only" : direction === "in" ? "income" : "expense";
  // 成本拆分：单类别直接带名；多类别按原比例重摊（最大余数法，守恒）
  let category, costSplit;
  if (costLines.length === 1) category = costLines[0].name;
  else if (costLines.length > 1) {
    const weights = Object.fromEntries(costLines.map((l) => [l.name, l.amount_cent]));
    const parts = apportion(amountCent, weights);
    costSplit = Object.fromEntries(Object.entries(parts).map(([name, cent]) => [name, (cent / 100).toFixed(2)]));
  }
  const items = (change.items && change.items.length)
    ? change.items
    : db.prepare("SELECT item_name,spec,unit,qty_hundredth,buy_unit_cent,settle_unit_cent,recipient,location,extra_json FROM item_line WHERE event_id=?").all(posted.id)
      .map((r) => ({
        name: r.item_name, spec: r.spec, unit: r.unit,
        qty: r.qty_hundredth != null ? (r.qty_hundredth / 100).toFixed(2) : null,
        buyUnit: r.buy_unit_cent != null ? (r.buy_unit_cent / 100).toFixed(2) : null,
        settleUnit: r.settle_unit_cent != null ? (r.settle_unit_cent / 100).toFixed(2) : null,
        recipient: r.recipient, location: r.location, extraJson: r.extra_json,
      }));
  return {
    projectId: posted.project_id, businessDate: change.businessDate || posted.business_date,
    direction, amount: (amountCent / 100).toFixed(2), accountId, kind,
    category, costSplit, items: items.length ? items : undefined,
    entryDomain: posted.entry_domain, description: "更正生效",
  };
}

// 在原 doc 上追加新 revision 事件（更正专用；镜像分录构造，挂原 doc 保持业务号一致）。
// export 供数据修复脚本复用（工单 m03650 要求处理已存在的坏流水：先 reverse 再按正确成本重写，业务号不变）。
export function postEntryOnDoc(db, user, docId, input, requestKey) {
  const doc = db.prepare("SELECT * FROM business_doc WHERE id=?").get(docId);
  const hash = payloadHash({ ...input, docId, requestKey });
  const prior = db.prepare("SELECT id,payload_hash,state FROM ledger_event WHERE request_key=?").get(requestKey);
  if (prior) {
    if (prior.payload_hash !== hash) throw err("KEY_CONFLICT");
    return { eventId: prior.id, replay: true };
  }
  const amountCent = units(input.amount);
  if (input.kind === "cost_only" || input.kind === "expense") assertItemCostMatches(input.items, amountCent);
  const revision = db.prepare("SELECT coalesce(max(revision),0)+1 AS n FROM ledger_event WHERE doc_id=? AND state='posted'").get(docId).n;
  const info = db.prepare(
    "INSERT INTO ledger_event(doc_id,project_id,revision,kind,state,business_date,entry_domain,request_key,payload_hash,actor_id) VALUES(?,?,?,?, 'draft',?,?,?,?,?)"
  ).run(docId, doc.project_id, revision, input.kind, input.businessDate, input.entryDomain || "other", requestKey, hash, user.id);
  const eventId = Number(info.lastInsertRowid);
  if (input.kind !== "cost_only") {
    const signed = input.kind === "income" ? amountCent : -amountCent;
    db.prepare("INSERT INTO cash_line(event_id,project_id,account_id,amount_cent) VALUES(?,?,?,?)").run(eventId, doc.project_id, input.accountId, signed);
  }
  if (input.kind !== "pay_only" && input.kind !== "income") {
    let parts;
    if (input.costSplit) {
      const entries = Object.fromEntries(Object.entries(input.costSplit).map(([name, v]) => {
        const cat = db.prepare("SELECT id FROM category WHERE project_id=? AND (name=? OR code=?)").get(doc.project_id, name, name);
        if (!cat) throw err("CATEGORY");
        return [String(cat.id), v];
      }));
      parts = manualSplit(amountCent, entries);
    } else {
      const cat = db.prepare("SELECT id FROM category WHERE project_id=? AND (name=? OR code=?)").get(doc.project_id, input.category, input.category);
      const cid = cat ? Number(cat.id) : Number(db.prepare("SELECT id FROM category WHERE project_id=? AND code='unclassified'").get(doc.project_id).id);
      parts = { [String(cid)]: amountCent };
    }
    const lines = Object.entries(parts).map(([cid, cent], i) => ({ key: String(i), categoryId: Number(cid), cent }));
    const gi = db.prepare("INSERT INTO allocation(project_id,event_id,basis,total_cent,method) VALUES(?,?,'cost',?,'manual')").run(doc.project_id, eventId, amountCent);
    for (const l of lines) db.prepare("INSERT INTO allocation_line(group_id,project_id,line_key,category_id,amount_cent) VALUES(?,?,?,?,?)").run(Number(gi.lastInsertRowid), doc.project_id, l.key, l.categoryId, l.cent);
    if (input.kind === "expense") {
      const gp = db.prepare("INSERT INTO allocation(project_id,event_id,basis,total_cent,method) VALUES(?,?,'payment',?,'manual')").run(doc.project_id, eventId, amountCent);
      for (const l of lines) db.prepare("INSERT INTO allocation_line(group_id,project_id,line_key,category_id,amount_cent) VALUES(?,?,?,?,?)").run(Number(gp.lastInsertRowid), doc.project_id, l.key, l.categoryId, l.cent);
    }
  }
  if (input.items) {
    for (const it of input.items) {
      const qty = it.qty != null ? units(it.qty) : null;
      const buy = it.buyUnit != null ? units(it.buyUnit) : null;
      const settle = it.settleUnit != null ? units(it.settleUnit) : null;
      const lc = qty != null && buy != null ? lineCost(qty, buy) : null;
      const ls = qty != null && settle != null ? lineCost(qty, settle) : null;
      db.prepare("INSERT INTO item_line(event_id,item_name,spec,unit,qty_hundredth,buy_unit_cent,settle_unit_cent,line_cost_cent,line_settle_cent,recipient,location,extra_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(eventId, it.name, it.spec ?? null, it.unit ?? null, qty, buy, settle, lc, ls, it.recipient ?? null, it.location ?? null, it.extraJson ?? null);
    }
  }
  db.prepare("UPDATE ledger_event SET state='posted', posted_at=CURRENT_TIMESTAMP WHERE id=?").run(eventId);
  return { eventId, replay: false };
}

// 待办列表
export function todoList(db, user) {
  const approvals = db.prepare(
    "SELECT a.*, u.display_name AS applicant_name FROM approval a JOIN app_user u ON u.id=a.applicant WHERE a.status='pending' AND (a.assigned_to=? OR a.applicant=?) ORDER BY a.id"
  ).all(user.id, user.id);
  let unclassified = [];
  if (user.role !== "owner") {
    // 按单据聚合「待分类」净额：改类负行与原正行分属不同事件，须先按 doc 求和再筛 >0，
    // 否则归类成功后列表仍会残留原事件的正行。
    unclassified = db.prepare(
      "SELECT e.id AS event_id, x.doc_id, e.business_date, d.description, d.recorder, x.net_cent AS amount_cent, d.project_id, p.name AS project_name " +
      "FROM (SELECT ev.doc_id, SUM(l.amount_cent) AS net_cent FROM allocation_line l " +
      "JOIN allocation a ON a.id=l.group_id JOIN ledger_event ev ON ev.id=a.event_id JOIN category c ON c.id=l.category_id " +
      "WHERE ev.state='posted' AND a.basis='cost' AND c.code='unclassified' GROUP BY ev.doc_id HAVING SUM(l.amount_cent)>0) x " +
      "JOIN business_doc d ON d.id=x.doc_id JOIN ledger_event e ON e.doc_id=x.doc_id AND e.revision=1 " +
      "JOIN project p ON p.id=d.project_id " +
      "WHERE (d.recorder=? OR ? IN ('admin','finance')) ORDER BY e.id"
    ).all(user.id, user.role);
  }
  return { approvals, unclassified };
}
