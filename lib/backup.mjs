// 一致性备份与恢复：SQLite 在线备份 API（WAL 安全），恢复到隔离实例后逐表核对。
import { backup } from "node:sqlite";
import { mkdirSync, existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { openDb, isInitialized } from "./db.mjs";

// 在线备份到文件（不阻塞写；返回备份页数）。目标目录自动创建。
export async function backupDb(db, destPath) {
  mkdirSync(dirname(destPath), { recursive: true });
  const pages = await backup(db, destPath);
  return { destPath, pages, bytes: statSync(destPath).size };
}

// 从备份文件打开隔离实例（只读核对用）；调用方负责 close。
export function openBackup(path) {
  if (!existsSync(path)) { const e = new Error("NOT_FOUND"); e.code = "NOT_FOUND"; throw e; }
  const db = openDb(path);
  if (!isInitialized(db)) { const e = new Error("BAD_BACKUP"); e.code = "BAD_BACKUP"; throw e; }
  return db;
}

// 逐表行数 + 关键基准核对：切账/余额/专户/票据/审计/原单引用。
// 返回 {ok, tables:{name:{src,dst}}, checks:[{name,ok,src,dst}]}。
export function verifyRestore(srcDb, dstDb, { projectId }) {
  const tables = ["app_user", "project", "cash_account", "project_account", "category", "business_doc",
    "ledger_event", "cash_line", "allocation", "allocation_line", "lot_line", "item_line",
    "receivable_lot", "lot_opening", "migration_cutover", "settlement", "settlement_version",
    "invoice", "invoice_version", "invoice_match", "supplier_payment", "approval",
    "source_batch", "source_row", "source_post", "archive_fact", "audit_log", "llm_run", "entry_draft", "query_answer",
    "v2_project_role", "v2_draft", "v2_request", "v2_cutover_map",
    "v2_adjustment", "v2_source_revision", "v2_query_context", "v2_doc_meta", "v2_meta",
    "v2_journal_applied", "v2_prepay_refund"];
  const counts = {};
  let ok = true;
  for (const t of tables) {
    const s = srcDb.prepare(`SELECT count(*) n FROM ${t}`).get().n;
    const d = dstDb.prepare(`SELECT count(*) n FROM ${t}`).get().n;
    counts[t] = { src: s, dst: d };
    if (s !== d) ok = false;
  }
  const checks = [];
  const cmp = (name, sql, params = []) => {
    const s = JSON.stringify(srcDb.prepare(sql).all(...params));
    const d = JSON.stringify(dstDb.prepare(sql).all(...params));
    const pass = s === d;
    if (!pass) ok = false;
    checks.push({ name, ok: pass });
  };
  cmp("cutover", "SELECT account_id,cutoff_date,expected_cent FROM migration_cutover WHERE project_id=? ORDER BY account_id", [projectId]);
  cmp("balance", "SELECT account_id,sum(amount_cent) n FROM posted_cash WHERE project_id=? GROUP BY account_id ORDER BY account_id", [projectId]);
  cmp("lots", "SELECT lot_id,outstanding_cent FROM receivable_balance WHERE project_id=? ORDER BY lot_id", [projectId]);
  cmp("invoices", "SELECT i.internal_no,v.billed_cent,v.paid_cent FROM latest_invoice v JOIN invoice i ON i.id=v.invoice_id WHERE i.project_id=? ORDER BY i.id", [projectId]);
  cmp("settlements", "SELECT c.name,v.confirmed_cent FROM latest_settlement v JOIN settlement s ON s.id=v.settlement_id JOIN category c ON c.id=s.category_id WHERE s.project_id=? ORDER BY c.id", [projectId]);
  cmp("audit", "SELECT request_id,seq,action,outcome FROM audit_log WHERE project_id=? ORDER BY id", [projectId]);
  cmp("source_refs", "SELECT sp.source_id,sp.doc_id FROM source_post sp JOIN business_doc d ON d.id=sp.doc_id WHERE d.project_id=? ORDER BY sp.source_id", [projectId]);
  cmp("archive", "SELECT metric,dimension_key,amount_text,quality FROM archive_fact WHERE project_id=? ORDER BY id", [projectId]);
  cmp("v2_business", "SELECT d.id,d.status,d.revision,d.candidate_json,d.receipt_json FROM v2_draft d WHERE d.project_id=? ORDER BY d.id", [projectId]);
  cmp("v2_receipt_links", "SELECT d.id,e.id,e.state,b.business_no FROM v2_draft d JOIN ledger_event e ON e.request_key LIKE 'v2/'||d.id||'/%' JOIN business_doc b ON b.id=e.doc_id WHERE d.project_id=? ORDER BY d.id,e.id", [projectId]);
  return { ok, tables: counts, checks };
}
