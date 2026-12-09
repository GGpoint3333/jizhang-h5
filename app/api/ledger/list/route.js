// 流水账 API：按项目/期间/账户/类别过滤，统一查权（现场仅本人或分配记录）。
import { db, json, currentUser, fail } from "@/lib/api.mjs";
import { requireProject, requireAction, canSeeDoc, isFullScope } from "@/lib/perm.mjs";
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
    requireAction(d, user, isFullScope(d, user) ? "all_detail" : "assigned_detail");
    const from = url.searchParams.get("from") || "0000-01-01";
    const to = url.searchParams.get("to") || "9999-12-31";
    const rows = d.prepare(
      "SELECT e.id AS event_id, e.doc_id, e.kind, e.business_date, e.revision, e.entry_domain, d.business_no, d.description, d.counterparty, d.recorder, u.display_name AS recorder_name, " +
      "(SELECT group_concat(a2.name, '、') FROM cash_line c JOIN cash_account a2 ON a2.id=c.account_id WHERE c.event_id=e.id) AS accounts, " +
      "(SELECT sum(c.amount_cent) FROM cash_line c WHERE c.event_id=e.id) AS cash_cent, " +
      "(SELECT sum(l.amount_cent) FROM allocation a JOIN allocation_line l ON l.group_id=a.id WHERE a.event_id=e.id AND a.basis='cost') AS cost_cent " +
      "FROM ledger_event e JOIN business_doc d ON d.id=e.doc_id JOIN app_user u ON u.id=d.recorder " +
      "WHERE e.project_id=? AND e.state='posted' AND e.business_date BETWEEN ? AND ? ORDER BY e.business_date DESC, e.id DESC LIMIT 500"
    ).all(projectId, from, to);
    const visible = rows.filter((r) => canSeeDoc(d, user, { id: r.doc_id, recorder: r.recorder }));
    // P2⑤：每笔附明细 item_line（规格/单价/数量/结算金额/人工工种），供「查看详情」展开复核。
    const itemStmt = d.prepare(
      "SELECT item_name, spec, unit, qty_hundredth, buy_unit_cent, settle_unit_cent, line_cost_cent, line_settle_cent, recipient, location, extra_json, priced_qty_hundredth, priced_unit, price_unit FROM item_line WHERE event_id=?"
    );
    // P1④：付款状态（成本口径 cost_only 时，区分「明确未付」vs「付款待核实」）。
    // 模型可能把原话裁短（「地磅安装，成本1000元，还没付钱」只留「地磅安装」），
    // 故优先读录入时按原话记下的 payHint，再退回摘要文本匹配。
    const UNPAID_RE = /未付|没付|赊|欠|后付|赊账|没付钱|未付钱|还没给钱|没有付钱|没结/;
    const draftStmt = d.prepare("SELECT fields_json FROM entry_draft WHERE posted_event=?");
    const hintOf = (r) => {
      const dr = draftStmt.get(r.event_id);
      if (!dr) return null;
      try { const f = JSON.parse(dr.fields_json); return { payHint: f.payHint, description: f.description }; } catch { return null; }
    };
    const payStatusOf = (r) => {
      if (r.kind !== "cost_only") return r.cash_cent != null ? (r.cash_cent !== 0 ? "paid" : "unpaid") : "unknown";
      const df = hintOf(r);
      if (df && df.payHint === "unpaid") return "unpaid";
      const text = `${r.description || ""} ${(df && df.description) || ""}`;
      return UNPAID_RE.test(text) ? "unpaid" : "unknown";
    };
    // 验收工单B：附该单据当前有效成本分类（含既往改类净额）与最新版本号，供改类入口使用。
    const allocStmt = d.prepare(
      "SELECT c.name AS category, sum(l.amount_cent) AS cent FROM posted_allocation l JOIN category c ON c.id=l.category_id WHERE l.doc_id=? AND l.basis='cost' GROUP BY l.category_id HAVING sum(l.amount_cent)<>0 ORDER BY c.name"
    );
    const payStmt = d.prepare(
      "SELECT c.name AS category, sum(l.amount_cent) AS cent FROM posted_allocation l JOIN category c ON c.id=l.category_id WHERE l.doc_id=? AND l.basis='payment' GROUP BY l.category_id HAVING sum(l.amount_cent)<>0 ORDER BY c.name"
    );
    const revStmt = d.prepare("SELECT max(revision) AS r FROM ledger_event WHERE doc_id=? AND state='posted'");
    for (const r of visible) {
      r.cost_categories = allocStmt.all(r.doc_id);
      r.payment_categories = payStmt.all(r.doc_id);
      r.current_revision = revStmt.get(r.doc_id)?.r ?? r.revision;
      r.items = itemStmt.all(r.event_id).map((it) => {
        let labor = null, machine = null;
        if (it.extra_json) { try { const x = JSON.parse(it.extra_json); labor = x.labor || null; machine = x.machine || null; } catch {} }
        const isLabor = !!labor, isMachine = !!machine;
        return {
          item_name: it.item_name, spec: it.spec, unit: it.unit,
          qty: it.qty_hundredth != null ? (it.qty_hundredth / 100) : null,
          buy_unit: it.buy_unit_cent != null ? (it.buy_unit_cent / 100) : null,
          settle_unit: it.settle_unit_cent != null ? (it.settle_unit_cent / 100) : null,
          line_cost: it.line_cost_cent != null ? (it.line_cost_cent / 100) : null,
          line_settle: it.line_settle_cent != null ? (it.line_settle_cent / 100) : null,
          recipient: it.recipient, location: it.location,
          // P0②：实物数量与计价数量分开返回，详情里能核对「5 个」和「2.4 平方」两组字段。
          priced_qty: it.priced_qty_hundredth != null ? (it.priced_qty_hundredth / 100) : null,
          priced_unit: it.priced_unit, price_unit: it.price_unit,
          is_labor: isLabor, is_machine: isMachine,
          workType: (labor || machine || {}).workType || null,
        };
      });
      r.pay_status = payStatusOf(r);
    }
    // 历史旧账流水（只读）：archive_fact metric='flow_item'，明细字段取自 source_row.raw_json。
    const hist = d.prepare(
      "SELECT af.id, af.source_id, af.dimension_key, af.date_text, af.amount_text, sr.raw_json FROM archive_fact af JOIN source_row sr ON sr.id=af.source_id WHERE af.project_id=? AND af.metric='flow_item' AND (af.date_text IS NULL OR (af.date_text BETWEEN ? AND ?)) ORDER BY af.date_text DESC, af.source_id ASC, af.id ASC"
    ).all(projectId, from, to).map((r) => {
      const inc = (r.dimension_key || "").startsWith("收入");
      const cents = inc ? units(String(r.amount_text)) : -units(String(r.amount_text));
      let raw = {};
      try { raw = JSON.parse(r.raw_json || "{}"); } catch { raw = {}; }
      return {
        event_id: null, history: true, kind: inc ? "income" : "expense",
        business_date: r.date_text || "2025-10-31", business_no: "历史旧账",
        description: raw.name || "（无摘要）", category: raw.cat || "",
        payer: raw.payer || "", payee: raw.payee || "", note: raw.note || "",
        cash_cent: cents, cost_cent: null, source_id: r.id, dimension_key: r.dimension_key,
      };
    });
    visible.push(...hist);
    return json({ rows: visible, from, to });
  } catch (err) { return fail(err, req, user, "ledger_list"); }
}
export async function POST() { return json({ error: "NOT_FOUND" }, 404); }
