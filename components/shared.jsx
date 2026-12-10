"use client";
// 前端公共：API 调用、会话上下文、金额显示。
import { createContext, useContext, useEffect, useState, useCallback } from "react";
import { usePathname, useRouter } from "next/navigation";

// m21307 §8（统一有效归属）：切项目必须一次做完三件事——
// ① 写 localStorage（本标签后续页面/深链的默认项目）；② 广播 jz-project 事件（底栏链接立刻跟上）；
// ③ 同步 URL 的 project 参数（刷新、以及从底栏进「账本」时页面内容按新项目取数）。
// 只在本标签内广播，不监听 storage 事件 → 另一个标签页不会被这次切换带着走。
export function useProjectSync() {
  const router = useRouter();
  const pathname = usePathname();
  return useCallback((v) => {
    const id = Number(v) || 0;
    try {
      if (id) localStorage.setItem("jz-project", String(id));
      else localStorage.removeItem("jz-project");
      window.dispatchEvent(new Event("jz-project"));
      const q = new URLSearchParams(window.location.search || "");
      if (id) q.set("project", String(id));
      else q.delete("project");
      const qs = q.toString();
      router.replace(pathname + (qs ? "?" + qs : ""), { scroll: false });
    } catch { /* 隐私模式下 localStorage 抛错不阻断页面 */ }
  }, [router, pathname]);
}

export const SessionCtx = createContext({ user: null, refresh: async () => {} });
export const useSession = () => useContext(SessionCtx);

export async function api(path, { method = "GET", body, headers, raw } = {}) {
  const isRaw = raw === true;
  const res = await fetch(path, {
    method,
    headers: isRaw ? headers : (body ? { "content-type": "application/json", ...(headers || {}) } : undefined),
    body: isRaw ? body : (body ? JSON.stringify(body) : undefined),
    credentials: "same-origin",
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(data.message || data.error || `HTTP ${res.status}`);
    err.status = res.status; err.code = data.error; err.data = data;
    throw err;
  }
  return data;
}

export function SessionProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const refresh = useCallback(async () => {
    try { const d = await api("/api/me"); setUser(d.user); } catch { setUser(null); }
    setLoaded(true);
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  return <SessionCtx.Provider value={{ user, loaded, refresh }}>{children}</SessionCtx.Provider>;
}

export function fmtCent(n) {
  if (n === null || n === undefined) return "—";
  const a = Math.abs(n);
  return (n < 0 ? "-" : "") + (a / 100).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function TopBar({ title, right }) {
  const { user } = useSession();
  const pathname = usePathname();
  const onHome = pathname === "/" || pathname === "/v2";
  return (
    <div className="topbar">
      {!onHome && <a href="/v2" className="home-link" aria-label="返回主页" data-testid="topbar-home">🏠 主页</a>}
      <span className="title">{title || "工程记账"}</span>
      {right}
      {user && <a href="/me">{user.displayName}</a>}
    </div>
  );
}

// 错误码→中文提示（保留原码便于排查与审计对账）。
export const ERROR_TEXT = {
  BAD_INPUT: "填写不完整或格式不对",
  PRECISION: "金额/数量最多两位小数",
  WEIGHTS: "权重设置不正确",
  SPLIT_SUM: "拆分合计与总额不一致",
  AMOUNT: "金额必须大于零",
  DIVISOR: "除数不能为零",
  SAME_ACCOUNT: "转出与转入账户不能相同",
  SAME_CATEGORY: "改类目标类别与来源类别相同",
  CATEGORY: "类别不存在",
  BAD_ACTION: "不支持的操作",
  BAD_ROLE: "角色不存在",
  DENIED: "没有该操作权限",
  ACTION: "当前角色不能执行此操作",
  PROJECT: "没有该项目的访问权限",
  DOMAIN: "业务域不符：只能录入本角色负责的单据",
  ACCOUNT: "没有该账户的使用权限",
  OWN: "只能处理本人录入的流水",
  ASSIGNEE: "只有指定审批人可以处理该申请",
  SELF: "不能审批自己发起的申请",
  ROLE: "当前角色不允许该操作",
  UNAUTHORIZED: "请先登录",
  BAD_CREDENTIALS: "账号或口令不正确",
  ADMIN_EXISTS: "系统已存在唯一主管理",
  KEY_CONFLICT: "重复提交且内容不一致，请勿再次提交",
  VERSION: "数据已被他人更新，请刷新后重试",
  ALREADY_DECIDED: "该申请已被处理",
  ALREADY_REVERSED: "该单据已被冲销",
  EXCESS_RETURN: "收回金额超过已付出金额",
  NO_REVIEWER: "暂无可用的独立审批人，申请已保留待审",
  ARCHIVED_DATE: "该业务日期已归档，禁止记账",
  OPENING_EXISTS: "期初已录入，不允许重复",
  CUTOVER_LOCKED: "切账基准已核实，不可修改",
  UNVERIFIED: "期初金额尚未核实",
  SOURCE: "来源类别余额不足",
  LINE_SUM: "材料明细的进货金额合计与整笔成本不一致，请核对数量/进货单价后再入账",
  REDACT_BLOCKED: "内容无法完全脱敏，已阻断外发，请用本地表单录入",
  NEED_READBACK: "请先回读核对，再口头确认入账",
  NEED_CATEGORY: "费用类别还没定，请先澄清类别（如“小料 还是 广告”）再确认",
  SESSION_EXPIRED: "会话已过期，请重新开始",
  SESSION_CLOSED: "会话已结束",
  PROJECT_MISMATCH: "草稿归属的项目与当前项目不一致，请回到草稿所属项目再继续",
  NOT_FOUND: "记录不存在",
  INTERNAL: "服务内部错误，请稍后重试",
};

export function Err({ e, err }) {
  const x = e || err;
  if (!x) return null;
  const code = x.code || (typeof x === "object" && x.error) || "";
  const text = ERROR_TEXT[code];
  const raw = typeof x === "string" ? x : x.message || "";
  const shown = text || (raw && raw !== code ? raw : ERROR_TEXT.INTERNAL);
  return (
    <div className="error" data-testid="error">
      {shown}
      {code && <span className="err-code">{code}</span>}
    </div>
  );
}
