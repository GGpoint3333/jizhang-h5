// 结算 API：最新确认结算（只读）+ 提交调额申请（走审批）。
import { db, json, body, currentUser, fail } from "../../../lib/api.mjs";
import { requireProject, requireAction } from "../../../lib/perm.mjs";
import { requestSettlement } from "../../../lib/approval.mjs";
import { linkSettlementPayment, unlinkSettlementPayment, listSettlementPaymentCandidates } from "../../../lib/payment.mjs";
import { units } from "../../../lib/money.mjs";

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
    const rows = d.prepare(
      "SELECT c.name AS category, s.id AS settlement_id, v.revision, v.effective_date, v.reference_cent, v.confirmed_cent, v.reason, v.created_at " +
      "FROM settlement s JOIN category c ON c.id=s.category_id JOIN latest_settlement v ON v.settlement_id=s.id WHERE s.project_id=? ORDER BY c.id"
    ).all(projectId);
    // 历史只读结算：archive_fact metric='settlement'（dimension_key=类别名），实时未覆盖的类别并入。
    const hist = d.prepare(
      "SELECT dimension_key AS category, amount_text AS confirmed, date_text AS effective_date, '历史快照' AS reason, 1 AS history FROM archive_fact WHERE project_id=? AND metric='settlement'"
    ).all(projectId)
      .map((r) => ({ ...r, history: true, confirmed_cent: units(String(r.confirmed)) }))
      .filter((r) => !rows.some((x) => x.category === r.category));
    rows.push(...hist);
    const total = rows.reduce((s, r) => s + r.confirmed_cent, 0);
    return json({ rows, totalCent: total });
  } catch (err) { return fail(err, req, user, "settlement_list"); }
}

export async function POST(req) {
  const d = db();
  const user = currentUser(req);
  if (!user) return json({ error: "UNAUTHORIZED" }, 401);
  const b = await body(req);
  try {
    if (b.action === "request") return json(requestSettlement(d, user, b.input));
    // m24193 ⑥：结算付款关联 / 解除关联 / 候选列表（普通授权用户可走完）。
    if (b.action === "link_payment") return json(linkSettlementPayment(d, user, b.input));
    if (b.action === "unlink_payment") return json(unlinkSettlementPayment(d, user, b.input));
    if (b.action === "list_payments") return json(listSettlementPaymentCandidates(d, user, b.input));
    return json({ error: "BAD_ACTION" }, 400);
  } catch (err) { return fail(err, req, user, "settlement_request"); }
}
