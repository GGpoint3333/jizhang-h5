"use client";
// 待办：待审批单据 + 待分类流水。审批人批准/退回；录入人改类。
import { useEffect, useState } from "react";
import { api, useSession, fmtCent, TopBar, Err } from "../../components/shared";

export default function TodoPage() {
  const { user, loaded } = useSession();
  const [data, setData] = useState(null);
  const [projects, setProjects] = useState([]);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState({});
  const [reclassForm, setReclassForm] = useState(null);

  const load = () => api("/api/approval").then(setData).catch(setErr);
  useEffect(() => { if (loaded && user) { load(); api("/api/projects").then((d) => setProjects(d.projects || [])).catch(() => {}); } }, [loaded, user]);
  if (!loaded) return <div className="wrap">加载中…</div>;
  if (!user) return <div className="wrap"><TopBar title="待办" /><p>请先登录。</p></div>;

  const decide = async (approvalId, decision) => {
    setBusy(true); setErr(null);
    try {
      await api("/api/approval", { method: "POST", body: { action: "decide", input: { approvalId, decision, note: note[approvalId] || undefined } } });
      await load();
    } catch (e) { setErr(e); }
    setBusy(false);
  };

  const doReclass = async () => {
    setBusy(true); setErr(null);
    try {
      await api("/api/ledger", { method: "POST", body: { action: "reclass", input: {
        targetEvent: reclassForm.eventId, from: reclassForm.from, to: reclassForm.to,
        amount: reclassForm.amount, reason: reclassForm.reason || "待分类归类",
        requestKey: "ui-rc-" + Date.now(),
      } } });
      setReclassForm(null); await load();
    } catch (e) { setErr(e); }
    setBusy(false);
  };

  return (
    <div className="wrap">
      <TopBar title="待办" />
      <Err e={err} />
      <div className="panel">
        <h3>待审批（{data?.approvals?.length ?? 0}）</h3>
        {(data?.approvals || []).length === 0 && <p className="hint">没有待审批单据。</p>}
        {(data?.approvals || []).map((a) => {
          const change = JSON.parse(a.change_json);
          const mine = a.assigned_to === user.id;
          const isSettlement = a.settlement_id != null;
          const label = isSettlement ? "结算调整" : change.op === "reverse" ? "撤销" : "更正";
          return (
            <div key={a.id} className="todo-item" data-testid="approval-item">
              <p><b>#{a.id}</b> {a.applicant_name} 申请{label} · 理由：{a.reason}</p>
              {change.amount && <p>更正金额：{change.amount} 元</p>}
              {change.confirmedCent != null && <p>确认结算：{fmtCent(change.confirmedCent)}</p>}
              {mine ? (
                <div className="row">
                  <input placeholder="备注（退回必填）" value={note[a.id] || ""} onChange={(e) => setNote((n) => ({ ...n, [a.id]: e.target.value }))} />
                  <button className="primary" data-testid="approve-btn" disabled={busy} onClick={() => decide(a.id, "approve")}>批准</button>
                  <button data-testid="return-btn" disabled={busy} onClick={() => decide(a.id, "return")}>退回</button>
                </div>
              ) : <p className="hint">等待 {a.assigned_to === user.id ? "你" : "审批人"} 处理</p>}
            </div>
          );
        })}
      </div>
      <div className="panel">
        <h3>待分类（{data?.unclassified?.length ?? 0}）</h3>
        {(data?.unclassified || []).length === 0 && <p className="hint">没有待分类流水。</p>}
        {(data?.unclassified || []).map((u) => (
          <div key={u.event_id} className="todo-item" data-testid="unclassified-item">
            <p>{u.business_date} · {u.project_name} · {u.description || "（无摘要）"} · {fmtCent(u.amount_cent)}</p>
            {reclassForm?.eventId === u.event_id ? (
              <div className="row">
                <select data-testid="reclass-to" value={reclassForm.to} onChange={(e) => setReclassForm((f) => ({ ...f, to: e.target.value }))}>
                  <option value="">目标类别</option>
                  {(reclassForm.categories || []).filter((c) => c.name !== "待分类").map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
                </select>
                <input placeholder="金额" inputMode="decimal" value={reclassForm.amount} onChange={(e) => setReclassForm((f) => ({ ...f, amount: e.target.value }))} />
                <button className="primary" disabled={busy || !reclassForm.to} onClick={doReclass}>确认归类</button>
                <button onClick={() => setReclassForm(null)}>取消</button>
              </div>
            ) : (
              <button onClick={() => setReclassForm({ eventId: u.event_id, from: "待分类", to: "", amount: (u.amount_cent / 100).toFixed(2), reason: "", categories: projects.find((p) => p.id === u.project_id)?.categories || [] })}>归类</button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
