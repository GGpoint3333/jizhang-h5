// API 路由公共层：会话解析、JSON 应答、错误码映射。
import { getDb } from "./db.mjs";
import { applyMigrations } from "./auth.mjs";
import { sessionUser, SESSION_COOKIE } from "./auth.mjs";
import { auditDenied } from "./audit.mjs";
import { randomBytes } from "node:crypto";
import { assertStartupStores } from "./v2-store.mjs";

export function db() {
  const d = getDb();
  applyMigrations(d);
  assertStartupStores(d);
  return d;
}

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}

export function cookieToken(req) {
  const raw = req.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) return v.join("=");
  }
  return null;
}

export function currentUser(req) {
  return sessionUser(db(), cookieToken(req));
}

// HTTPS 入口（x-forwarded-proto=https）下会话 cookie 加 Secure，凭据只走加密通道；本地 http 预览不受影响。
export function isHttps(req) {
  return String(req.headers.get("x-forwarded-proto") || "").split(",")[0].trim() === "https";
}
export function sessionCookie(token, expires, secure = false) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax;${secure ? " Secure;" : ""} Expires=${new Date(expires).toUTCString()}`;
}
export function clearSessionCookie(secure = false) {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax;${secure ? " Secure;" : ""} Max-Age=0`;
}

// 统一错误映射：Reject/Denied → 4xx；DDL RAISE → 409/403；其余 500。
export function fail(err, req, user, action, extra = {}) {
  const code = err?.code || "";
  const msg = String(err?.message || err);
  const requestId = "err/" + randomBytes(6).toString("hex");
  const map = {
    BAD_INPUT: 400, FILTER_FORBIDDEN: 400, MULTI_ITEM_REQUIRES_REVIEW: 400, PRECISION: 400, WEIGHTS: 400, SPLIT_SUM: 400, AMOUNT: 400, DIVISOR: 400,
    SAME_ACCOUNT: 400, SAME_CATEGORY: 400, CATEGORY: 400, BAD_ACTION: 400, LINE_SUM: 400, ZERO_MEMO_CONFIRMATION: 400, ITEM_RECLASS_REQUIRES_REVERSAL: 409,
    PRICED_UNIT: 400, PRICED_QTY: 400, UNIT_MISMATCH: 400,
    DENIED: 403, ACTION: 403, PROJECT: 403, DOMAIN: 403, ACCOUNT: 403, OWN: 403,
    ASSIGNEE: 403, SELF: 403, ROLE: 403, UNAUTHORIZED: 401,
    ADMIN_EXISTS: 409, KEY_CONFLICT: 409, VERSION: 409, ALREADY_DECIDED: 409,
    DRAFT_SUPERSEDED: 409, PROJECT_SELECTION_REQUIRED: 409, PROJECT_UNKNOWN: 409, PROJECT_AMBIGUOUS: 409,
    USE_ADJUSTMENT: 400, DUPLICATE_CONFIRMATION: 409, ALREADY_REVERSED: 409, EXCESS_RETURN: 409, NO_REVIEWER: 409, ARCHIVED_DATE: 409,
    OPENING_EXISTS: 409, CUTOVER_LOCKED: 409, UNVERIFIED: 400, NEED_ACCOUNT: 400,
    NOT_FOUND: 404, BAD_ROLE: 400, BAD_CREDENTIALS: 401, SOURCE: 400,
    NEED_AGENT: 400, COUNTERPARTY_OVERAPPLY: 409, COUNTERPARTY_MISMATCH: 400, OVERFLOW: 400,
    NEED_READBACK: 409, NEED_CATEGORY: 400, SESSION_EXPIRED: 409, SESSION_CLOSED: 409,
    PROJECT_MISMATCH: 409, COST_CONFLICT: 409, SPLIT_REQUIRED: 409,
    // m21307 §16/§12：同草稿二次入账被挡；付款核销超额/跨项目/目标不可核销。
    ALREADY_POSTED: 409, CROSS_PROJECT: 409, PAYMENT_OVERAPPLY: 409, TARGET_OVERAPPLY: 409, TARGET_NOT_COST: 409,
    SETTLEMENT_OVERAPPLY: 409, REFUND_EXISTS: 409,
    NO_PREPAY: 409, AMBIGUOUS_PREPAY: 409, NEED_TARGET: 409,
    IMPORT_FILE_LIMIT: 413, IMPORT_INVALID_FILE: 400, IMPORT_LAYOUT: 400, IMPORT_VALIDATION_FAILED: 400,
    IMPORT_BATCH_LOCKED: 409, IMPORT_BATCH_EXPIRED: 409, DUPLICATE_IMPORT_FILE: 409,
    INVALID_ENDPOINT: 400, KEY_REQUIRED_ON_ENDPOINT_CHANGE: 400, MODEL_KEY_REQUIRED: 400, MODEL_KEY_READ_ONLY: 409,
    MODEL_SECRET_PATH: 409, MODEL_TEST_FAILED: 502, MODEL_TEST_TIMEOUT: 504,
    ASR_UNAVAILABLE: 503, ASR_FAILED: 502,
  };
  let status = map[code] || 500;
  if (status === 500 && /COUNTERPARTY_(SOURCE|SETTLEMENT_SOURCE|SETTLEMENT_EXISTS|AGENT_LIMIT|OVERAPPLY)|SQLITE_CONSTRAINT|UNIQUE constraint|CHECK constraint|FOREIGN KEY constraint/.test(msg)) status = 409;
  if (status === 500 && /denied|read.only|immutable|append only|admin|archive|cutover|excess|stale|role/i.test(msg)) status = 403;
  let projectId = extra?.projectId ?? err?.projectId ?? null;
  if (projectId == null && req?.url) {
    try {
      const pid = Number(new URL(req.url).searchParams.get("projectId"));
      if (Number.isSafeInteger(pid) && pid > 0) projectId = pid;
    } catch {}
  }
  const outcome = status === 409 ? "conflict" : status === 403 ? "denied" : "error";
  try {
    auditDenied(db(), {
      requestId,
      actorId: user?.id ?? null,
      projectId: Number.isSafeInteger(Number(projectId)) && Number(projectId) > 0 ? Number(projectId) : null,
      action: action || "api_error",
      objectType: "api",
      objectKey: code || msg.slice(0, 80),
      reason: msg.slice(0, 200),
      outcome,
    });
  } catch {}
  return json({ error: code || "INTERNAL", message: msg.slice(0, 300), ...(err?.detail || {}) }, status);
}

export async function body(req) {
  try { return await req.json(); } catch { return {}; }
}

