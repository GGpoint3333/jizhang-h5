"use client";
// 首页（V4.0）：选定项目 → 两个语音入口置前 → 继续未完成 → 项目概览。
// 老板只显示「说一句查账」+ 只读概览；材料员/施工员显示可登记业务提示。
import { useEffect, useState } from "react";
import { useSession, api, fmtCent, TopBar, Err } from "@/components/shared.jsx";

function Home() {
  const { user, loaded } = useSession();
  const [projects, setProjects] = useState([]);
  const [projectId, setProjectId] = useState(null);
  const [overview, setOverview] = useState(null);
  const [err, setErr] = useState(null);

  useEffect(() => {
    if (loaded && !user) window.location.href = "/";
    if (loaded && user) {
      api("/api/projects").then((d) => {
        setProjects(d.projects);
        const saved = Number(localStorage.getItem("jz-project") || 0);
        const pick = d.projects.find((p) => p.id === saved) || d.projects[0];
        if (pick) { setProjectId(pick.id); localStorage.setItem("jz-project", String(pick.id)); window.dispatchEvent(new Event("jz-project")); }
      }).catch(setErr);
    }
  }, [loaded, user]);

  useEffect(() => {
    if (loaded && user && projectId) {
      api(`/api/summary?project=${projectId}`).then(setOverview).catch(setErr);
    }
  }, [loaded, user, projectId]);

  if (!loaded || !user) return <div className="wrap"><p className="muted">加载中…</p></div>;
  const readOnly = user.role === "owner";
  const ready = !!projectId; // 项目加载完成才启用入口，避免跳到空 project=
  const scopeHint = { material: "可登记材料", field: "可登记人工 / 机械" }[user.role] || "";

  function pickProject(e) {
    const id = Number(e.target.value);
    setProjectId(id);
    localStorage.setItem("jz-project", String(id));
    // m21307 §8：广播给底栏，让「账本/项目」链接跟到新项目。
    window.dispatchEvent(new Event("jz-project"));
  }

  // 项目未加载完时入口禁用，避免跳到空 project=
  function BigEntry({ href, testId, label, hint, ghost }) {
    if (!ready) {
      return (
        <a className="bigentry" href="#" data-testid={testId} onClick={(e) => e.preventDefault()} aria-disabled="true"
           style={{ pointerEvents: "none", opacity: .5 }}>
          <button className={`bigentry${ghost ? " ghost" : ""}`} style={{ width: "100%", minHeight: 72, fontSize: 21, textAlign: "left" }}>
            {label}<small style={{ display: "block", fontWeight: 400, marginTop: 6 }}>正在加载项目…</small>
          </button>
        </a>
      );
    }
    return (
      <a className="bigentry" href={href} data-testid={testId}>
        <button className={`bigentry${ghost ? " ghost" : ""}`} style={{ width: "100%", minHeight: 72, fontSize: 21, textAlign: "left" }}>
          {label}<small style={{ display: "block", fontWeight: 400, opacity: ghost ? .92 : 1, marginTop: 6 }}>{hint}</small>
        </button>
      </a>
    );
  }

  return (
    <>
      <TopBar />
      <div className="wrap">
        <div className="panel">
          <label className="field" style={{ margin: 0 }}>
            <span>当前项目</span>
            <select data-testid="project-select" value={projectId || ""} onChange={pickProject} style={{ fontSize: 20 }}>
              {projects.length === 0 && <option value="">（暂无授权项目）</option>}
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          {scopeHint && <p className="hint" style={{ marginTop: 8 }}>{scopeHint}</p>}
        </div>

        {readOnly ? (
          <div className="readonly-note" data-testid="record-readonly">老板账号为只读：可查账，不能记账。服务端拒绝一切业务写入。</div>
        ) : (
          <BigEntry href={`/voice?project=${projectId}&mode=record`} testId="entry-voice"
            label="说一句记账" hint="点一下开始说：买材料、记人工、记机械、记付款" />
        )}
        <BigEntry href={`/voice?project=${projectId}&mode=query`} testId="entry-query-voice" ghost
          label="说一句查账" hint="点一下开始问：查成本、查单价、查结算、查账户" />

        {!readOnly && overview?.drafts?.length > 0 && (
          <div className="panel" data-testid="continue-drafts">
            <h3>继续未完成的记录</h3>
            {overview.drafts.map((dr) => (
              <div key={dr.id} className="todo-item" data-testid="draft-item">
                <p>{dr.description}{dr.amount ? ` · ${dr.amount}` : ""}{dr.item_qty ? ` · ${dr.item_qty}${dr.item_unit || ""}` : ""}</p>
                <a href={`/record?project=${dr.project_id || dr.projectId || projectId || ""}&draft=${dr.id}&rev=${dr.revision}`} style={{ color: "var(--primary)", fontWeight: 600 }}>继续 →</a>
              </div>
            ))}
          </div>
        )}

        {overview && (
          <div className="panel" data-testid="home-overview">
            <h3>当前项目概览</h3>
            <div className="stat-grid">
              <div className="stat-card"><div className="k">已确认成本</div><div className="v">{fmtCent(overview.cost)}</div></div>
              <div className="stat-card"><div className="k">实际收付余额</div><div className="v">{fmtCent(overview.cash?.balance || 0)}</div></div>
              <div className="stat-card"><div className="k">已确认结算</div><div className="v">{fmtCent(overview.settlement?.totalCent || 0)}</div></div>
              <div className="stat-card"><div className="k">开票已登记支付</div><div className="v">{fmtCent(overview.invoice?.paidTotalCent || 0)}</div></div>
            </div>
            <a href={`/projects?project=${projectId || ""}`} style={{ display: "inline-block", marginTop: 12, color: "var(--primary)", fontWeight: 600 }}>分项查看 →</a>
          </div>
        )}

        <div className="navgrid" data-testid="home-quick">
          {/* U01：收纳与底导重复/低频入口——账本、项目、我的已进底导；结算/开票进「项目」页；这里只留账户、待办与系统管理 */}
          <a href={`/accounts?project=${projectId || ""}`}>账户<small>余额与期间变动</small></a>
          <a href="/todo">我的待办<small>待分类与审批</small></a>
          {user.role === "admin" && <a href="/admin">系统管理<small>用户/授权/切账</small></a>}
        </div>
        <Err e={err} />
        {projects.length === 0 && <p className="empty"><b>尚无项目</b>请主管理在「系统管理」建立项目与账户。<span className="next">下一步：建项目</span></p>}
      </div>
    </>
  );
}

export default function Page() {
  return <Home />;
}