// 账户 API：项目内账户余额（can_balance 查权）+ 专户往来余额。
import { db, json, currentUser, fail } from "../../../lib/api.mjs";
import { requireProject, requireAction, canSeeBalance, isFullScope } from "../../../lib/perm.mjs";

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
    const accounts = d.prepare(
      "SELECT a.id,a.code,a.name,a.kind, coalesce((SELECT sum(c.amount_cent) FROM posted_cash c WHERE c.project_id=? AND c.account_id=a.id),0) AS balance_cent " +
      "FROM cash_account a JOIN project_account pa ON pa.account_id=a.id WHERE pa.project_id=?"
    ).all(projectId, projectId).filter((a) => canSeeBalance(d, user, projectId, a.id));
    // 专户往来仅全量角色可见（现场角色无 balance 动作）
    const lots = isFullScope(d, user) ? d.prepare(
      "SELECT l.id,l.kind,l.counterparty,l.lot_no, coalesce(b.outstanding_cent,0) AS outstanding_cent " +
      "FROM receivable_lot l LEFT JOIN receivable_balance b ON b.lot_id=l.id WHERE l.project_id=?"
    ).all(projectId) : [];
    return json({ accounts, lots });
  } catch (err) { return fail(err, req, user, "accounts"); }
}
export async function POST() { return json({ error: "NOT_FOUND" }, 404); }
