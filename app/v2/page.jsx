'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { lineCost, lineCostMilli, money, money4, units } from '../../lib/money.mjs';
import { adjustmentLabels, counterpartyLotLabels } from '../../lib/v2-labels.mjs';
import { purchaseQuantity } from '../../lib/v2-quantity.mjs';
import { api, TopBar, useSession } from '../../components/shared';
import BottomNav, { Me } from '../../components/bottom-nav';
import { Paged, Refresh, AttachmentPicker } from './_components/TouchControls';
import QueryTemplateCard from './_components/QueryTemplateCard';
import MoneyInput from '../../components/MoneyInput';
import ExcelImportPanel from './_components/ExcelImportPanel';
import AdminPanel from './_components/AdminPanel';
import { LedgerDetail, LedgerFilters } from './_components/LedgerControls';
import { errorMessage } from './_components/errorMessages';
import AuditPanel from './_components/AuditPanel';
import LedgerTimeline, { Amount, metricLabels, roleLabels } from './_components/LedgerTimeline';

const draftStatusLabels = { editing: '编辑中', pending: '待审批', returned: '已退回', approved: '已过账', rejected: '已拒绝' };
const defaultDraftKind = (role) => role === 'employee' ? 'reimbursement' : 'purchase';
const draftIsEditable = (draft) => !draft || ['editing', 'returned'].includes(draft.status);
const receiptRoleLabels = { cost: '成本入账', paid: '本单实付', oldDebt: '旧欠核销', prepay: '抵扣预付' };
const defaultScreen = { employee: '2', site: '2', finance: '3', manager: '5', owner: '5' };
const queryFacts = (projectId, metric = 'items', range = {}) => api('/api/v2', {
  method: 'POST', body: { action: 'query', input: { projectId, metric, item: null, ...range } },
});
import { buildCtxToken, shouldAcceptCtxResponse } from '../../lib/v2-context.mjs';
import {
  clearDraftBuffer,
  clearReceiptPending,
  deleteAbandoned,
  enqueueOutbox,
  listAbandoned,
  listOutbox,
  listReceiptPending,
  loadDraftBuffer,
  removeOutbox,
  saveAbandoned,
  saveDraftBuffer,
  saveReceiptPending,
  updateOutboxStatus,
} from '../../lib/v2-outbox.mjs';

function localToday() {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
}

const blankAdjustment = (kind = 'prepay') => ({
  kind, amountCent: null, accountId: 0, payDate: localToday(), counterparty: '', reason: '',
  sourceCashLineId: 0, targetEventId: 0, contractTotalCent: null, itemSummary: '',
  lotKind: 'deposit_out', lotId: 0, dueDate: '', repayTo: '', agentPayer: '',
});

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

const draftContent = (candidate) => JSON.stringify(candidate, (_key, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
    : value);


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
  if (line.costCent == null) return false;
  const qty = units(line.quantity);
  if (line.buyUnitMilli != null) return lineCostMilli(qty, line.buyUnitMilli) !== line.costCent;
  return line.buyUnitCent != null && lineCost(qty, line.buyUnitCent) !== line.costCent;
}

function LineDetails({ line, categories, update, prefix = '', syncKey, onInvalid }) {
  return (
    <>
      <label className="field"><span>{prefix}记账大类</span>
        <select aria-label={prefix + '记账大类'} value={line.categoryName ?? ''} onChange={(e) => update('categoryName', e.target.value || null)}>
          <option value="">按业务类型默认归类</option>
          {categories.map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>
      <label className="field"><span>{prefix}结算单价（可留空）</span>
        <MoneyInput ariaLabel={prefix + '结算单价'} unitPrice valueCent={line.settleUnitMilli ?? null}
          syncKey={syncKey} onCommitCent={(value) => update('settleUnitMilli', value)}
          onValidityChange={onInvalid} />
      </label>
      <label className="field"><span>{prefix}作业部位</span>
        <input maxLength={100} value={line.workPart ?? ''} onChange={(e) => update('workPart', e.target.value || null)} />
      </label>
      <label className="field"><span>{prefix}班次/备注</span>
        <input maxLength={200} value={line.shiftNote ?? ''} onChange={(e) => update('shiftNote', e.target.value || null)} />
      </label>
      {(line.costCent === 0 || line.settlementReferenceCent === 0 || line.settleUnitMilli != null || line.isZeroMemo) &&
        <label><input type="checkbox" checked={line.isZeroMemo === true}
          onChange={(e) => update('isZeroMemo', e.target.checked)} /> {prefix}确认本行为零成本结算/备忘行</label>}
    </>
  );
}

export default function V2Page() {
  const { user, loaded } = useSession();
  const [projects, setProjects] = useState([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectId, setProjectId] = useState(0);
  const [activeScreen, setActiveScreen] = useState(null);

  const [candidate, setCandidate] = useState(blank());
  const [draft, setDraft] = useState(null);
  const [pending, setPending] = useState([]);
  const [pendingLoaded, setPendingLoaded] = useState(false);
  const [returnNotes, setReturnNotes] = useState({});
  const [summary, setSummary] = useState(null);
  const [metric, setMetric] = useState('items');
  const [metricResult, setMetricResult] = useState(null);
  const [metricLoading, setMetricLoading] = useState(false);
  const [filters, setFilters] = useState({});
  const [cashRecords, setCashRecords] = useState([]);
  const [ledgerDetail, setLedgerDetail] = useState(null);
  const [ledgerNotice, setLedgerNotice] = useState('');
  const detailSeq = useRef(0);
  const [factsLoaded, setFactsLoaded] = useState(false);
  const [factsLoading, setFactsLoading] = useState(false);
  const [facts, setFacts] = useState([]);
  const [documents, setDocuments] = useState([]);
  const [prepayUndoPending, setPrepayUndoPending] = useState([]);
  const [adjustments, setAdjustments] = useState([]);
  const [adjForm, setAdjForm] = useState(blankAdjustment());
  const [openLots, setOpenLots] = useState(null);
  const [undoReason, setUndoReason] = useState('');
  const [queryInput, setQueryInput] = useState('');

  const [queryAnswers, setQueryAnswers] = useState([]);
  const conversationRef = useRef(null);
  const querySeq = useRef(0);
  const [queryBusy, setQueryBusy] = useState(false);
  const [recordOrigin, setRecordOrigin] = useState('');
  const [adjustmentOrigin, setAdjustmentOrigin] = useState('');
  const [invoices, setInvoices] = useState([]);
  const [invoiceForm, setInvoiceForm] = useState({ internalNo: '', company: '', invoiceDate: localToday(), billedCent: null });
  const [attachmentDocId, setAttachmentDocId] = useState(0);
  const [attachmentFile, setAttachmentFile] = useState(null);
  const [attachments, setAttachments] = useState([]);
  const [attachmentTargets, setAttachmentTargets] = useState([]);
  const attachmentSeq = useRef(0);
  const [invalidMap, setInvalidMap] = useState({});
  const [syncKey, setSyncKey] = useState(0);
  const [sourceText, setSourceText] = useState('');
  const [kind, setKind] = useState('purchase');
  const [error, setError] = useState('');
  const [reviewRequired, setReviewRequired] = useState(false);
  const [approvalNotice, setApprovalNotice] = useState(null);
  const accountRef = useRef(null);
  const submitLock = useRef(false);
  const decisionLocks = useRef(new Set());
  const [busy, setBusy] = useState(false);
  const [showValidation, setShowValidation] = useState(false);
  const [question, setQuestion] = useState(null);
  const [fragmentAction, setFragmentAction] = useState(null);
  const hasFragments = question?.field === 'items' && question.reason !== 'zeroMemo' && question.text?.startsWith('存在未归属');
  const [priceConflicts, setPriceConflicts] = useState([]);
  const [inferredPrice, setInferredPrice] = useState(false);
  const [prepaySuggestion, setPrepaySuggestion] = useState(null);
  const [projectSwitchHint, setProjectSwitchHint] = useState(null);
  const recorderRef = useRef(null);
  const streamRef = useRef(null);

  // M01 上下文令牌防串台
  const ctxSeqRef = useRef(1);
  const ctxTokenRef = useRef(buildCtxToken({ userId: 0, sessionId: 'cur', projectId: 0, seq: 1 }));
  const scopeRef = useRef({ projectId: 0, userId: null });
  const extractSeq = useRef(0);
  const factsSeq = useRef(0);
  const workSeq = useRef(0);
  const metricSeq = useRef(0);

  // M20 Dexie 离线状态与待发队列 / 丢失回执 / 已放弃版本
  const [outboxItems, setOutboxItems] = useState([]);
  const [abandonedItems, setAbandonedItems] = useState([]);
  const [lostReceiptReqKey, setLostReceiptReqKey] = useState('');
  const [receiptLookupKey, setReceiptLookupKey] = useState('');
  const [receiptView, setReceiptView] = useState(null);

  const [mic, setMic] = useState('idle');
  const [asrAvailable, setAsrAvailable] = useState(false);
  const [oldDocs, setOldDocs] = useState([]);
  const [counterparty, setCounterparty] = useState(null);
  const [prepaySources, setPrepaySources] = useState([]);
  const [ledgerPage, setLedgerPage] = useState({ term: '', page: 0 });
  const [copiedCost, setCopiedCost] = useState(null);
  const [openDrafts, setOpenDrafts] = useState([]);
  const [conflict, setConflict] = useState(null);

  const project = projects.find((x) => x.id === projectId);
  const role = project?.role;
  const isAdmin = user?.role === 'admin';
  const screen = activeScreen ?? '5';

  // 切屏后回到顶部：内容变短时浏览器不会自动收缩滚动量，避免顶部项目名滚出视口（A01）
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }, [screen]);
  const showFacts = screen === '5';
  const canApprove = ['finance', 'owner'].includes(role);
  const showWork = screen === '3';
  const showSummary = showFacts;
  scopeRef.current = { projectId, userId: user?.id };

  const bumpCtx = useCallback((pid, uid = user?.id) => {
    ctxSeqRef.current += 1;
    const tok = buildCtxToken({ userId: uid || 0, sessionId: 'cur', projectId: pid || 0, seq: ctxSeqRef.current });
    ctxTokenRef.current = tok;
    return tok;
  }, [user?.id]);

  const selectProject = useCallback((nextProject) => {
    const id = nextProject?.id ?? 0;
    if (scopeRef.current.projectId === id) return;
    extractSeq.current++;
    querySeq.current++;
    setQueryBusy(false);
    setRecordOrigin('');
    conversationRef.current = null;
    setQueryAnswers([]);

    bumpCtx(id);
    scopeRef.current.projectId = id;
    setProjectId(id);
    setKind(defaultDraftKind(nextProject?.role));
    setCandidate(blank(id));
    setSourceText('');
    setInvalidMap({});
    setSyncKey((k) => k + 1);
    setQuestion(null);
    setPriceConflicts([]);
    setInferredPrice(false);
    setPrepaySuggestion(null);
    setProjectSwitchHint(null);
    setShowValidation(false);
    setDraft(null);
    setFacts([]);
    setCashRecords([]);
    setFilters({});
    setLedgerDetail(null);
    setLedgerNotice('');
    setSummary(null);
    setMetric('items');
    setLedgerPage({ term: '', page: 0 });
    setCopiedCost(null);
    setMetricResult(null);
    setMetricLoading(false);
    setFactsLoaded(false);
    setFactsLoading(false);
    setQueryInput('');

    setDocuments([]);
    setInvoices([]);
    setAttachments([]);
    setAttachmentTargets([]);
    attachmentSeq.current++;
    setAttachmentDocId(0);
    setAttachmentFile(null);
    setUndoReason('');
    setPending([]);
    setPendingLoaded(false);
    setAdjustments([]);
    setAdjustmentOrigin('');
    setAdjForm(blankAdjustment());
    setPrepayUndoPending([]);
    setOldDocs([]);
    setPrepaySources([]);
    setOpenDrafts([]);
    setConflict(null);
    setReceiptView(null);
    setReceiptLookupKey('');
    setLostReceiptReqKey('');
    setError('');
    setReviewRequired(false);
    setApprovalNotice(null);
  }, [bumpCtx]);

  const refreshProjects = async (preferredId) => {
    const result = await api('/api/v2?resource=projects');
    const list = result.projects || [];
    setProjects(list);
    selectProject(list.find((p) => p.id === (preferredId ?? scopeRef.current.projectId)) || list[0]);
  };

  const setFieldInvalid = useCallback((key, invalid) => {
    setInvalidMap((prev) => {
      if (Boolean(prev[key]) === Boolean(invalid)) return prev;
      return { ...prev, [key]: Boolean(invalid) };
    });
  }, []);

  const syncOfflineLists = useCallback(async (uid, pid) => {
    if (!uid || !pid) return;
    try {
      const [ob, ab, lp] = await Promise.all([
        listOutbox(uid, pid),
        listAbandoned(uid, pid),
        listReceiptPending(uid, pid),
      ]);
      setOutboxItems(ob);
      setAbandonedItems(ab);
      if (lp.length && !lostReceiptReqKey) {
        setLostReceiptReqKey(lp[lp.length - 1].requestKey);
      }
    } catch {}
  }, [lostReceiptReqKey]);

  const dirty = !!draft && (draftContent(candidate) !== draftContent(draft.candidate) || sourceText !== (draft.sourceText || ''));
  const readOnlyDraft = !draftIsEditable(draft);
  const fieldErrors = {};
  for (const [index, line] of (candidate.items || [candidate]).entries()) {
    const prefix = candidate.items ? `第 ${index + 1} 项` : '';
    if ((line.item?.trim().length ?? 0) < 2) fieldErrors[prefix + '品名'] = '品名至少填写两个字';
    if (!purchaseQuantity.safeParse(line.quantity).success) fieldErrors[prefix + '数量'] = '请填写大于零且最多两位小数的数量';
    if (!line.unit?.trim()) fieldErrors[prefix + '单位'] = '请填写数量单位';
    if (line.costCent == null) fieldErrors[prefix + '成本'] = '请填写成本';
    if (!fieldErrors[prefix + '数量']) {
      try {
        if (lineSumMismatch(line)) fieldErrors[prefix + '成本'] = '成本与数量乘进货单价不符';
        const settle = line.settleUnitMilli == null ? null : lineCostMilli(units(line.quantity), line.settleUnitMilli);
        if (settle != null && line.settlementReferenceCent != null && settle !== line.settlementReferenceCent) {
          fieldErrors[prefix + '结算参考总额'] = '结算参考总额与数量乘结算单价不符';
        }
        const hasZero = line.costCent === 0 || line.settlementReferenceCent === 0 || settle === 0;
        if (hasZero !== (line.isZeroMemo === true)) {
          fieldErrors[prefix + '零成本确认'] = hasZero ? '请确认零成本结算/备忘行' : '请取消零成本确认';
        }
      } catch {
        fieldErrors[prefix + '成本'] = '计价超过可处理范围';
      }
    }
  }
  if (candidate.costCent === 0 && candidate.paidCent > 0) fieldErrors['本次实付'] = '零成本单据不能登记本次实付';
  if (candidate.agentPayer && (candidate.costCent === 0 || candidate.paidCent > 0 || candidate.prepay)) {
    fieldErrors['代付方'] = '整单代付须有正成本，且不能同时登记本单实付或预付抵扣';
  }
  if (/(?<![不未非])代付/u.test(sourceText) && !candidate.agentPayer) fieldErrors['代付方'] = '请确认整单代付方';
  const amountFields = { settleUnit: '结算单价', cost: '成本', unit: '进货单价', settle: candidate.items ? '整单结算参考总额' : '结算参考总额',
    paid: '本次实付', oldDebt: '另还旧欠金额', prepay: '预付抵扣金额' };
  for (const [key, invalid] of Object.entries(invalidMap)) {
    if (!invalid || ['invoiceBilled', 'adjAmount'].includes(key)) continue;
    const [, index, part] = key.split(':');
    const label = index == null ? amountFields[key] : `第 ${Number(index) + 1} 项${part === 'settle' ? '结算参考总额' : amountFields[part]}`;
    if (label) fieldErrors[label] = label.includes('单价') ? '请填写有效单价，最多四位小数' : '请填写有效金额，最多两位小数';
  }
  const lineError = Object.keys(fieldErrors).length > 0;


  const onlyAccountId = project?.accounts.length === 1 ? project.accounts[0].id : null;
  const needsAccount = candidate.paidCent > 0 && !candidate.accountId;

  useEffect(() => {
    if (!needsAccount || !onlyAccountId || !projectId) return;
    setCandidate((current) => current.projectId === projectId && current.paidCent > 0 && !current.accountId
      ? { ...current, accountId: onlyAccountId } : current);
  }, [needsAccount, onlyAccountId, projectId]);

  const call = async (action, input) => {
    setBusy(true);
    setError('');
    setReviewRequired(false);
    try {
      return await api('/api/v2', { method: 'POST', body: { action, input } });
    } catch (e) {
      setError(errorMessage(e));
      setReviewRequired(e.code === 'MULTI_ITEM_REQUIRES_REVIEW');
      throw e;
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!loaded || !user?.id) return;
    let active = true;
    setProjectsLoaded(false);
    api('/api/v2?resource=projects')
      .then((r) => {
        if (!active) return;
        const list = r.projects || [];
        setProjects(list);
        const params = new URLSearchParams(window.location.search);
        let saved = null;
        try { saved = localStorage.getItem('jz-project'); } catch {}
        const preferredId = Number(params.get('project') || saved);
        const preferred = list.find((p) => p.id === preferredId) || list[0];
        selectProject(preferred);
        const did = Number(params.get('draftId'));
        const explicit = params.get('screen');
        if ((Number.isSafeInteger(did) && did > 0) || window.location.hash === '#screen-2') {
          setActiveScreen('2');
        } else {
          const allowed = ['me', '2', '3', '4', '5', ...(isAdmin ? ['admin'] : [])];
          const initial = allowed.includes(explicit) ? explicit
            : preferred ? defaultScreen[preferred.role] || '5'
              : isAdmin ? 'admin' : '5';
          setActiveScreen((current) => current ?? initial);
        }
        setProjectsLoaded(true);
      })
      .catch((e) => {
        if (active) setError(errorMessage(e));
      });
    return () => { active = false; };
  }, [loaded, user?.id, isAdmin, selectProject]);

  useEffect(() => {
    if (!projectsLoaded) return;
    try {
      if (projectId) localStorage.setItem('jz-project', String(projectId));
      else localStorage.removeItem('jz-project');
    } catch {}
    window.dispatchEvent(new Event('jz-project'));
  }, [projectId, projectsLoaded]);

  useEffect(() => {
    const openDock = () => { if (window.location.hash === '#screen-2') setActiveScreen('2'); };
    window.addEventListener('hashchange', openDock);
    return () => {
      window.removeEventListener('hashchange', openDock);
    };
  }, []);

  useEffect(() => {
    setCounterparty(null);
    if (!projectId || !['owner', 'finance'].includes(role)) return;
    let active = true;
    api(`/api/v2?resource=counterpartyBalances&projectId=${projectId}`)
      .then((r) => { if (active) setCounterparty(r); })
      .catch(() => { if (active) setCounterparty(null); });
    return () => { active = false; };
  }, [projectId, role, user?.id]);

  // 加载可用预付款源与未付原单列表（M14 PrepaySource / OpenOldDoc DTO）
  useEffect(() => {
    if (!user?.id || !projectId || !['owner', 'finance'].includes(role)) {
      setPrepaySources([]);
      setOldDocs([]);
      return;
    }
    let active = true;
    const sentCtx = ctxTokenRef.current;
    api(`/api/v2?resource=prepaySources&projectId=${projectId}`)
      .then((r) => {
        if (!active || ctxTokenRef.current !== sentCtx) return;
        setPrepaySources(r.sources || []);
      })
      .catch(() => {
        if (active) setPrepaySources([]);
      });
    if (['owner', 'finance'].includes(role)) {
      api('/api/v2', { method: 'POST', body: { action: 'openOldDocs', input: { projectId } } })
        .then((r) => {
          if (!active || ctxTokenRef.current !== sentCtx) return;
          setOldDocs(r.docs || []);
        })
        .catch(() => {});
    }
    return () => { active = false; };
  }, [user?.id, projectId, role]);

  useEffect(() => {
    if (!loaded || !user?.id || !projectsLoaded || typeof window === 'undefined') return;
    const did = Number(new URLSearchParams(window.location.search).get('draftId'));
    if (Number.isSafeInteger(did) && did > 0) {
      openMine(did);
    }
  }, [loaded, user?.id, projectsLoaded]);

  // 加载 Dexie 本地缓冲与离线队列（按 userId + projectId 分隔）
  useEffect(() => {
    if (!user?.id || !projectId) return;
    let active = true;
    (async () => {
      try {
        const buf = await loadDraftBuffer(user.id, projectId);
        if (!active) return;
        const ob = await listOutbox(user.id, projectId);
        const ab = await listAbandoned(user.id, projectId);
        const lp = await listReceiptPending(user.id, projectId);
        if (!active) return;
        setOutboxItems(ob);
        setAbandonedItems(ab);
        if (lp.length) setLostReceiptReqKey(lp[lp.length - 1].requestKey);
        // 仅当有未发送离线修改且当前页未打开草稿时恢复本地缓冲
        if (buf && ob.length > 0) {
          if (buf.candidate) setCandidate({ ...blank(projectId), ...buf.candidate, projectId });
          if (buf.sourceText != null) setSourceText(buf.sourceText);
          if (buf.draftId) setDraft({ draftId: buf.draftId, revision: buf.revision, status: buf.status || 'editing', candidate: buf.candidate, sourceText: buf.sourceText });
          setSyncKey((k) => k + 1);
        }
      } catch {}
    })();
    return () => { active = false; };
  }, [user?.id, projectId]);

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
      const capturedCtx = ctxTokenRef.current;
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
            headers: { 'content-type': blob.type, 'x-v2-project-id': String(projectId) },
          });
          if (ctxTokenRef.current === capturedCtx) {
            setSourceText((prev) => [prev, r.text].filter(Boolean).join('，'));
          }
        } catch (e) {
          if (ctxTokenRef.current === capturedCtx) {
            setError('转写未完成，已有文字仍可修改或手填。');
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
      setError('麦克风不可用，请继续文字输入。');
    }
  };

  const loadFacts = useCallback(async (pid, activeFilters) => {
    if (!pid) return;
    const sentCtx = ctxTokenRef.current;
    const seq = ++factsSeq.current;
    const current = () => ctxTokenRef.current === sentCtx && factsSeq.current === seq;
    setFactsLoading(true);
    setFactsLoaded(false);
    setError('');
    try {
      const filtered = queryFacts(pid, 'items', { browse: true, ...activeFilters });
      const all = Object.keys(activeFilters || {}).length ? queryFacts(pid, 'items', { browse: true }) : filtered;
      const [result, source] = await Promise.all([filtered, all]);
      if (!current()) return;
      setFacts(result.items || []);
      setCashRecords(result.cashRecords || []);
      setDocuments(result.documents || []);
      const itemByNo = new Map();
      for (const row of source.items || []) {
        const prior = itemByNo.get(row.businessNo);
        if (!prior) itemByNo.set(row.businessNo, { ...row });
        else {
          if (prior.item && !prior.item.endsWith('等')) prior.item += '等';
          prior.costCent = prior.costCent == null || row.costCent == null ? null : prior.costCent + row.costCent;
        }
      }
      const targets = [...new Map([...(source.documents || []), ...(source.cashRecords || [])]
        .filter((row) => row.docId)
        .map(row => {
          const item = itemByNo.get(row.businessNo);
          const amount = row.amountCent ?? item?.costCent;
          const label = [row.businessDate || item?.businessDate, item?.item || row.itemSummary || adjustmentLabels[row.kind],
            amount == null ? null : yuan(amount) + ' 元', row.businessNo.slice(-6)].filter(Boolean).join(' · ');
          return [row.docId, { docId: row.docId, businessNo: row.businessNo, label }];
        })).values()];
      setAttachmentTargets(targets);
      setFactsLoaded(true);
    } catch (e) {
      if (!current()) return;
      setFacts([]);
      setCashRecords([]);
      setDocuments([]);
      setAttachmentTargets([]);
      setError(errorMessage(e));
      return false;
    } finally {
      if (current()) setFactsLoading(false);
    }
  }, []);

  const loadWork = useCallback(async (pid, projectRole) => {
    const sentCtx = ctxTokenRef.current;
    const seq = ++workSeq.current;
    const current = () => ctxTokenRef.current === sentCtx && workSeq.current === seq;
    setPendingLoaded(false);
    try {
      const [drafts, adj, inv, undo] = await Promise.all([
        api(`/api/v2?resource=pending&projectId=${pid}`),
        api(`/api/v2?resource=adjustments&projectId=${pid}`),
        api(`/api/v2?resource=invoices&projectId=${pid}`),
        projectRole === 'owner' ? api(`/api/v2?resource=prepayUndoPending&projectId=${pid}`) : null,
      ]);
      if (!current()) return;
      setPending(drafts.drafts || []);
      setAdjustments(adj.adjustments || []);
      setInvoices(inv.invoices || []);
      setPrepayUndoPending(undo?.requests || []);
      setPendingLoaded(true);
    } catch (e) {
      if (!current()) return;
      setPending([]);
      setAdjustments([]);
      setInvoices([]);
      setPrepayUndoPending([]);
      setError(errorMessage(e));
      return false;
    }
  }, []);

  const loadVisibleFacts = showFacts || showSummary;
  const loadVisibleWork = showWork || showSummary;

  useEffect(() => {
    if (loadVisibleFacts && projectId) loadFacts(projectId, filters);
  }, [loadVisibleFacts, projectId, filters, loadFacts]);

  useEffect(() => {
    if (loadVisibleWork && projectId && canApprove) loadWork(projectId, role);
  }, [loadVisibleWork, projectId, canApprove, role, loadWork]);

  useEffect(() => {
    if (!showSummary || !factsLoaded || !projectId || !canApprove) return;
    let active = true;
    const sentCtx = ctxTokenRef.current;
    const today = localToday();
    Promise.allSettled([
      queryFacts(projectId, 'cost'),
      queryFacts(projectId, 'cash', { dateFrom: today, dateTo: today }),
    ]).then(([cost, cash]) => {
      if (!active || ctxTokenRef.current !== sentCtx) return;
      setSummary({ cost: cost.value?.totalCent ?? null, cash: cash.value?.totalCent ?? null });
    });
    return () => { active = false; };
  }, [showSummary, factsLoaded, projectId, canApprove]);

  const selectMetric = async (key) => {
    const sentCtx = ctxTokenRef.current;
    const seq = ++metricSeq.current;
    const current = () => sentCtx === ctxTokenRef.current && seq === metricSeq.current;
    setMetric(key);
    setLedgerPage(old => ({ ...old, page: 0 }));
    setMetricResult(null);
    setMetricLoading(key !== 'items');
    setError('');
    if (key === 'items') return;
    try {
      const result = await queryFacts(projectId, key);
      if (current()) setMetricResult(result);
    } catch (e) {
      if (current()) setError(errorMessage(e));
    } finally {
      if (current()) setMetricLoading(false);
    }
  };

  const refresh = async () => {
    if (!projectId) return;
    const sentCtx = ctxTokenRef.current;
    const jobs = [loadFacts(projectId, filters)];
    if (canApprove) {
      jobs.push(api(`/api/v2?resource=counterpartyBalances&projectId=${projectId}`)
        .then((r) => { if (ctxTokenRef.current === sentCtx) setCounterparty(r); }));
      jobs.push(loadWork(projectId, role));
      jobs.push(api('/api/v2', { method: 'POST', body: { action: 'openOldDocs', input: { projectId } } })
        .then((r) => { if (ctxTokenRef.current === sentCtx) setOldDocs(r.docs || []); }));
    }
    if (['owner', 'finance'].includes(role)) {
      jobs.push(api(`/api/v2?resource=prepaySources&projectId=${projectId}`)
        .then((r) => { if (ctxTokenRef.current === sentCtx) setPrepaySources(r.sources || []); }));
    }
    const results = await Promise.allSettled(jobs);
    return sentCtx === ctxTokenRef.current && results.every(r => r.status === 'fulfilled' && r.value !== false);
  };

  const applyLedgerFilters = (values) => {
    if (values.dateFrom && values.dateTo && values.dateFrom > values.dateTo) {
      setError('起始日期不能晚于结束日期。');
      return;
    }
    detailSeq.current++;
    setLedgerDetail(null);
    setLedgerNotice('');
    setLedgerPage({ term: '', page: 0 });
    setFilters(Object.fromEntries(Object.entries(values).filter(([, value]) => value)));
  };

  const openLedgerDetail = async (businessNo) => {
    const seq = ++detailSeq.current;
    const context = ctxTokenRef.current;
    const current = () => detailSeq.current === seq && context === ctxTokenRef.current;
    setError('');
    setLedgerDetail(null);
    try {
      const detail = await api(`/api/v2?resource=ledgerDetail&projectId=${projectId}&businessNo=${encodeURIComponent(businessNo)}`);
      if (!current()) return;
      setLedgerDetail(detail);
      const result = await api(`/api/v2/attachment?docId=${detail.docId}`).catch(() => null);
      if (current() && result) setLedgerDetail({ ...detail, attachments: result.attachments || [] });
    } catch (e) {
      if (current()) setError(errorMessage(e));
    }
  };

  useEffect(() => {
    if (ledgerDetail?.businessNo) document.getElementById('v2-ledger-detail')?.scrollIntoView({ block: 'nearest' });
  }, [ledgerDetail?.businessNo]);

  const reverseLedgerDetail = async (detail, reason) => {
    if (!canApprove || detail.projectId !== projectId || !detail.targetEventId || busy || reason.length < 2) return;
    const context = ctxTokenRef.current;
    try {
      await call(role === 'finance' ? 'requestAdjustment' : 'requestAndApprove', {
        kind: 'reversal', projectId, targetEventId: detail.targetEventId, reason,
        ...(detail.draftId ? { draftId: detail.draftId } : {}),
        requestKey: crypto.randomUUID(),
      });
      if (ctxTokenRef.current !== context) return;
      detailSeq.current++;
      setLedgerDetail(null);
      setLedgerNotice(role === 'finance' ? '已提交红字冲销申请，等待老板审批。' : '红字冲销完成，原单和审计记录已保留。');
      await refresh();
      if (metric !== 'items') await selectMetric(metric);
    } catch {}
  };

  const clearUnassigned = () => {
    if (question?.field === 'items' && question.text.startsWith('存在未归属')) setQuestion(null);
  };

  const set = (k, v) => {
    setShowValidation(true);
    clearUnassigned();
    if (['buyUnitMilli', 'quantity', 'costCent'].includes(k)) setInferredPrice(false);
    if (k === 'isZeroMemo' && v && question?.reason === 'zeroMemo') setQuestion(null);
    setCandidate((c) => ({ ...c, [k]: v, ...(k === 'buyUnitMilli' ? { buyUnitCent: null } : {}) }));
  };

  const withLines = (c, items) => ({
    ...c,
    mergeSourceLines: undefined,
    items,
    item: items[0].item,
    spec: items[0].spec ?? null,
    quantity: items[0].quantity,
    unit: items[0].unit,
    buyUnitCent: items[0].buyUnitCent,
    buyUnitMilli: items[0].buyUnitMilli,
    settleUnitMilli: items[0].settleUnitMilli,
    categoryName: items[0].categoryName,
    workPart: items[0].workPart,
    shiftNote: items[0].shiftNote,
    isZeroMemo: items[0].isZeroMemo,
    recipient: items[0].recipient,
    costCent: sumLineCosts(items),
  });

  const changeLine = (index, key, value) => {
    setShowValidation(true);
    clearUnassigned();
    setCandidate((c) => withLines(c, c.items.map((line, i) => i === index
      ? { ...line, [key]: value, ...(key === 'buyUnitMilli' ? { buyUnitCent: null } : {}) }
      : line)));
  };

  const resolvePriceConflict = (entry, useComputed) => {
    const update = (line) => useComputed ? { ...line, costCent: entry.computedCent }
      : { ...line, costCent: entry.statedCent, buyUnitCent: null, buyUnitMilli: null };
    setCandidate((previous) => previous.items
      ? withLines(previous, previous.items.map((line, index) => index === entry.index ? update(line) : line))
      : update(previous));
    setPriceConflicts((previous) => previous.filter((conflict) => conflict.index !== entry.index));
    if (priceConflicts.length === 1) setQuestion(null);
    setSyncKey((n) => n + 1);
  };

  const addLine = () => {
    setShowValidation(false);
    requestAnimationFrame(() => document.querySelector('.shark-editor-line:last-child')
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
    clearUnassigned();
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
          buyUnitMilli: c.buyUnitMilli,
          settleUnitMilli: c.settleUnitMilli,
          categoryName: c.categoryName,
          workPart: c.workPart,
          shiftNote: c.shiftNote,
          isZeroMemo: c.isZeroMemo,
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

  const collapseLines = (index) => {
    setShowValidation(true);
    setInvalidMap({});
    setSyncKey((k) => k + 1);
    setCandidate((c) => {
      const items = c.items?.filter((_, i) => i !== index);
      if (!items?.length) return { ...c, mergeSourceLines: true };
      const next = withLines(c, items);
      if (items.length === 1) return { ...next, settlementReferenceCent: items[0].settlementReferenceCent, items: undefined, mergeSourceLines: true };
      const omitted = c.items[index]?.item?.trim();
      return { ...next, omittedItems: omitted?.length >= 2
        ? [...(c.omittedItems || []), { item: omitted, reason: '录入人确认删除此明细' }]
        : c.omittedItems };
    });
    if (!candidate.items || index == null || candidate.items.length === 2) {
      setQuestion((current) => current?.field === 'items' ? null : current);
      setError('');
      setReviewRequired(false);
    }
  };

  const mergeLines = () => {
    if (!candidate.items) return collapseLines(null);
    const next = withLines(candidate, [candidate.items[0]]);
    setCandidate({ ...next, items: undefined, omittedItems: undefined, mergeSourceLines: true, buyUnitCent: null, buyUnitMilli: null, settleUnitMilli: null, isZeroMemo: false,
      costCent: candidate.costCent });
    setQuestion((current) => current?.field === 'items' ? null : current);
    setInvalidMap({});
    setSyncKey((k) => k + 1);
    setShowValidation(true);
    setReviewRequired(false);
    setError('');
  };

  const create = async (submitTogether = false, ignoreFragments = false) => {
    if (submitLock.current) return setError('正在保存，请稍候。');
    setShowValidation(true);
    if (!projectId || candidate.projectId !== projectId) return setError('项目已切换，请重新提取并核对。');
    if (priceConflicts.length) return setError('请先选择冲突金额的计价方式。');
    if (['projectId', 'direction'].includes(question?.field)) return setError(question.text || '请先确认项目和业务方向。');
    if (hasFragments && !ignoreFragments) {
      setFragmentAction({ question, submitTogether });
      return;
    }
    if (lineError) {
      const field = Object.keys(fieldErrors)[0];
      return setError('无法保存，请检查' + field + '。详细原因见提交按钮上方。');
    }
    if (candidate.costCent == null) return setError('请补齐每项成本并核对合计。');
    if (question?.field === 'items' && question.reason !== 'zeroMemo' && !(hasFragments && ignoreFragments)) {
      return setError(question.text || '请先核对全部明细。');
    }
    if (candidate.prepay && !canApprove) {
      setError('预付抵扣需要财务、老板或超管核对。');
      return;
    }
    if (submitTogether && needsAccount) {
      setError('请选择付款账户');
      accountRef.current?.focus({ preventScroll: true });
      return;
    }
    if (submitTogether && candidate.businessDate > localToday()
      && !window.confirm(`所选业务日期为未来日期（${candidate.businessDate}），确认继续吗？`)) return;
    const action = submitTogether ? 'createAndSubmit' : 'create';
    const matching = outboxItems.find((item) =>
      item.action === action && item.payload.kind === kind && item.payload.sourceText === (sourceText || null)
      && draftContent(item.payload.candidate) === draftContent(candidate));
    const reqKey = matching?.requestKey ?? `${action}-${projectId}-${crypto.randomUUID()}`;
    let payload = matching?.payload ?? { kind, candidate, sourceText: sourceText || null, requestKey: reqKey };
    const sentContext = ctxTokenRef.current;
    submitLock.current = true;
    try {
      let result;
      try {
        result = await call(action, payload);
      } catch (error) {
        if (!submitTogether || error.code !== 'DUPLICATE_CONFIRMATION' || ctxTokenRef.current !== sentContext) throw error;
        if (!window.confirm('近期已有同品名同金额记录，是否确认非重复录入？')) return;
        payload = { ...payload, duplicateConfirmed: true };
        result = await call(action, payload);
      }
      if (matching) await removeOutbox(reqKey);
      if (ctxTokenRef.current === sentContext) {
        setDraft(result);
        setCandidate(result.candidate);
      }
      if (matching) await syncOfflineLists(user.id, projectId);
      if (result.status === 'pending') {
        await clearDraftBuffer(user.id, projectId);
        if (ctxTokenRef.current === sentContext) await refresh();
      } else {
        await saveDraftBuffer({ userId: user.id, projectId, draftId: result.draftId, revision: result.revision,
          status: result.status, candidate: result.candidate, sourceText });
      }
    } catch (e) {
      if (!e.status) {
        await saveDraftBuffer({ userId: user.id, projectId, candidate, sourceText });
        await enqueueOutbox({ requestKey: reqKey, userId: user.id, projectId, action, payload });
        if (ctxTokenRef.current === sentContext) {
          await syncOfflineLists(user.id, projectId);
          setError('网络失败：输入已保留并进入离线队列，恢复联网后可重发。');
        }
      }
    } finally { submitLock.current = false; }
  };

  const handleVersionConflict = async (e, localCand, localSrc) => {
    let remote = e.data?.server;
    if (!remote && draft?.draftId) {
      try {
        remote = await api(`/api/v2?resource=draft&id=${draft.draftId}`);
      } catch {}
    }
    if (remote) {
      setConflict({ local: localCand, localSource: localSrc, remote });
      setError('版本已变化，请比较本页输入与服务端版本后二选一。');
    }
  };

  const save = async () => {
    if (!draft || readOnlyDraft || lineError) return;
    const changedSource = sourceText !== (draft.sourceText || '');
    const action = changedSource ? 'reextract' : 'edit';
    const payload = {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      candidate,
      ...(changedSource ? { sourceText } : {}),
    };
    try {
      const r = await call(action, payload);
      setDraft(r);
      setConflict(null);
      await clearDraftBuffer(user.id, projectId);
    } catch (e) {
      if (e.status === 409) {
        await handleVersionConflict(e, candidate, sourceText);
      } else if (!e.status) {
        const reqKey = `offline-${action}-${draft.draftId}-${draft.revision}-${crypto.randomUUID().slice(0, 8)}`;
        await saveDraftBuffer({
          userId: user.id,
          projectId,
          draftId: draft.draftId,
          revision: draft.revision,
          status: draft.status,
          candidate,
          sourceText,
        });
        await enqueueOutbox({
          requestKey: reqKey,
          userId: user.id,
          projectId,
          action,
          draftId: draft.draftId,
          expectedRevision: draft.revision,
          payload,
        });
        await syncOfflineLists(user.id, projectId);
        setError('网络失败：本页输入已保留并存入 Dexie 离线待发队列。');
      } else {
        setError(errorMessage(e));
      }
    }
  };

  const replayOutbox = async () => {
    if (!user?.id || !projectId) return;
    const rows = await listOutbox(user.id, projectId);
    for (const item of rows) {
      try {
        const res = await call(item.action, item.payload);
        await removeOutbox(item.requestKey);
        if (res?.draftId) {
          setDraft(res);
          setCandidate(res.candidate);
          setSourceText(res.sourceText || '');
          setConflict(null);
          await clearDraftBuffer(user.id, projectId);
        }
      } catch (e) {
        if (e.status === 409) {
          await updateOutboxStatus(item.requestKey, 'conflict', e.code || 'VERSION');
          await handleVersionConflict(e, item.payload?.candidate || candidate, item.payload?.sourceText || sourceText);
        } else if (!e.status) {
          await updateOutboxStatus(item.requestKey, 'failed', 'NETWORK');
          break;
        } else {
          await updateOutboxStatus(item.requestKey, 'failed', e.code || 'ERROR');
        }
      }
    }
    await syncOfflineLists(user.id, projectId);
  };

  const chooseRemote = async () => {
    if (!conflict) return;
    const remote = conflict.remote;
    const local = conflict.local;
    const localSrc = conflict.localSource;
    const did = remote.draftId ?? draft?.draftId ?? null;
    setDraft((prev) => ({ ...(prev || {}), ...remote }));
    setCandidate(remote.candidate);
    setSourceText(remote.sourceText || '');
    setInvalidMap({});
    setSyncKey((k) => k + 1);
    setConflict(null);
    setError('');
    // M20 / A08: 采用服务端版本前把本地修改留存在 Dexie 已放弃区以便找回
    await saveAbandoned({
      userId: user?.id,
      projectId,
      draftId: did,
      sourceText: localSrc,
      candidate: local,
      serverRevision: remote.revision,
    });
    for (const row of outboxItems.filter((o) => o.draftId === did)) {
      await removeOutbox(row.requestKey);
    }
    await syncOfflineLists(user?.id, projectId);
  };

  const chooseLocal = () => {
    if (!conflict) return;
    setDraft((prev) => ({ ...(prev || {}), ...conflict.remote }));
    setCandidate(conflict.local);
    setSourceText(conflict.localSource);
    setConflict(null);
    setError('');
  };

  const restoreAbandoned = async (entry) => {
    setCandidate({ ...blank(projectId), ...entry.candidate, projectId });
    setSourceText(entry.sourceText || '');
    setSyncKey((k) => k + 1);
    await deleteAbandoned(entry.id);
    await syncOfflineLists(user?.id, projectId);
  };

  const reload = async () => {
    if (!draft) return;
    const context = ctxTokenRef.current;
    try {
      const r = await api(`/api/v2?resource=draft&id=${draft.draftId}`);
      if (context !== ctxTokenRef.current) return false;
      setDraft(r);
      setCandidate(r.candidate);
      setSourceText(r.sourceText || '');
      setPriceConflicts([]);
      setInferredPrice(false);
      setPrepaySuggestion(null);
      setProjectSwitchHint(null);
      setQuestion(null);
      setInvalidMap({});
      setSyncKey((k) => k + 1);
      setError('');
    } catch (e) {
      setError(errorMessage(e));
      return false;
    }
  };

  const extract = async ({ keepDraft = false } = {}) => {
    if (!sourceText.trim() || !projectId || readOnlyDraft) return;
    setShowValidation(true);
    if (role !== 'finance' && dirty && !window.confirm('本页有未保存的手工修改。重新提取会替换本页候选，已保存的草稿仍可从“打开我的草稿”找回。继续吗？')) return;
    const seq = ++extractSeq.current;
    const pid = projectId;
    const uid = user.id;
    const sentCtx = ctxTokenRef.current;
    const original = sourceText;
    try {
      const r = await call('extract', { text: original, projectId: pid, today: localToday(), ctxToken: sentCtx });
      const current = () => shouldAcceptCtxResponse(ctxTokenRef.current, r.ctxToken) &&
        seq === extractSeq.current && scopeRef.current.projectId === pid && scopeRef.current.userId === uid;
      if (!current()) return;
      const origin = (r.parseSource === 'l1_model' ? 'AI 解析' : '基础规则') + (r.fallbackReason ? ' · ' + r.fallbackReason : '');
      setRecordOrigin(r.adjustment ? '' : origin);
      setPriceConflicts([]);
      setInferredPrice(false);
      setPrepaySuggestion(null);
      setProjectSwitchHint(r.projectSwitchHint || null);
      if (r.projectSwitchHint) {
        setError('');
        setQuestion(r.question);
        return;
      }
      if (r.permissionBlocked || r.adjustment) {
        if (r.adjustment && !keepDraft) {
          setAdjustmentOrigin(origin);
          const channel = r.adjustment.channel;
          const matches = channel ? project.accounts.filter((account) => account.name === channel) : [];
          setAdjForm({ ...blankAdjustment(r.adjustment.kind), ...r.adjustment,
            accountId: matches.length === 1 ? matches[0].id : 0 });
          setSyncKey((k) => k + 1);
          setCandidate(blank(pid));
          setDraft(null);
          setQuestion(null);
          setActiveScreen('3');
          setError([r.notice,r.fallbackReason].filter(Boolean).join(' · '));
        } else {
          setError(r.permissionMessage || '当前草稿属于采购或报销。请在待办页登记资金业务。');
          setQuestion({ field: 'direction', text: r.permissionMessage || '请使用资金登记。' });
        }
        return;
      }
      if (!keepDraft) {
        setDraft(null);
        setKind(role === 'owner' && r.kind ? r.kind : defaultDraftKind(role));
      }
      setConflict(null);
      setError(r.notice || '');
      const parsed = { ...blank(pid), ...r.candidate, projectId: pid };
      // A zero token is never a substitute for an unknown price on another line.
      const explicitZero = r.question?.field === 'items' && !parsed.items && !r.priceConflicts?.length
        && (r.question.reason === 'zeroMemo' || (r.unassigned?.length === 1 && /^0(?:\.0+)?元$/u.test(r.unassigned[0])
          && /成本\s*(?:为|是)?\s*0(?:\.0+)?元/u.test(original)));
      if (explicitZero && parsed.costCent == null) parsed.costCent = 0;
      if (parsed.prepay?.amountCent && !canApprove) {
        setError('预付抵扣来源仅限财务、老板或超管核对。请交由有权限的人员登记。');
        setQuestion({ field: 'direction', text: '请由有权限的人员核对预付款。' });
        return;
      }
      if (parsed.prepay?.amountCent && canApprove) {
        const reply = await api(`/api/v2?resource=prepaySources&projectId=${pid}`).catch(() => null);
        if (!current()) return;
        const sources = reply?.sources || [];
        setPrepaySources(sources);
        const matches = sources.filter((source) => source.unappliedCent >= parsed.prepay.amountCent
          && (!parsed.supplier || parsed.supplier === (source.counterparty || source.payee)));
        if (matches.length === 1) {
          const [match] = matches;
          parsed.prepay = { ...parsed.prepay, sourceCashLineId: match.cashLineId };
          parsed.supplier ||= match.counterparty || match.payee;
          setPrepaySuggestion({ id: match.cashLineId, amountCent: parsed.prepay.amountCent });
        }
      }
      setCandidate(parsed);
      setQuestion(explicitZero ? { ...r.question, reason: 'zeroMemo' } : r.question);
      setPriceConflicts(r.priceConflicts || []);
      setInferredPrice(Boolean(r.inferredPrice));
      setInvalidMap({});
      setSyncKey((k) => k + 1);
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
    const context = ctxTokenRef.current;
    try {
      const r = await api(`/api/v2?resource=myDrafts&projectId=${projectId}`);
      if (context !== ctxTokenRef.current) return false;
      setOpenDrafts(r.drafts || []);
    } catch (e) {
      setError(errorMessage(e));
      return false;
    }
  };

  const openMine = async (id) => {
    const sentCtx = ctxTokenRef.current;
    try {
      const r = await api(`/api/v2?resource=draft&id=${id}`);
      if (ctxTokenRef.current !== sentCtx) return;
      const target = projects.find((p) => p.id === r.candidate?.projectId);
      if (!target) {
        setError('该草稿不在当前授权项目中。');
        return;
      }
      selectProject(target);
      setDraft(r);
      if (r.kind) setKind(r.kind);
      setCandidate(r.candidate);
      setSourceText(r.sourceText || '');
      setPriceConflicts([]);
      setInferredPrice(false);
      setPrepaySuggestion(null);
      setProjectSwitchHint(null);
      setQuestion(null);
      setInvalidMap({});
      setSyncKey((k) => k + 1);
      setOpenDrafts([]);
      setConflict(null);
    } catch (e) {
      if (ctxTokenRef.current === sentCtx) setError(errorMessage(e));
    }
  };

  const submit = async () => {
    if (!draft || readOnlyDraft || submitLock.current || priceConflicts.length) return;
    setShowValidation(true);
    if (lineError) return;
    if (needsAccount) {
      setError('请选择付款账户');
      accountRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      accountRef.current?.focus({ preventScroll: true });
      return;
    }
    if (candidate.businessDate > localToday()
      && !window.confirm(`所选业务日期为未来日期（${candidate.businessDate}），确认继续吗？`)) return;
    const sentCtx = ctxTokenRef.current;
    const requestKey = `submit-${draft.draftId}-${draft.revision}`;
    submitLock.current = true;
    setBusy(true);
    let sent = false;
    try {
      const check = await api(`/api/v2?resource=recentDuplicate&id=${draft.draftId}`).catch((e) => {
        if (e.status) throw e;
        return null;
      });
      if (ctxTokenRef.current !== sentCtx) return;
      if (check?.duplicate && !window.confirm('近期已有同品名同金额记录，是否确认非重复录入？')) return;
      sent = true;
      const r = await call('submit', { draftId: draft.draftId, expectedRevision: draft.revision, requestKey });
      if (ctxTokenRef.current !== sentCtx) return;
      setDraft((d) => ({ ...d, ...r }));
      await refresh();
    } catch (e) {
      if (ctxTokenRef.current !== sentCtx) return;
      if (sent && !e.status) {
        setLostReceiptReqKey(requestKey);
        await saveReceiptPending({ requestKey, userId: user.id, projectId, draftId: draft.draftId, action: 'submit' });
        setError('提审响应中断，可用原请求标识查回。');
      } else setError(errorMessage(e));
    } finally {
      submitLock.current = false;
      setBusy(false);
    }
  };

  const decide = async (p, approved) => {
    const rawNote = returnNotes[p.draftId] ?? '退回补正';
    if (!approved && rawNote.trim().length < 2) {
      setError('退回必须填写原因（至少2字）');
      return;
    }
    if (decisionLocks.current.has(p.draftId)) return;
    decisionLocks.current.add(p.draftId);
    const context = ctxTokenRef.current;
    const requestKey = `decide-${p.draftId}-${p.revision}-${approved}`;
    try {
      const r = await call('decide', {
        draftId: p.draftId,
        expectedRevision: p.revision,
        requestKey,
        approved,
        note: approved ? null : rawNote.trim(),
      });
      if (ctxTokenRef.current !== context) return;
      workSeq.current++;
      setPending((list) => list.filter((row) => row.draftId !== p.draftId));
      setDraft((current) => current?.draftId === p.draftId ? { ...current, ...r } : current);
      if (approved) {
        setReceiptView({ ...r, requestKey, projectName: project?.name });
        setReceiptLookupKey(requestKey);
        setApprovalNotice({ draftId: p.draftId, item: p.candidate.item, costCent: r.costCent });
      }
      setLostReceiptReqKey('');
      await clearReceiptPending(requestKey);
      await refresh();
    } catch (e) {
      if (ctxTokenRef.current !== context) return;
      if (!e.status) {
        setLostReceiptReqKey(requestKey);
        await saveReceiptPending({ requestKey, userId: user.id, projectId, draftId: p.draftId, action: 'decide' });
        setError('审批响应丢失，可点击“按原请求标识查回”取回回执。');
      } else if (e.code === 'VERSION') {
        setError('草稿已被修改，请点击“刷新待办”核对最新版本。');
      } else if (e.code === 'NEED_TARGET') {
        setError('旧单可核销余额不足，请重选原单或退回补正。');
      }
    } finally {
      decisionLocks.current.delete(p.draftId);
    }
  };

  const [recentReceipts, setRecentReceipts] = useState([]);
  const [receiptLoading, setReceiptLoading] = useState(false);
  useEffect(() => {
    if (screen === '4' && receiptView) document.querySelector('[data-testid="v2-receipt"]')?.scrollIntoView({ block: 'center' });
  }, [screen, receiptView]);
  useEffect(() => {
    setRecentReceipts([]);
    if (screen !== '4' || !projectId || !role || role === 'manager') return;
    let active = true;
    setReceiptLoading(true);
    // 只组合当前角色原有可读数据，不列出其他用户的请求标识。
    Promise.all([
      queryFacts(projectId, 'items', { browse: true }),
      api('/api/v2?resource=' + (canApprove ? 'pending' : 'myDrafts') + '&projectId=' + projectId),
      canApprove ? api('/api/v2?resource=adjustments&projectId=' + projectId) : null,
    ]).then(([facts, drafts, funds]) => {
      if (!active) return;
      const posted = new Map();
      for (const row of [...facts.items, ...(facts.cashRecords || [])]) {
        if (!posted.has(row.businessNo)) posted.set(row.businessNo, { businessNo: row.businessNo,
          date: row.businessDate, name: row.item || row.itemSummary || adjustmentLabels[row.kind], status: '已过账' });
      }
      const waiting = drafts.drafts.filter(d => !d.status || d.status === 'pending').map(d => ({
        draftId: d.draftId, name: d.candidate?.item || d.item, date: d.candidate?.businessDate || d.businessDate, status: '待审',
      }));
      for (const row of funds?.adjustments || []) {
        if (row.status === 'pending') waiting.push({ adjustmentId: row.adjustmentId, name: row.itemSummary || row.reason ||
          adjustmentLabels[row.kind], date: row.payDate, status: '待审' });
      }
      setRecentReceipts([...waiting, ...posted.values()].sort((a,b) => (b.date || '').localeCompare(a.date || '')).slice(0,20));
    }).catch(e => { if (active) setError(errorMessage(e)); })
      .finally(() => { if (active) setReceiptLoading(false); });
    return () => { active = false; };
  }, [screen, projectId, role, canApprove]);

  const lookupReceiptByKey = async (keyOverride = null) => {
    const context = ctxTokenRef.current;
    const k = String(keyOverride || receiptLookupKey || lostReceiptReqKey || '').trim();
    if (!k) return;
    setReceiptView(null);
    setBusy(true);
    setError('');
    try {
      if (/^BMX/i.test(k) || recentReceipts.some(row => row.businessNo === k)) {
        const detail = await api(`/api/v2?resource=ledgerDetail&projectId=${projectId}&businessNo=${encodeURIComponent(k)}`);
        if (context !== ctxTokenRef.current) return;
        setReceiptView({ ...detail, postedDetail: true, projectName: project.name });
        return;
      }
      const rec = await api(`/api/v2?resource=receipt&requestKey=${encodeURIComponent(k)}`);
      if (context !== ctxTokenRef.current) return;
      if (rec.projectId && rec.projectId !== projectId) return setError('请先切换至回执所属项目');
      setReceiptView({ ...rec, requestKey: k, projectName: projects.find((p) => p.id === rec.projectId)?.name || project?.name });
      setLostReceiptReqKey('');
      setActiveScreen('4');
      await clearReceiptPending(k);
    } catch (e) {
      if (context !== ctxTokenRef.current) return;
      setReceiptView(null);
      setError(errorMessage(e) + (['BAD_INPUT', 'NOT_FOUND'].includes(e.code)
        ? '。业务号以 BMX 开头，也可输入原请求标识，建议从下方列表点选。' : ''));
    } finally {
      setBusy(false);
    }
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

  const fundedBond = adjForm.kind === 'counterparty_out' && adjForm.lotKind === 'bond_out' && !!adjForm.agentPayer.trim();
  const settlingCounterparty = ['counterparty_return', 'agent_repay'].includes(adjForm.kind);
  useEffect(() => {
    setOpenLots(null);
    if (!settlingCounterparty || !canApprove || !projectId) return;
    let active = true;
    api(`/api/v2?resource=openCounterpartyLots&projectId=${projectId}`)
      .then((data) => { if (active) setOpenLots(data); })
      .catch(() => { if (active) setError('往来单加载失败，请刷新后重试。'); });
    return () => { active = false; };
  }, [projectId, canApprove, settlingCounterparty, user?.id, counterparty]);
  const adjustmentLots = (canApprove && openLots?.projectId === projectId ? openLots.lots : [])
    .filter((lot) => lot.outstandingCent > 0
      && lot.direction === (adjForm.kind === 'agent_repay' ? 'payable' : 'receivable'));
  const adjInvalid = adjForm.amountCent == null || (!fundedBond && !adjForm.accountId) || invalidMap.adjAmount
    || (adjForm.kind === 'prepay' && invalidMap.contractTotal)
    || (adjForm.kind === 'refund' && !adjForm.sourceCashLineId)
    || (settlingCounterparty && !adjForm.lotId)
    || (adjForm.kind === 'counterparty_out' && !adjForm.counterparty.trim());
  const registerAdj = async () => {
    if (!projectId || adjInvalid) return;
    try {
      await call('registerPayment', {
        kind: adjForm.kind,
        projectId,
        amountCent: adjForm.amountCent,
        ...(!fundedBond ? { accountId: Number(adjForm.accountId) } : {}),
        payDate: adjForm.payDate,
        counterparty: settlingCounterparty ? null : adjForm.counterparty.trim() || null,
        reason: adjForm.reason.trim() || undefined,
        ...(adjForm.kind === 'income' && adjForm.payee ? { payee: adjForm.payee } : {}),
        ...(adjForm.kind === 'prepay' ? { contractTotalCent: adjForm.contractTotalCent, itemSummary: adjForm.itemSummary.trim() || null } : {}),
        ...(adjForm.kind === 'refund' ? { sourceCashLineId: Number(adjForm.sourceCashLineId) } : {}),
        ...(adjForm.kind === 'standalone' && adjForm.targetEventId ? { targetEventId: Number(adjForm.targetEventId) } : {}),
        ...(adjForm.kind === 'counterparty_out' ? { lotKind: adjForm.lotKind, dueDate: adjForm.dueDate || null,
          repayTo: adjForm.repayTo.trim() || null, agentPayer: fundedBond ? adjForm.agentPayer.trim() : null } : {}),
        ...(settlingCounterparty ? { lotId: adjForm.lotId } : {}),
        requestKey: crypto.randomUUID(),
      });
      setAdjustmentOrigin('');
      setAdjForm((f) => ({ ...blankAdjustment(f.kind), accountId: f.accountId, payDate: f.payDate }));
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

  const queryCall = async (action, input, seq) => {
    setQueryBusy(true);
    setError('');
    try {
      return await api('/api/v2', { method: 'POST', body: { action, input } });
    } catch (e) {
      if (seq === querySeq.current) setError(errorMessage(e));
      throw e;
    } finally {
      if (seq === querySeq.current) setQueryBusy(false);
    }
  };

  const ask = async () => {
    if (!queryInput.trim() || !projectId) return setError('请填写查账问题并选择项目。');
    conversationRef.current ??= crypto.randomUUID();
    const text = queryInput;
    const pid = projectId;
    const uid = user.id;
    const seq = ++querySeq.current;
    const sentCtx = ctxTokenRef.current;
    try {
      const result = await queryCall('queryText', { projectId, conversationId: conversationRef.current, text }, seq);
      if (
        ctxTokenRef.current !== sentCtx ||
        seq !== querySeq.current ||
        scopeRef.current.projectId !== pid ||
        scopeRef.current.userId !== uid
      ) {
        return;
      }
      setQueryAnswers((a) => [{ id: crypto.randomUUID(), text, result }, ...a]);

    } catch {}
  };

  const confirmQuery = async (id, intent) => {
    const context = ctxTokenRef.current;
    const seq = ++querySeq.current;
    try {
      const result = await queryCall('queryConfirm', { projectId, conversationId: conversationRef.current, intent }, seq);
      if (context !== ctxTokenRef.current || seq !== querySeq.current) return;
      setQueryAnswers((answers) => answers.map((entry) => entry.id === id ? { ...entry, result: { ...result, parseSource: entry.result.parseSource, fallbackReason: entry.result.fallbackReason } } : entry));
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
      setError(errorMessage(e));
    }
  };

  useEffect(() => {
    if (screen === '2' && projectId && ['owner', 'site', 'employee'].includes(role)) listMine();
  }, [screen, projectId, role]);
  const draftButton = d => <button className="draft-chip" key={d.draftId} type="button" onClick={() => openMine(d.draftId)}>
    #{d.draftId} {d.item} · {draftStatusLabels[d.status] || '未知状态'}
  </button>;
  const activeDrafts = openDrafts.filter(draftIsEditable).slice(0, 3);
  const historyDrafts = openDrafts.filter(d => !activeDrafts.includes(d));
  const describe = row => [row.businessNo, row.item, row.spec, row.supplier, row.recipient, row.itemSummary,
    row.counterparty, row.reason, row.payee].filter(Boolean).join(' ');
  if (!loaded) return <p>正在加载账号…</p>;
  if (!user) return <p>请先登录，再打开 v2。</p>;
  const control = { width: '100%', minWidth: 0, minHeight: 40, fontSize: 16, padding: '8px 10px', marginBottom: 4, boxSizing: 'border-box' };
  const paidByNo = new Map(documents.filter(d => d.paidCent > 0).map(d => [d.businessNo, d.paidCent]));
  const lineByNo = new Map(facts.map(row => [row.businessNo, row]));
  const payments = [...paidByNo].flatMap(([businessNo, paid]) => {
    const row = lineByNo.get(businessNo);
    return row ? [{ businessNo, businessDate: row.businessDate, supplier: row.supplier, recipient: row.recipient, item: row.item, kind: 'purchase', amountCent: -paid }] : [];
  });
  const visibleRows = role === 'manager' ? [...facts]
    : metric === 'cost' ? facts.filter(row => row.costCent != null)
    : metric === 'ownPaid' ? payments
    : metric === 'cash' ? [...payments, ...cashRecords.filter(row => row.amountCent < 0)]
    : metric === 'cashNet' ? [...payments, ...cashRecords] : [...facts, ...cashRecords];
  if (!filters.sortByAmount) visibleRows.sort((a, b) => (b.businessDate || '').localeCompare(a.businessDate || ''));
  else visibleRows.sort((a, b) => (b.costCent ?? b.amountCent ?? -1) - (a.costCent ?? a.amountCent ?? -1));
  const answers = queryAnswers.map(({ id, text, result }) => (
    <QueryTemplateCard key={id} text={text} result={result} role={role} busy={queryBusy}
      onConfirm={(intent) => confirmQuery(id, intent)} />
  ));
  const show = (s) => screen === s;

  const formatExpectedRemaining = (c) => {
    let rem = c.agentPayer ? 0 : c.costCent;
    if (c.paidCent != null) rem -= c.paidCent;
    if (c.prepay?.amountCent != null) rem -= c.prepay.amountCent;
    return yuan(Math.max(0, rem));
  };

  return (
    <main className="shark-shell" data-testid="v2-page">
      <TopBar title="工程记账" />
      {show('2') && draft?.status === 'approved' && <p role="status" className="shark-notice">
        本单已过账，仅供查看（如需更正请发起冲销）
      </p>}

      <header className="shark-hero">
        <div className="shark-hero-row">
          <span>当前项目 <b data-testid="v2-active-project-name">{project?.name || (projectsLoaded ? '无授权项目' : '正在加载…')}</b></span>
          <span className="shark-role-pill">{isAdmin ? '超管' : roleLabels[role] || '未授权'}</span>
        </div>
        {projectsLoaded && projects.length > 0 && (showSummary || projects.length > 1) && (
            <select
              aria-label="当前项目"
              data-testid="v2-project"
              className="shark-hero-select"
              value={projectId}
              onChange={(e) => {
                const id = Number(e.target.value);
                const next = projects.find((p) => p.id === id);
                selectProject(next);
                const url = new URL(window.location.href);
                if (next) {
                  url.searchParams.set('project', String(next.id));
                  window.history.replaceState(window.history.state, '', url);
                }
              }}
            >
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
        )}
        {showSummary && projectId > 0 && (
          <div className="shark-summary-strip">
            {role === 'manager' ? (
              <>
                <div className="shark-summary-cell"><span className="k">已过账单据</span><b className="v">{factsLoaded ? new Set(facts.map((f) => f.businessNo)).size + ' 笔' : '…'}</b></div>
                <div className="shark-summary-cell"><span className="k">物料明细</span><b className="v">{factsLoaded ? facts.length + ' 行' : '…'}</b></div>
              </>
            ) : canApprove ? (
              <>
                <div className="shark-summary-cell"><span className="k">项目累计成本</span><b className="v">{summary ? <Amount cents={summary.cost} /> : '…'}</b></div>
                <div className="shark-summary-cell"><span className="k">今日现金流出</span><b className="v">{summary ? <Amount cents={summary.cash} /> : '…'}</b></div>
                <div className="shark-summary-cell"><span className="k">待审草稿</span><b className="v">{pendingLoaded ? pending.length + ' 笔' : '…'}</b></div>
              </>
            ) : (
              <div className="shark-summary-cell"><span className="k">可见明细成本</span><b className="v">{factsLoaded ? <Amount cents={facts.every((f) => f.costCent != null) ? facts.reduce((sum, f) => sum + f.costCent, 0) : null} /> : '…'}</b></div>
            )}
          </div>
        )}
      </header>

      <BottomNav screen={screen} onSelect={next => {
        if (next === activeScreen || (!projectsLoaded && new URLSearchParams(window.location.search).has('draftId'))) return;
        setActiveScreen(next);
        const url = new URL(window.location.href);
        url.searchParams.delete('draftId');
        url.searchParams.set('screen', next);
        url.hash = '';
        window.history.replaceState(window.history.state, '', url);
        setError('');
      }} />
      {screen === 'me' && <>
        <Me />
        {isAdmin && <button type="button" onClick={() => setActiveScreen('admin')}>⑥ 管理</button>}
        {canApprove && projectId > 0 && <section className="shark-card"><h2>管理 / 工具</h2>
          <ExcelImportPanel key={projectId} projectId={projectId} categories={project.categories} onCommitted={refresh} />
        </section>}
      </>}
      {screen === '3' && <section className="shark-card">
        <button type="button" onClick={() => setActiveScreen('4')}>④ 回执</button>
        {!canApprove && <p>当前角色无需审批，已提交记录可在回执中查看。</p>}
      </section>}

      {isAdmin && projectsLoaded && !projects.length && (
        <section data-testid="v2-empty-admin-guide" className="shark-card shark-notice">
          <p>当前尚无项目，请先创建首个项目与资金账户。</p>
          {screen !== 'admin' && <button type="button" onClick={() => setActiveScreen('admin')}>前往 ⑥ 管理</button>}
        </section>
      )}

      {isAdmin && screen === 'admin' && (
        <AdminPanel userId={user.id} projects={projects} projectId={projectId} refreshProjects={refreshProjects} />
      )}

      <div>
          {!projectsLoaded ? (
            <p data-testid="v2-s1-loading" role="status">正在加载授权项目，记账与查账已禁用…<span aria-hidden="true" className="shark-skeleton" /></p>
          ) : projects.length === 0 ? (
            <p data-testid="v2-no-projects" role="status" className="shark-empty">{isAdmin ? '请在管理页创建项目。' : '当前账号尚未分配项目权限，请联系管理员在管理页为您授权。'}</p>
          ) : null}
          {showFacts && <Refresh key={projectId} run={refresh} disabled={!projectsLoaded || !projectId || busy}>同步</Refresh>}
      </div>

      {error && (
        <div role="alert" data-testid="v2-error" className="shark-banner-error">
          {error} {show('4') && <button type="button" onClick={() => { setReceiptLookupKey(''); setReceiptView(null); setError(''); }}>重新选择 / 清空输入</button>} {show('2') && reviewRequired && <button type="button" onClick={extract}>按多事项重新提取</button>} {show('2') && draft && <Refresh run={reload}>重新载入草稿</Refresh>}
        </div>
      )}

      {/* 屏②：原话、转写与多行草稿 */}
      {show('2') && (!['owner', 'site', 'employee'].includes(role) ? (
        <section id="screen-2" data-testid="screen-2" className="shark-card">
          <h2>原话与草稿</h2>
          <p data-testid="v2-draft-denied" role="status" className="shark-notice">
            当前角色（{role || '未授权'}）无建单/改单权限；仅现场、员工、老板或超管可录入草稿。
          </p>
          <div className="row">


          </div>
        </section>
      ) : (
        <section id="screen-2" data-testid="screen-2" className="shark-card">
          <div className="shark-card-head">
            <h2 style={{ margin: 0, fontSize: 16 }}>手填草稿 · {project?.name || '未选项目'}</h2>
            <Refresh run={listMine} disabled={!projectsLoaded || !projectId}>打开我的草稿</Refresh>
          </div>
          <section data-testid="v2-draft">
            {activeDrafts.map(draftButton)}
            {!!historyDrafts.length && <details><summary>已过账历史草稿与其他草稿（{historyDrafts.length}）</summary>
              <Paged label="搜索历史草稿" rows={historyDrafts} size={10} describe={d => d.draftId + ' ' + d.item}>
                {rows => rows.map(draftButton)}
              </Paged>
            </details>}
            <div className="shark-kind">
              <select aria-label="业务类型" disabled={readOnlyDraft} value={kind} onChange={(e) => setKind(e.target.value)}>
                {role !== 'employee' && <option value="purchase">采购</option>}
                {role !== 'site' && <option value="reimbursement">{role === 'employee' ? '本人报销' : '报销'}</option>}
              </select>
            </div>
            <textarea
              aria-label="原话证据"
              placeholder="可填原话或转写文本，保留供本人核对"
              maxLength={2000}
              value={sourceText}
              readOnly={!!draft && !['editing', 'returned'].includes(draft.status)}
              onChange={(e) => {
                extractSeq.current++;
                setRecordOrigin('');
                setSourceText(e.target.value);
                setShowValidation(true);
                setCandidate((c) => ({ ...c, mergeSourceLines: undefined }));
              }}
              style={{ ...control, minHeight: 56 }}
            />
            {draft && draft.status === 'returned' && draft.returnReason && (
              <p role="alert" data-testid="v2-return-reason" className="shark-banner-return">
                退回原因：{draft.returnReason}
              </p>
            )}
            <div className="row shark-actions">
              <button type="button" data-reason={readOnlyDraft ? "本单只读" : "请先填写原话并选择项目"} disabled={readOnlyDraft || !projectsLoaded || !projectId || busy || !sourceText.trim()} onClick={extract}>
                从文字提取候选
              </button>
              {draft && !readOnlyDraft && (
                <button type="button" data-reason="请先输入原话" disabled={busy || !sourceText.trim()} onClick={() => extract({ keepDraft: true })}>
                  重新提取当前草稿
                </button>
              )}
              <button type="button" onClick={record} data-reason={asrAvailable ? "当前无法录音，请核对项目及草稿状态" : "未启用语音转写，请用文字输入"} disabled={readOnlyDraft || !asrAvailable || !projectsLoaded || !projectId || mic === 'requesting' || mic === 'transcribing'}>
                {mic === 'recording' ? '停止录音并转写' : mic === 'transcribing' ? '正在本机转写…' : '录音一段（本机转写）'}
              </button>
              {draft && (
                <button
                  type="button"
                  onClick={() => {
                    extractSeq.current++;
                    setDraft(null);
                    setKind(defaultDraftKind(role));
                    setError('');
                    setReviewRequired(false);
                    setConflict(null);
                    setCandidate(blank(projectId));
                    setSourceText('');
                    setPriceConflicts([]);
                    setInferredPrice(false);
                    setPrepaySuggestion(null);
                    setProjectSwitchHint(null);
                    setQuestion(null);
                    setShowValidation(false);
                    setInvalidMap({});
                    setSyncKey((k) => k + 1);
                  }}
                >
                  新建另一笔
                </button>
              )}
            </div>
            {!asrAvailable && <p role="status" style={{ fontSize: 12, margin: '2px 0 4px', color: '#475569' }}>本机转写未配置，可直接打字或手填。</p>}
            {sourceText.trim() && !candidate.mergeSourceLines && (!draft || ['editing', 'returned'].includes(draft.status)) && (
              <button type="button" className="ghost" disabled={busy} onClick={mergeLines}>按单笔/单批合并录入</button>
            )}
            {recordOrigin && <p data-testid="record-origin" role="status">{recordOrigin}</p>}
            {candidate.mergeSourceLines && <p role="status">已选单笔录入，请核对品名、数量和总成本。</p>}
            {projectSwitchHint && <button type="button" onClick={() => {
              const target = projects.find((entry) => entry.id === projectSwitchHint.id);
              if (!target) return;
              const original = sourceText;
              selectProject(target);
              setSourceText(original);
            }}>切换到{projectSwitchHint.name}</button>}
            {question && <p role="status" data-testid="v2-question" className="shark-banner-clarify">请核对：{question.text}</p>}
            {priceConflicts[0] && <div className="row">
              <button type="button" onClick={() => resolvePriceConflict(priceConflicts[0], true)}>
                按单价重算金额 {yuan(priceConflicts[0].computedCent)} 元
              </button>
              <button type="button" onClick={() => resolvePriceConflict(priceConflicts[0], false)}>
                采用原话总价 {yuan(priceConflicts[0].statedCent)} 元
              </button>
            </div>}
            {inferredPrice && candidate.buyUnitMilli != null && <small>反算单价 {money4(candidate.buyUnitMilli)} 元</small>}
            <fieldset disabled={readOnlyDraft} style={{ minWidth: 0, padding: 0, margin: 0, border: 0 }}>
            {candidate.items ? (
              <section data-testid="v2-items">
                <h3 style={{ margin: '4px 0', fontSize: 14 }}>采购明细（{candidate.items.length} 项）</h3>
                {candidate.items.map((line, i) => (
                  <div key={i} data-testid="v2-item-line" className="shark-line-row shark-editor-line">
                    <span className="shark-cat-icon" aria-hidden="true">{line.item?.[0] || i + 1}</span>
                    <div className="shark-line-fields shark-line-body">
                      <input aria-label={`第 ${i + 1} 项品名`} aria-invalid={showValidation && !readOnlyDraft && !!fieldErrors[`第 ${i + 1} 项品名`]} placeholder="品名" value={line.item} onChange={(e) => changeLine(i, 'item', e.target.value)} />
                      <input aria-label={`第 ${i + 1} 项规格`} placeholder="规格" value={line.spec || ''} onChange={(e) => changeLine(i, 'spec', e.target.value || null)} />
                      <input aria-label={`第 ${i + 1} 项数量`} aria-invalid={showValidation && !readOnlyDraft && !!fieldErrors[`第 ${i + 1} 项数量`]} placeholder="数量" value={line.quantity} onChange={(e) => changeLine(i, 'quantity', e.target.value)} />
                      <input aria-label={`第 ${i + 1} 项单位`} aria-invalid={showValidation && !readOnlyDraft && !!fieldErrors[`第 ${i + 1} 项单位`]} placeholder="单位" value={line.unit} onChange={(e) => changeLine(i, 'unit', e.target.value)} />
                      <MoneyInput
                        ariaLabel={`第 ${i + 1} 项成本`} invalid={showValidation && !readOnlyDraft && !!fieldErrors[`第 ${i + 1} 项成本`]}
                        placeholder="成本"
                        valueCent={line.costCent}
                        nullable={true}
                        syncKey={syncKey}
                        onCommitCent={(v) => changeLine(i, 'costCent', v)}
                        onValidityChange={(inv) => setFieldInvalid(`line:${i}:cost`, inv)}
                      />
                      <MoneyInput
                        ariaLabel={`第 ${i + 1} 项进货单价`} invalid={showValidation && !readOnlyDraft && !!fieldErrors[`第 ${i + 1} 项进货单价`]}
                        placeholder="单价"
                        valueCent={line.buyUnitMilli ?? (line.buyUnitCent == null ? null : line.buyUnitCent * 100)}
                        unitPrice
                        syncKey={syncKey}
                        onCommitCent={(v) => changeLine(i, 'buyUnitMilli', v)}
                        onValidityChange={(inv) => setFieldInvalid(`line:${i}:unit`, inv)}
                      />
                      <MoneyInput
                        ariaLabel={`第 ${i + 1} 项结算参考`} invalid={showValidation && !readOnlyDraft && !!fieldErrors[`第 ${i + 1} 项结算参考总额`]}
                        placeholder="结算参考"
                        valueCent={line.settlementReferenceCent}
                        nullable={true}
                        syncKey={syncKey}
                        onCommitCent={(v) => changeLine(i, 'settlementReferenceCent', v)}
                        onValidityChange={(inv) => setFieldInvalid(`line:${i}:settle`, inv)}
                      />
                      <input aria-label={`第 ${i + 1} 项签收人`} placeholder="签收人" value={line.recipient || ''} onChange={(e) => changeLine(i, 'recipient', e.target.value || null)} />
                      {showValidation && !readOnlyDraft && Object.entries(fieldErrors)
                        .filter(([key]) => key.startsWith(`第 ${i + 1} 项`))
                        .map(([key, reason]) => <p key={key} className="error" role="alert">{reason}</p>)}
                      {candidate.items.length > 1 && <button className="danger shark-line-remove" type="button" onClick={() => collapseLines(i)}>删除第 {i + 1} 项</button>}
                    </div>
                  </div>
                ))}
              </section>
            ) : (
              <>
                <div className="shark-grid">
                  <input aria-label="品名" aria-invalid={showValidation && !readOnlyDraft && !!fieldErrors['品名']} placeholder="品名" style={control} value={candidate.item ?? ''} onChange={(e) => set('item', e.target.value)} />
                  <input aria-label="规格" placeholder="规格（可留空）" style={control} value={candidate.spec || ''} onChange={(e) => set('spec', e.target.value || null)} />
                </div>
                <div className="shark-grid shark-grid-3">
                  <input aria-label="数量" aria-invalid={showValidation && !readOnlyDraft && !!fieldErrors['数量']} placeholder="数量" style={control} value={candidate.quantity ?? ''} onChange={(e) => set('quantity', e.target.value)} />
                  <input aria-label="单位" aria-invalid={showValidation && !readOnlyDraft && !!fieldErrors['单位']} placeholder="单位" style={control} value={candidate.unit ?? ''} onChange={(e) => set('unit', e.target.value)} />
                  <input aria-label="签收人" placeholder="签收人" style={control} value={candidate.recipient || ''} onChange={(e) => set('recipient', e.target.value || null)} />
                </div>
                <div className="shark-grid">
                  <label style={{ fontSize: 12 }}>
                    成本（元）
                    <MoneyInput
                      ariaLabel="成本" invalid={showValidation && !readOnlyDraft && !!fieldErrors['成本']}
                      style={control}
                      valueCent={candidate.costCent}
                      nullable={true}
                      syncKey={syncKey}
                      onCommitCent={(v) => set('costCent', v)}
                      onValidityChange={(inv) => setFieldInvalid('cost', inv)}
                    />
                  </label>
                  <label style={{ fontSize: 12 }}>
                    进货单价（可留空）
                    <MoneyInput
                      ariaLabel="进货单价" invalid={showValidation && !readOnlyDraft && !!fieldErrors['进货单价']}
                      style={control}
                      valueCent={candidate.buyUnitMilli ?? (candidate.buyUnitCent == null ? null : candidate.buyUnitCent * 100)}
                      unitPrice
                      syncKey={syncKey}
                      onCommitCent={(v) => set('buyUnitMilli', v)}
                      onValidityChange={(inv) => setFieldInvalid('unit', inv)}
                    />
                  </label>
                </div>
                <div className="shark-grid">
                  <label style={{ fontSize: 12 }}>
                    结算参考总额（元，未知留空）
                    <MoneyInput
                      ariaLabel="结算参考" invalid={showValidation && !readOnlyDraft && !!fieldErrors['结算参考总额']}
                      style={control}
                      valueCent={candidate.settlementReferenceCent}
                      nullable={true}
                      syncKey={syncKey}
                      onCommitCent={(v) => set('settlementReferenceCent', v)}
                      onValidityChange={(inv) => setFieldInvalid('settle', inv)}
                    />
                  </label>
                  <label style={{ fontSize: 12 }}>
                    本次实付（未知留空）
                    <MoneyInput
                      ariaLabel="本次实付" invalid={showValidation && !readOnlyDraft && !!fieldErrors['本次实付']}
                      style={control}
                      valueCent={candidate.paidCent}
                      nullable={true}
                      syncKey={syncKey}
                      onCommitCent={(v) => set('paidCent', v)}
                      onValidityChange={(inv) => setFieldInvalid('paid', inv)}
                    />
                  </label>
                </div>
              </>
            )}

            <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 4 }}>
              <button type="button" onClick={addLine}>增加明细</button>
              {candidate.items && (
                <>
                  <label style={{ fontSize: 12, flex: 1 }}>
                    整单结算参考总额（元，可选）
                    <MoneyInput
                      ariaLabel="整单结算参考" invalid={showValidation && !readOnlyDraft && !!fieldErrors['整单结算参考总额']}
                      style={{ ...control, marginBottom: 0 }}
                      valueCent={candidate.settlementReferenceCent}
                      nullable={true}
                      syncKey={syncKey}
                      onCommitCent={(v) => set('settlementReferenceCent', v)}
                      onValidityChange={(inv) => setFieldInvalid('settle', inv)}
                    />
                  </label>
                  <label style={{ fontSize: 12, flex: 1 }}>
                    本次实付
                    <MoneyInput
                      ariaLabel="本次实付" invalid={showValidation && !readOnlyDraft && !!fieldErrors['本次实付']}
                      style={{ ...control, marginBottom: 0 }}
                      valueCent={candidate.paidCent}
                      nullable={true}
                      syncKey={syncKey}
                      onCommitCent={(v) => set('paidCent', v)}
                      onValidityChange={(inv) => setFieldInvalid('paid', inv)}
                    />
                  </label>
                </>
              )}
            </div>
            <button type="button" className="ghost" disabled={candidate.costCent == null} data-reason="请先填写成本"
              aria-pressed={copiedCost === candidate} onClick={() => {
                const same = line => ({ ...line, settlementReferenceCent: line.costCent,
                  settleUnitMilli: line.buyUnitMilli ?? (line.buyUnitCent == null ? null : line.buyUnitCent * 100) });
                const next = same(candidate);
                if (candidate.items) next.items = candidate.items.map(same);
                setCandidate(next);
                setCopiedCost(next);
                setSyncKey(key => key + 1);
              }}>结算同成本</button>
            {copiedCost === candidate && <p className="shark-notice" role="status">已按成本价填充结算价</p>}
            {((candidate.paidCent != null && candidate.paidCent > 0) || candidate.oldDebt) && (
              <label className="field">
                <span>付款账户 {candidate.paidCent > 0 && <b className="v2-required">必填</b>}</span>
                <select ref={accountRef} aria-required={candidate.paidCent > 0} aria-label="付款账户" style={control} value={candidate.accountId || ''} onChange={(e) => set('accountId', Number(e.target.value) || null)}>
                <option value="">选择付款账户</option>
                {project?.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </label>
            )}

            <div className="shark-grid">
              <input aria-label="业务日期" type="date" style={control} value={candidate.businessDate} onChange={(e) => set('businessDate', e.target.value)} />
              <input aria-label="供应商" placeholder="供应商（未知留空）" style={control} value={candidate.supplier || ''} onChange={(e) => set('supplier', e.target.value || null)} />
            </div>
            <label className="v2-check">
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
                  onCommitCent={(v) => { clearUnassigned(); setCandidate((c) => c.oldDebt ? { ...c, oldDebt: { ...c.oldDebt, amountCent: v } } : c); }}
                  onValidityChange={(inv) => setFieldInvalid('oldDebt', inv)}
                />
                <button type="button" onClick={findOld}>查找可核销原单</button>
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

            <label className="v2-check">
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
                  onCommitCent={(v) => {
                    clearUnassigned();
                    if (prepaySuggestion && v !== prepaySuggestion.amountCent) setPrepaySuggestion(null);
                    setCandidate((c) => c.prepay ? { ...c, prepay: { ...c.prepay, amountCent: v,
                      sourceCashLineId: prepaySuggestion && v !== prepaySuggestion.amountCent ? null : c.prepay.sourceCashLineId } } : c);
                  }}
                  onValidityChange={(inv) => setFieldInvalid('prepay', inv)}
                />
                {!canApprove ? <p role="status">请由财务、老板或超管选择预付款单。</p> : (
                <select
                  aria-label="选择预付款单"
                  style={control}
                  value={candidate.prepay.sourceCashLineId || ''}
                  onChange={(e) => {
                    setPrepaySuggestion(null);
                    const srcId = Number(e.target.value) || null;
                    const src = prepaySources.find((s) => s.cashLineId === srcId);
                    setCandidate((c) => {
                      const nextSupplier = !c.supplier && src && (src.counterparty || src.payee)
                        ? (src.counterparty || src.payee)
                        : c.supplier;
                      return {
                        ...c,
                        supplier: nextSupplier,
                        prepay: c.prepay ? { ...c.prepay, sourceCashLineId: srcId } : null,
                      };
                    });
                  }}
                >
                  <option value="">请选择可用预付款单…</option>
                  {prepaySources.map((s) => (
                    <option key={s.cashLineId} value={s.cashLineId}>
                      {`${s.businessNo} · ${s.counterparty || s.payee || '未填往来方'} · 余 ${yuan(s.unappliedCent)} 元`}
                    </option>
                  ))}
                  {candidate.prepay.sourceCashLineId && !prepaySources.some((s) => s.cashLineId === candidate.prepay.sourceCashLineId) && (
                    <option value={candidate.prepay.sourceCashLineId}>
                      {`预付款记录 #${candidate.prepay.sourceCashLineId}`}
                    </option>
                  )}
                </select>
                )}
                {canApprove && !question && !candidate.prepay.sourceCashLineId && <p role="status">抵扣哪笔已付预付款？请选择预付款单。</p>}
                {!question && prepaySuggestion?.id === candidate.prepay.sourceCashLineId && (
                  <p role="status" className="shark-banner-clarify">已预选唯一可用预付款单，请核对后提交。</p>
                )}
              </div>
            )}

            {draft && (
              <p data-testid="v2-draft-status">
                草稿 #{draft.draftId} · 第 {draft.revision} 版 · {draftStatusLabels[draft.status] || '未知状态'}
                {dirty ? ' · 有未保存修改' : ''}
              </p>
            )}

            {conflict && (
              <div data-testid="v2-conflict" className="shark-banner-conflict">
                <p style={{ margin: '0 0 6px', fontWeight: 700 }}>
                  版本冲突（第 {conflict.remote.revision} 版已先提交），请选择保留方案：
                </p>
                <div className="shark-grid">
                  <p>本地输入：{conflict.local.item} / {conflict.local.recipient || '未知'} / <Amount cents={conflict.local.costCent} /></p>
                  <p>服务端：{conflict.remote.candidate.item} / {conflict.remote.candidate.recipient || '未知'} / <Amount cents={conflict.remote.candidate.costCent} /></p>
                </div>
                <button type="button" onClick={chooseLocal}>保留本页输入并用新版本保存</button>{' '}
                <button type="button" onClick={chooseRemote}>采用服务端版本</button>
              </div>
            )}

            {outboxItems.length > 0 && (
              <div data-testid="v2-outbox" className="shark-notice">
                <b>离线待发队列（{outboxItems.length} 笔，Dexie 本地已保存）</b>
                {outboxItems.map((o) => (
                  <p key={o.requestKey} style={{ margin: '2px 0', fontSize: 13 }}>
                    {o.action} · {o.status} · {o.requestKey.slice(0, 18)}
                  </p>
                ))}
                <button type="button" onClick={replayOutbox} disabled={busy}>立即重发离线队列</button>
              </div>
            )}

            {abandonedItems.length > 0 && (
              <div data-testid="v2-abandoned" style={{ border: '1px solid #94a3b8', background: '#f8fafc', padding: 8, marginBottom: 8 }}>
                <b>已放弃本地版本（{abandonedItems.length} 条可找回）</b>
                {abandonedItems.map((ab) => (
                  <div key={ab.id} style={{ marginTop: 4 }}>
                    <button type="button" onClick={() => restoreAbandoned(ab)}>
                      找回此版本（{ab.candidate?.item} / {ab.candidate?.recipient || '未知'}）
                    </button>
                  </div>
                ))}
              </div>
            )}

            </fieldset>
            {showValidation && !readOnlyDraft && lineError && !priceConflicts.length && (
              <ul className="shark-banner-error v2-validation" role="alert">{Object.entries(fieldErrors).slice(0, 1).map(([field, reason]) => (
                <li key={field}>{field}：{reason}</li>
              ))}</ul>
            )}
            {!draft && hasFragments && fragmentAction?.question === question && (
              <div role="alert" className="shark-banner-error" data-testid="fragment-warning">
                <p>{question.text} 请核对数量和金额，只有确定是备注时才可忽略。</p>
                <button type="button" data-reason="请先补齐明细和成本" disabled={busy || lineError || candidate.costCent == null}
                  onClick={() => create(fragmentAction.submitTogether, true)}>
                  {fragmentAction.submitTogether ? '忽略未归属备注继续提交' : '忽略未归属备注继续保存'}
                </button>
              </div>
            )}
            <div className="shark-total-bar v2-submit-bar">
              <div>
                <small>明细成本合计</small>
                <div className="amount-lg">{candidate.costCent == null ? '待补齐' : <Amount cents={candidate.costCent} />}</div>
                {candidate.costCent != null && candidate.paidCent != null && (
                  <small>新单预计应付 {formatExpectedRemaining(candidate)} 元</small>
                )}
              </div>
              <div className="row">
                {question?.field === 'items' && ((candidate.items?.length || 1) + (candidate.omittedItems?.length || 0)) >= 2 && (
                  <button
                    type="button"
                    onClick={() => { if (!lineError) setQuestion(null); }}
                    data-reason="请核对明细，本单须可编辑" disabled={readOnlyDraft || lineError}
                  >
                    确认全部明细
                  </button>
                )}
                {!draft ? (
                  <>
                    <button type="button" className="primary-submit" data-reason="请核对项目或等待保存完成" disabled={busy || !projectId || candidate.projectId !== projectId}
                      onClick={() => create(true)}>确认并提交审批</button>
                    <button type="button" className="ghost" disabled={busy || !projectId || candidate.projectId !== projectId}
                      onClick={() => create()}>仅保存草稿</button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={busy || !!lineError || candidate.costCent == null || readOnlyDraft}
                      onClick={save}
                    >
                      保存本页修改
                    </button>
                    <button
                      type="button"
                      disabled={busy || !!lineError || candidate.costCent == null || (dirty && !needsAccount) || readOnlyDraft}
                      onClick={submit}
                    >
                      提交财务审批
                    </button>
                    <Refresh run={reload} disabled={busy}>重新加载当前草稿</Refresh>
                  </>
                )}
              </div>
            </div>

            <details>
              <summary>供应商代付</summary>
              <label className="field"><span>代付方（代付整单时填写）</span>
                <input aria-label="代付方" maxLength={100} disabled={readOnlyDraft} value={candidate.agentPayer ?? ''}
                  onChange={(e) => set('agentPayer', e.target.value || null)} />
              </label>
            </details>
            <details>
              <summary>记账大类、结算单价、作业部位与零成本确认</summary>
              <fieldset disabled={readOnlyDraft} className="shark-grid">
                {(candidate.items ?? [candidate]).map((line, index) => (
                  <LineDetails key={index} line={line} categories={project?.categories ?? []}
                    prefix={candidate.items ? `第 ${index + 1} 项` : ''} syncKey={syncKey}
                    update={candidate.items ? (key, value) => changeLine(index, key, value) : set}
                    onInvalid={(inv) => setFieldInvalid(candidate.items ? `line:${index}:settleUnit` : 'settleUnit', inv)} />
                ))}
              </fieldset>
            </details>

          </section>
        </section>
      ))}

      {/* 屏③：待办与逐项审批（含调整单） */}
      {show('3') && ['finance', 'owner'].includes(role) && (
        <section data-testid="screen-3" className="shark-card">
          <section data-testid="v2-pending">
            <h2>待审草稿 · {project?.name}</h2>
            {approvalNotice && (
              <p className="shark-notice" role="status">草稿 #{approvalNotice.draftId} · {approvalNotice.item} · <Amount cents={approvalNotice.costCent} /> · 审批过账成功
                {' '}<button type="button" onClick={() => setActiveScreen('4')}>查看回执</button>
              </p>
            )}
            <Refresh run={() => loadWork(projectId, role)} disabled={busy || !projectId}>刷新待办</Refresh>
            {lostReceiptReqKey && (
              <div data-testid="v2-lost-receipt" className="shark-notice">
                <p style={{ margin: '0 0 4px' }}>操作响应可能已丢失（回执编号：{lostReceiptReqKey}）</p>
                <button type="button" onClick={() => lookupReceiptByKey(lostReceiptReqKey)}>按原请求标识查回</button>
              </div>
            )}
            {!pendingLoaded && !pending.length && !error && <p role="status">正在加载待办…<span className="shark-skeleton" aria-hidden="true" /></p>}
            {pendingLoaded && pending.length === 0 && (
              <p data-testid="v2-pending-empty" role="status" className="shark-empty">当前无待审草稿。</p>
            )}
            <Paged label="搜索待办草稿" rows={pending} describe={row => [row.candidate, ...(row.candidate.items || [])].map(describe).join(" ")}>{rows => rows.map((p) => (
              <article key={p.draftId} className="shark-card">
                <b>#{p.draftId} {p.candidate.item}</b><p className="muted">{p.kind === 'reimbursement' ? '报销' : '采购'} · {p.candidate.businessDate} · 待审批</p>
                <p>
                  项目 {project.name} · 成本 {yuan(p.candidate.costCent)} 元 · 本单实付 {p.candidate.paidCent == null ? '未知' : `${yuan(p.candidate.paidCent)} 元`} · 另还旧欠 {p.candidate.oldDebt?.amountCent == null ? '0.00' : yuan(p.candidate.oldDebt.amountCent)} 元 · 预计本单剩余应付 {formatExpectedRemaining(p.candidate)} 元
                </p>
                {p.candidate.agentPayer && <p>整单代付方：{p.candidate.agentPayer}</p>}
                <p>旧欠原单业务号：{p.oldDebtBusinessNo || (p.candidate.oldDebt ? '待核原单' : '无')}</p>
                {(p.candidate.items || [p.candidate]).map((line, i) => (
                  <p key={i}>第 {i + 1} 项：{line.item}{line.spec ? `（${line.spec}）` : ''} · {yuan(line.costCent)} 元
                    {line.categoryName && ` · ${line.categoryName}`}{line.isZeroMemo && ' · 已确认零成本结算/备忘'}
                  </p>
                ))}
                <input
                  aria-label="退回原因"
                  placeholder="退回原因（退回时必填，至少2字）"
                  style={control}
                  value={returnNotes[p.draftId] ?? '退回补正'}
                  onChange={(e) => setReturnNotes((n) => ({ ...n, [p.draftId]: e.target.value }))}
                />
                <button type="button" onClick={() => decide(p, true)} disabled={busy}>审批过账</button>{' '}
                <button type="button" onClick={() => decide(p, false)} disabled={busy}>退回</button>
              </article>
            ))}</Paged>
            {role === 'owner' && (
              <>
                <h3>预付抵扣撤销待审</h3>
                {prepayUndoPending.map((r) => (
                  <article key={r.adjustmentId}>
                    <p>业务号 {r.businessNo} · 草稿 #{r.draftId} · 原因：{r.reason}</p>
                    <button type="button" onClick={() => decideUndo(r, true)} disabled={busy}>批准解除抵扣</button>
                    <button type="button" onClick={() => decideUndo(r, false)} disabled={busy}>拒绝解除抵扣</button>
                  </article>
                ))}
              </>
            )}
          </section>

          <section data-testid="v2-adjustments" style={{ marginTop: 10 }}>
            <h2>预付 / 独立付款 / 退款与调整单</h2>
            {adjustmentOrigin && <p data-testid="adjustment-origin" role="status">{adjustmentOrigin}</p>}
            {role === 'finance' && <div className="row">
              <textarea aria-label="资金登记原话" value={sourceText} maxLength={2000} style={control}
                onChange={(event) => { extractSeq.current++; setSourceText(event.target.value); }} />
              <button type="button" onClick={extract} data-reason="请先填写资金登记原话" disabled={busy || !projectId || !sourceText.trim()}>提取资金登记</button>
            </div>}
            {role === 'finance' && (
              <p data-testid="v2-adj-finance-readonly" role="status" className="shark-notice">
                调整单仅限老板或超管审批（财务仅可发起）。
              </p>
            )}
            <div style={{ border: '1px solid #ccc', padding: 8, marginBottom: 8 }}>
              <select
                aria-label="登记类型"
                style={control}
                value={adjForm.kind}
                onChange={(e) => {
                  setAdjustmentOrigin('');
                  const nextKind = e.target.value;
                  setAdjForm((f) => ({ ...f, kind: nextKind, payee: '', sourceCashLineId: 0, targetEventId: 0,
                    lotId: 0, contractTotalCent: null, itemSummary: '', agentPayer: '' }));
                  setSyncKey((k) => k + 1);
                }}
              >
                <option value="prepay">预付登记</option>
                <option value="standalone">独立付款</option>
                <option value="income">项目收款（甲方付款）</option>
                <option value="refund">退款登记</option>
                <option value="counterparty_out">往来支出</option>
                <option value="counterparty_return">往来退回</option>
                <option value="agent_repay">偿还代付款</option>
              </select>
              {adjForm.kind === 'prepay' && <>
                <MoneyInput ariaLabel="预付参考合同总额" placeholder="参考合同总额（选填）" valueCent={adjForm.contractTotalCent}
                  syncKey={syncKey} allowZero={false} onValidityChange={(invalid) => setFieldInvalid('contractTotal', invalid)}
                  onCommitCent={(v) => setAdjForm((f) => ({ ...f, contractTotalCent: v }))} />
                {adjForm.contractTotalCent != null && adjForm.amountCent != null &&
                  <p>本笔合同参考差额 {yuan(adjForm.contractTotalCent - adjForm.amountCent)} 元</p>}
                <input aria-label="预付品项摘要" placeholder="品项摘要（选填）" maxLength={200} value={adjForm.itemSummary}
                  onChange={(e) => setAdjForm((f) => ({ ...f, itemSummary: e.target.value }))} />
              </>}
              {adjForm.kind === 'counterparty_out' && <>
                <select aria-label="往来类型" value={adjForm.lotKind} onChange={(e) => setAdjForm((f) => ({ ...f, lotKind: e.target.value, agentPayer: '' }))}>
                  {Object.entries(counterpartyLotLabels).filter(([key]) => key !== 'agent_payable')
                    .map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                </select>
                <label>约定归还日期 <input aria-label="约定归还日期" type="date" value={adjForm.dueDate}
                  onChange={(e) => setAdjForm((f) => ({ ...f, dueDate: e.target.value }))} /></label>
                <input aria-label="约定归还对象" placeholder="约定归还对象（选填）" maxLength={100} value={adjForm.repayTo}
                  onChange={(e) => setAdjForm((f) => ({ ...f, repayTo: e.target.value }))} />
                {adjForm.lotKind === 'bond_out' && <input aria-label="保证金代付方" placeholder="保证金代付方（选填）"
                  maxLength={100} value={adjForm.agentPayer} onChange={(e) => setAdjForm((f) => ({ ...f, agentPayer: e.target.value }))} />}
              </>}
              {settlingCounterparty && <select aria-label="选择往来原单" value={adjForm.lotId || ''}
                onChange={(e) => setAdjForm((f) => ({ ...f, lotId: Number(e.target.value) }))}>
                <option value="">选择未结清的往来原单</option>
                {adjustmentLots.map((lot) => <option key={lot.id} value={lot.id}>
                  {`${lot.lotNo} · ${lot.counterparty} · 余 ${yuan(lot.outstandingCent)} 元`}
                </option>)}
              </select>}
              {adjForm.kind === 'refund' && (
                <>
                  <select
                    aria-label="选择源预付款单"
                    style={control}
                    value={adjForm.sourceCashLineId || ''}
                    onChange={(e) => {
                      const srcId = Number(e.target.value) || 0;
                      const src = prepaySources.find((s) => s.cashLineId === srcId);
                      setAdjForm((f) => ({
                        ...f,
                        sourceCashLineId: srcId,
                        counterparty: src && (src.counterparty || src.payee) ? (src.counterparty || src.payee) : f.counterparty,
                      }));
                    }}
                  >
                    <option value="">请选择源预付款单（必选）…</option>
                    {prepaySources.map((s) => (
                      <option key={s.cashLineId} value={s.cashLineId}>
                        {`${s.businessNo} · ${s.counterparty || s.payee || '未填往来方'} · 可退 ${yuan(s.unappliedCent)} 元`}
                      </option>
                    ))}
                  </select>
                  {!adjForm.sourceCashLineId && <p role="status">请选择有可退余额的源预付款单。</p>}
                </>
              )}
              {adjForm.kind === 'standalone' && (
                <select
                  aria-label="关联未付原单（可选）"
                  style={control}
                  value={adjForm.targetEventId || ''}
                  onChange={(e) => {
                    const tid = Number(e.target.value) || 0;
                    const doc = oldDocs.find((d) => d.eventId === tid);
                    setAdjForm((f) => ({
                      ...f,
                      targetEventId: tid,
                      counterparty: !f.counterparty.trim() && doc && (doc.counterparty || doc.payee)
                        ? (doc.counterparty || doc.payee)
                        : f.counterparty,
                    }));
                  }}
                >
                  <option value="">不关联特定原单（挂账）</option>
                  {oldDocs.map((d) => (
                    <option key={d.eventId} value={d.eventId}>
                      {`${d.businessNo} · ${d.businessDate} · ${d.counterparty || d.payee || '未填往来方'} · 待付 ${yuan(d.payableCent)} 元`}
                    </option>
                  ))}
                </select>
              )}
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
                disabled={fundedBond}
                style={control}
                value={adjForm.accountId || ''}
                onChange={(e) => setAdjForm((f) => ({ ...f, accountId: Number(e.target.value) || 0 }))}
              >
                <option value="">选择收付款账户</option>
                {project?.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
              <input aria-label="收付款日期" type="date" style={control} value={adjForm.payDate} onChange={(e) => setAdjForm((f) => ({ ...f, payDate: e.target.value }))} />
              <input aria-label="往来方" placeholder="供应商/往来方（选填）" style={control} disabled={settlingCounterparty} value={adjForm.counterparty} onChange={(e) => setAdjForm((f) => ({ ...f, counterparty: e.target.value }))} />
              {adjForm.kind === 'income' && <input aria-label="收款方" placeholder="收款方（选填）" style={control}
                value={adjForm.payee || ''} onChange={(e) => setAdjForm((f) => ({ ...f, payee: e.target.value }))} />}
              <input aria-label="登记说明" placeholder="事由/说明" style={control} value={adjForm.reason} onChange={(e) => setAdjForm((f) => ({ ...f, reason: e.target.value }))} />
              <button
                type="button"
                onClick={registerAdj}
                data-reason="请补齐金额、账户和相应登记信息" disabled={busy || adjInvalid}
                style={control}
              >
                提交登记（待老板审批）
              </button>
            </div>
            <Paged label="搜索历史单据" rows={adjustments} describe={describe}>{rows => rows.map((a) => (
              <article key={a.adjustmentId} style={{ border: '1px solid #eee', padding: 8, marginBottom: 6 }}>
                <b>#{a.adjustmentId} · {adjustmentLabels[a.kind] || '调整单'} · {draftStatusLabels[a.status] || '未知状态'}</b>
                {a.amountCent != null && <span> · {yuan(a.amountCent)} 元</span>}
                {a.contractTotalCent != null && <p>参考合同总额 {yuan(a.contractTotalCent)} 元 · 本笔静态差额 {yuan(a.contractGapCent)} 元。若同合同分多笔付款，请核对同往来方累计预付。</p>}
                {a.itemSummary && <p>品项摘要：{a.itemSummary}</p>}
                {a.lotKind && <p>{counterpartyLotLabels[a.lotKind]}{a.dueDate && ` · 归还日期 ${a.dueDate}`}{a.repayTo && ` · 归还对象 ${a.repayTo}`}</p>}
                {a.targetBusinessNo && <span> · 原单 {a.targetBusinessNo}</span>}
                {(a.counterparty || a.payee) && <p>往来方：{a.counterparty || a.payee}</p>}
                <p>原因：{a.reason}{a.selfApproved ? '（自批）' : ''}</p>
                {a.status === 'pending' && role === 'owner' && (
                  <>
                    <button type="button" onClick={() => decideAdj(a, true)} disabled={busy}>批准调整</button>{' '}
                    <button type="button" onClick={() => decideAdj(a, false)} disabled={busy}>拒绝调整</button>
                  </>
                )}
              </article>
            ))}</Paged>
          </section>
        </section>
      )}

      {/* 屏④：回执与按原请求标识查回 */}
      {show('4') && role === 'manager' && (
        <section data-testid="screen-4" className="shark-card">
          <h2>正式回执 · {project?.name}</h2>
          <p>请在查账页查看已授权的单据。</p>
        </section>
      )}
      {show('4') && role !== 'manager' && (
        <section data-testid="screen-4" className="shark-card">
          <h2>正式回执 · {project?.name || '未选项目'}</h2>
          <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
            <input
              aria-label="按请求标识查回回执"
              placeholder="BMX 业务号或原请求标识"
              style={{ ...control, marginBottom: 0, flex: 1 }}
              value={receiptLookupKey}
              onChange={(e) => setReceiptLookupKey(e.target.value)}
            />
            <button type="button" onClick={() => lookupReceiptByKey()} data-reason="请先输入回执编号" disabled={busy || !receiptLookupKey.trim()}>
              查回回执
            </button>
          </div>
          <h3>最近回执（最多 20 条）</h3>
          {receiptLoading ? <p role="status">正在加载回执…</p> : !recentReceipts.length && <p>当前项目暂无可见回执</p>}
          {recentReceipts.map(row => <button type="button" className="picker-row" disabled={busy}
            key={row.businessNo || (row.draftId ? 'd' + row.draftId : 'a' + row.adjustmentId)}
            onClick={() => {
              setError('');
              setReceiptLookupKey(row.businessNo || '');
              if (row.businessNo) lookupReceiptByKey(row.businessNo);
              else setReceiptView({ waiting: row, projectName: project.name });
            }}>
            {row.date} · {row.name} · {row.status} · {row.businessNo || '待过账 #' + (row.draftId || row.adjustmentId)}
          </button>)}
          {receiptView?.waiting ? <article data-testid="v2-receipt" className="shark-card">
            <b>{receiptView.projectName} · 待审</b>
            <p>{receiptView.waiting.date} {receiptView.waiting.name} · 尚未生成正式业务号</p>
          </article> : receiptView?.postedDetail ? <article data-testid="v2-receipt" className="shark-card">
            <b>{receiptView.businessDate} · 已过账 · {receiptView.businessNo}</b>
            {receiptView.items.map((item, i) => <p key={i}>{item.item} {item.spec} · {item.quantity}{item.unit}
              {item.costCent != null && <> · 成本 <Amount cents={item.costCent} /></>}</p>)}
            {receiptView.amountCent != null && <p>{receiptView.itemSummary || adjustmentLabels[receiptView.kind]} · <Amount cents={receiptView.amountCent} /></p>}
            {receiptView.paidCent != null && <p>本单实付 <Amount cents={receiptView.paidCent} /></p>}
          </article> : receiptView ? (
            <article data-testid="v2-receipt" className="shark-card">
              <header className="shark-hero">
                项目：{receiptView.projectName || project?.name} · 业务号：<b>{receiptView.businessNo}</b>
                {receiptView.replay ? '（幂等查回）' : ''}
              </header>
              <p style={{ margin: '0 0 4px', fontSize: 13 }}>
                技术回执编号（仅排查用）：<span data-testid="v2-receipt-reqkey">{receiptView.requestKey}</span>
              </p>
              <p style={{ margin: '0 0 4px' }}>
                确认成本：{yuan(receiptView.costCent)} 元 · 本单实付：<Amount cents={receiptView.paidCent} />
              </p>
              {receiptView.receipts?.length > 0 && <ul className="shark-receipt-list">
                {receiptView.receipts.map((rc, idx) => (
                  <li key={idx}>{receiptRoleLabels[rc.role] || rc.role}：{rc.businessNo || '抵扣关联'} · <Amount cents={rc.amountCent} /></li>
                ))}
              </ul>}
            </article>
          ) : (
            <p style={{ fontSize: 13, color: '#64748b', margin: 0 }}>审批过账或按请求标识查回后在此展示业务回执。</p>
          )}
        </section>
      )}

      {/* 屏⑤：正式业务查账与来源单据（管理角色无任何金额键/0元占位） */}
      {show('5') && projectId > 0 && (
        <section data-testid="screen-5" className="shark-card">
          <section data-testid="v2-query">
          {projectId > 0 && <p><a href={`/api/v2/export?${new URLSearchParams({ projectId, ...Object.fromEntries(Object.entries(filters).filter(([key]) => key !== 'sortByAmount')) })}`}>导出当前授权项目的明细 CSV</a></p>}
            <h2>正式业务查回 · {project?.name}</h2>
            <div className="shark-search">
              <input aria-label="查账问题" value={queryInput} onChange={(e) => setQueryInput(e.target.value)} placeholder="如：电表成本？那进货价呢？" />
              <button type="button" className="ghost" aria-label="清空原句" onClick={() => setQueryInput('')}>清空</button>
              <button type="button" onClick={ask} disabled={queryBusy || !projectId || !queryInput.trim()} data-reason={queryBusy ? "请稍候" : "请先输入问题"}>{queryBusy ? "查询中…" : "提问查账"}</button>
            </div>
            {answers}
            {canApprove && counterparty?.projectId === projectId && <details className="shark-card">
              <summary>往来余额 · 应收 {yuan(counterparty.receivableCent)} 元（押金、保证金、借款，不含预付）
                {' · 未核销预付 '}{yuan(counterparty.prepayUnappliedCent)} 元 · 代付应付 {yuan(counterparty.agentPayableCent)} 元</summary>
              <p>项目成本 <Amount cents={counterparty.costCent} /> · 结算参考总额 <Amount cents={counterparty.settlementReferenceCent} />
                {' · 结算与成本差额 '}<Amount cents={counterparty.settlementGapCent} /></p>
              {counterparty.lots.length === 0 && <p>暂无往来记录</p>}
              {counterparty.lots.map((lot) => <p key={lot.id}>
                {lot.lotNo} · {counterpartyLotLabels[lot.lotKind]} · {lot.counterparty} · 未结 {yuan(lot.outstandingCent)} 元
                {lot.dueDate && ` · 约定归还 ${lot.dueDate}`}{lot.repayTo && ` · 归还对象 ${lot.repayTo}`}
              </p>)}
            </details>}
            <LedgerFilters values={filters} key={projectId} canSort={canApprove} categories={project?.categories ?? []} onApply={applyLedgerFilters} />
            {ledgerNotice && <p className="shark-notice" role="status">{ledgerNotice}</p>}
            {ledgerDetail && <LedgerDetail detail={ledgerDetail} busy={busy} maskAmounts={role === 'manager'}
              onClose={() => { detailSeq.current++; setLedgerDetail(null); }} onReverse={reverseLedgerDetail} />}
            <nav className="row shark-metric-nav" aria-label="查账指标">
              {Object.entries(metricLabels).filter(([key]) => key === 'items' || canApprove).map(([key, label]) => (
                <button key={key} type="button" aria-pressed={metric === key} onClick={() => selectMetric(key)}>{label}</button>
              ))}
            </nav>
            {canApprove && metricLoading && <p role="status">正在查询{metricLabels[metric]}…<span className="shark-skeleton" aria-hidden="true" /></p>}
            {canApprove && metricResult && (
              <p className="shark-notice">{metricLabels[metric]} · <Amount cents={metricResult.totalCent} /></p>
            )}
            {canApprove && metric === 'cashNet' && metricResult?.inflowCent != null && (
              <ul className="v2-cash-breakdown">
                <li>现金流入（收款/退款回流）：{metricResult.inflowCent > 0 ? '+' : ''}<Amount cents={metricResult.inflowCent} /></li>
                <li>现金流出（实付/预付）：<Amount cents={-metricResult.outflowCent} /></li>
                <li>净现金（流入 − 流出）：<Amount cents={metricResult.totalCent} /></li>
              </ul>
            )}
            {factsLoading && <p role="status">正在加载当前项目单据…<span className="shark-skeleton" aria-hidden="true" /></p>}
            {factsLoaded && !facts.length && !documents.length && (role === 'manager' || !cashRecords.length) && (
              <p data-testid="v2-facts-empty" role="status" className="shark-empty">{Object.keys(filters).length ? '没有匹配的已过账单据，请调整筛选条件。' : '当前项目暂无已过账单据，请先在记账页提单并完成财务审批。'}</p>
            )}
            <Paged rows={visibleRows} label="搜索明细" countLabel={metricLabels[metric]} describe={describe}
              persist={[ledgerPage, setLedgerPage]}>{rows => <>
            <LedgerTimeline facts={rows.filter(row => !row.kind)} documents={documents} cashRecords={rows.filter(row => row.kind)} maskAmounts={role === 'manager'}
              sortByAmount={filters.sortByAmount} onOpen={openLedgerDetail} />
            {role !== 'manager' && documents.filter(d => metric === 'items' && rows.some(row => row.businessNo === d.businessNo) && ('paidCent' in d || d.settlementReferenceCent != null)).map((d) => (
              <p key={d.draftId}>
                整单 {d.businessNo} · 本单实付 <Amount cents={d.paidCent} />
                {d.paidCent > 0 ? '（未按行分摊）' : ''}
                {d.settlementReferenceCent != null && <span> · 整单结算参考 {yuan(d.settlementReferenceCent)} 元</span>}
              </p>
            ))}
            </>}</Paged>
            {['finance', 'owner'].includes(role) && documents.some((d) => d.prepayLinkId) && (
              <div>
                <label>
                  解除预付抵扣原因
                  <input aria-label="解除预付抵扣原因" style={control} value={undoReason} onChange={(e) => setUndoReason(e.target.value)} />
                </label>
                {documents.filter((d) => d.prepayLinkId).map((d) => (
                  <button type="button" key={d.draftId} data-reason="请填写至少两字的原因" disabled={busy || undoReason.trim().length < 2} onClick={() => requestUndo(d)}>
                    申请解除 {d.businessNo} 的预付抵扣
                  </button>
                ))}
              </div>
            )}
          </section>
        </section>
      )}

      {show('3') && ['finance', 'owner'].includes(role) && (
        <section data-testid="v2-invoices" className="shark-card">
          <h2>开票台账</h2>
          {!invoices.length && <p role="status">暂无开票记录。{role !== 'finance' && '如需录入，请联系财务。'}</p>}
          <Refresh run={refresh}>刷新开票记录</Refresh>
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
              <button type="button" onClick={saveInvoice} data-reason="请先填写有效票面金额" disabled={busy || invoiceForm.billedCent == null || !!invalidMap.invoiceBilled}>保存开票记录</button>
            </>
          )}
        </section>
      )}

      {(() => {
        if (!show('5') || !(projectId > 0)) return null;
        return (
          <section data-testid="v2-attachments" className="shark-card">
            <h2>业务附件</h2>
            {factsLoading && <p role="status">正在加载可关联的已过账单据…</p>}
            {factsLoaded && !attachmentTargets.length && <p role="status">暂无可关联的已过账单据。</p>}
            <AttachmentPicker key={projectId} rows={attachmentTargets} selected={attachmentDocId}
              onPick={async id => {
                const seq = ++attachmentSeq.current;
                setAttachmentDocId(id);
                setAttachmentFile(null);
                setAttachments([]);
                if (id) {
                  const sentCtx = ctxTokenRef.current;
                  try {
                    const r = await api(`/api/v2/attachment?docId=${id}`);
                    if (ctxTokenRef.current === sentCtx && attachmentSeq.current === seq) setAttachments(r.attachments || []);
                  } catch (err) {
                    if (ctxTokenRef.current === sentCtx && attachmentSeq.current === seq) setError(errorMessage(err));
                  }
                }
              }} />
            {attachmentTargets.some((target) => target.docId === attachmentDocId) && attachments.map((a) => <p key={a.id}><a target="_blank" rel="noopener noreferrer" href={`/api/v2/attachment?id=${a.id}`}>查看附件 #{a.id} · {a.mediaType}</a></p>)}
            {role !== 'manager' && (
              <>
                <input aria-label="选择业务附件" type="file" accept=".pdf,.png,.jpg,.jpeg" onChange={(e) => setAttachmentFile(e.target.files?.[0] || null)} />
                <button type="button" data-reason={!attachmentDocId ? "请先选择关联单据" : "请先选择文件"} disabled={factsLoading || !attachmentFile || !attachmentTargets.some((target) => target.docId === attachmentDocId)} onClick={uploadAttachment}>上传附件到本机隔离存储</button>
              </>
            )}
          </section>
        );
      })()}

      {show('5') && projectId > 0 && ['owner', 'manager'].includes(role) && (
        <AuditPanel key={projectId} projectId={projectId} />
      )}


      <footer data-testid="build-id"><small>BUILD_ID {process.env.NEXT_PUBLIC_BUILD_ID}</small></footer>
    </main>
  );
}
