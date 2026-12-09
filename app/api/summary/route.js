// 项目概览 API：成本/收付/结算/开票/专户四组展示（只读，沿用既有查权与快照口径）。
import { db, json, currentUser, fail } from "@/lib/api.mjs";
import { requireProject, requireAction, isFullScope, canSeeBalance } from "@/lib/perm.mjs";
import { units } from "@/lib/money.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req) {
  const d = db();
  const user = currentUser(req);
  if (!user) return json({ error: "UNAUTHORIZED" }, 401);
  const url = new URL(req.url);
  const projectId = Number(url.searchParams.get("project") || 0);
  try {
    requireProject(d, user, projectId);
    requireAction(d, user, "summary");
    const project = d.prepare("SELECT name FROM project WHERE id=?").get(projectId);

    // 成本 = 实时 posted cost + 历史快照 metric='cost' 总表维度（dimension_key=''）
    const postedCost = d.prepare(
      "SELECT coalesce(sum(l.amount_cent),0) AS n FROM posted_allocation l WHERE l.project_id=? AND l.basis='cost'"
    ).get(projectId).n;
    const histCostRows = d.prepare(
      "SELECT amount_text FROM archive_fact WHERE project_id=? AND metric='cost' AND dimension_key=''"
    ).all(projectId);
    const histCost = histCostRows.reduce((s, r) => s + units(String(r.amount_text)), 0);
    const cost = postedCost + histCost;

    // 实际收付 = 现金行（income 正 / expense 负），按账户可见性过滤
    const canSeeCash = isFullScope(d, user);
    const cashRows = d.prepare(
      "SELECT c.account_id, c.amount_cent FROM posted_cash c WHERE c.project_id=?"
    ).all(projectId);
    const visibleCash = cashRows.filter((r) => canSeeCash || canSeeBalance(d, user, projectId, r.account_id));
    let cashIn = 0, cashOut = 0;
    for (const r of visibleCash) { if (r.amount_cent > 0) cashIn += r.amount_cent; else cashOut += Math.abs(r.amount_cent); }

    // 结算 = 最新结算 + 历史快照 metric='settlement'
    const setRows = d.prepare(
      "SELECT c.name AS category, v.confirmed_cent, v.reason FROM latest_settlement v JOIN settlement s ON s.id=v.settlement_id JOIN category c ON c.id=s.category_id WHERE s.project_id=? ORDER BY c.id"
    ).all(projectId);
    const histSet = d.prepare(
      "SELECT dimension_key AS category, amount_text AS confirmed, date_text FROM archive_fact WHERE project_id=? AND metric='settlement'"
    ).all(projectId)
      .map((r) => ({ category: r.category, confirmed_cent: units(String(r.confirmed)), reason: "历史快照", history: true }))
      .filter((r) => !setRows.some((x) => x.category === r.category));
    const settlement = { rows: [...setRows, ...histSet], totalCent: [...setRows.map((r) => ({ confirmed_cent: r.confirmed_cent })), ...histSet].reduce((s, r) => s + r.confirmed_cent, 0) };

    // 开票 = 最新发票 + 历史快照 metric='invoice_paid'
    const invRows = d.prepare(
      "SELECT i.internal_no, v.invoice_date, v.company, v.billed_cent, v.paid_cent FROM latest_invoice v JOIN invoice i ON i.id=v.invoice_id WHERE i.project_id=? ORDER BY i.id"
    ).all(projectId);
    const histInv = d.prepare(
      "SELECT dimension_key AS internal_no, amount_text AS paid, date_text FROM archive_fact WHERE project_id=? AND metric='invoice_paid'"
    ).all(projectId).map((r) => ({ internal_no: r.internal_no || "历史台账", paid_cent: units(String(r.paid)), invoice_date: r.date_text, history: true }));
    const invoice = {
      rows: [...invRows.map((r) => ({ ...r, history: false })), ...histInv],
      paidTotalCent: [...invRows.map((r) => ({ paid_cent: r.paid_cent })), ...histInv].reduce((s, r) => s + (r.paid_cent || 0), 0),
    };

    // 专户/往来 = 保证金、借款未回收余额（全量角色可见）
    const lots = isFullScope(d, user)
      ? d.prepare("SELECT l.id,l.kind,l.counterparty,l.lot_no,coalesce(b.outstanding_cent,0) AS outstanding_cent FROM receivable_lot l LEFT JOIN receivable_balance b ON b.lot_id=l.id WHERE l.project_id=?").all(projectId)
      : [];

    // 待办草稿（继续未完成）
    const drafts = dbDrafts(d, user, projectId);

    return json({
      project: { id: projectId, name: project?.name || "" },
      cost, costHistory: histCost, costPosted: postedCost,
      cash: { in: cashIn, out: cashOut, balance: cashIn - cashOut },
      settlement,
      invoice,
      lots,
      drafts,
    });
  } catch (err) { return fail(err, req, user, "summary"); }
}

// 本人 editing 草稿数（继续未完成事项）；全量角色见项目内全部，现场仅本人。
// E05/R05：返回稳定 id + revision + 完整字段（含 items/location/category/payStatus），并去掉 LIMIT 5 截断。
function dbDrafts(d, user, projectId) {
  const q = isFullScope(d, user)
    ? "SELECT id, revision, fields_json FROM entry_draft WHERE project_id=? AND state='editing' ORDER BY id DESC"
    : "SELECT id, revision, fields_json FROM entry_draft WHERE project_id=? AND state='editing' AND owner_id=? ORDER BY id DESC";
  const rows = isFullScope(d, user) ? d.prepare(q).all(projectId) : d.prepare(q).all(projectId, user.id);
  return rows.map((r) => {
    let f = {};
    try { f = JSON.parse(r.fields_json || "{}"); } catch { f = {}; }
    const it = (f.items || [])[0] || {};
    return {
      id: r.id, revision: r.revision,
      description: f.description || f.summary || (it.item_name || "未完成草稿"),
      amount: f.cost || f.amount || "",
      kind: f.kind || "", direction: f.direction || "out", category: f.category || "",
      location: f.location || it.location || "", payStatus: (f.accountName || f.accountId) ? "paid" : (f.direction === "in" ? "income" : "unknown"),
      item_name: it.item_name || "", item_qty: it.qty || "", item_unit: it.unit || "",
    };
  });
}

export async function POST() { return json({ error: "NOT_FOUND" }, 404); }