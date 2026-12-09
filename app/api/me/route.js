import { db, json, fail, currentUser, clearSessionCookie, cookieToken, isHttps } from "@/lib/api.mjs";
import { logout } from "@/lib/auth.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req) {
  try { return json({ user: currentUser(req) }); }
  catch (err) { return fail(err, req, null, "me"); }
}

export async function POST(req) {
  const user = currentUser(req);
  try {
    logout(db(), cookieToken(req));
    return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(isHttps(req)) });
  } catch (err) { return fail(err, req, user, "logout"); }
}
