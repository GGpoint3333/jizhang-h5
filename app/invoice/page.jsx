// 开票台账页：发票版本列表 + 新建/修订 + 回款关联 + 供应商实付关联（财务/主管理）。
"use client";
import { useState, useEffect, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useSession, api, fmtCent, TopBar, Err } from "@/components/shared.jsx";

function InvoiceInner() {
  const { user } = useSession();
  const sp = useSearchParams();
  const [projectId, setProjectId] = useState(null);
  const [projects, setProjects] = useState([]);
  const [data, setData] = useState({ invoices: [], matches: [] });
  const [form, setForm] = useState({ internalNo: "", invoiceDate: "", company: "", billed: "", paid: "" });
  const [err, setErr] = useState(null);
  const [msg, setMsg] = useState(null);
  const canEdit = user && (user.role === "finance" || user.role === "admin");

  useEffect(() => {
    api("/api/projects").then((d) => {
      setProjects(d.projects || []);
      const q = Number(sp.get("project")) || Number(localStorage.getItem("jz-project")) || null;
      setProjectId(q);
    }).catch(setErr);
  }, [sp]);

  useEffect(() => {
    if (!projectId) return;
    api(`/api/invoice?project=${projectId}`).then(setData).catch(setErr);
  }, [projectId]);

  async function save() {
    setErr(null); setMsg(null);
    try {
      await api("/api/invoice", { method: "POST", body: { action: "upsert", input: { projectId, ...form } } });
      setMsg("已保存新版本");
      setForm({ internalNo: "", invoiceDate: "", company: "", billed: "", paid: "" });
      setData(await api(`/api/invoice?project=${projectId}`));
    } catch (e) { setErr(e); }
  }

  return (
    <main className="wrap">
      <TopBar title="开票台账" />
      <Err e={err} />
      <div className="panel">
        <label>项目</label>
        <select data-testid="invoice-project" value={projectId || ""} onChange={(e) => { const v = Number(e.target.value) || null; setProjectId(v); if (v) localStorage.setItem("jz-project", String(v)); }}>
          <option value="">未选择</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </div>

      <div className="panel">
        <h3>发票（最新版本）</h3>
        {data.invoices.length === 0 && <p className="hint">暂无开票记录</p>}
        {data.invoices.map((v, i) => (
          v.history ? (
            <div key={`h-${i}`} className="ledger-row" data-testid="history-row">
              <div className="ledger-head"><span className="kind">{v.internal_no}</span><span>历史只读</span></div>
              <div className="ledger-sub">已登记支付 {fmtCent(v.paid_cent)} 元{v.invoice_date ? ` ｜ ${v.invoice_date}` : ""}</div>
            </div>
          ) : (
            <div key={v.id} className="ledger-row" data-testid="invoice-row">
              <div className="ledger-head"><span className="kind">{v.internal_no}</span><span>{v.company}</span></div>
              <div className="ledger-sub">开票 {v.invoice_date} ｜ 票面 {fmtCent(v.billed_cent)} 元 ｜ 已登记支付 {fmtCent(v.paid_cent)} 元 ｜ v{v.revision}</div>
            </div>
          )
        ))}
      </div>

      {canEdit && (
        <div className="panel">
          <h3>新建 / 修订发票（版本只增）</h3>
          <label>内部编号</label><input data-testid="inv-no" value={form.internalNo} onChange={(e) => setForm({ ...form, internalNo: e.target.value })} />
          <label>开票日期</label><input data-testid="inv-date" type="date" value={form.invoiceDate} onChange={(e) => setForm({ ...form, invoiceDate: e.target.value })} />
          <label>抬头公司</label><input data-testid="inv-company" value={form.company} onChange={(e) => setForm({ ...form, company: e.target.value })} />
          <label>票面金额（元）</label><input data-testid="inv-billed" inputMode="decimal" value={form.billed} onChange={(e) => setForm({ ...form, billed: e.target.value })} />
          <label>已登记支付（元）</label><input data-testid="inv-paid" inputMode="decimal" value={form.paid} onChange={(e) => setForm({ ...form, paid: e.target.value })} />
          <button className="primary" data-testid="inv-save" onClick={save}>保存版本</button>
          <Err err={err} />
          {msg && <p className="hint" data-testid="inv-msg">{msg}</p>}
        </div>
      )}
    </main>
  );
}

export default function InvoicePage() {
  return <Suspense fallback={<main className="wrap">加载中…</main>}><InvoiceInner /></Suspense>;
}
