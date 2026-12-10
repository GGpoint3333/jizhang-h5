"use client";
// 我的（V4.0）：身份/角色/退出；主管理额外有系统管理入口。
import { useSession, api, TopBar } from "@/components/shared.jsx";
import { clearOfflineForUser } from "@/lib/v2-outbox.mjs";

const ROLE_LABEL = { admin: "主管理", owner: "老板", material: "材料员", field: "施工员", finance: "财务" };
const ROLE_DESC = {
  admin: "全部业务权限，系统唯一主管理；可管理模型、用户、角色、业务配置",
  owner: "只读浏览与一句话查账，不记账、不修改、不审批",
  material: "授权项目与账户内的材料录入；无模型/用户/角色管理",
  field: "授权项目与账户内的人工、机械录入；无模型/用户/角色管理",
  finance: "调整业务数据，保留更正与操作日志；不可改模型/用户/角色/授权",
};

function Me() {
  const { user, loaded, refresh } = useSession();
  if (!loaded) return <div className="wrap"><p className="muted">加载中…</p></div>;
  if (!user) { if (typeof window !== "undefined") window.location.href = "/"; return null; }
  async function out() {
    await api("/api/me", { method: "POST" });
    await clearOfflineForUser(user.id);
    await refresh();
    window.location.href = "/";
  }
  return (
    <>
      <TopBar title="我的" />
      <div className="wrap">
        <div className="panel">
          <h2>{user.displayName}</h2>
          <p><span className="tag">{ROLE_LABEL[user.role] || user.role}</span><span className="muted">{user.loginSubject}</span></p>
          <p className="hint">{ROLE_DESC[user.role] || ""}</p>
          {user.role === "admin" && (
            <div className="todo-item">
              <a href="/v2" style={{ color: "var(--primary)", fontWeight: 600, fontSize: 18 }}>进入记账与管理工作台 →</a>
            </div>
          )}
          <button className="ghost" data-testid="logout" onClick={out}>退出登录</button>
        </div>
        <p className="hint">当前角色可见入口由后端权限决定，与前端展示一致。</p>
      </div>
    </>
  );
}

export default function Page() {
  return <Me />;
}