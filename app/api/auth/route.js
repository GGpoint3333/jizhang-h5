import { db, json, fail, body, currentUser, sessionCookie, isHttps } from "@/lib/api.mjs";
import { bootstrapAdmin, login } from "@/lib/auth.mjs";
import { hasAdmin } from "@/lib/db.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET：系统状态（是否已建库/是否已有主管理/当前登录人）
export async function GET(req) {
  try {
    const d = db();
    return json({ initialized: hasAdmin(d), user: currentUser(req), v2Enabled: process.env.JIZHANG_V2_ENABLED === '1' });
  } catch (err) { return fail(err, req, null, "auth_status"); }
}

// POST：{action:'bootstrap'|'login'}
export async function POST(req) {
  const b = await body(req);
  const user = currentUser(req);
  try {
    const d = db();
    if (b.action === "bootstrap") {
      const id = bootstrapAdmin(d, { loginSubject: b.loginSubject, password: b.password, displayName: b.displayName });
      const sess = login(d, { loginSubject: b.loginSubject, password: b.password });
      return json({ ok: true, userId: id, user: sess.user }, 201, { "set-cookie": sessionCookie(sess.token, sess.expires, isHttps(req)) });
    }
    if (b.action === "login") {
      const sess = login(d, { loginSubject: b.loginSubject, password: b.password });
      if (!sess) return json({ error: "BAD_CREDENTIALS", message: "账号或口令不正确" }, 401);
      return json({ ok: true, user: sess.user }, 200, { "set-cookie": sessionCookie(sess.token, sess.expires, isHttps(req)) });
    }
    return json({ error: "BAD_INPUT", message: "action 必须是 bootstrap 或 login" }, 400);
  } catch (err) { return fail(err, req, user, "auth_" + (b.action || "?")); }
}
