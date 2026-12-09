"use client";
// 账户：实际账户余额（授权可见）+ 保证金/借款专户往来（不计可用资金）。
// 专户付出 advance / 收回 recovery 在此页逐个专户直接操作（height 不校验超收，后端 EXCESS_RETURN）。
import { useEffect, useState, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { api, useSession, fmtCent, TopBar, Err } from "../../components/shared";

function AccountsInner() {
  const { user, loaded } = useSession();
  const params = useSearchParams();
  const projectId = Number(params.get("project") || 0);
  const [data, setData] = useState(null);
  const [projects, setProjects] = useState([]);
  const [err, setErr] = useState(null);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [lotForm, setLotForm] = useState({ lotId: "", op: "advance", accountId: "", amount: "", businessDate: "" });

  useEffect(() => {
    if (loaded && user && projectId) {
      api("/api/accounts?project=" + projectId).then(setData).catch(setErr);
      api("/api/projects").then((d) => setProjects(d.projects || [])).catch(() => {});
    }
  }, [loaded, user, projectId]);

  // 付出/收回走 /api/ledger action=lot（带 requestKey 幂等）。
  const postLot = async () => {
    if (!lotForm.lotId || !lotForm.accountId || !lotForm.amount) return;
    setBusy(true); setErr(null); setMsg(null);
    try {
      await api("/api/ledger", { method: "POST", body: {
        action: "lot",
        input: {
          projectId,
          op: lotForm.op,
          amount: lotForm.amount,
          accountId: Number(lotForm.accountId),
          lotId: Number(lotForm.lotId),
          businessDate: lotForm.businessDate || undefined,
          requestKey: "lot/" + Date.now() + "/" + lotForm.lotId,
        },
      } });
      setMsg(lotForm.op === "advance" ? "专户付出已入账" : "专户收回已入账");
      setLotForm((f) => ({ ...f, amount: "" }));
      api("/api/accounts?project=" + projectId).then(setData);
    } catch (e) { setErr(e); }
    setBusy(false);
  };

  if (!loaded) return <div className="wrap">加载中…</div>;
  if (!user) return <div className="wrap"><TopBar title="账户" /><p>请先登录。</p></div>;

  const postableAccounts = (projects.find((p) => p.id === projectId)?.postableAccounts) || [];
  const lots = data?.lots || [];

  return (
    <div className="wrap">
      <TopBar title="账户" />
      <Err e={err} />
      {msg && <div className="panel" data-testid="accounts-msg">{msg}</div>}
      <div className="panel">
        <h3>实际账户</h3>
        {(data?.accounts || []).length === 0 && <p className="hint">没有可见账户（需账户余额授权）。</p>}
        {(data?.accounts || []).map((a) => (
          <div key={a.id} className="ledger-row" data-testid="account-row">
            <div className="ledger-head"><span>{a.name}</span><span className="kind">{a.kind === "company" ? "公司" : "个人经管"}</span><span>{fmtCent(a.balance_cent)}</span></div>
          </div>
        ))}
      </div>
      <div className="panel">
        <h3>保证金 / 借款专户</h3>
        <p className="hint">只跟踪往来，不计入可用资金；回收不得超额（后端拒绝）。</p>
        {lots.length === 0 && <p className="hint">暂无专户（由主管理在「系统管理」建）。</p>}
        {lots.map((l) => (
          <div key={l.id} className="ledger-row" data-testid="lot-row">
            <div className="ledger-head"><span>{l.counterparty} · {l.lot_no}</span><span className="kind">{l.kind === "deposit" ? "保证金" : "借款"}</span><span>未回收 {fmtCent(l.outstanding_cent)}</span></div>
            <div className="ledger-sub">#{l.id}</div>
          </div>
        ))}
        {lots.length > 0 && (
          <div className="panel" style={{ marginTop: 8 }}>
            <h3>专户付出 / 收回</h3>
            <div className="row">
              <select value={lotForm.lotId} onChange={(e) => setLotForm((f) => ({ ...f, lotId: e.target.value }))} data-testid="lot-op-lot">
                <option value="">选专户</option>{lots.map((l) => <option key={l.id} value={l.id}>{l.counterparty}·{l.lot_no}</option>)}
              </select>
              <select value={lotForm.op} onChange={(e) => setLotForm((f) => ({ ...f, op: e.target.value }))} data-testid="lot-op-kind">
                <option value="advance">付出</option><option value="recovery">收回</option>
              </select>
            </div>
            <div className="row">
              <select value={lotForm.accountId} onChange={(e) => setLotForm((f) => ({ ...f, accountId: e.target.value }))} data-testid="lot-op-account">
                <option value="">选付款账户</option>{postableAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
              <input placeholder="金额（元）" value={lotForm.amount} onChange={(e) => setLotForm((f) => ({ ...f, amount: e.target.value }))} data-testid="lot-op-amount" />
            </div>
            <div className="row">
              <input placeholder="日期（可留空=今天）" value={lotForm.businessDate} onChange={(e) => setLotForm((f) => ({ ...f, businessDate: e.target.value }))} data-testid="lot-op-date" />
              <button disabled={busy || !lotForm.lotId || !lotForm.accountId || !lotForm.amount} data-testid="lot-op-submit" onClick={postLot}>
                {lotForm.op === "advance" ? "记专户付出" : "记专户收回"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function AccountsPage() {
  return <Suspense fallback={<div className="wrap">加载中…</div>}><AccountsInner /></Suspense>;
}