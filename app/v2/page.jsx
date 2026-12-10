'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { lineCost, money, units } from '../../lib/money.mjs';
import { purchaseQuantity } from '../../lib/v2-quantity.mjs';
import { api, TopBar, useSession } from '../../components/shared';
import MoneyInput, { parseMoneyCent } from '../../components/MoneyInput';

function localToday() {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
}

const blank = (projectId = 0) => ({
  projectId,
  businessDate: localToday(),
  item: '',
  spec: null,
  quantity: '1',
  unit: '个',
  buyUnitCent: null,
  costCent: null,
  paidCent: null,
  supplier: null,
  recipient: null,
  settlementReferenceCent: null,
  accountId: null,
  oldDebt: null,
  prepay: null,
});

const yuan = (cent) => (cent == null ? '' : money(cent));

function sumLineCosts(items) {
  if (!items || !items.length) return null;
  let total = 0;
  for (const line of items) {
    if (line.costCent == null) return null;
    total += line.costCent;
  }
  return total;
}

function lineSumMismatch(line) {
  if (line.buyUnitCent === null || line.costCent === null) return false;
  try {
    return lineCost(units(line.quantity), line.buyUnitCent) !== line.costCent;
  } catch {
    return true;
  }
}

export default function V2Page() {
  const { user, loaded } = useSession();
  const [projects, setProjects] = useState([]);
  const [projectId, setProjectId] = useState(0);
  const [candidate, setCandidate] = useState(blank());
  const [draft, setDraft] = useState(null);
  const [pending, setPending] = useState([]);
  const [facts, setFacts] = useState([]);
  const [documents, setDocuments] = useState([]);
  const [prepayUndoPending, setPrepayUndoPending] = useState([]);
  const [adjustments, setAdjustments] = useState([]);
  const [adjForm, setAdjForm] = useState({ kind: 'prepay', amountCent: null, accountId: 0, payDate: localToday(), counterparty: '', reason: '' });
  const [undoReason, setUndoReason] = useState('');
  const [queryInput, setQueryInput] = useState('');
  const [queryAnswers, setQueryAnswers] = useState([]);
  const conversationRef = useRef(null);
  const querySeq = useRef(0);
  const [invoices, setInvoices] = useState([]);
  const [invoiceForm, setInvoiceForm] = useState({ internalNo: '', company: '', invoiceDate: localToday(), billedCent: null });
  const [attachmentDocId, setAttachmentDocId] = useState(0);
  const [attachmentFile, setAttachmentFile] = useState(null);
  const [attachments, setAttachments] = useState([]);
  const [invalidMap, setInvalidMap] = useState({});
  const [syncKey, setSyncKey] = useState(0);
  const [sourceText, setSourceText] = useState('');
  const [kind, setKind] = useState('purchase');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [question, setQuestion] = useState(null);
  const recorderRef = useRef(null);
  const streamRef = useRef(null);
  const scopeRef = useRef({ projectId: 0, userId: null });
  const extractSeq = useRef(0);
  const [mic, setMic] = useState('idle');
  const [asrAvailable, setAsrAvailable] = useState(false);
  const [oldDocs, setOldDocs] = useState([]);
  const [openDrafts, setOpenDrafts] = useState([]);
  const [conflict, setConflict] = useState(null);

  const project = projects.find((x) => x.id === projectId);
  const role = project?.role;
  scopeRef.current = { projectId, userId: user?.id };

  const setFieldInvalid = useCallback((key, invalid) => {
    setInvalidMap((prev) => {
      if (Boolean(prev[key]) === Boolean(invalid)) return prev;
      return { ...prev, [key]: Boolean(invalid) };
    });
  }, []);

  const dirty = !!draft && (JSON.stringify(candidate) !== JSON.stringify(draft.candidate) || sourceText !== (draft.sourceText || ''));
  const quantityError = !purchaseQuantity.safeParse(candidate.quantity).success
    ? '请填写大于零的数量，最多两位小数。'
    : !candidate.unit?.trim()
      ? '请填写数量单位。'
      : '';
  const lineError = candidate.items?.some(
    (line) =>
      !line.item?.trim() ||
      !purchaseQuantity.safeParse(line.quantity).success ||
      !line.unit?.trim() ||
      line.costCent == null ||
      line.costCent <= 0 ||
      lineSumMismatch(line)
  );
  const invalidMoney = Object.entries(invalidMap).some(([k, v]) => {
    if (!v) return false;
    if (k === 'invoiceBilled') return false;
    return true;
  });

  const call = async (action, input) => {
    setBusy(true);
    setError('');
    try {
      return await api('/api/v2', { method: 'POST', body: { action, input } });
    } catch (e) {
      setError(e.message || String(e));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!loaded || !user) return;
    api('/api/v2?resource=projects')
      .then((r) => {
        setProjects(r.projects || []);
        if (r.projects?.length) {
          setProjectId(r.projects[0].id);
          setCandidate(blank(r.projects[0].id));
          setKind(r.projects[0].role === 'employee' ? 'reimbursement' : 'purchase');
        }
      })
      .catch((e) => setError(e.message || String(e)));
  }, [loaded, user?.id]);

  useEffect(() => {
    if (!loaded || !user) return;
    api('/api/v2/audio').then((r) => setAsrAvailable(!!r.available)).catch(() => setAsrAvailable(false));
  }, [loaded, user?.id]);

  useEffect(() => () => {
    recorderRef.current?.state === 'recording' && recorderRef.current.stop();
    streamRef.current?.getTracks().forEach((t) => t.stop());
  }, []);

  const record = async () => {
    if (mic === 'recording') {
      recorderRef.current?.stop();
      return;
    }
    if (!asrAvailable || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('麦克风或本机转写不可用，请继续打字或手填。');
      return;
    }
    try {
      setMic('requesting');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const type = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '';
      const recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      const chunks = [];
      recorderRef.current = recorder;
      const capturedProject = projectId;
      const capturedUser = user.id;
      recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        setMic('transcribing');
        try {
          const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
          const r = await api('/api/v2/audio', {
            method: 'POST',
            raw: true,
            body: blob,
            headers: { 'content-type': blob.type, 'x-v2-project-id': String(capturedProject) },
          });
          if (scopeRef.current.projectId === capturedProject && scopeRef.current.userId === capturedUser) {
            setSourceText((prev) => [prev, r.text].filter(Boolean).join('，'));
          }
        } catch (e) {
          if (scopeRef.current.projectId === capturedProject && scopeRef.current.userId === capturedUser) {
            setError('转写失败：' + e.message + '。已有文字仍可修改或手填。');
          }
        } finally {
          setMic('idle');
        }
      };
      recorder.start();
      setMic('recording');
    } catch (e) {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      setMic('idle');
      setError('麦克风不可用：' + e.message + '。请继续文字输入。');
    }
  };

  const refresh = async (pid = projectId) => {
    if (!pid) return;
    const q = await call('query', { projectId: pid, metric: 'items', item: null });
    setFacts(q.items || []);
    setDocuments(q.documents || []);
    const pRole = projects.find((p) => p.id === pid)?.role;
    if (['finance', 'owner'].includes(pRole)) {
      const r = await api(`/api/v2?resource=pending&projectId=${pid}`);
      setPending(r.drafts || []);
      const adj = await api(`/api/v2?resource=adjustments&projectId=${pid}`);
      setAdjustments(adj.adjustments || []);
      if (pRole === 'owner') {
        const u = await api(`/api/v2?resource=prepayUndoPending&projectId=${pid}`);
        setPrepayUndoPending(u.requests || []);
      }
      const inv = await api(`/api/v2?resource=invoices&projectId=${pid}`);
      setInvoices(inv.invoices || []);
    }
  };

  const set = (k, v) => setCandidate((c) => ({ ...c, [k]: v }));

  const withLines = (c, items) => ({
    ...c,
    items,
    item: items[0].item,
    spec: items[0].spec ?? null,
    quantity: items[0].quantity,
    unit: items[0].unit,
    buyUnitCent: items[0].buyUnitCent,
    settlementReferenceCent: items[0].settlementReferenceCent,
    recipient: items[0].recipient,
    costCent: sumLineCosts(items),
  });

  const changeLine = (index, key, value) => {
    setCandidate((c) => withLines(c, c.items.map((line, i) => (i === index ? { ...line, [key]: value } : line))));
  };

  const addLine = () => {
    setInvalidMap({});
    setSyncKey((k) => k + 1);
    setCandidate((c) =>
      withLines(c, [
        ...(c.items || [{
          item: c.item,
          spec: c.spec ?? null,
          quantity: c.quantity,
          unit: c.unit,
          buyUnitCent: c.buyUnitCent,
          costCent: c.costCent,
          settlementReferenceCent: c.settlementReferenceCent,
          recipient: c.recipient,
        }]),
        {
          item: '',
          spec: null,
          quantity: '1',
          unit: '个',
          buyUnitCent: null,
          costCent: null,
          settlementReferenceCent: null,
          recipient: null,
        },
      ])
    );
  };

  const removeLine = (index) => {
    const line = candidate.items[index];
    const reason = sourceText ? window.prompt(`删除「${line.item}」的原因（将随草稿保存）`) : null;
    if (sourceText && (!reason || reason.trim().length < 2)) return;
    setInvalidMap({});
    setSyncKey((k) => k + 1);
    setCandidate((c) => {
      const items = c.items.filter((_, i) => i !== index);
      const next = withLines(c, items);
      return {
        ...next,
        items: items.length > 1 ? items : undefined,
        omittedItems: sourceText ? [...(c.omittedItems || []), { item: line.item, reason: reason.trim() }] : c.omittedItems,
      };
    });
  };

  const create = async () => {
    if (candidate.projectId !== projectId || question?.field === 'items' || question?.field === 'projectId' || lineError || invalidMoney || !candidate.costCent) return;
    try {
      const r = await call('create', { kind, candidate, sourceText: sourceText || null });
      setDraft(r);
    } catch {}
  };

  const save = async () => {
    if (!draft || invalidMoney || lineError) return;
    try {
      const changedSource = sourceText !== (draft.sourceText || '');
      const r = await call(changedSource ? 'reextract' : 'edit', {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        candidate,
        ...(changedSource ? { sourceText } : {}),
      });
      setDraft(r);
      setConflict(null);
    } catch (e) {
      if (e.status === 409) {
        try {
          const remote = await api(`/api/v2?resource=draft&id=${draft.draftId}`);
          setConflict({ local: candidate, localSource: sourceText, remote });
          setError('版本已变化，请比较本页输入与服务端版本后选择。');
        } catch {}
      } else {
        setError(e.status ? '保存失败：' + e.message : '网络失败：本页输入已保留，请恢复网络后重试。');
      }
    }
  };

  const chooseRemote = () => {
    if (!conflict) return;
    setDraft(conflict.remote);
    setCandidate(conflict.remote.candidate);
    setSourceText(conflict.remote.sourceText || '');
    setInvalidMap({});
    setSyncKey((k) => k + 1);
    setConflict(null);
  };

  const chooseLocal = () => {
    if (!conflict) return;
    setDraft(conflict.remote);
    setCandidate(conflict.local);
    setSourceText(conflict.localSource);
    setConflict(null);
  };

  const reload = async () => {
    if (!draft) return;
    try {
      const r = await api(`/api/v2?resource=draft&id=${draft.draftId}`);
      setDraft(r);
      setCandidate(r.candidate);
      setSourceText(r.sourceText || '');
      setInvalidMap({});
      setSyncKey((k) => k + 1);
    } catch (e) {
      setError(e.message || String(e));
    }
  };

  const extract = async () => {
    if (!sourceText.trim()) return;
    if (dirty && !window.confirm('本页有未保存的手工修改。重新提取会替换本页候选，已保存的草稿仍可从“打开我的草稿”找回。继续吗？')) return;
    const seq = ++extractSeq.current;
    const pid = projectId;
    const uid = user.id;
    const original = sourceText;
    try {
      const r = await call('extract', { text: original, projectId: pid, today: localToday() });
      if (seq !== extractSeq.current || scopeRef.current.projectId !== pid || scopeRef.current.userId !== uid) return;
      setCandidate({ ...blank(pid), ...r.candidate, projectId: pid });
      setQuestion(r.question);
      setInvalidMap({});
      setSyncKey((k) => k + 1);
      if (draft && !['editing', 'returned'].includes(draft.status)) setDraft(null);
    } catch {}
  };

  const findOld = async () => {
    try {
      const r = await call('openOldDocs', {
        projectId,
        payee: candidate.oldDebt?.payee || null,
        amountCent: candidate.oldDebt?.amountCent || null,
      });
      setOldDocs(r.docs || []);
    } catch {}
  };

  const listMine = async () => {
    try {
      const r = await api(`/api/v2?resource=myDrafts&projectId=${projectId}`);
      setOpenDrafts(r.drafts || []);
    } catch (e) {
      setError(e.message);
    }
  };

  const openMine = async (id) => {
    try {
      const r = await api(`/api/v2?resource=draft&id=${id}`);
      setDraft(r);
      setCandidate(r.candidate);
      setSourceText(r.sourceText || '');
      setInvalidMap({});
      setSyncKey((k) => k + 1);
      setOpenDrafts([]);
      setConflict(null);
    } catch (e) {
      setError(e.message);
    }
  };

  const submit = async () => {
    if (!draft) return;
    try {
      const r = await call('submit', {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        requestKey: `submit-${draft.draftId}-${draft.revision}`,
      });
      setDraft((d) => ({ ...d, ...r }));
      await refresh();
    } catch {}
  };

  const decide = async (p, approved) => {
    try {
      const r = await call('decide', {
        draftId: p.draftId,
        expectedRevision: p.revision,
        requestKey: `decide-${p.draftId}-${p.revision}-${approved}`,
        approved,
        note: approved ? null : '退回补正',
      });
      setDraft(r);
      await refresh();
    } catch {}
  };

  const requestUndo = async (d) => {
    try {
      await call('requestPrepayUndo', {
        draftId: d.draftId,
        reason: undoReason.trim(),
        requestKey: `undo-request-${d.draftId}-${d.prepayLinkId}`,
      });
      setUndoReason('');
      await refresh();
    } catch {}
  };

  const decideUndo = async (r, approved) => {
    try {
      await call('decidePrepayUndo', {
        adjustmentId: r.adjustmentId,
        approved,
        note: approved ? null : '不同意解除抵扣',
        requestKey: `undo-decision-${r.adjustmentId}-${approved}`,
      });
      await refresh();
    } catch {}
  };

  const registerAdj = async () => {
    if (!projectId || adjForm.amountCent == null || !adjForm.accountId || invalidMap.adjAmount) return;
    try {
      await call('registerPayment', {
        kind: adjForm.kind,
        projectId,
        amountCent: adjForm.amountCent,
        accountId: Number(adjForm.accountId),
        payDate: adjForm.payDate,
        counterparty: adjForm.counterparty.trim() || null,
        reason: adjForm.reason.trim() || undefined,
        requestKey: crypto.randomUUID(),
      });
      setAdjForm((f) => ({ ...f, amountCent: null, counterparty: '', reason: '' }));
      setSyncKey((k) => k + 1);
      await refresh();
    } catch {}
  };

  const decideAdj = async (adj, approved) => {
    try {
      await call('decideAdjustment', {
        adjustmentId: adj.adjustmentId,
        approved,
        note: approved ? null : '审批退回',
        requestKey: `adj-decision-${adj.adjustmentId}-${approved}`,
      });
      await refresh();
    } catch {}
  };

  const ask = async () => {
    if (!queryInput.trim() || !projectId) return;
    conversationRef.current ??= crypto.randomUUID();
    const text = queryInput;
    const pid = projectId;
    const uid = user.id;
    const seq = ++querySeq.current;
    try {
      const result = await call('queryText', { projectId, conversationId: conversationRef.current, text });
      if (seq !== querySeq.current || scopeRef.current.projectId !== pid || scopeRef.current.userId !== uid) return;
      setQueryAnswers((a) => [...a, { text, result }]);
      setQueryInput('');
    } catch {}
  };

  const saveInvoice = async () => {
    if (invoiceForm.billedCent == null || invalidMap.invoiceBilled || !invoiceForm.internalNo.trim() || !invoiceForm.company.trim()) return;
    try {
      await call('saveInvoice', {
        projectId,
        invoiceId: null,
        internalNo: invoiceForm.internalNo.trim(),
        invoiceDate: invoiceForm.invoiceDate,
        company: invoiceForm.company.trim(),
        invoiceClass: null,
        billedCent: invoiceForm.billedCent,
        paidCent: 0,
        paymentDate: null,
        feeCent: 0,
        note: null,
        requestKey: crypto.randomUUID(),
      });
      await refresh();
    } catch {}
  };

  const uploadAttachment = async () => {
    if (!attachmentDocId || !attachmentFile) return;
    try {
      await api('/api/v2/attachment', {
        method: 'POST',
        raw: true,
        body: attachmentFile,
        headers: { 'content-type': attachmentFile.type, 'x-v2-doc-id': String(attachmentDocId) },
      });
      const r = await api(`/api/v2/attachment?docId=${attachmentDocId}`);
      setAttachments(r.attachments || []);
      setAttachmentFile(null);
    } catch (e) {
      setError(e.message || String(e));
    }
  };

  if (!loaded) return <p>正在加载账号…</p>;
  if (!user) return <p>请先登录，再打开 v2。</p>;
  const control = { width: '100%', minHeight: 42, fontSize: 16, marginBottom: 8 };

  const formatExpectedRemaining = (c) => {
    const paidPart = c.paidCent == null ? 0 : c.paidCent;
    const prepayPart = c.prepay == null || c.prepay.amountCent == null ? 0 : c.prepay.amountCent;
    return yuan(Math.max(0, c.costCent - paidPart - prepayPart));
  };

  return (
    <main style={{ maxWidth: 520, margin: 'auto', padding: 12 }} data-testid="v2-page">
      <TopBar title="工程记账 v2" />
      <h2>当前项目</h2>
      <select
        aria-label="当前项目"
        data-testid="v2-project"
        style={control}
        value={projectId}
        onChange={(e) => {
          const id = Number(e.target.value);
          extractSeq.current++;
          querySeq.current++;
          conversationRef.current = null;
          setQueryAnswers([]);
          scopeRef.current.projectId = id;
          setProjectId(id);
          setKind(projects.find((p) => p.id === id)?.role === 'employee' ? 'reimbursement' : 'purchase');
          setCandidate(blank(id));
          setSourceText('');
          setInvalidMap({});
          setSyncKey((k) => k + 1);
          setQuestion(null);
          setDraft(null);
          setFacts([]);
          setDocuments([]);
          setInvoices([]);
          setAttachments([]);
          setPending([]);
          setAdjustments([]);
          setPrepayUndoPending([]);
          setOldDocs([]);
          setOpenDrafts([]);
        }}
      >
        {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <p>登录：{user.displayName || user.name} · 当前角色：{role || '未授权'}；草稿与正式账按项目隔离。</p>
      {error && <p role="alert" data-testid="v2-error" style={{ color: 'darkred' }}>{error} <button onClick={reload}>重新载入草稿</button></p>}

      {['owner', 'site', 'employee'].includes(role) && (
        <section data-testid="v2-draft">
          <h2>手填草稿</h2>
          <button onClick={listMine}>打开我的草稿</button>
          {openDrafts.map((d) => (
            <button key={d.draftId} onClick={() => openMine(d.draftId)}>
              #{d.draftId} {d.item} · {d.status}
            </button>
          ))}
          {role === 'employee' && (
            <select aria-label="业务类型" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="reimbursement">本人报销</option>
            </select>
          )}
          {role === 'owner' && (
            <select aria-label="业务类型" style={control} value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="purchase">采购</option>
              <option value="reimbursement">报销</option>
            </select>
          )}
          <textarea
            aria-label="原话证据"
            placeholder="可填原话或转写文本，保留供本人核对"
            value={sourceText}
            readOnly={!!draft && !['editing', 'returned'].includes(draft.status)}
            onChange={(e) => setSourceText(e.target.value)}
            style={control}
          />
          {draft && draft.status === 'returned' && draft.returnReason && (
            <p role="alert" data-testid="v2-return-reason" style={{ color: '#9a3412', background: '#ffedd5', padding: 8 }}>
              退回原因：{draft.returnReason}
            </p>
          )}
          {draft && ['editing', 'returned'].includes(draft.status) && <p>修改原话并重新提取后保存，会生成新版本；旧原话仍保留在修订记录。</p>}
          {draft && (
            <button
              type="button"
              onClick={() => {
                extractSeq.current++;
                setDraft(null);
                setCandidate(blank(projectId));
                setSourceText('');
                setQuestion(null);
                setInvalidMap({});
                setSyncKey((k) => k + 1);
              }}
            >
              新建另一笔
            </button>
          )}
          <button type="button" onClick={record} disabled={mic === 'requesting' || mic === 'transcribing'}>
            {mic === 'recording' ? '停止录音并转写' : mic === 'transcribing' ? '正在本机转写…' : '录音一段（本机转写）'}
          </button>
          {!asrAvailable && <p role="status">本机转写未配置，可直接打字、使用键盘语音输入或手填。</p>}
          <button disabled={busy || !sourceText.trim()} onClick={extract}>从文字提取候选</button>
          {question && question.field !== 'quantity' && <p role="status" data-testid="v2-question">请核对：{question.text}</p>}
          {question?.field === 'items' && ((candidate.items?.length || 1) + (candidate.omittedItems?.length || 0)) >= 2 && (
            <button
              type="button"
              onClick={() => { if (!lineError && !invalidMoney) setQuestion(null); }}
              disabled={!!lineError || invalidMoney}
            >
              确认全部明细
            </button>
          )}
          <input aria-label="业务日期" type="date" style={control} value={candidate.businessDate} onChange={(e) => set('businessDate', e.target.value)} />

          {candidate.items ? (
            <section data-testid="v2-items">
              <h3>采购明细（{candidate.items.length} 项）</h3>
              {candidate.items.map((line, i) => (
                <div key={i} data-testid="v2-item-line" style={{ border: '1px solid #ccc', padding: 8, marginBottom: 8 }}>
                  <b>第 {i + 1} 项</b>
                  <input aria-label={`第 ${i + 1} 项品名`} style={control} value={line.item} onChange={(e) => changeLine(i, 'item', e.target.value)} />
                  <input aria-label={`第 ${i + 1} 项规格`} placeholder="规格（可留空）" style={control} value={line.spec || ''} onChange={(e) => changeLine(i, 'spec', e.target.value || null)} />
                  <input aria-label={`第 ${i + 1} 项数量`} style={control} value={line.quantity} onChange={(e) => changeLine(i, 'quantity', e.target.value)} />
                  <input aria-label={`第 ${i + 1} 项单位`} style={control} value={line.unit} onChange={(e) => changeLine(i, 'unit', e.target.value)} />
                  <MoneyInput
                    ariaLabel={`第 ${i + 1} 项成本`}
                    style={control}
                    valueCent={line.costCent}
                    nullable={false}
                    allowZero={false}
                    syncKey={syncKey}
                    onCommitCent={(v) => changeLine(i, 'costCent', v)}
                    onValidityChange={(inv) => setFieldInvalid(`line:${i}:cost`, inv)}
                  />
                  <MoneyInput
                    ariaLabel={`第 ${i + 1} 项进货单价`}
                    style={control}
                    valueCent={line.buyUnitCent}
                    nullable={true}
                    allowZero={false}
                    syncKey={syncKey}
                    onCommitCent={(v) => changeLine(i, 'buyUnitCent', v)}
                    onValidityChange={(inv) => setFieldInvalid(`line:${i}:unit`, inv)}
                  />
                  <MoneyInput
                    ariaLabel={`第 ${i + 1} 项结算参考`}
                    style={control}
                    valueCent={line.settlementReferenceCent}
                    nullable={true}
                    syncKey={syncKey}
                    onCommitCent={(v) => changeLine(i, 'settlementReferenceCent', v)}
                    onValidityChange={(inv) => setFieldInvalid(`line:${i}:settle`, inv)}
                  />
                  <input aria-label={`第 ${i + 1} 项签收人`} style={control} value={line.recipient || ''} onChange={(e) => changeLine(i, 'recipient', e.target.value || null)} />
                  {candidate.items.length > 1 && <button type="button" onClick={() => removeLine(i)}>删除第 {i + 1} 项</button>}
                </div>
              ))}
              <p>明细成本合计：{candidate.costCent == null ? '待补齐' : `${yuan(candidate.costCent)} 元`}</p>
            </section>
          ) : (
            <>
              <input aria-label="品名" placeholder="品名" style={control} value={candidate.item ?? ''} onChange={(e) => set('item', e.target.value)} />
              <input aria-label="规格" placeholder="规格（可留空）" style={control} value={candidate.spec || ''} onChange={(e) => set('spec', e.target.value || null)} />
              <div style={{ display: 'flex', gap: 8 }}>
                <input aria-label="数量" placeholder="数量" style={control} value={candidate.quantity ?? ''} onChange={(e) => set('quantity', e.target.value)} />
                <input aria-label="单位" placeholder="单位" style={control} value={candidate.unit ?? ''} onChange={(e) => set('unit', e.target.value)} />
              </div>
            </>
          )}

          <button type="button" onClick={addLine}>增加明细</button>
          <input aria-label="供应商" placeholder="供应商（未知留空）" style={control} value={candidate.supplier || ''} onChange={(e) => set('supplier', e.target.value || null)} />
          {!candidate.items && (
            <>
              <input aria-label="签收人" placeholder="签收人（未知留空）" style={control} value={candidate.recipient || ''} onChange={(e) => set('recipient', e.target.value || null)} />
              <label>
                成本（元）
                <MoneyInput
                  ariaLabel="成本"
                  style={control}
                  valueCent={candidate.costCent}
                  nullable={false}
                  allowZero={false}
                  syncKey={syncKey}
                  onCommitCent={(v) => set('costCent', v)}
                  onValidityChange={(inv) => setFieldInvalid('cost', inv)}
                />
              </label>
              <label>
                进货单价（元，可留空）
                <MoneyInput
                  ariaLabel="进货单价"
                  style={control}
                  valueCent={candidate.buyUnitCent}
                  nullable={true}
                  allowZero={false}
                  syncKey={syncKey}
                  onCommitCent={(v) => set('buyUnitCent', v)}
                  onValidityChange={(inv) => setFieldInvalid('unit', inv)}
                />
              </label>
              <label>
                结算参考（元，未知留空）
                <MoneyInput
                  ariaLabel="结算参考"
                  style={control}
                  valueCent={candidate.settlementReferenceCent}
                  nullable={true}
                  syncKey={syncKey}
                  onCommitCent={(v) => set('settlementReferenceCent', v)}
                  onValidityChange={(inv) => setFieldInvalid('settle', inv)}
                />
              </label>
            </>
          )}

          <label>
            本次实付（元，未知留空）
            <MoneyInput
              ariaLabel="本次实付"
              style={control}
              valueCent={candidate.paidCent}
              nullable={true}
              syncKey={syncKey}
              onCommitCent={(v) => set('paidCent', v)}
              onValidityChange={(inv) => setFieldInvalid('paid', inv)}
            />
          </label>
          {((candidate.paidCent != null && candidate.paidCent > 0) || candidate.oldDebt) && (
            <select aria-label="付款账户" style={control} value={candidate.accountId || ''} onChange={(e) => set('accountId', Number(e.target.value) || null)}>
              <option value="">选择付款账户</option>
              {project?.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          )}

          <label>
            <input
              type="checkbox"
              checked={!!candidate.oldDebt}
              onChange={(e) => {
                setFieldInvalid('oldDebt', false);
                set('oldDebt', e.target.checked ? { amountCent: null, targetEventId: null, payee: null } : null);
              }}
            />
            另还旧欠
          </label>
          {candidate.oldDebt && (
            <div data-testid="v2-old-debt">
              <MoneyInput
                ariaLabel="另还旧欠金额"
                placeholder="旧欠付款金额"
                style={control}
                valueCent={candidate.oldDebt.amountCent}
                nullable={false}
                allowZero={false}
                syncKey={syncKey}
                onCommitCent={(v) => setCandidate((c) => (c.oldDebt ? { ...c, oldDebt: { ...c.oldDebt, amountCent: v } } : c))}
                onValidityChange={(inv) => setFieldInvalid('oldDebt', inv)}
              />
              <button onClick={findOld}>查找可核销原单</button>
              <select
                aria-label="选择旧欠原单"
                style={control}
                value={candidate.oldDebt.targetEventId || ''}
                onChange={(e) => set('oldDebt', { ...candidate.oldDebt, targetEventId: Number(e.target.value) || null })}
              >
                <option value="">请选择业务号、日期及对方</option>
                {oldDocs.map((d) => (
                  <option key={d.eventId} value={d.eventId}>
                    {d.businessNo} · {d.businessDate} · {d.counterparty || d.payee || '未知'}
                    {d.payableCent == null ? '' : ` · 余 ${yuan(d.payableCent)} 元`}
                  </option>
                ))}
              </select>
              {!candidate.oldDebt.targetEventId && <p role="status">这笔旧欠抵哪张原单？请按业务号选择。</p>}
            </div>
          )}

          <label>
            <input
              type="checkbox"
              checked={!!candidate.prepay}
              onChange={(e) => {
                setFieldInvalid('prepay', false);
                set('prepay', e.target.checked ? { amountCent: null, sourceCashLineId: null } : null);
              }}
            />
            抵扣已有预付款
          </label>
          {candidate.prepay && (
            <div data-testid="v2-prepay">
              <MoneyInput
                ariaLabel="预付抵扣金额"
                placeholder="抵扣金额"
                style={control}
                valueCent={candidate.prepay.amountCent}
                nullable={false}
                allowZero={false}
                syncKey={syncKey}
                onCommitCent={(v) => setCandidate((c) => (c.prepay ? { ...c, prepay: { ...c.prepay, amountCent: v } } : c))}
                onValidityChange={(inv) => setFieldInvalid('prepay', inv)}
              />
              <input
                aria-label="预付款现金行编号"
                placeholder="从授权付款记录选择编号"
                inputMode="numeric"
                style={control}
                value={candidate.prepay.sourceCashLineId || ''}
                onChange={(e) => set('prepay', { ...candidate.prepay, sourceCashLineId: Number(e.target.value) || null })}
              />
              {!candidate.prepay.sourceCashLineId && <p role="status">抵扣哪笔已付预付款？请先核对付款编号。</p>}
            </div>
          )}

          {draft && (
            <p data-testid="v2-draft-status">
              草稿 #{draft.draftId} · 第 {draft.revision} 版 · {draft.status}
              {dirty ? ' · 有未保存修改' : ''}
            </p>
          )}
          {conflict && (
            <div data-testid="v2-conflict">
              <p>
                本页：{conflict.local.item} / {conflict.local.recipient || '未知'}；服务端：{conflict.remote.candidate.item} / {conflict.remote.candidate.recipient || '未知'}
              </p>
              <button onClick={chooseLocal}>保留本页输入并用新版本保存</button>
              <button onClick={chooseRemote}>采用服务端版本</button>
            </div>
          )}
          {quantityError && <p role="status">{quantityError}</p>}
          {(invalidMoney || lineError) && <p role="alert">明细或金额无效，请逐项核对后保存。</p>}
          {!draft ? (
            <button
              disabled={busy || !!quantityError || invalidMoney || !!lineError || !candidate.costCent || !projectId || candidate.projectId !== projectId || question?.field === 'items' || question?.field === 'projectId'}
              onClick={create}
              style={control}
            >
              生成草稿
            </button>
          ) : (
            <>
              <button
                disabled={busy || !!quantityError || invalidMoney || !!lineError || !candidate.costCent || draft.status === 'pending' || draft.status === 'approved'}
                onClick={save}
                style={control}
              >
                保存本页修改
              </button>
              <button
                disabled={busy || !!quantityError || invalidMoney || !!lineError || !candidate.costCent || dirty || draft.status === 'pending' || draft.status === 'approved'}
                onClick={submit}
                style={control}
              >
                提交财务审批
              </button>
              <button disabled={busy} onClick={reload}>重新加载当前草稿</button>
            </>
          )}
        </section>
      )}

      {['finance', 'owner'].includes(role) && (
        <section data-testid="v2-pending">
          <h2>待审草稿</h2>
          <button onClick={() => refresh()} disabled={busy}>刷新待办</button>
          {pending.map((p) => (
            <article key={p.draftId} style={{ border: '1px solid #ccc', padding: 12, marginTop: 8 }}>
              <b>#{p.draftId} {p.candidate.item}</b>
              <p>
                项目 {project.name} · 成本 {yuan(p.candidate.costCent)} 元 · 本单实付 {p.candidate.paidCent == null ? '未知' : `${yuan(p.candidate.paidCent)} 元`} · 另还旧欠 {p.candidate.oldDebt?.amountCent == null ? '0.00' : yuan(p.candidate.oldDebt.amountCent)} 元 · 预计本单剩余应付 {formatExpectedRemaining(p.candidate)} 元
              </p>
              <p>旧欠原单业务号：{oldDocs.find((d) => d.eventId === p.candidate.oldDebt?.targetEventId)?.businessNo || p.candidate.oldDebt?.targetEventId || '无'}</p>
              {(p.candidate.items || [{ item: p.candidate.item, costCent: p.candidate.costCent, spec: p.candidate.spec }]).map((line, i) => (
                <p key={i}>第 {i + 1} 项：{line.item}{line.spec ? `（${line.spec}）` : ''} · {yuan(line.costCent)} 元</p>
              ))}
              <button onClick={() => decide(p, true)} disabled={busy}>审批过账</button>{' '}
              <button onClick={() => decide(p, false)} disabled={busy}>退回</button>
            </article>
          ))}
          {role === 'owner' && (
            <>
              <h3>预付抵扣撤销待审</h3>
              {prepayUndoPending.map((r) => (
                <article key={r.adjustmentId}>
                  <p>业务号 {r.businessNo} · 草稿 #{r.draftId} · 原因：{r.reason}</p>
                  <button onClick={() => decideUndo(r, true)} disabled={busy}>批准解除抵扣</button>
                  <button onClick={() => decideUndo(r, false)} disabled={busy}>拒绝解除抵扣</button>
                </article>
              ))}
            </>
          )}
        </section>
      )}

      {['finance', 'owner'].includes(role) && (
        <section data-testid="v2-adjustments">
          <h2>预付 / 独立付款 / 退款与调整单</h2>
          <div style={{ border: '1px solid #ccc', padding: 8, marginBottom: 8 }}>
            <select
              aria-label="登记类型"
              style={control}
              value={adjForm.kind}
              onChange={(e) => setAdjForm((f) => ({ ...f, kind: e.target.value }))}
            >
              <option value="prepay">预付登记</option>
              <option value="standalone">独立付款</option>
              <option value="refund">退款登记</option>
            </select>
            <MoneyInput
              ariaLabel="调整单金额"
              placeholder="金额（元）"
              style={control}
              valueCent={adjForm.amountCent}
              nullable={false}
              allowZero={false}
              syncKey={syncKey}
              onCommitCent={(v) => setAdjForm((f) => ({ ...f, amountCent: v }))}
              onValidityChange={(inv) => setFieldInvalid('adjAmount', inv)}
            />
            <select
              aria-label="登记账户"
              style={control}
              value={adjForm.accountId || ''}
              onChange={(e) => setAdjForm((f) => ({ ...f, accountId: Number(e.target.value) || 0 }))}
            >
              <option value="">选择收付款账户</option>
              {project?.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
            <input aria-label="收付款日期" type="date" style={control} value={adjForm.payDate} onChange={(e) => setAdjForm((f) => ({ ...f, payDate: e.target.value }))} />
            <input aria-label="往来方" placeholder="供应商/往来方（选填）" style={control} value={adjForm.counterparty} onChange={(e) => setAdjForm((f) => ({ ...f, counterparty: e.target.value }))} />
            <input aria-label="登记说明" placeholder="事由/说明" style={control} value={adjForm.reason} onChange={(e) => setAdjForm((f) => ({ ...f, reason: e.target.value }))} />
            <button type="button" onClick={registerAdj} disabled={busy || adjForm.amountCent == null || !adjForm.accountId || !!invalidMap.adjAmount} style={control}>
              提交登记（待老板审批）
            </button>
          </div>
          {adjustments.map((a) => (
            <article key={a.adjustmentId} style={{ border: '1px solid #eee', padding: 8, marginBottom: 6 }}>
              <b>#{a.adjustmentId} · {a.kind} · {a.status}</b>
              {a.amountCent != null && <span> · {yuan(a.amountCent)} 元</span>}
              {a.targetBusinessNo && <span> · 原单 {a.targetBusinessNo}</span>}
              <p>原因：{a.reason}{a.selfApproved ? '（自批）' : ''}</p>
              {a.status === 'pending' && role === 'owner' && (
                <>
                  <button type="button" onClick={() => decideAdj(a, true)} disabled={busy}>批准调整</button>{' '}
                  <button type="button" onClick={() => decideAdj(a, false)} disabled={busy}>拒绝调整</button>
                </>
              )}
            </article>
          ))}
        </section>
      )}

      {projectId > 0 && (
        <section data-testid="v2-query">
          <h2>正式业务查回</h2>
          <button onClick={() => refresh()} disabled={busy}>查询当前项目</button>
          <input aria-label="查账问题" style={control} value={queryInput} onChange={(e) => setQueryInput(e.target.value)} placeholder="如：电表成本？那进货价呢？" />
          <button onClick={ask} disabled={busy || !queryInput.trim()}>提问查账</button>
          {queryAnswers.map(({ text, result }, i) => (
            <article key={i} data-testid="v2-query-answer">
              <p>问：{text}</p>
              {result.metric === 'costAndCash' ? (
                <p>新增成本 {yuan(result.costCent)} 元 · 现金流出 {yuan(result.cashOutflowCent)} 元</p>
              ) : ['needItem', 'needMetric', 'projectSelectionRequired'].includes(result.status) ? (
                <p>{result.question}</p>
              ) : result.status === 'missing' ? (
                <p>未查到 {result.item || ''}</p>
              ) : (
                <>
                  <p>品名 {result.item} · 指标 {result.metric === 'buyUnit' ? '进货单价' : result.metric === 'settleUnit' ? '结算参考' : '行成本'}</p>
                  {result.rows?.map((r, j) => (
                    <p key={j}>
                      {r.businessNo} · {r.item} {r.quantity}{r.unit}
                      {result.metric === 'buyUnit' && <span> · 进货单价 {r.buyUnitCent == null ? '未知' : yuan(r.buyUnitCent) + ' 元'}</span>}
                      {result.metric === 'settleUnit' && <span> · 参考额 {r.settlementReferenceCent == null ? '未知' : yuan(r.settlementReferenceCent) + ' 元'}</span>}
                      {result.metric === 'cost' && 'costCent' in r && <span> · 行成本 {yuan(r.costCent)} 元</span>}
                      {r.paymentAllocation === 'unallocated' && <span> · 行实付未分摊</span>}
                    </p>
                  ))}
                  {result.documents?.filter((d) => 'paidCent' in d).map((d) => (
                    <p key={d.draftId}>
                      整单 {d.businessNo} 本单实付 {d.paidCent === null ? '未知' : `${yuan(d.paidCent)} 元`}
                    </p>
                  ))}
                  {result.note && <p>{result.note}</p>}
                </>
              )}
            </article>
          ))}
          {facts.map((f) => (
            <article key={`${f.id}/${f.lineIndex ?? 0}`}>
              <b>{f.item}</b>{f.spec ? `（${f.spec}）` : ''} · {f.quantity}{f.unit} · {f.businessNo}
              {'costCent' in f && <span> · 行成本 {yuan(f.costCent)} 元</span>}
              {f.paymentAllocation === 'unallocated' && <span> · 行实付未分摊</span>}
            </article>
          ))}
          {documents.filter((d) => 'paidCent' in d).map((d) => (
            <p key={d.draftId}>
              整单 {d.businessNo} · 本单实付 {d.paidCent === null ? '未知' : `${yuan(d.paidCent)} 元`}
              {d.paidCent > 0 ? '（未按行分摊）' : ''}
            </p>
          ))}
          {['finance', 'owner'].includes(role) && documents.some((d) => d.prepayLinkId) && (
            <div>
              <label>
                解除预付抵扣原因
                <input aria-label="解除预付抵扣原因" style={control} value={undoReason} onChange={(e) => setUndoReason(e.target.value)} />
              </label>
              {documents.filter((d) => d.prepayLinkId).map((d) => (
                <button key={d.draftId} disabled={busy || undoReason.trim().length < 2} onClick={() => requestUndo(d)}>
                  申请解除 {d.businessNo} 的预付抵扣
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      {['finance', 'owner'].includes(role) && (
        <section data-testid="v2-invoices">
          <h2>开票台账</h2>
          <button onClick={() => refresh()}>刷新开票记录</button>
          {invoices.map((i) => <p key={i.id}>{i.internal_no} · {i.invoice_date} · 票面 {yuan(i.billed_cent)} 元 · 记录已付 {yuan(i.paid_cent)} 元（不自动生成现金）</p>)}
          {role === 'finance' && (
            <>
              <input aria-label="发票内部号" style={control} value={invoiceForm.internalNo} onChange={(e) => setInvoiceForm((f) => ({ ...f, internalNo: e.target.value }))} />
              <input aria-label="开票公司" style={control} value={invoiceForm.company} onChange={(e) => setInvoiceForm((f) => ({ ...f, company: e.target.value }))} />
              <input aria-label="开票日期" type="date" style={control} value={invoiceForm.invoiceDate} onChange={(e) => setInvoiceForm((f) => ({ ...f, invoiceDate: e.target.value }))} />
              <MoneyInput
                ariaLabel="票面金额"
                style={control}
                valueCent={invoiceForm.billedCent}
                nullable={false}
                syncKey={syncKey}
                onCommitCent={(v) => setInvoiceForm((f) => ({ ...f, billedCent: v }))}
                onValidityChange={(inv) => setFieldInvalid('invoiceBilled', inv)}
              />
              <button onClick={saveInvoice} disabled={busy || invoiceForm.billedCent == null || !!invalidMap.invoiceBilled}>保存开票记录</button>
            </>
          )}
        </section>
      )}

      {projectId > 0 && documents.some((d) => d.docId) && (
        <section data-testid="v2-attachments">
          <h2>业务附件</h2>
          <select
            aria-label="附件关联业务号"
            style={control}
            value={attachmentDocId}
            onChange={async (e) => {
              const id = Number(e.target.value);
              setAttachmentDocId(id);
              if (id) {
                try {
                  const r = await api(`/api/v2/attachment?docId=${id}`);
                  setAttachments(r.attachments || []);
                } catch (err) {
                  setError(err.message);
                }
              }
            }}
          >
            <option value="0">选择已批准业务</option>
            {documents.filter((d) => d.docId).map((d) => <option key={d.docId} value={d.docId}>{d.businessNo}</option>)}
          </select>
          {attachments.map((a) => <p key={a.id}><a href={`/api/v2/attachment?id=${a.id}`}>附件 #{a.id} · {a.mediaType}</a></p>)}
          {role !== 'manager' && (
            <>
              <input aria-label="选择业务附件" type="file" accept=".pdf,.png,.jpg,.jpeg" onChange={(e) => setAttachmentFile(e.target.files?.[0] || null)} />
              <button disabled={!attachmentDocId || !attachmentFile} onClick={uploadAttachment}>上传附件到本机隔离存储</button>
            </>
          )}
        </section>
      )}

      {projectId > 0 && <p><a href={`/api/v2/export?projectId=${projectId}`}>导出当前授权项目的明细 CSV</a></p>}
    </main>
  );
}
