"use client";
// 项目概览（V4.0）：四组呈现 成本与实际收付 / 结算 / 开票 / 专户往来，标明口径与来源。
import { useEffect, useRef, useState, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useSession, api, fmtCent, TopBar, Err, useProjectSync } from "@/components/shared.jsx";

// 显式 URL project 优先；只有 URL 没有 project 时，缓存才作为候选。
// 失效候选必须明确阻断，不能静默改选其他项目。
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

function ProjectsInner() {
  const { user, loaded } = useSession();
  const sp = useSearchParams();
  const syncProject = useProjectSync();
  const [projects, setProjects] = useState([]);
  const [projectId, setProjectId] = useState(null);
  const [blocked, setBlocked] = useState(null);
  const [ov, setOv] = useState(null);
  const [ovPid, setOvPid] = useState(null);
  const [err, setErr] = useState(null);

  const projectIdRef = useRef(null);
  const summarySeqRef = useRef(0);
  const selectionGenRef = useRef(0);
  const initializedForRef = useRef(null);

  function clearOverview() {
    summarySeqRef.current += 1;
    setOv(null);
    setOvPid(null);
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
    if (!loaded || !user) return;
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
      const picked = chooseProjectId(list, { urlProject, savedProject });
      if (picked.blocked) {
        applySelection(null, { sync: false });
        setBlocked(picked.blocked);
        return;
      }
      applySelection(picked.projectId, { sync: false });
      if (picked.projectId) syncProject(picked.projectId);
    }).catch((e) => { if (alive) setErr(e); });
    return () => { alive = false; };
    // 只随登录用户初始化一次；searchParams 引用变化不得重新初始化或覆盖选择。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, user]);

  useEffect(() => {
    if (!loaded || !user || !projectId) {
      if (!projectId) clearOverview();
      return;
    }
    const pid = projectId;
    const mySelectionGen = selectionGenRef.current;
    setOv(null);
    setOvPid(null);
    const seq = ++summarySeqRef.current;
    api(`/api/summary?project=${pid}`).then((nextOv) => {
      if (summarySeqRef.current !== seq || projectIdRef.current !== pid || selectionGenRef.current !== mySelectionGen) return;
      setOv(nextOv);
      setOvPid(pid);
    }).catch((e) => {
      if (summarySeqRef.current !== seq || projectIdRef.current !== pid || selectionGenRef.current !== mySelectionGen) return;
      setErr(e);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, user, projectId]);

  if (!loaded) return <div className="wrap"><p className="muted">加载中…</p></div>;
  if (!user) return <div className="wrap"><TopBar title="项目" /><p>请先登录。</p></div>;
  const visibleOv = ovPid === projectId ? ov : null;

  return (
    <div className="wrap">
      <TopBar title="项目概览" />
      <div className="panel">
        <label>项目</label>
        <select data-testid="projects-select" value={projectId || ""} onChange={(e) => applySelection(Number(e.target.value) || null)}>
          <option value="">未选择</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {blocked && (
          <div className="error" data-testid="project-invalid" style={{ marginTop: 10 }}>
            {blocked?.source === "url"
              ? `URL 指定的项目 ${blocked.requested} 不存在、无权限或已归档；已停止加载，未改选其他项目。请清除 project 参数或联系主管理。`
              : `上次选择的项目 ${blocked.requested} 已失效、无权限或已归档；已停止加载，未改选其他项目。请在上方重新选择。`}
          </div>
        )}
      </div>
      <Err e={err} />
      {!projectId && !blocked && <p className="empty"><b>未选择项目</b>请选择一个有权限的项目查看概览，或在首页先选项目。</p>}
      {visibleOv && (
        <div data-project-id={ovPid || ""}>
          <div className="ov-group">1 · 成本与实际收付</div>
          <div className="panel" data-testid="ov-cost">
            <div className="stat-grid">
              <div className="stat-card"><div className="k">已确认成本</div><div className="v big-amount">{fmtCent(visibleOv.cost)}<span className="unit">元</span></div></div>
              <div className="stat-card"><div className="k">实际支出</div><div className="v big-amount amount-out">{fmtCent(visibleOv.cash?.out || 0)}<span className="unit">元</span></div></div>
              <div className="stat-card"><div className="k">实际收入</div><div className="v big-amount amount-in">{fmtCent(visibleOv.cash?.in || 0)}<span className="unit">元</span></div></div>
              <div className="stat-card"><div className="k">收付余额</div><div className="v big-amount">{fmtCent(visibleOv.cash?.balance || 0)}<span className="unit">元</span></div></div>
            </div>
            <p className="hint" style={{ marginTop: 10 }}>成本 = 实时入账 + 历史快照；收付不直接等同经营收入。期间：全部期间</p>
          </div>

          <div className="ov-group">2 · 结算（人工确认）</div>
          <div className="panel" data-testid="ov-settlement">
            {visibleOv.settlement.rows.length === 0 && <p className="empty"><b>暂无已确认结算</b></p>}
            {visibleOv.settlement.rows.map((r, i) => (
              <div key={i} className="ledger-row" data-testid="ov-set-row">
                <div className="ledger-head"><span>{r.category}</span><span className="kind">{r.history ? "历史快照" : "实时"}</span><span>{fmtCent(r.confirmed_cent)}</span></div>
                <div className="ledger-sub">理由：{r.reason || "—"}</div>
              </div>
            ))}
            <div className="ledger-head" style={{ marginTop: 8, borderTop: "2px solid var(--line)", paddingTop: 8 }}><span>结算合计</span><span></span><span className="big-amount">{fmtCent(visibleOv.settlement.totalCent)}<span className="unit">元</span></span></div>
          </div>

          <div className="ov-group">3 · 开票（手动维护）</div>
          <div className="panel" data-testid="ov-invoice">
            {visibleOv.invoice.rows.length === 0 && <p className="empty"><b>暂无开票台账</b></p>}
            {visibleOv.invoice.rows.map((r, i) => (
              <div key={i} className="ledger-row" data-testid="ov-inv-row">
                <div className="ledger-head"><span>{r.internal_no}</span><span className="kind">{r.history ? "历史快照" : r.company || ""}</span><span>{r.paid_cent != null ? fmtCent(r.paid_cent) : "—"}</span></div>
                <div className="ledger-sub">已登记支付{r.invoice_date ? ` ｜ ${r.invoice_date}` : ""}</div>
              </div>
            ))}
            <p className="hint">票面状态变更不自动生成现金流水。</p>
          </div>

          <div className="ov-group">4 · 专户与往来</div>
          <div className="panel" data-testid="ov-lots">
            <p className="hint">保证金 / 借款分别呈现发生、收回及待核余额，不计入可用现金。</p>
            {visibleOv.lots.length === 0 && <p className="empty"><b>暂无专户</b></p>}
            {visibleOv.lots.map((l) => (
              <div key={l.id} className="ledger-row" data-testid="ov-lot-row">
                <div className="ledger-head"><span>{l.counterparty} · {l.lot_no}</span><span className="kind">{l.kind === "deposit" ? "保证金" : "借款"}</span><span>未回收 {fmtCent(l.outstanding_cent)}</span></div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export default function ProjectsPage() {
  return <Suspense fallback={<div className="wrap">加载中…</div>}><ProjectsInner /></Suspense>;
}
