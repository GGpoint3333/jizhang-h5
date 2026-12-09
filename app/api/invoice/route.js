// 开票台账 API（阶段3）：版本化发票 + 回款关联 + 供应商实付关联。
import { db, json, body, currentUser, fail } from "@/lib/api.mjs";
import { listInvoices, upsertInvoice, matchReceipt, unmatchReceipt, linkSupplier } from "@/lib/invoice.mjs";
import { units } from "@/lib/money.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req) {
  const d = db();
  const user = currentUser(req);
  if (!user) return json({ error: "UNAUTHORIZED" }, 401);
  try {
    const projectId = Number(new URL(req.url).searchParams.get("project"));
    const data = listInvoices(d, user, projectId);
    // 历史只读开票：archive_fact metric='invoice_paid'（dimension_key=票号/名称），实时未覆盖并入。
    const hist = d.prepare(
      "SELECT dimension_key AS internal_no, amount_text AS paid_cent, date_text AS invoice_date FROM archive_fact WHERE project_id=? AND metric='invoice_paid'"
    ).all(projectId).map((r) => ({
      internal_no: r.internal_no || "历史台账", company: null, invoice_date: r.invoice_date,
      billed_cent: null, paid_cent: units(String(r.paid_cent)), history: true,
    }));
    data.invoices.push(...hist);
    return json(data);
  } catch (err) { return fail(err, req, user, "invoice_list"); }
}

export async function POST(req) {
  const d = db();
  const user = currentUser(req);
  if (!user) return json({ error: "UNAUTHORIZED" }, 401);
  const b = await body(req);
  try {
    switch (b.action) {
      case "upsert": return json(upsertInvoice(d, user, b.input || {}));
      case "match": return json(matchReceipt(d, user, b.input || {}));
      case "unmatch": return json(unmatchReceipt(d, user, b.input || {}));
      case "link_supplier": return json(linkSupplier(d, user, b.input || {}));
      default: return json({ error: "BAD_ACTION" }, 400);
    }
  } catch (err) { return fail(err, req, user, "invoice:" + (b.action || "?")); }
}
