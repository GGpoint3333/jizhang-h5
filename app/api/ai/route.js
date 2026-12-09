// 一句话记账/查账 API（阶段3）：模型网关 + 草稿确认 + 只读指标。
import { db, json, body, currentUser, fail } from "@/lib/api.mjs";
import { recordDraft, queryAsk } from "@/lib/gateway.mjs";
import { confirmDraft, discardDraft, updateDraft, getDraft, confirmLotDraft } from "@/lib/draft.mjs";
import { listOpenDocs, listPrepaySources } from "@/lib/payment.mjs";
import { draftCard } from "@/lib/voice.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  const d = db();
  const user = currentUser(req);
  if (!user) return json({ error: "UNAUTHORIZED" }, 401);
  const b = await body(req);
  try {
    switch (b.action) {
      case "record": return json(await recordDraft(d, user, b.input || {}));
      case "query": return json(await queryAsk(d, user, b.input || {}));
      case "confirm": {
        // 分派类型以服务端持久化草稿为准，客户端不能把普通支出改成 lot/op 绕到专户入账。
        const id = Number(b.input?.draftId);
        const row = Number.isInteger(id) && id > 0
          ? d.prepare("SELECT fields_json FROM entry_draft WHERE id=? AND owner_id=?").get(id, user.id)
          : null;
        let stored = {};
        try { stored = row ? JSON.parse(row.fields_json || "{}") : {}; } catch {}
        const isLot = stored.kind === "lot" || stored.op === "advance" || stored.op === "recovery";
        return json(isLot ? confirmLotDraft(d, user, b.input) : confirmDraft(d, user, b.input));
      }
      case "discard": return json(discardDraft(d, user, b.input || {}));
      case "update_draft": {
        // m13039：就地编辑后返回草稿卡（含 missing/lineIssues），让前端「当前可执行」提示与服务端校验同源。
        const r = updateDraft(d, user, b.input || {});
        const row = d.prepare("SELECT project_id FROM entry_draft WHERE id=?").get(r.draftId);
        return json({ ...r, card: row ? draftCard(r.fields, row.project_id, d) : null });
      }
      case "get_draft": return json(getDraft(d, user, b.input || {}));
      // m24193 ⑥：页面要能列出「可核销的旧单」和「可抵扣的预付款」，不能只在接口里存在。
      case "open_docs": return json(listOpenDocs(d, user, b.input || {}));
      case "prepay_sources": return json(listPrepaySources(d, user, b.input || {}));
      // m27015 E1：原 "party_ledger" case 调用了从未定义也从未发布的往来账函数，
      // 命中即 ReferenceError → HTTP 500。产品里没有任何入口调用该动作（全库 grep 仅此处引用），
      // 属未发布接口——直接移除，未知动作落到 default 的 BAD_ACTION 400。
      default: return json({ error: "BAD_ACTION" }, 400);
    }
  } catch (err) { return fail(err, req, user, "ai:" + (b.action || "?")); }
}

export async function GET() { return json({ error: "NOT_FOUND" }, 404); }


