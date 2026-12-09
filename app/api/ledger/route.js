// 记账/调拨/专户/改类/撤销申请/付款核销 API。全部经统一查权；错误经 fail() 映射并留痕。
import { db, json, body, currentUser, fail } from "../../../lib/api.mjs";
import { postEntry, postTransfer, postLot, reclass } from "../../../lib/ledger.mjs";
import { requestChange } from "../../../lib/approval.mjs";
import { linkPayment, unlinkPayment } from "../../../lib/payment.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  const d = db();
  const user = currentUser(req);
  if (!user) return json({ error: "UNAUTHORIZED" }, 401);
  const b = await body(req);
  try {
    switch (b.action) {
      case "entry": return json(postEntry(d, user, b.input));
      case "transfer": return json(postTransfer(d, user, b.input));
      case "lot": return json(postLot(d, user, b.input));
      case "reclass": return json(reclass(d, user, b.input));
      case "request_change": return json(requestChange(d, user, b.input));
      // m21307 §12：付款核销关联（现金事实不变，只增删关联行）。
      case "link_payment": return json(linkPayment(d, user, b.input));
      case "unlink_payment": return json(unlinkPayment(d, user, b.input));
      default: return json({ error: "BAD_ACTION" }, 400);
    }
  } catch (err) {
    return fail(err, req, user, "ledger:" + (b.action || "?"));
  }
}
export async function GET() { return json({ error: "NOT_FOUND" }, 404); }
