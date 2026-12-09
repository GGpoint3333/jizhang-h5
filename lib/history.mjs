// 阶段4：历史试导入（只读事实）+ 核实期初切账 + 跨期累计 + 备份恢复 + 并发/越权集成。
// 历史只读可查，不重放旧流水；期初经主管理核实后开新账；同批次/跨版本重复导入不重复入账。
import { createHash } from "node:crypto";
import { tx } from "./db.mjs";
import { requireAction, requireProject, isFullScope, audit, Denied } from "./perm.mjs";
import { postEntry } from "./ledger.mjs";
import { units, money } from "./money.mjs";

function err(code) { const e = new Error(code); e.code = code; return e; }
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

// ── 试导入：冻结原资料副本（SHA256+批次+来源行），只写只读事实，不落实时本金 ──────
// rows: [{sheet, address, raw}]；facts: [{sheet, address, metric, dimensionKey?, dateText?, amountText?, unit?, quality?}]
// 预演不产生任何 ledger_event / cash_line；重复同 SHA256+版本→返回原批次（幂等）。
export function stageImport(db, user, { projectId, fileName, version, rows, facts = [] }) {
  requireProject(db, user, projectId);
  requireAction(db, user, "import_stage");
  if (!Array.isArray(rows) || rows.length === 0) throw err("BAD_INPUT");
  const content = JSON.stringify(rows.map((r) => [r.sheet, r.address, r.raw]));
  const digest = sha256(content);
  const prior = db.prepare("SELECT id FROM source_batch WHERE sha256=? AND version=?").get(digest, version);
  if (prior) return { batchId: prior.id, replay: true, rowCount: db.prepare("SELECT count(*) n FROM source_row WHERE batch_id=?").get(prior.id).n };

  return tx(db, () => {
    const bInfo = db.prepare("INSERT INTO source_batch(sha256,version,file_name,imported_by) VALUES(?,?,?,?)")
      .run(digest, version, fileName, user.id);
    const batchId = Number(bInfo.lastInsertRowid);
    const rowIdByKey = new Map();
    for (const r of rows) {
      const info = db.prepare("INSERT INTO source_row(batch_id,sheet,address,raw_json) VALUES(?,?,?,?)")
        .run(batchId, r.sheet, r.address, JSON.stringify(r.raw));
      rowIdByKey.set(`${r.sheet}|${r.address}`, Number(info.lastInsertRowid));
    }
    let factCount = 0;
    for (const f of facts) {
      const sourceId = rowIdByKey.get(`${f.sheet}|${f.address}`);
      if (!sourceId) throw err("BAD_INPUT");
      db.prepare("INSERT INTO archive_fact(project_id,source_id,metric,dimension_key,date_text,amount_text,unit,quality) VALUES(?,?,?,?,?,?,?,?)")
        .run(projectId, sourceId, f.metric, f.dimensionKey ?? "", f.dateText ?? null, f.amountText ?? null, f.unit ?? null, f.quality ?? "review");
      factCount++;
    }
    audit(db, { requestId: "import/" + digest.slice(0, 16) + "/" + version, seq: 1, actorId: user.id, projectId, action: "import_stage", objectType: "source_batch", objectKey: String(batchId), after: { fileName, version, rows: rows.length, facts: factCount } });
    return { batchId, replay: false, rowCount: rows.length, factCount, sha256: digest };
  });
}

// ── 核实期初切账：主管理确认截止日与期望余额；expected 可后补（NULL→非NULL）──────
export function setCutover(db, admin, { projectId, accountId, cutoffDate, batchId, expected }) {
  if (admin.role !== "admin") throw new Denied("ADMIN");
  requireProject(db, admin, projectId);
  const expectedCent = expected == null ? null : units(expected);
  const prior = db.prepare("SELECT expected_cent FROM migration_cutover WHERE project_id=? AND account_id=?").get(projectId, accountId);
  if (prior) {
    // 已核实期初不可改；仅允许 NULL→非NULL 后补期望值（DDL cutoff_fix 同义）
    if (prior.expected_cent != null) throw err("CUTOVER_LOCKED");
    if (expectedCent == null) throw err("BAD_INPUT");
    db.prepare("UPDATE migration_cutover SET expected_cent=? WHERE project_id=? AND account_id=?").run(expectedCent, projectId, accountId);
    audit(db, { requestId: `cutover-fix/${projectId}/${accountId}`, seq: 1, actorId: admin.id, projectId, action: "cutover_fix", objectType: "migration_cutover", objectKey: String(accountId), after: { expectedCent } });
    return { projectId, accountId, expectedCent, fixed: true };
  }
  return tx(db, () => {
    db.prepare("INSERT INTO migration_cutover(project_id,account_id,cutoff_date,batch_id,expected_cent,approved_by) VALUES(?,?,?,?,?,?)")
      .run(projectId, accountId, cutoffDate, batchId, expectedCent, admin.id);
    audit(db, { requestId: `cutover/${projectId}/${accountId}`, seq: 1, actorId: admin.id, projectId, action: "cutover", objectType: "migration_cutover", objectKey: String(accountId), after: { cutoffDate, expectedCent } });
    return { projectId, accountId, cutoffDate, expectedCent };
  });
}

// ── 录入核实期初（opening）：金额=期望余额，日期=截止日，actor=主管理；唯一 ────────
export function postOpening(db, admin, { projectId, accountId, requestKey }) {
  if (admin.role !== "admin") throw new Denied("ADMIN");
  const m = db.prepare("SELECT cutoff_date,expected_cent FROM migration_cutover WHERE project_id=? AND account_id=?").get(projectId, accountId);
  if (!m || m.expected_cent == null) throw err("UNVERIFIED");
  const dup = db.prepare("SELECT 1 FROM posted_cash WHERE project_id=? AND account_id=? AND kind='opening'").get(projectId, accountId);
  if (dup) throw err("OPENING_EXISTS");
  // 经核实为零：DDL cash_line.amount_cent<>0 不允许零现金行；核实本身即余额 0，无需 opening 事件
  if (m.expected_cent === 0) return { kind: "opening", amountCent: 0, zeroVerified: true, projectId, accountId };
  return postEntry(db, admin, {
    projectId, accountId, kind: "opening", direction: "in",
    amount: money(m.expected_cent), businessDate: m.cutoff_date,
    description: "核实期初余额", requestKey: requestKey || `opening/${projectId}/${accountId}`,
  });
}

// ── 专户未结清额录入虚拟期初（实账不随之变化）；主管理批准；只增 ─────────────────
export function setLotOpening(db, admin, { projectId, lotId, cutoffDate, amount, sourceId }) {
  if (admin.role !== "admin") throw new Denied("ADMIN");
  requireProject(db, admin, projectId);
  const cent = units(amount);
  if (cent < 0) throw err("AMOUNT");
  const lot = db.prepare("SELECT id FROM receivable_lot WHERE id=? AND project_id=?").get(lotId, projectId);
  if (!lot) throw err("NOT_FOUND");
  if (db.prepare("SELECT 1 FROM lot_opening WHERE lot_id=?").get(lotId)) throw err("OPENING_EXISTS");
  return tx(db, () => {
    db.prepare("INSERT INTO lot_opening(project_id,lot_id,cutoff_date,amount_cent,source_id,approved_by) VALUES(?,?,?,?,?,?)")
      .run(projectId, lotId, cutoffDate, cent, sourceId, admin.id);
    audit(db, { requestId: `lot-opening/${lotId}`, seq: 1, actorId: admin.id, projectId, action: "lot_opening", objectType: "receivable_lot", objectKey: String(lotId), after: { cent, cutoffDate } });
    const outstanding = db.prepare("SELECT coalesce(outstanding_cent,0) n FROM receivable_balance WHERE lot_id=?").get(lotId).n;
    return { lotId, amountCent: cent, outstandingCent: outstanding };
  });
}

// ── 历史只读事实查询（archive_fact）：按指标/维度/期间；不触碰实时账 ─────────────
export function archiveQuery(db, user, { projectId, metric, dimensionKey, from, to }) {
  requireProject(db, user, projectId);
  requireAction(db, user, "query");
  const clauses = ["project_id=?"], params = [projectId];
  if (metric) { clauses.push("metric=?"); params.push(metric); }
  if (dimensionKey != null) { clauses.push("dimension_key=?"); params.push(dimensionKey); }
  if (from) { clauses.push("date_text>=?"); params.push(from); }
  if (to) { clauses.push("date_text<=?"); params.push(to); }
  const rows = db.prepare(`SELECT id,source_id,metric,dimension_key,date_text,amount_text,unit,quality FROM archive_fact WHERE ${clauses.join(" AND ")} ORDER BY id`).all(...params);
  return { projectId, metric: metric ?? null, rows, count: rows.length };
}

// ── 跨期累计成本＝历史截止日前经核对的成本＋次日起有效成本（同一业务不同视图不求两次和）──
export function crossPeriodCost(db, user, { projectId, category }) {
  requireProject(db, user, projectId);
  if (!isFullScope(db, user)) throw new Denied("SCOPE");
  const cutoff = db.prepare("SELECT min(cutoff_date) d FROM migration_cutover WHERE project_id=?").get(projectId)?.d ?? null;
  // 历史侧：archive_fact metric='cost'（经核对），截止日及以前
  // 无类别＝项目总成本，只取 dimension_key='' 的总表事实，避免与分类事实重复求和
  const hClauses = ["project_id=?", "metric='cost'"], hParams = [projectId];
  if (category) { hClauses.push("dimension_key=?"); hParams.push(category); }
  else { hClauses.push("dimension_key=''"); }
  if (cutoff) { hClauses.push("(date_text IS NULL OR date_text<=?)"); hParams.push(cutoff); }
  const hRows = db.prepare(`SELECT amount_text FROM archive_fact WHERE ${hClauses.join(" AND ")}`).all(...hParams);
  let histCent = 0;
  for (const r of hRows) if (r.amount_text != null) histCent += units(r.amount_text);
  // 新账侧：posted cost 分摊，截止日次日及以后
  const nClauses = ["l.project_id=?", "l.basis='cost'"], nParams = [projectId];
  if (category) {
    const cat = db.prepare("SELECT id FROM category WHERE project_id=? AND (name=? OR code=?)").get(projectId, category, category);
    if (cat) { nClauses.push("l.category_id=?"); nParams.push(cat.id); } else { nClauses.push("1=0"); }
  }
  if (cutoff) { nClauses.push("e.business_date>?"); nParams.push(cutoff); }
  const live = db.prepare(`SELECT coalesce(sum(l.amount_cent),0) n FROM posted_allocation l JOIN ledger_event e ON e.id=l.event_id WHERE ${nClauses.join(" AND ")}`).get(...nParams).n;
  return { projectId, category: category ?? null, cutoff, historyCent: histCent, liveCent: live, totalCent: histCent + live };
}

// ── 对账：历史基准 vs 当前库（切账基准/余额/专户/票据/审计/原单引用）──────────────
export function reconcile(db, { projectId }) {
  const balance = db.prepare("SELECT account_id, coalesce(sum(amount_cent),0) n FROM posted_cash WHERE project_id=? GROUP BY account_id ORDER BY account_id").all(projectId);
  const lots = db.prepare("SELECT lot_id, coalesce(outstanding_cent,0) n FROM receivable_balance WHERE project_id=? ORDER BY lot_id").all(projectId);
  const invoices = db.prepare("SELECT i.internal_no, v.billed_cent, v.paid_cent FROM latest_invoice v JOIN invoice i ON i.id=v.invoice_id WHERE i.project_id=? ORDER BY i.id").all(projectId);
  const settlements = db.prepare("SELECT c.name, v.confirmed_cent FROM latest_settlement v JOIN settlement s ON s.id=v.settlement_id JOIN category c ON c.id=s.category_id WHERE s.project_id=? ORDER BY c.id").all(projectId);
  const counts = {
    events: db.prepare("SELECT count(*) n FROM ledger_event WHERE project_id=? AND state='posted'").get(projectId).n,
    archiveFacts: db.prepare("SELECT count(*) n FROM archive_fact WHERE project_id=?").get(projectId).n,
    sourceRows: db.prepare("SELECT count(*) n FROM source_row sr JOIN source_batch sb ON sb.id=sr.batch_id").get().n,
    sourcePosts: db.prepare("SELECT count(*) n FROM source_post sp JOIN business_doc d ON d.id=sp.doc_id WHERE d.project_id=?").get(projectId).n,
    audit: db.prepare("SELECT count(*) n FROM audit_log WHERE project_id=?").get(projectId).n,
  };
  const cutover = db.prepare("SELECT account_id,cutoff_date,expected_cent FROM migration_cutover WHERE project_id=? ORDER BY account_id").all(projectId);
  return { projectId, balance, lots, invoices, settlements, counts, cutover };
}
