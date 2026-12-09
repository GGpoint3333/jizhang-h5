// 审批 API：待办列表 / 结算申请 / 批准 / 退回。
import { db, json, body, currentUser, fail } from "../../../lib/api.mjs";
import { decide, requestSettlement, todoList } from "../../../lib/approval.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req) {
  const d = db();
  const user = currentUser(req);
  if (!user) return json({ error: "UNAUTHORIZED" }, 401);
  try { return json(todoList(d, user)); } catch (err) { return fail(err, req, user, "todo"); }
}

export async function POST(req) {
  const d = db();
  const user = currentUser(req);
  if (!user) return json({ error: "UNAUTHORIZED" }, 401);
  const b = await body(req);
  try {
    switch (b.action) {
      case "request_settlement": return json(requestSettlement(d, user, b.input));
      case "decide": return json(decide(d, user, b.input));
      default: return json({ error: "BAD_ACTION" }, 400);
    }
  } catch (err) {
    return fail(err, req, user, "approval:" + (b.action || "?"));
  }
}
