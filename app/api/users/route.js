import { db, json, fail, body, currentUser } from "@/lib/api.mjs";
import { createUser } from "@/lib/auth.mjs";
import { requireAction, audit } from "@/lib/perm.mjs";
import { tx } from "@/lib/db.mjs";
import { randomBytes } from "node:crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET：用户列表（主管理）；含角色与启停
export async function GET(req) {
  const user = currentUser(req);
  try {
    if (!user) return json({ error: "UNAUTHORIZED" }, 401);
    requireAction(db(), user, "manage_users");
    const rows = db().prepare("SELECT id,login_subject,display_name,active,global_role FROM app_user ORDER BY id").all();
    return json({ users: rows });
  } catch (err) { return fail(err, req, user, "users_list"); }
}

// POST：创建用户 / 项目成员授权 / 账户授权（全部 manage_users/manage_roles 动作）
export async function POST(req) {
  const user = currentUser(req);
  const b = await body(req);
  try {
    const d = db();
    if (!user) return json({ error: "UNAUTHORIZED" }, 401);
    if (b.action === "create_user") {
      requireAction(d, user, "manage_users");
      const id = createUser(d, user, b);
      return json({ ok: true, userId: id }, 201);
    }
    if (b.action === "grant_membership") {
      requireAction(d, user, "manage_roles");
      tx(d, () => {
        const target = d.prepare("SELECT global_role FROM app_user WHERE id=? AND active=1").get(b.userId);
        if (!target) throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
        d.prepare("INSERT INTO membership(project_id,user_id,role_code) VALUES(?,?,?)").run(b.projectId, b.userId, target.global_role);
        audit(d, { requestId: "grant/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: b.projectId, action: "grant_membership", objectType: "membership", objectKey: `${b.projectId}/${b.userId}`, after: { role: target.global_role } });
      });
      return json({ ok: true });
    }
    if (b.action === "grant_account") {
      requireAction(d, user, "manage_roles");
      tx(d, () => {
        d.prepare("INSERT INTO account_grant(project_id,account_id,user_id,can_post,can_balance) VALUES(?,?,?,?,?)")
          .run(b.projectId, b.accountId, b.userId, b.canPost ? 1 : 0, b.canBalance ? 1 : 0);
        audit(d, { requestId: "grant/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: b.projectId, action: "grant_account", objectType: "account_grant", objectKey: `${b.projectId}/${b.accountId}/${b.userId}`, after: { canPost: !!b.canPost, canBalance: !!b.canBalance } });
      });
      return json({ ok: true });
    }
    return json({ error: "BAD_INPUT" }, 400);
  } catch (err) { return fail(err, req, user, "users_" + (b.action || "?")); }
}
