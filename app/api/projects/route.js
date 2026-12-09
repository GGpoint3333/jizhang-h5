import { db, json, fail, body, currentUser } from "@/lib/api.mjs";
import { requireAction, visibleProjects, postableAccounts, audit } from "@/lib/perm.mjs";
import { tx } from "@/lib/db.mjs";
import { randomBytes } from "node:crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_CATEGORIES = ["小料", "广告", "人工", "机械", "项目部其他", "其他杂费", "防水费用", "防水辅助材料"];

export async function GET(req) {
  const user = currentUser(req);
  try {
    if (!user) return json({ error: "UNAUTHORIZED" }, 401);
    const d = db();
    const projects = visibleProjects(d, user).map((p) => ({
      ...p,
      postableAccounts: postableAccounts(d, user, p.id),
      categories: d.prepare("SELECT id,code,name FROM category WHERE project_id=? ORDER BY id").all(p.id),
    }));
    return json({ projects });
  } catch (err) { return fail(err, req, user, "projects_list"); }
}

// POST：主管理建项目（自动带八类费用类别）/ 建实际账户 / 项目挂账户
export async function POST(req) {
  const user = currentUser(req);
  const b = await body(req);
  try {
    const d = db();
    if (!user) return json({ error: "UNAUTHORIZED" }, 401);
    requireAction(d, user, "manage_business");
    if (user.role !== "admin") return json({ error: "ACTION", message: "项目与账户主数据仅主管理维护" }, 403);
    if (b.action === "create_project") {
      const id = tx(d, () => {
        const info = d.prepare("INSERT INTO project(code,name) VALUES(?,?)").run(b.code, b.name);
        const pid = Number(info.lastInsertRowid);
        for (const name of DEFAULT_CATEGORIES) {
          d.prepare("INSERT INTO category(project_id,code,name) VALUES(?,?,?)").run(pid, name, name);
        }
        audit(d, { requestId: "proj/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: pid, action: "create_project", objectType: "project", objectKey: String(pid), after: { code: b.code, name: b.name } });
        return pid;
      });
      return json({ ok: true, projectId: id }, 201);
    }
    if (b.action === "create_account") {
      const id = tx(d, () => {
        const info = d.prepare("INSERT INTO cash_account(code,name,owner_id,kind) VALUES(?,?,?,?)").run(b.code, b.name, b.ownerId ?? null, b.kind);
        const aid = Number(info.lastInsertRowid);
        audit(d, { requestId: "acct/" + randomBytes(6).toString("hex"), actorId: user.id, action: "create_account", objectType: "cash_account", objectKey: String(aid), after: { code: b.code, kind: b.kind } });
        return aid;
      });
      return json({ ok: true, accountId: id }, 201);
    }
    if (b.action === "link_account") {
      tx(d, () => {
        d.prepare("INSERT INTO project_account(project_id,account_id) VALUES(?,?)").run(b.projectId, b.accountId);
        audit(d, { requestId: "link/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: b.projectId, action: "link_account", objectType: "project_account", objectKey: `${b.projectId}/${b.accountId}` });
      });
      return json({ ok: true });
    }
    return json({ error: "BAD_INPUT" }, 400);
  } catch (err) { return fail(err, req, user, "projects_" + (b.action || "?")); }
}
