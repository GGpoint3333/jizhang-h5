"use client";
// 首页（V4.0）：选定项目 → 两个语音入口置前 → 继续未完成 → 项目概览。
// 老板只显示「说一句查账」+ 只读概览；材料员/施工员显示可登记业务提示。
import { useEffect, useRef, useState, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useSession, api, fmtCent, TopBar, Err, useProjectSync } from "@/components/shared.jsx";

// 显式 URL project 优先；只有 URL 没有 project 时，缓存才作为候选。
// 失效候选必须明确阻断，不能静默落到另一个项目。
function chooseProjectId(projects, { urlProject, savedProject, fallbackFirst = false } = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const parseCandidate = (raw, source) => {
    if (raw === null || raw === undefined) return null;
    const requested = String(raw);
    if (!/^[1-9]\d*$/.test(requested)) {
      return { projectId: null, source, blocked: { requested, source } };
    }
    const projectId = Number(requested);
    if (!Number.isSafeInteger(projectId) || !list.some((p) => Number(p.id) === projectId)) {
      return { projectId: null, source, blocked: { requested, source } };
    }
    return { projectId, source, blocked: null };
  };

  if (urlProject !== null && urlProject !== undefined) {
    return parseCandidate(urlProject, "url");
  }
  if (savedProject !== null && savedProject !== undefined && String(savedProject) !== "") {
    return parseCandidate(savedProject, "cache");
  }
  if (fallbackFirst && list.length > 0) {
    return { projectId: Number(list[0].id), source: "fallback", blocked: null };
  }
  return { projectId: null, source: null, blocked: null };
}

function Home() {
  const { user, loaded } = useSession();
  const sp = useSearchParams();
  const syncProject = useProjectSync();
  const [projects, setProjects] = useState([]);
  const [projectId, setProjectId] = useState(null);
  const [blocked, setBlocked] = useState(null);
  const [overview, setOverview] = useState(null);
  const [overviewPid, setOverviewPid] = useState(null);
  const [err, setErr] = useState(null);

  const projectIdRef = useRef(null);
  const summarySeqRef = useRef(0);
  const selectionGenRef = useRef(0);
  const initializedForRef = useRef(null);

  function clearOverview() {
    summarySeqRef.current += 1;
    setOverview(null);
    setOverviewPid(null);
  }

  function applySelection(pid, { sync = true } = {}) {
    pid = pid || null;
    selectionGenRef.current += 1;
    projectIdRef.current = pid;
    setProjectId(pid);
    setBlocked(null);
    setErr(null);
    clearOverview();
    if (sync) syncProject(pid);
  }

  useEffect(() => {
    if (!loaded) return;
    if (!user) {
      window.location.href = "/";
      return;
    }
    api('/api/auth').then(s=>{if(s.v2Enabled)window.location.replace('/v2')}).catch(()=>{});
    if (initializedForRef.current === (user?.id || null)) return;
    let alive = true;
    const urlProject = sp.has("project") ? sp.get("project") : null;
    let savedProject = null;
    try { savedProject = localStorage.getItem("jz-project"); } catch {}
    api("/api/projects").then((d) => {
      if (!alive) return;
      const list = d.projects || [];
      initializedForRef.current = user?.id || null;
      setProjects(list);
      // 首页保留历史行为：URL 与缓存都没有候选时才选第一个授权项目。
      const picked = chooseProjectId(list, { urlProject, savedProject, fallbackFirst: true });
      if (picked.blocked) {
        applySelection(null, { sync: false });
        setBlocked(picked.blocked);
        return;
      }
      applySelection(picked.projectId, { sync: false });
      if (picked.projectId) syncProject(picked.projectId);
    }).catch((e) => { if (alive) setErr(e); });
    return () => { alive = false; };
    // 只随登录用户初始化一次；searchParams 引用变化不能覆盖用户刚做的选择。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, user]);

  useEffect(() => {
    if (!loaded || !user || !projectId) {
      if (!projectId) clearOverview();
      return;
    }
    const pid = projectId;
    const mySelectionGen = selectionGenRef.current;
    setOverview(null);
    setOverviewPid(null);
    const seq = ++summarySeqRef.current;
    api(`/api/summary?project=${pid}`).then((nextOverview) => {
      if (summarySeqRef.current !== seq || projectIdRef.current !== pid || selectionGenRef.current !== mySelectionGen) return;
      setOverview(nextOverview);
      setOverviewPid(pid);
    }).catch((e) => {
      if (summarySeqRef.current !== seq || projectIdRef.current !== pid || selectionGenRef.current !== mySelectionGen) return;
      setErr(e);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, user, projectId]);

  if (!loaded || !user) return <div className="wrap"><p className="muted">加载中…</p></div>;
  const readOnly = user.role === "owner";
  const ready = !!projectId; // 项目加载完成才启用入口，避免跳到空 project=
  const visibleOverview = overviewPid === projectId ? overview : null;
  const scopeHint = { material: "可登记材料", field: "可登记人工 / 机械" }[user.role] || "";

  function pickProject(e) {
    const id = Number(e.target.value) || null;
    applySelection(id);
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
              {projects.length > 0 && <option value="">未选择项目</option>}
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          {scopeHint && <p className="hint" style={{ marginTop: 8 }}>{scopeHint}</p>}
          {blocked && (
            <div className="error" data-testid="project-invalid" style={{ marginTop: 10 }}>
              {blocked?.source === "url"
                ? `URL 指定的项目 ${blocked.requested} 不存在、无权限或已归档；已停止加载，未改选其他项目。请清除 project 参数或联系主管理。`
                : `上次选择的项目 ${blocked.requested} 已失效、无权限或已归档；已停止加载，未改选其他项目。请在上方重新选择。`}
            </div>
          )}
        </div>

        {readOnly ? (
          <div className="readonly-note" data-testid="record-readonly">老板账号为只读：可查账，不能记账。服务端拒绝一切业务写入。</div>
        ) : (
          <BigEntry href={`/voice?project=${projectId}&mode=record`} testId="entry-voice"
            label="说一句记账" hint="点一下开始说：买材料、记人工、记机械、记付款" />
        )}
        <BigEntry href={`/voice?project=${projectId}&mode=query`} testId="entry-query-voice" ghost
          label="说一句查账" hint="点一下开始问：查成本、查单价、查结算、查账户" />

        {!readOnly && visibleOverview?.drafts?.length > 0 && (
          <div className="panel" data-testid="continue-drafts">
            <h3>继续未完成的记录</h3>
            {visibleOverview.drafts.map((dr) => (
              <div key={dr.id} className="todo-item" data-testid="draft-item">
                <p>{dr.description}{dr.amount ? ` · ${dr.amount}` : ""}{dr.item_qty ? ` · ${dr.item_qty}${dr.item_unit || ""}` : ""}</p>
                <a href={`/record?project=${dr.project_id || dr.projectId || projectId || ""}&draft=${dr.id}&rev=${dr.revision}`} style={{ color: "var(--primary)", fontWeight: 600 }}>继续 →</a>
              </div>
            ))}
          </div>
        )}

        {visibleOverview && (
          <div className="panel" data-testid="home-overview" data-project-id={overviewPid || ""}>
            <h3>当前项目概览</h3>
            <div className="stat-grid">
              <div className="stat-card"><div className="k">已确认成本</div><div className="v">{fmtCent(visibleOverview.cost)}</div></div>
              <div className="stat-card"><div className="k">实际收付余额</div><div className="v">{fmtCent(visibleOverview.cash?.balance || 0)}</div></div>
              <div className="stat-card"><div className="k">已确认结算</div><div className="v">{fmtCent(visibleOverview.settlement?.totalCent || 0)}</div></div>
              <div className="stat-card"><div className="k">开票已登记支付</div><div className="v">{fmtCent(visibleOverview.invoice?.paidTotalCent || 0)}</div></div>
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
        {projects.length === 0 && !blocked && <p className="empty"><b>尚无项目</b>请主管理在「系统管理」建立项目与账户。<span className="next">下一步：建项目</span></p>}
      </div>
    </>
  );
}

export default function Page() {
  return <Suspense fallback={<div className="wrap"><p className="muted">加载中…</p></div>}><Home /></Suspense>;
}
