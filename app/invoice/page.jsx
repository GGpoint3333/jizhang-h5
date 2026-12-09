// 开票台账页：发票版本列表 + 新建/修订 + 回款关联 + 供应商实付关联（财务/主管理）。
"use client";
import { useState, useEffect, useRef, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useSession, api, fmtCent, TopBar, Err, useProjectSync } from "@/components/shared.jsx";

const EMPTY_INVOICE_FORM = { internalNo: "", invoiceDate: "", company: "", billed: "", paid: "" };

function emptyInvoiceForm() {
  return { ...EMPTY_INVOICE_FORM };
}

// 显式 URL project 优先；只有 URL 没有 project 时，缓存才作为候选。
// 任何显式候选失效都必须阻断，不能静默改选别的项目。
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

function isInvoiceFormDirty(form) {
  return ["internalNo", "invoiceDate", "company", "billed", "paid"]
    .some((key) => String(form?.[key] ?? "") !== "");
}

// 408/429/5xx/网络错误都可能已经写入，必须保留同一个 requestKey 以便安全重试。
function isDefiniteInvoiceSaveFailure(e) {
  const status = Number(e?.status || 0);
  return status === 400 || status === 403 || status === 404 || status === 409 || status === 422;
}

function InvoiceInner() {
  const { user, loaded } = useSession();
  const sp = useSearchParams();
  const syncProject = useProjectSync();
  const [projectId, setProjectId] = useState(null);
  const [projects, setProjects] = useState([]);
  const [blocked, setBlocked] = useState(null);
  const [data, setData] = useState({ invoices: [], matches: [] });
  const [dataProjectId, setDataProjectId] = useState(null);
  const [form, setFormState] = useState(emptyInvoiceForm);
  const [formProjectId, setFormProjectId] = useState(null);
  const [pendingSwitch, setPendingSwitch] = useState(null);
  const [savingPid, setSavingPid] = useState(null);
  const [saveFeedback, setSaveFeedback] = useState({});
  const [err, setErr] = useState(null);

  const projectIdRef = useRef(null);
  const formProjectIdRef = useRef(null);
  const formRef = useRef(form);
  const savingRef = useRef(new Set());
  const saveIntentRef = useRef(new Map());
  const listSeqRef = useRef(0);
  const selectionGenRef = useRef(0);
  const initializedForRef = useRef(null);

  const canEdit = user && (user.role === "finance" || user.role === "admin");
  const saving = savingPid === projectId;
  const currentFeedback = projectId ? saveFeedback[projectId] || null : null;
  const formMismatch = !!formProjectId && formProjectId !== projectId;
  const projectName = (pid) => projects.find((p) => Number(p.id) === Number(pid))?.name || `#${pid || "未选择"}`;
  const fromName = pendingSwitch ? projectName(pendingSwitch.from) : "";
  const toName = pendingSwitch ? projectName(pendingSwitch.to) : "";

  function setForm(next) {
    const value = typeof next === "function" ? next(formRef.current) : next;
    formRef.current = value;
    setFormState(value);
  }

  function makeInvoiceRequestKey() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `inv-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  // 每个项目的一次保存意图只生成一个 key；网络/5xx 重试与重复点击都复用它。
  // 明确校验/版本冲突后先保留表单，用户修改时再开始新的意图并轮换 key。
  function invoiceRequestKey(savePid, values) {
    const prior = saveIntentRef.current.get(savePid);
    if (prior?.key) return prior.key;
    const requestKey = makeInvoiceRequestKey();
    saveIntentRef.current.set(savePid, {
      key: requestKey,
      payloadFingerprint: JSON.stringify({ projectId: savePid, ...values }),
      needsNewIntent: false,
    });
    return requestKey;
  }

  function rotateInvoiceRequestKey(savePid) {
    saveIntentRef.current.delete(savePid);
  }

  function resetInvoiceForm(pid) {
    const next = emptyInvoiceForm();
    formRef.current = next;
    setFormState(next);
    formProjectIdRef.current = pid || null;
    setFormProjectId(pid || null);
  }

  function applyProjectSelection(nextPid, { sync = true, resetForm = true } = {}) {
    const pid = nextPid || null;
    selectionGenRef.current += 1;
    projectIdRef.current = pid;
    setProjectId(pid);
    setBlocked(null);
    setPendingSwitch(null);
    setErr(null);
    listSeqRef.current += 1;
    setData({ invoices: [], matches: [] });
    setDataProjectId(null);
    if (resetForm) resetInvoiceForm(pid);
    if (sync) syncProject(pid);
  }

  function requestProjectSwitch(nextPid) {
    const currentPid = projectIdRef.current;
    nextPid = nextPid || null;
    if (nextPid === currentPid) return;
    if (savingRef.current.size > 0) return;
    if (isInvoiceFormDirty(formRef.current)) {
      setPendingSwitch({ from: currentPid, to: nextPid });
      return;
    }
    applyProjectSelection(nextPid);
  }

  function keepInvoiceProject() {
    const from = pendingSwitch?.from ?? projectIdRef.current;
    setPendingSwitch(null);
    // 停留时表单、归属、select 均不变；再写一次确保 URL/缓存/底栏也留在甲。
    syncProject(from);
  }

  function discardInvoiceAndSwitch() {
    const next = pendingSwitch;
    if (!next) return;
    resetInvoiceForm(next.to);
    applyProjectSelection(next.to);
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
        applyProjectSelection(null, { sync: false });
        setBlocked(picked.blocked);
        return;
      }
      applyProjectSelection(picked.projectId, { sync: false });
      if (picked.projectId) syncProject(picked.projectId);
    }).catch((e) => { if (alive) setErr(e); });
    return () => { alive = false; };
    // 只随登录用户初始化一次；router.replace 引起的 searchParams 引用变化不得覆盖用户选择。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, user]);

  useEffect(() => {
    if (!projectId) {
      listSeqRef.current += 1;
      setData({ invoices: [], matches: [] });
      setDataProjectId(null);
      return;
    }
    loadInvoices(projectId, selectionGenRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  async function loadInvoices(pid, mySelectionGen) {
    const seq = ++listSeqRef.current;
    try {
      const nextData = await api(`/api/invoice?project=${pid}`);
      if (seq !== listSeqRef.current || projectIdRef.current !== pid || selectionGenRef.current !== mySelectionGen) return;
      setData(nextData);
      setDataProjectId(pid);
    } catch (e) {
      if (seq !== listSeqRef.current || projectIdRef.current !== pid || selectionGenRef.current !== mySelectionGen) return;
      setErr(e);
    }
  }

  async function save() {
    const savePid = formProjectIdRef.current;
    if (!savePid || savePid !== projectIdRef.current) {
      const visiblePid = projectIdRef.current;
      setSaveFeedback((prev) => ({
        ...prev,
        [visiblePid || "none"]: { error: { code: "PROJECT_MISMATCH", message: "请先处理项目切换，再保存发票" } },
      }));
      return;
    }
    if (savingRef.current.has(savePid)) return;
    const intent = saveIntentRef.current.get(savePid);
    if (intent?.needsNewIntent) {
      setSaveFeedback((prev) => ({
        ...prev,
        [savePid]: { error: { code: intent.errorCode || "VERSION", message: "请先核对表单与最新版本，修改后再开始新的保存" } },
      }));
      return;
    }

    const values = { ...formRef.current };
    const requestKey = invoiceRequestKey(savePid, values);
    const mySelectionGen = selectionGenRef.current;
    savingRef.current.add(savePid);
    setSavingPid(savePid);
    setSaveFeedback((prev) => ({ ...prev, [savePid]: null }));
    try {
      await api("/api/invoice", {
        method: "POST",
        body: { action: "upsert", input: { projectId: savePid, ...values, requestKey } },
      });
      rotateInvoiceRequestKey(savePid);
      if (selectionGenRef.current === mySelectionGen && projectIdRef.current === savePid) {
        resetInvoiceForm(savePid);
        setSaveFeedback((prev) => ({ ...prev, [savePid]: { ok: "已保存新版本" } }));
        await loadInvoices(savePid, mySelectionGen);
      } else {
        // 理论上保存期间禁止切换；保留归属项目反馈，绝不写入当前另一项目的列表/表单。
        setSaveFeedback((prev) => ({ ...prev, [savePid]: { ok: "已保存新版本" } }));
      }
    } catch (e) {
      if (isDefiniteInvoiceSaveFailure(e)) {
        const prior = saveIntentRef.current.get(savePid);
        if (prior) {
          prior.needsNewIntent = true;
          prior.errorCode = e.code;
        }
      }
      // 反馈按发起项目存放；即使之后切走，也不会显示成另一项目的保存结果。
      setSaveFeedback((prev) => ({ ...prev, [savePid]: { error: e } }));
    } finally {
      savingRef.current.delete(savePid);
      setSavingPid((cur) => (cur === savePid ? null : cur));
    }
  }

  function editForm(patch) {
    const pid = projectIdRef.current;
    const intent = pid ? saveIntentRef.current.get(pid) : null;
    if (intent?.needsNewIntent) rotateInvoiceRequestKey(pid);
    setForm((prev) => ({ ...prev, ...patch }));
    if (pid) setSaveFeedback((prev) => ({ ...prev, [pid]: null }));
  }

  const visibleData = dataProjectId === projectId ? data : { invoices: [], matches: [] };

  return (
    <main className="wrap">
      <TopBar title="开票台账" />
      <Err e={err} />
      <div className="panel">
        <label>项目</label>
        <select
          data-testid="invoice-project"
          value={projectId || ""}
          disabled={savingPid !== null}
          onChange={(e) => requestProjectSwitch(Number(e.target.value) || null)}
        >
          <option value="">未选择</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {savingPid !== null && <p className="hint" data-testid="invoice-saving-lock">正在保存，完成前不能切换项目，也不会重复提交。</p>}
        {blocked && (
          <div className="error" data-testid="project-invalid">
            {blocked?.source === "url"
              ? `URL 指定的项目 ${blocked.requested} 不存在、无权限或已归档；已停止加载，未改选其他项目。请清除 project 参数或联系主管理。`
              : `上次选择的项目 ${blocked.requested} 已失效、无权限或已归档；已停止加载，未改选其他项目。请在上方重新选择。`}
          </div>
        )}
        {pendingSwitch && (
          <div className="panel" data-testid="invoice-switch-choice" style={{ marginTop: 12, border: "1px solid var(--primary)" }}>
            <b>发票草稿尚未保存</b>
            <p className="hint">表单仍属于「{fromName}」。切换到「{toName}」前请选择保留还是放弃。</p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button className="primary" data-testid="invoice-switch-stay" onClick={keepInvoiceProject}>留在{fromName}继续编辑</button>
              <button data-testid="invoice-switch-discard" onClick={discardInvoiceAndSwitch}>放弃并切到{toName}</button>
            </div>
          </div>
        )}
      </div>

      <div className="panel">
        <h3>发票（最新版本）</h3>
        {visibleData.invoices.length === 0 && <p className="hint">暂无开票记录</p>}
        {visibleData.invoices.map((v, i) => (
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
        <div className="panel" data-project-id={formProjectId || ""}>
          <h3>新建 / 修订发票（版本只增）</h3>
          {formMismatch && (
            <div className="error" data-testid="inv-project-mismatch">
              发票草稿属于「{projectName(formProjectId)}」，与当前可见项目「{projectName(projectId)}」不一致。请先处理项目切换；在处理前不能保存。
            </div>
          )}
          <label>内部编号</label><input data-testid="inv-no" value={form.internalNo} onChange={(e) => editForm({ internalNo: e.target.value })} />
          <label>开票日期</label><input data-testid="inv-date" type="date" value={form.invoiceDate} onChange={(e) => editForm({ invoiceDate: e.target.value })} />
          <label>抬头公司</label><input data-testid="inv-company" value={form.company} onChange={(e) => editForm({ company: e.target.value })} />
          <label>票面金额（元）</label><input data-testid="inv-billed" inputMode="decimal" value={form.billed} onChange={(e) => editForm({ billed: e.target.value })} />
          <label>已登记支付（元）</label><input data-testid="inv-paid" inputMode="decimal" value={form.paid} onChange={(e) => editForm({ paid: e.target.value })} />
          <button className="primary" data-testid="inv-save" disabled={saving} onClick={save}>{saving ? "保存中…" : "保存版本"}</button>
          {currentFeedback?.error && (
            <div data-testid="inv-save-error"><Err e={currentFeedback.error} /></div>
          )}
          {currentFeedback?.ok && <p className="hint" data-testid="inv-msg">{currentFeedback.ok}</p>}
        </div>
      )}
    </main>
  );
}

export default function InvoicePage() {
  return <Suspense fallback={<main className="wrap">加载中…</main>}><InvoiceInner /></Suspense>;
}
