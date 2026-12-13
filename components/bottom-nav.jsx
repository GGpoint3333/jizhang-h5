"use client";
// 个人页显示登录身份，工作台按各项目的实际授权展示业务权限。
import { useSession, api } from "@/components/shared.jsx";
import { clearOfflineForUser } from "@/lib/v2-outbox.mjs";

const ROLE_LABEL = { admin: "主管理", owner: "老板", material: "材料员", field: "施工员", finance: "财务" };
const ROLE_DESC = {
  admin: "可管理项目、资金账户、用户与项目授权，也可录单及审批。",
  owner: "在授权为老板的项目内，可录单、查账、审批普通草稿与调整单。",
  material: "在获授权项目内工作。录入、查账范围以项目角色为准。",
  field: "在获授权项目内工作。现场角色可采购，员工角色可录本人报销。",
  finance: "在授权为财务的项目内可查账、审批他人普通草稿及登记调整单。",
};

export function Me() {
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

      <div className="wrap">
        <div className="panel">
          <h2>{user.displayName}</h2>
          <p><span className="tag">{ROLE_LABEL[user.role] || user.role}</span><span className="muted">{user.loginSubject}</span></p>
          <p className="hint">{ROLE_DESC[user.role] || ""}</p>
          <button className="ghost" data-testid="logout" onClick={out}>退出登录</button>
        </div>
      </div>
    </>
  );
}


export default function BottomNav({ screen, onSelect }) {
  const active = screen === '4' ? '3' : screen === 'admin' ? 'me' : screen;
  return <nav className="bottomnav" aria-label="底部导航" data-testid="bottomnav">
    {[['5','查账'], ['2','记账 +'], ['3','待办'], ['me','我的']].map(([key, label]) =>
      <button type="button" key={key} className={key === active ? 'active' : ''}
        aria-current={key === active ? 'page' : undefined} onClick={() => onSelect(key)}>
        {key === '2' ? <span className="record-circle">{label}</span> : label}
      </button>)}
  </nav>;
}
