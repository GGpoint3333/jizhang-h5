"use client";
// 个人页显示登录身份，工作台按各项目的实际授权展示业务权限。
import { useSession, api, TopBar } from "@/components/shared.jsx";
import { clearOfflineForUser } from "@/lib/v2-outbox.mjs";

const ROLE_LABEL = { admin: "主管理", owner: "老板", material: "材料员", field: "施工员", finance: "财务" };
const ROLE_DESC = {
  admin: "可管理项目、资金账户、用户与项目授权，也可录单及审批。",
  owner: "在授权为老板的项目内，可录单、查账、审批普通草稿与调整单。",
  material: "在获授权项目内工作。录入、查账范围以项目角色为准。",
  field: "在获授权项目内工作。现场角色可采购，员工角色可录本人报销。",
  finance: "在授权为财务的项目内可查账、审批他人普通草稿及登记调整单。",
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
              <a href="/v2?screen=admin" className="shark-account-link">进入记账与管理工作台 →</a>
            </div>
          )}
          <button className="ghost" data-testid="logout" onClick={out}>退出登录</button>
        </div>
      </div>
    </>
  );
}

export default function Page() {
  return <Me />;
}