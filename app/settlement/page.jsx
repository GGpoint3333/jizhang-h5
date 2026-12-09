"use client";
// 结算：已确认结算额（版本化，只读展示）；财务/主管理可提交调额申请（走审批）。
import { useEffect, useState, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { api, useSession, fmtCent, TopBar, Err } from "../../components/shared";

function SettlementInner() {
  const { user, loaded } = useSession();
  const params = useSearchParams();
  const projectId = Number(params.get("project") || 0);
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  // 结算付款关联状态：必须和其他 hook 一样放在任何 early return 之前，
  // 否则「先登录后加载」的第二次渲染会多出 hook（React #310，页面白屏）。
  const [linkFor, setLinkFor] = useState(null); // {settlementId, rows, links}
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkMsg, setLinkMsg] = useState(null);

  const load = () => api("/api/settlement?project=" + projectId).then(setData).catch(setErr);
  useEffect(() => { if (loaded && user && projectId) load(); }, [loaded, user, projectId]);
  if (!loaded) return <div className="wrap">加载中…</div>;
  if (!user) return <div className="wrap"><TopBar title="结算" /><p>请先登录。</p></div>;
  const canSubmit = user.role === "finance" || user.role === "admin";

  const loadLinks = async (settlementId) => {
    setLinkBusy(true); setErr(null); setLinkMsg(null);
    try {
      const r = await api("/api/settlement", { method: "POST", body: { action: "list_payments", input: { projectId, settlementId } } });
      setLinkFor({ settlementId, rows: r.cashLines || [], links: r.links || [] });
    } catch (e) { setErr(e); }
    setLinkBusy(false);
  };
  const doLink = async () => {
    if (!linkFor?.cashLineId || !linkFor?.amount) return;
    setLinkBusy(true); setErr(null); setLinkMsg(null);
    try {
      await api("/api/settlement", { method: "POST", body: { action: "link_payment", input: {
        settlementId: linkFor.settlementId, cashLineId: Number(linkFor.cashLineId), linkedCent: linkFor.amount,
      } } });
      setLinkMsg("已关联该付款。");
      await loadLinks(linkFor.settlementId);
      load();
    } catch (e) { setErr(e); }
    setLinkBusy(false);
  };
  const doUnlink = async (linkId) => {
    setLinkBusy(true); setErr(null); setLinkMsg(null);
    try {
      await api("/api/settlement", { method: "POST", body: { action: "unlink_payment", input: { linkId } } });
      setLinkMsg("已解除关联；现金流水与明细未变动。");
      await loadLinks(linkFor.settlementId);
      load();
    } catch (e) { setErr(e); }
    setLinkBusy(false);
  };

  const submit = async () => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const r = await api("/api/settlement", { method: "POST", body: { action: "request", input: {
        projectId, category: form.category, confirmed: form.confirmed, reason: form.reason,
      } } });
      setMsg(`已提交审批 #${r.approvalId}，等待审批人处理。`);
      setForm(null);
    } catch (e) { setErr(e); }
    setBusy(false);
  };

  return (
    <div className="wrap">
      <TopBar title="已确认结算" />
      <Err e={err} />
      {msg && <div className="panel" data-testid="settlement-msg">{msg}</div>}
      <div className="panel">
        <p>合计 <b data-testid="settlement-total">{fmtCent(data?.totalCent ?? 0)}</b></p>
        {(data?.rows || []).length === 0 && <p className="hint">暂无已确认结算。</p>}
        {(data?.rows || []).map((r, i) => (
          <div key={r.settlement_id ?? `h-${i}`} className="ledger-row" data-testid={r.history ? "history-row" : "settlement-row"}>
            <div className="ledger-head"><span>{r.category}</span><span className="kind">{r.history ? "历史只读" : `v${r.revision}`} · {r.effective_date}</span><span>{fmtCent(r.confirmed_cent)}</span></div>
            <div className="ledger-sub">原因：{r.reason}{r.reference_cent != null ? ` · 参考 ${fmtCent(r.reference_cent)}` : ""}</div>
            {!r.history && r.settlement_id != null && (
              <button data-testid={`settlement-link-${i}`} onClick={() => loadLinks(r.settlement_id)}>
                关联/解除付款
              </button>
            )}
          </div>
        ))}
      </div>
      {canSubmit && !form && (
        <div className="panel"><button className="primary" data-testid="settlement-new" onClick={() => setForm({ category: "", confirmed: "", reason: "" })}>提交结算调额申请</button></div>
      )}
      {form && (
        <div className="panel" data-testid="settlement-form">
          <label>类别</label>
          <input value={form.category} onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))} placeholder="如：广告" />
          <label>确认金额（元）</label>
          <input inputMode="decimal" value={form.confirmed} onChange={(e) => setForm((f) => ({ ...f, confirmed: e.target.value }))} />
          <label>原因（必填）</label>
          <input value={form.reason} onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))} placeholder="如：人工确认" />
          <div className="row">
            <button className="primary" disabled={busy || !form.category || !form.confirmed || !form.reason} onClick={submit}>提交审批</button>
            <button onClick={() => setForm(null)}>取消</button>
          </div>
        </div>
      )}
      {linkFor && (
        <div className="panel" data-testid="settlement-links">
          <label>结算付款关联（结算 #{linkFor.settlementId}）</label>
          {linkMsg && <p className="hint" data-testid="settlement-link-msg">{linkMsg}</p>}
          {(linkFor.links || []).length > 0 && (
            <div data-testid="settlement-link-list">
              {linkFor.links.map((l) => (
                <div className="ledger-sub" key={l.link_id} data-testid={`settlement-link-row-${l.link_id}`}>
                  已关联付款 #{l.cash_line_id} · {fmtCent(l.linked_cent)}
                  <button data-testid={`settlement-unlink-${l.link_id}`} disabled={linkBusy} onClick={() => doUnlink(l.link_id)}>解除</button>
                </div>
              ))}
            </div>
          )}
          {(linkFor.rows || []).length === 0 && <p className="hint">本项目没有可关联的向外付款流水。</p>}
          {(linkFor.rows || []).length > 0 && (
            <>
              <label>选择一笔付款</label>
              <select data-testid="settlement-link-cash" value={linkFor.cashLineId ?? ""}
                onChange={(e) => setLinkFor((s) => ({ ...s, cashLineId: e.target.value }))}>
                <option value="">请选择</option>
                {linkFor.rows.map((c) => (
                  <option key={c.cash_line_id} value={c.cash_line_id}>
                    {c.business_date} · {fmtCent(c.amount_cent)} · {c.payee || c.counterparty || "无往来方"} · {c.business_no}
                  </option>
                ))}
              </select>
              <label>关联金额（元）</label>
              <input data-testid="settlement-link-amount" inputMode="decimal" value={linkFor.amount ?? ""}
                onChange={(e) => setLinkFor((s) => ({ ...s, amount: e.target.value }))} />
              <div className="row">
                <button className="primary" data-testid="settlement-link-submit" disabled={linkBusy || !linkFor.cashLineId || !linkFor.amount} onClick={doLink}>确认关联</button>
                <button onClick={() => setLinkFor(null)}>关闭</button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export default function SettlementPage() {
  return <Suspense fallback={<div className="wrap">加载中…</div>}><SettlementInner /></Suspense>;
}
