"use client";
// 项目概览（V4.0）：四组呈现 成本与实际收付 / 结算 / 开票 / 专户往来，标明口径与来源。
import { useEffect, useState, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useSession, api, fmtCent, TopBar, Err } from "@/components/shared.jsx";

function ProjectsInner() {
  const { user, loaded } = useSession();
  const sp = useSearchParams();
  const [projects, setProjects] = useState([]);
  const [projectId, setProjectId] = useState(null);
  const [ov, setOv] = useState(null);
  const [err, setErr] = useState(null);

  useEffect(() => {
    if (!loaded || !user) return;
    api("/api/projects").then((d) => {
      setProjects(d.projects || []);
      const q = Number(sp.get("project")) || Number(localStorage.getItem("jz-project")) || null;
      setProjectId(q);
    }).catch(setErr);
  }, [loaded, user, sp]);

  useEffect(() => {
    if (loaded && user && projectId) api(`/api/summary?project=${projectId}`).then(setOv).catch(setErr);
  }, [loaded, user, projectId]);

  if (!loaded) return <div className="wrap"><p className="muted">加载中…</p></div>;
  if (!user) return <div className="wrap"><TopBar title="项目" /><p>请先登录。</p></div>;

  return (
    <div className="wrap">
      <TopBar title="项目概览" />
      <div className="panel">
        <label>项目</label>
        <select data-testid="projects-select" value={projectId || ""} onChange={(e) => { const v = Number(e.target.value) || null; setProjectId(v); if (v) localStorage.setItem("jz-project", String(v)); }}>
          <option value="">未选择</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </div>
      <Err e={err} />
      {!projectId && <p className="empty"><b>未选择项目</b>请选择一个有权限的项目查看概览，或在首页先选项目。</p>}
      {ov && (
        <>
          <div className="ov-group">1 · 成本与实际收付</div>
          <div className="panel" data-testid="ov-cost">
            <div className="stat-grid">
              <div className="stat-card"><div className="k">已确认成本</div><div className="v big-amount">{fmtCent(ov.cost)}<span className="unit">元</span></div></div>
              <div className="stat-card"><div className="k">实际支出</div><div className="v big-amount amount-out">{fmtCent(ov.cash?.out || 0)}<span className="unit">元</span></div></div>
              <div className="stat-card"><div className="k">实际收入</div><div className="v big-amount amount-in">{fmtCent(ov.cash?.in || 0)}<span className="unit">元</span></div></div>
              <div className="stat-card"><div className="k">收付余额</div><div className="v big-amount">{fmtCent(ov.cash?.balance || 0)}<span className="unit">元</span></div></div>
            </div>
            <p className="hint" style={{ marginTop: 10 }}>成本 = 实时入账 + 历史快照；收付不直接等同经营收入。期间：全部期间</p>
          </div>

          <div className="ov-group">2 · 结算（人工确认）</div>
          <div className="panel" data-testid="ov-settlement">
            {ov.settlement.rows.length === 0 && <p className="empty"><b>暂无已确认结算</b></p>}
            {ov.settlement.rows.map((r, i) => (
              <div key={i} className="ledger-row" data-testid="ov-set-row">
                <div className="ledger-head"><span>{r.category}</span><span className="kind">{r.history ? "历史快照" : "实时"}</span><span>{fmtCent(r.confirmed_cent)}</span></div>
                <div className="ledger-sub">理由：{r.reason || "—"}</div>
              </div>
            ))}
            <div className="ledger-head" style={{ marginTop: 8, borderTop: "2px solid var(--line)", paddingTop: 8 }}><span>结算合计</span><span></span><span className="big-amount">{fmtCent(ov.settlement.totalCent)}<span className="unit">元</span></span></div>
          </div>

          <div className="ov-group">3 · 开票（手动维护）</div>
          <div className="panel" data-testid="ov-invoice">
            {ov.invoice.rows.length === 0 && <p className="empty"><b>暂无开票台账</b></p>}
            {ov.invoice.rows.map((r, i) => (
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
            {ov.lots.length === 0 && <p className="empty"><b>暂无专户</b></p>}
            {ov.lots.map((l) => (
              <div key={l.id} className="ledger-row" data-testid="ov-lot-row">
                <div className="ledger-head"><span>{l.counterparty} · {l.lot_no}</span><span className="kind">{l.kind === "deposit" ? "保证金" : "借款"}</span><span>未回收 {fmtCent(l.outstanding_cent)}</span></div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

export default function ProjectsPage() {
  return <Suspense fallback={<div className="wrap">加载中…</div>}><ProjectsInner /></Suspense>;
}