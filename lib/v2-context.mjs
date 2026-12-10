/**
 * M01 会话 / 项目上下文防串台（A01 / R03）：
 * - 生成不透明上下文令牌 ctxToken = hash(userId, sessionId, projectId, seq)
 * - 切项目或切账号后 seq 递增、ctxToken 改变，迟到响应一律丢弃
 */
function fnv1a(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function buildCtxToken({ userId, sessionId = 'cur', projectId, seq }) {
  const payload = `${Number(userId) || 0}:${String(sessionId)}:${Number(projectId) || 0}:${Number(seq) || 0}`;
  return `ctx-${fnv1a(payload)}-${Number(projectId) || 0}-${Number(seq) || 0}`;
}

export function shouldAcceptCtxResponse(expectedToken, returnedToken) {
  if (!expectedToken || !returnedToken) return false;
  return String(expectedToken) === String(returnedToken);
}
