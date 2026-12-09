// 系统管理 API（仅主管理）：总览数据 + 建项目/建账户/挂账户/建专户
// + 历史试导入/切账/期初 + 模型配置/脱敏别名 + 对账。
// 建号与授权走 /api/users（create_user/grant_membership/grant_account）。
import { db, json, body, currentUser, fail } from "../../../lib/api.mjs";
import { requireAction, audit, Denied } from "../../../lib/perm.mjs";
import { tx } from "../../../lib/db.mjs";
import { randomBytes } from "node:crypto";
import { stageImport, setCutover, postOpening, setLotOpening, archiveQuery, crossPeriodCost, reconcile } from "../../../lib/history.mjs";
import { MODEL_PRESETS } from "../../../lib/model-presets.mjs";
import { testModelConnection, maskKey } from "../../../lib/gateway.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req) {
  if (process.env.JIZHANG_V2_ENABLED === "1") return json({ error: "V2_LEGACY_DISABLED" }, 403);
  const d = db();
  const user = currentUser(req);
  if (!user) return json({ error: "UNAUTHORIZED" }, 401);
  try {
    requireAction(d, user, "manage_users");
    const users = d.prepare("SELECT id,login_subject,display_name,global_role,active FROM app_user ORDER BY id").all();
    const memberships = d.prepare("SELECT m.user_id,m.project_id,p.name AS project_name FROM membership m JOIN project p ON p.id=m.project_id").all();
    const grants = d.prepare("SELECT g.user_id,g.project_id,g.account_id,g.can_post,g.can_balance,a.name AS account_name FROM account_grant g JOIN cash_account a ON a.id=g.account_id").all();
    const projects = d.prepare("SELECT id,code,name,archived FROM project ORDER BY id").all();
    const accounts = d.prepare("SELECT id,code,name,kind FROM cash_account ORDER BY id").all();
    const links = d.prepare("SELECT project_id,account_id FROM project_account").all();
    const lots = d.prepare(
      "SELECT l.id,l.project_id,l.kind,l.counterparty,l.lot_no, coalesce(b.outstanding_cent,0) AS outstanding_cent " +
      "FROM receivable_lot l LEFT JOIN receivable_balance b ON b.lot_id=l.id ORDER BY l.id"
    ).all();
    const mc = d.prepare("SELECT id,enabled,endpoint,api_key_ref,model_version,prompt_version,preset_id,thinking_off,updated_at FROM model_config WHERE id=1").get();
    // 密钥只回掩码：字面值绝不回传前端（环境变量名原样显示，它本身不是秘密）。
    const modelConfig = mc ? { ...mc, hasKey: !!mc.api_key_ref, api_key_ref: maskKey(mc.api_key_ref) } : mc;
    const aliases = d.prepare("SELECT id,name,kind,created_at FROM person_alias ORDER BY id").all();
    return json({ users, memberships, grants, projects, accounts, links, lots, modelConfig, aliases, presets: MODEL_PRESETS });
  } catch (err) { return fail(err, req, user, "admin_get"); }
}

export async function POST(req) {
  const d = db();
  const user = currentUser(req);
  if (!user) return json({ error: "UNAUTHORIZED" }, 401);
  const b = await body(req);
  if (process.env.JIZHANG_V2_ENABLED === "1" && !["create_project", "create_account", "link_account"].includes(b.action))
    return json({ error: "V2_LEGACY_DISABLED" }, 403);
  try {
    // 历史试导入：财务也有 import_stage 权限（PRD），其余动作仅主管理。
    if (b.action === "stage_import") {
      return json(stageImport(d, user, b.input || {}));
    }
    if (b.action === "archive_query") {
      return json(archiveQuery(d, user, b.input || {}));
    }
    if (b.action === "cross_period_cost") {
      return json(crossPeriodCost(d, user, b.input || {}));
    }
    if (b.action === "reconcile") {
      requireAction(d, user, "summary");
      return json(reconcile(d, b.input || {}));
    }
    requireAction(d, user, "manage_users");
    switch (b.action) {
      case "create_project": {
        if (user.role !== "admin") return json({ error: "ACTION" }, 403);
        const id = tx(d, () => {
          const info = d.prepare("INSERT INTO project(code,name) VALUES(?,?)").run(b.code, b.name);
          const pid = Number(info.lastInsertRowid);
          for (const name of ["小料", "广告", "人工", "机械", "项目部其他", "其他杂费", "防水费用", "防水辅助材料"]) {
            d.prepare("INSERT INTO category(project_id,code,name) VALUES(?,?,?)").run(pid, name, name);
          }
          audit(d, { requestId: "proj/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: pid, action: "create_project", objectType: "project", objectKey: String(pid), after: { code: b.code, name: b.name } });
          return pid;
        });
        return json({ ok: true, projectId: id }, 201);
      }
      case "create_account": {
        if (user.role !== "admin") return json({ error: "ACTION" }, 403);
        const id = tx(d, () => {
          const info = d.prepare("INSERT INTO cash_account(code,name,owner_id,kind) VALUES(?,?,?,?)").run(b.code, b.name, b.ownerId ?? null, b.kind);
          const aid = Number(info.lastInsertRowid);
          audit(d, { requestId: "acct/" + randomBytes(6).toString("hex"), actorId: user.id, action: "create_account", objectType: "cash_account", objectKey: String(aid), after: { code: b.code, kind: b.kind } });
          return aid;
        });
        return json({ ok: true, accountId: id }, 201);
      }
      case "link_account": {
        if (user.role !== "admin") return json({ error: "ACTION" }, 403);
        tx(d, () => {
          d.prepare("INSERT INTO project_account(project_id,account_id) VALUES(?,?)").run(b.projectId, b.accountId);
          audit(d, { requestId: "link/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: b.projectId, action: "link_account", objectType: "project_account", objectKey: `${b.projectId}/${b.accountId}` });
        });
        return json({ ok: true });
      }
      case "create_lot": {
        if (user.role !== "admin") return json({ error: "ACTION" }, 403);
        if (!b.lotNo) return json({ error: "BAD_INPUT" }, 400);
        const id = tx(d, () => {
          const info = d.prepare("INSERT INTO receivable_lot(project_id,kind,counterparty,lot_no) VALUES(?,?,?,?)").run(b.projectId, b.kind || "deposit", b.counterparty || "", b.lotNo);
          const lid = Number(info.lastInsertRowid);
          audit(d, { requestId: "lot/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: b.projectId, action: "create_lot", objectType: "receivable_lot", objectKey: String(lid), after: { kind: b.kind, counterparty: b.counterparty, lotNo: b.lotNo } });
          return lid;
        });
        return json({ ok: true, lotId: id }, 201);
      }
      case "set_cutover": {
        return json(setCutover(d, user, b.input || {}));
      }
      case "post_opening": {
        return json(postOpening(d, user, b.input || {}));
      }
      case "set_lot_opening": {
        return json(setLotOpening(d, user, b.input || {}));
      }
      case "set_model_config": {
        if (user.role !== "admin") return json({ error: "ACTION" }, 403);
        const i = b.input || {};
        // 密钥留空＝不修改库中原值（前端 GET 只回掩码，回填会把掩码当值提交，故空值必须保留原值）。
        const existingKey = d.prepare("SELECT api_key_ref FROM model_config WHERE id=1").get()?.api_key_ref ?? null;
        const nextKey = i.clearKey ? null : (i.apiKeyRef === undefined || i.apiKeyRef === "" ? existingKey : i.apiKeyRef);
        const before = d.prepare("SELECT enabled,endpoint,model_version,prompt_version,preset_id,thinking_off FROM model_config WHERE id=1").get();
        tx(d, () => {
          d.prepare("UPDATE model_config SET enabled=?,endpoint=?,api_key_ref=?,model_version=?,prompt_version=?,preset_id=?,thinking_off=?,updated_by=?,updated_at=datetime('now') WHERE id=1")
            .run(i.enabled ? 1 : 0, i.endpoint ?? null, nextKey, i.modelVersion || "mock-v1", i.promptVersion || "p1", i.presetId ?? null, i.thinkingOff ? 1 : 0, user.id);
          // 审计只存元数据：不含密钥值（api_key_ref 从不进 before/after），便于核对「误点保存」类影响。
          audit(d, { requestId: "model/" + randomBytes(6).toString("hex"), actorId: user.id, action: "set_model_config", objectType: "model_config", objectKey: "1", before, after: { enabled: i.enabled ? 1 : 0, endpoint: i.endpoint, modelVersion: i.modelVersion, promptVersion: i.promptVersion || "p1", presetId: i.presetId ?? null, thinkingOff: i.thinkingOff ? 1 : 0, keyChanged: nextKey !== existingKey } });
        });
        return json({ ok: true });
      }
      case "test_model_config": {
        // 「测试连接」与「保存配置」分离：只发一次脱敏样例请求，不写 model_config、不写 llm_run、不落业务数据。
        if (user.role !== "admin") return json({ error: "ACTION" }, 403);
        const result = await testModelConnection(d, b.input || undefined);
        return json(result);
      }
      case "add_person_alias": {
        if (user.role !== "admin") return json({ error: "ACTION" }, 403);
        const i = b.input || {};
        if (!i.name || i.name.length < 2) return json({ error: "BAD_INPUT" }, 400);
        const id = tx(d, () => {
          const info = d.prepare("INSERT INTO person_alias(name,kind,created_by) VALUES(?,?,?)").run(i.name, i.kind || "person", user.id);
          const aid = Number(info.lastInsertRowid);
          audit(d, { requestId: "alias/" + randomBytes(6).toString("hex"), actorId: user.id, action: "add_person_alias", objectType: "person_alias", objectKey: String(aid), after: { kind: i.kind || "person" } });
          return aid;
        });
        return json({ ok: true, aliasId: id }, 201);
      }
      default: return json({ error: "BAD_ACTION" }, 400);
    }
  } catch (err) { return fail(err, req, user, "admin:" + (b.action || "?")); }
}
