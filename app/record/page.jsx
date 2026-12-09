"use client";
// 一句话记账：原话 → 服务端脱敏模型网关 → 可编辑草稿（entry_draft）→ 补付款账户 → 本人确认才扣款。
// 确认前余额不动；重复确认幂等（requestKey=draft/<id>）；老板只读。
// 工单整改：句中无付款事实→实付/账户待确认，可只确认成本（cost_only）；草稿展示并编辑材料明细；
// 展示本次请求的解析来源证据（requestId + parseSource + 回退原因）；不再自动选中首个账户。
import { useEffect, useRef, useState, Suspense } from "react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { api, useSession, fmtCent, TopBar, Err, useProjectSync } from "../../components/shared";
// P0②：与入账共用同一套计价校验规则（单一真源 lib/pricing.mjs），页面拦一道、服务端再拦一道。
import { validateLines } from "../../lib/pricing.mjs";

// 两位小数字符串乘法（分单位整数运算，避免浮点）
function mulCent(a, b) {
  const na = Number(a), nb = Number(b);
  if (!isFinite(na) || !isFinite(nb) || na <= 0 || nb <= 0) return null;
  return (Math.round(na * 100) * Math.round(nb * 100)) / 10000;
}
const money = (n) => (n == null ? "" : n.toFixed(2));

// 与 lib/draft.mjs 的 CONFLICT_FINANCIAL_FIELDS 保持一致：只有这些字段的实质变化，
// 才满足人工核对后解除 costConflict 的前提；描述、账户或单纯勾选都不算。
const CONFLICT_FINANCIAL_FIELDS = ["kind", "direction", "amount", "cost", "items", "labor", "machine", "extraPayments", "prepayApply", "split", "weights", "costSplit"];
const cloneDraftFields = (fields) => JSON.parse(JSON.stringify(fields || {}));
function hasConflictFinancialChange(cur) {
  if (!cur?.savedFields) return false;
  const current = cur.fields || {};
  const base = cur.savedFields;
  return CONFLICT_FINANCIAL_FIELDS.some((k) => Object.hasOwn(current, k)
    && JSON.stringify(base[k]) !== JSON.stringify(current[k]));
}

// 草稿可能由句中项目解析到另一个可见项目。切换到该项目时，旧项目的账户/分类/专户/旧单/预付款 id
// 绝不能留在表单里；同项目也剔除已经不在可见目录中的账户和分类，避免确认时才被服务端拒绝。
function alignDraftFieldsWithProject(fields, { accounts = [], categories = [], resetLot = false } = {}) {
  const next = { ...(fields || {}) };
  const accountOk = next.accountId == null || next.accountId === ""
    || accounts.some((a) => Number(a.id) === Number(next.accountId));
  if (!accountOk) next.accountId = "";
  const categoryOk = !next.category
    || categories.some((c) => c.name === next.category);
  if (!categoryOk) {
    next.category = "";
    next.categoryHint = "";
  }
  if (resetLot) {
    next.lotId = "";
    next.lotName = "";
    // 这些 id 同样是项目作用域资源；跨项目后必须重新选择，不能沿用上一项目。
    next.prepayApply = null;
  }
  if (Array.isArray(next.extraPayments)) {
    next.extraPayments = next.extraPayments.map((e) => {
      if (!e || typeof e !== "object") return e;
      const copy = { ...e };
      if (copy.accountId != null && copy.accountId !== ""
        && !accounts.some((a) => Number(a.id) === Number(copy.accountId))) copy.accountId = "";
      if (resetLot && copy.linkTargetEventId != null) copy.linkTargetEventId = null;
      return copy;
    });
  }
  return next;
}

function ItemEditor({ item, index, onChange }) {
  const set = (k, v) => onChange(index, { ...item, [k]: v });
  // P0②：金额按「计价数量 × 单价」算。普通材料两者相同（用实物数量）；
  // 出现计价数量（「5 个，按 2.4 平方计价」）时一律按计价数量，绝不拿实物数量乘每平方单价。
  const hasPriced = item.priced_qty != null && String(item.priced_qty).trim() !== "";
  const effQty = hasPriced ? item.priced_qty : item.qty;
  const buyAmt = mulCent(effQty, item.buy_unit);
  const settleAmt = mulCent(effQty, item.settle_unit);
  const declaredBuy = item.buy_amount != null && item.buy_amount !== "" ? Number(item.buy_amount) : null;
  const declaredSettle = item.settle_amount != null && item.settle_amount !== "" ? Number(item.settle_amount) : null;
  const mismatch = (declaredBuy != null && buyAmt != null && Math.abs(declaredBuy - buyAmt) > 0.005)
    || (declaredSettle != null && settleAmt != null && Math.abs(declaredSettle - settleAmt) > 0.005);
  // 单位错配：单价是「每平方」的，计价数量却填了「个」→ 当场标出，不许入账。
  const priceUnit = item.price_unit || "";
  const unitMismatch = hasPriced && priceUnit && item.priced_unit && priceUnit !== item.priced_unit;
  const pricedQtyInvalid = !hasPriced || Number(effQty) > 0;
  return (
    <div className="item-card" data-testid="draft-item">
      <div className="row">
        <input aria-label="材料" placeholder="材料" data-testid={`item-name-${index}`} value={item.item_name || item.name || ""} onChange={(e) => set("item_name", e.target.value)} />
        <input aria-label="规格" placeholder="规格" data-testid={`item-spec-${index}`} value={item.spec || ""} onChange={(e) => set("spec", e.target.value)} />
      </div>
      <div className="row">
        <input aria-label="实物数量" inputMode="decimal" placeholder="实物数量" data-testid={`item-qty-${index}`} value={item.qty || ""} onChange={(e) => set("qty", e.target.value)} />
        <input aria-label="单位" placeholder="单位" data-testid={`item-unit-${index}`} value={item.unit || ""} onChange={(e) => set("unit", e.target.value)} />
      </div>
      {/* P0②：只有出现「按 N 平方计价」这类句式时才显示第二组字段，普通材料不打扰。 */}
      {hasPriced && (
        <div className="row">
          <input aria-label="计价数量" inputMode="decimal" placeholder="计价数量" data-testid={`item-priced-qty-${index}`} value={item.priced_qty || ""} onChange={(e) => set("priced_qty", e.target.value)} />
          <input aria-label="计价单位" placeholder="计价单位（平方/个…）" data-testid={`item-priced-unit-${index}`} value={item.priced_unit || ""} onChange={(e) => set("priced_unit", e.target.value)} />
        </div>
      )}
      <div className="row">
        <input aria-label="进货单价" inputMode="decimal" placeholder={priceUnit ? `进货单价（每${priceUnit}）` : "进货单价"} data-testid={`item-buy-${index}`} value={item.buy_unit || ""} onChange={(e) => set("buy_unit", e.target.value)} />
        <input aria-label="结算单价" inputMode="decimal" placeholder={priceUnit ? `结算单价（每${priceUnit}）` : "交付/结算单价"} data-testid={`item-settle-${index}`} value={item.settle_unit || ""} onChange={(e) => set("settle_unit", e.target.value)} />
      </div>
      <p className="hint" data-testid={`item-amounts-${index}`}>
        {hasPriced ? `按 ${item.priced_qty}${item.priced_unit || ""} 计价：` : ""}
        进货金额 {declaredBuy != null ? money(declaredBuy) : (buyAmt != null ? money(buyAmt) : "—")} 元
        {" · "}结算金额 {declaredSettle != null ? money(declaredSettle) : (settleAmt != null ? money(settleAmt) : "—")} 元
      </p>
      {unitMismatch && (
        <p className="err-code" data-testid={`item-unit-mismatch-${index}`}>
          单价是每{priceUnit}的，计价数量却是 {item.priced_qty}{item.priced_unit}：请按{priceUnit}填计价数量，或把单价改成每{item.priced_unit}的。
        </p>
      )}
      {!pricedQtyInvalid && <p className="err-code" data-testid={`item-priced-qty-invalid-${index}`}>计价数量必须大于 0。</p>}
      {mismatch && <p className="err-code" data-testid="item-mismatch">金额与「数量×单价」不一致，请核对原句，系统不替你改数。</p>}
      <div className="row">
        <input aria-label="签收人" placeholder="签收人" data-testid={`item-recipient-${index}`} value={item.recipient || ""} onChange={(e) => set("recipient", e.target.value)} />
        <input aria-label="位置用途" placeholder="位置/用途" data-testid={`item-location-${index}`} value={item.location || ""} onChange={(e) => set("location", e.target.value)} />
      </div>
    </div>
  );
}

function RecordInner() {
  const { user, loaded } = useSession();
  const syncProject = useProjectSync();
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  // 初始一律为 0：URL/localStorage 必须先经 /api/projects 可见列表校验，绝不能先拿无效 id 请求。
  const [projectId, setProjectId] = useState(0);
  const [projectReady, setProjectReady] = useState(false);
  const draftParam = params.get("draft");
  const [text, setText] = useState("");
  const [cmd, setCmd] = useState("");             // m21307 §5：草稿面板上的命令输入（确认记账/只记成本）
  const [draft, setDraft] = useState(null);       // {draftId, projectId, fields, evidence, revision}
  const [accounts, setAccounts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [lots, setLots] = useState([]);
  const [projectName, setProjectName] = useState("");
  const [projects, setProjects] = useState([]);  // m11808 Issue1：草稿顶部始终显示项目名
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [done, setDone] = useState(null);
  const [confirmRetry, setConfirmRetry] = useState(null);
  const [conflict, setConflict] = useState(null);
  const [costResolveMsg, setCostResolveMsg] = useState("");
  const [costResolveUnknown, setCostResolveUnknown] = useState(null);
  const confirmBusyRef = useRef(false);
  const costResolveBusyRef = useRef(false);
  const costResolveUnknownRef = useRef(null);
  const costResolveSeq = useRef(0);
  // 每个项目/草稿请求都有独立序号；selectionSeq 在切项目时递增，A→B→A 的旧响应也会被丢弃。
  const selectionSeq = useRef(0);
  const parseSeq = useRef(0);
  const confirmRetryRef = useRef(null);
  const draftLoadSeq = useRef(0);
  const lotSeq = useRef(0);
  const docsSeq = useRef(0);
  const prepaySeq = useRef(0);
  const draftRef = useRef(null);
  const projectIdRef = useRef(0);
  // m24193 ⑥：页面上要能「选旧单核销」和「用预付款抵扣」，不能只在接口里支持。
  const [openDocs, setOpenDocs] = useState([]);
  const [prepaySources, setPrepaySources] = useState([]);
  const today = new Date().toISOString().slice(0, 10);

  const draftProjectOf = (value) => Number(value?.fields?.projectId ?? value?.projectId ?? 0);
  const applyProjectContext = (pid, list = projects) => {
    const id = Number(pid) || 0;
    projectIdRef.current = id;
    setProjectId(id);
    const p = list.find((x) => Number(x.id) === id);
    setAccounts(p?.postableAccounts || []);
    setCategories(p?.categories || []);
    setProjectName(p?.name || "");
  };
  const persistProject = (pid) => syncProject(pid);
  // record/get_draft 的 fields.projectId 才是草稿实际项目（句中点名 p3 时页面可能仍在 p4）。
  // 在写入 draftRef 前同步项目目录，并剔除旧项目作用域内的账户/分类/专户/核销/预付 id。
  const syncDraftProjectContext = (rawFields, draftPid = 0, { persist = true, invalidate = true } = {}) => {
    const fields = { ...(rawFields || {}) };
    if (fields.accountId == null) fields.accountId = "";
    const currentPid = Number(projectIdRef.current) || 0;
    const requestedPid = Number(draftPid ?? fields.projectId ?? 0) || 0;
    const requestedVisible = projects.find((x) => Number(x.id) === requestedPid) || null;
    const target = requestedVisible
      || projects.find((x) => Number(x.id) === currentPid)
      || null;
    const pid = Number(target?.id) || 0;
    // requested 不可见时只能保留当前可见项目，不能把页面切到无权/归档 id；但仍要清掉跨项目旧资源。
    const changed = requestedPid > 0 && requestedPid !== currentPid;
    if (requestedVisible) applyProjectContext(pid, projects);
    if (changed) {
      // 使解析、get_draft、open_docs、prepay 等所有旧项目响应失效；随后 lot effect 按新 pid 重发。
      if (invalidate) selectionSeq.current += 1;
      docsSeq.current += 1;
      prepaySeq.current += 1;
      setLots([]);
      setOpenDocs([]);
      setPrepaySources([]);
      if (persist && requestedVisible) persistProject(pid);
    }
    const aligned = alignDraftFieldsWithProject(fields, {
      accounts: target?.postableAccounts || [],
      categories: target?.categories || [],
      resetLot: changed,
    });
    return { pid, changed, switched: !!(changed && requestedVisible && pid > 0), fields: aligned };
  };
  // 所有本地编辑先同步 ref 再 set state：旧欠单/预付等异步资源立刻能校验草稿归属，
  // 连续输入时也不会被上一次渲染的旧 ref 丢掉响应。只改本地字段，不增加服务端 revision。
  const updateDraftState = (next) => {
    draftRef.current = next;
    setDraft(next);
    return next;
  };
  const clearDraft = () => {
    draftLoadSeq.current += 1;
    docsSeq.current += 1;
    prepaySeq.current += 1;
    costResolveSeq.current += 1;
    costResolveBusyRef.current = false;
    costResolveUnknownRef.current = null;
    setCostResolveUnknown(null);
    setCostResolveMsg("");
    draftRef.current = null;
    setDraft(null);
    setOpenDocs([]);
    setPrepaySources([]);
    setConfirmRetry(null);
    confirmRetryRef.current = null;
    setConflict(null);
  };
  const changePageProject = (pid) => {
    if (confirmBusyRef.current || confirmRetryRef.current) {
      setErr({ message: "上一次确认正在处理或结果未知，可能已经入账。请先按原内容重试或核对草稿结果，暂不能切换项目。" });
      return;
    }
    if (costResolveBusyRef.current || costResolveUnknownRef.current) {
      setErr({ message: "解除冲突的保存正在处理或结果未知，请先等待返回或重新读取草稿，暂不能切换项目。" });
      return;
    }
    const id = Number(pid) || 0;
    selectionSeq.current += 1;
    clearDraft();
    setDone(null);
    setErr(null);
    setAccounts([]);
    setCategories([]);
    setLots([]);
    applyProjectContext(id);
    persistProject(id);
  };

  useEffect(() => {
    // m27015 A1：登录即加载可见项目目录；URL 与 localStorage 都只是候选，必须逐项校验。
    if (!loaded || !user) return;
    let alive = true;
    api("/api/projects").then((d) => {
      if (!alive) return;
      const list = d.projects || [];
      setProjects(list);
      const urlPid = Number(params.get("project")) || 0;
      const savedPid = Number(localStorage.getItem("jz-project")) || 0;
      const urlOk = !!urlPid && list.some((x) => Number(x.id) === urlPid);
      const savedOk = !!savedPid && list.some((x) => Number(x.id) === savedPid);
      if (urlPid && !urlOk) {
        const q = new URLSearchParams(params.toString());
        q.delete("project");
        const qs = q.toString();
        router.replace(pathname + (qs ? `?${qs}` : ""));
      }
      if (savedPid && !savedOk) localStorage.removeItem("jz-project");
      const next = urlOk ? urlPid : savedOk ? savedPid : 0;
      if (next && (!urlOk || savedPid !== next)) persistProject(next);
      if (urlPid && !urlOk && savedOk) persistProject(next);
      applyProjectContext(next, list);
      setProjectReady(true);
      if ((urlPid && !urlOk) || (savedPid && !savedOk)) {
        setErr({ message: "原项目无效、已归档或无权查看，已清除；请重新选择项目。系统不会自动改用其他项目。" });
      }
    }).catch((e) => {
      if (!alive) return;
      setProjects([]);
      applyProjectContext(0, []);
      setProjectReady(true);
      setErr(e);
    });
    return () => { alive = false; };
    // 只在登录用户就绪时校验一次；后续 URL 变化由项目切换/persistProject 自己处理。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, user]);

  // 专户列表（保证金/借款）：只请求已通过可见性校验的项目，并用序号丢弃慢响应。
  useEffect(() => {
    if (!projectReady) return;
    const my = ++lotSeq.current;
    setLots([]);
    if (!projectId) return;
    const pid = projectId;
    api("/api/accounts?project=" + encodeURIComponent(pid))
      .then((d) => { if (my === lotSeq.current && pid === projectIdRef.current) setLots(d.lots || []); })
      .catch(() => { if (my === lotSeq.current && pid === projectIdRef.current) setLots([]); });
  }, [projectId, projectReady]);

  // E05/R05：从首页「继续」进入时按 draftId 恢复指定草稿；不要求页面先有 projectId。
  // 切项目会递增 draftLoadSeq，旧恢复即使随后返回也不能覆盖当前状态。
  useEffect(() => {
    if (!loaded || !user || !projectReady || !draftParam) return;
    const did = Number(draftParam);
    if (!did) return;
    const my = ++draftLoadSeq.current;
    const mySelection = selectionSeq.current;
    api("/api/ai", { method: "POST", body: { action: "get_draft", input: { draftId: did, projectId: projectIdRef.current } } })
      .then((r) => {
        if (my !== draftLoadSeq.current || mySelection !== selectionSeq.current) return;
        const receiptPid = Number(r.receipt?.projectId ?? r.projectId ?? r.fields?.projectId ?? 0);
        if (r.receipt || r.state === "confirmed") {
          const receipt = r.receipt ? { ...r.receipt, revision: r.revision ?? r.receipt.revision } : r;
          if (receiptPid && projects.some((x) => Number(x.id) === receiptPid)) applyProjectContext(receiptPid);
          setDone(receipt);
          setDraft(null);
          draftRef.current = null;
          setConfirmRetry(null);
          return;
        }
        const pid = Number(r.projectId ?? r.fields?.projectId ?? 0);
        if (pid && !projects.some((x) => Number(x.id) === pid)) {
          setErr({ message: "草稿所属项目不可见、已归档或无权访问；请重新选择项目或从草稿列表进入。" });
          return;
        }
        const fields = { ...r.fields };
        const ctx = syncDraftProjectContext(fields, pid || r.projectId);
        const next = {
          draftId: r.draftId ?? did, projectId: ctx.pid || pid || projectIdRef.current,
          fields: ctx.fields, savedFields: cloneDraftFields(ctx.fields), contextChanged: ctx.switched,
          evidence: null, revision: r.revision,
        };
        draftRef.current = next;
        setDraft(next);
        setDone(null);
        setConfirmRetry(null);
      })
      .catch((e) => { if (my === draftLoadSeq.current && mySelection === selectionSeq.current) setErr(e); });
    // projects 在首次 ready 时已固定；此处只应由草稿入口/登录态触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, user, projectReady, draftParam]);

  const extras = draft?.fields?.extraPayments;
  const needsOldDoc = !!draft && Array.isArray(extras) && extras.some((e) => e && e.repayOld && e.linkTargetEventId == null);
  const oldDocPayee = extras?.find((e) => e?.repayOld && e.linkTargetEventId == null)?.payee || draft?.fields?.recipient || "";
  const currentDraftPid = draftProjectOf(draft);

  // m24193 ⑥：旧欠原单必须按草稿实际项目查询，不能用可能仍旧的页面 projectId。
  useEffect(() => {
    const my = ++docsSeq.current;
    setOpenDocs([]);
    const did = draft?.draftId;
    if (!draft || !currentDraftPid || !needsOldDoc) return;
    api("/api/ai", { method: "POST", body: { action: "open_docs", input: { projectId: currentDraftPid, payee: oldDocPayee, limit: 10 } } })
      .then((r) => {
        const cur = draftRef.current;
        if (my !== docsSeq.current || cur?.draftId !== did || draftProjectOf(cur) !== currentDraftPid) return;
        setOpenDocs(r.docs || []);
      })
      .catch(() => { if (my === docsSeq.current) setOpenDocs([]); });
    // draft 编辑会改变 payee/needsOldDoc；draftId+实际项目用于响应归属校验。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft?.draftId, currentDraftPid, needsOldDoc, oldDocPayee]);

  // m25923：解除预付抵扣（只删关联，不动现金）——页面可直接操作，不必去接口。
  const [unlinkMsg, setUnlinkMsg] = useState(null);
  const [prepayBump, setPrepayBump] = useState(0);
  const unlinkPrepay = async (linkId) => {
    if (!linkId) return;
    try {
      await api("/api/ledger", { method: "POST", body: { action: "unlink_payment", input: { linkId } } });
      setUnlinkMsg("已解除抵扣：现金流水与成本都没有变动，预付款可用额已恢复。");
      setPrepayBump((n) => n + 1);
    } catch (e) {
      setUnlinkMsg(`解除失败：${e.message || "未知错误"}`);
    }
  };

  // m24193 ⑥：可抵扣预付款同样只用草稿实际项目，并丢弃切草稿/切项目后的旧响应。
  useEffect(() => {
    const my = ++prepaySeq.current;
    setPrepaySources([]);
    const did = draft?.draftId;
    if (!draft || !currentDraftPid) return;
    api("/api/ai", { method: "POST", body: { action: "prepay_sources", input: { projectId: currentDraftPid } } })
      .then((r) => {
        const cur = draftRef.current;
        if (my !== prepaySeq.current || cur?.draftId !== did || draftProjectOf(cur) !== currentDraftPid) return;
        setPrepaySources(r.sources || []);
      })
      .catch(() => { if (my === prepaySeq.current) setPrepaySources([]); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft?.draftId, currentDraftPid, prepayBump]);

  if (!loaded) return <div className="wrap">加载中…</div>;
  if (!user) { router.replace("/"); return null; }
  if (user.role === "owner") return <div className="wrap"><TopBar title="记账" /><div className="readonly-note" data-testid="record-readonly">老板账号只读，不能记账。</div></div>;

  // m21307 §5：「确认记账」是对现有草稿的命令，不是新业务句。
  // 有草稿 → 按当前（已编辑的）草稿字段确认；无草稿 → 只提示，绝不重新解析生成一笔新业务。
  const CONFIRM_CMD = /^(?:请?确认记账|确认入账|确认这笔|确认这笔账)$/;
  const COST_CMD = /^(?:确认记成本|只记成本|仅记成本|确认只记成本)$/;
  const normCmd = (s) => String(s || "").trim().replace(/[。！？，,、.]/g, "");
  const isCmdText = (s) => CONFIRM_CMD.test(normCmd(s)) || COST_CMD.test(normCmd(s));
  const submit = async () => {
    if (draft && isCmdText(text)) {
      // 「确认记成本/只记成本」＝确认 + 强制按成本口径；React state 是异步的，这里显式构造字段而不是先 set 再 confirm。
      const asCost = COST_CMD.test(normCmd(text));
      setText("");
      return confirm(asCost ? { kind: "cost_only", amount: "" } : null);
    }
    if (!draft && isCmdText(text)) {
      setErr({ message: "没有待确认的草稿：请先用一句话记账生成草稿，再输入「确认记账」。这句命令不会被当成新业务。" });
      return;
    }
    return makeDraft();
  };
  // 草稿面板上的命令：作用于当前（已编辑的）草稿，不会把命令再解析成新业务句。
  const runCmd = async () => {
    const c = normCmd(cmd);
    if (!c) return;
    if (!isCmdText(c)) { setErr({ message: "只支持这两条命令：确认记账、只记成本。要改内容请直接编辑上面的草稿字段。" }); return; }
    setErr(null);
    const asCost = COST_CMD.test(c);
    setCmd("");
    await confirm(asCost ? { kind: "cost_only", amount: "" } : null);
  };
  const makeDraft = async () => {
    if (!projectReady) return;
    const my = ++parseSeq.current;
    const mySelection = selectionSeq.current;
    const myProject = projectIdRef.current;
    clearDraft();
    setErr(null); setDone(null); setConflict(null); setBusy(true);
    try {
      const r = await api("/api/ai", { method: "POST", body: { action: "record", input: { projectId: myProject || null, text, today } } });
      // A1/A2：解析期间切项目或再次提交，旧结果不能落到新项目/覆盖新草稿。
      if (my !== parseSeq.current || mySelection !== selectionSeq.current || myProject !== projectIdRef.current) return;
      const fields = { ...r.fields };
      // 工单：付款账户不自动选中——句中没付款事实就留「待确认」
      if (fields.accountId == null) fields.accountId = "";
      // m21307 §17/§18：句中没说日期时服务端只给「建议今天」的 hint，确认按钮却要求日期非空，
      // 用户被迫多点一次输入框。这里把建议日期显式填进**可编辑**的日期框并标注来源，
      // 用户能看到、能改，字段齐时一次确认即可（服务端仍按草稿值落账，绝不静默补日期）。
      if (!fields.businessDate && fields.businessDateHint) {
        fields.businessDate = fields.businessDateHint;
        fields.dateFilledFromHint = true;
      }
      // 句中明确项目可能把草稿解析到 p3，而页面仍停在 p4。必须在写入 draftRef 前切换到
      // 草稿实际项目的账户/类别/专户目录，并清掉 p4 的 accountId/category/lotId 等选择。
      const ctx = syncDraftProjectContext(fields, r.projectId ?? fields.projectId);
      const next = {
        draftId: r.draftId, fields: ctx.fields,
        projectId: ctx.pid || Number(fields.projectId) || myProject || 0,
        // m27015 C1：草稿带服务端 revision，确认请求用它做乐观锁——首次确认后响应丢失
        // 再重试时，服务端凭 draftId+revision 回放原回执，不会 ALREADY_DECIDED 500。
        revision: r.revision ?? 1,
        savedFields: cloneDraftFields(ctx.fields),
        contextChanged: ctx.switched,
        evidence: { requestId: r.requestId, parseSource: r.parseSource, parseReason: r.parseReason, modelVersion: r.modelVersion },
      };
      updateDraftState(next);
      setDone(null);
    } catch (e) {
      if (my === parseSeq.current && mySelection === selectionSeq.current) setErr(e);
    } finally {
      if (my === parseSeq.current) setBusy(false);
    }
  };
  const editCurrent = (fn) => {
    const cur = draftRef.current;
    if (!cur || cur.state === "confirmed" || cur.state === "discarded") return;
    // 上次确认可能已落账、只是响应丢失。此时改字段会改变幂等指纹，必须先按原请求查明/重试。
    if (confirmRetryRef.current) {
      setErr({ message: "上一次确认的响应丢失，可能已经入账。请先点「按原内容重试确认」或刷新草稿状态；在核对前不能修改后再次确认。" });
      return;
    }
    // 解除冲突的 update_draft 在途或结果未知时，也不能继续改本地字段：
    // 在途编辑可能被服务端响应覆盖；未知结果则必须先重新读取，不能制造另一版分歧。
    if (costResolveBusyRef.current || costResolveUnknownRef.current) {
      setErr({ message: costResolveUnknownRef.current
        ? "上一次解除冲突的保存结果未知。请先点「重新读取核对」，确认服务端版本后再修改。"
        : "正在保存解除冲突的修改，请等待服务端返回。" });
      return;
    }
    const next = fn(cur);
    if (next !== cur) updateDraftState(next);
  };
  const set = (k, v) => editCurrent((d) => ({ ...d, fields: { ...d.fields, [k]: v, ...(k === "cost" ? { costSource: "manual", costExplicit: true } : {}) } }));
  const setItem = (i, next) => editCurrent((d) => {
    const items = [...(d.fields.items || [])];
    items[i] = next;
    const fields = { ...d.fields, items };
    // m24193 ⑤：数量/单价改动后，系统推算出来的成本自动重算；原话明示或用户手填的金额绝不覆盖。
    const derived = fields.costSource === "derived" && !fields.costExplicit;
    if (derived && items.length === 1) {
      const it = items[0];
      const hasPricedQty = it.priced_qty != null && String(it.priced_qty).trim() !== "";
      const q = Number(hasPricedQty ? it.priced_qty : it.qty);
      const b = Number(it.buy_unit);
      if (Number.isFinite(q) && q > 0 && Number.isFinite(b) && b > 0) {
        fields.cost = (Math.round(q * b * 100) / 100).toFixed(2);
        fields.costSource = "derived";
      }
    }
    return { ...d, fields };
  });
  // m24193 ⑥：附加付款逐笔指定「核销哪张旧单」。金额相同的两张单绝不自动挑，必须用户点。
  const setExtra = (i, patch) => editCurrent((d) => {
    const extras = [...(d.fields.extraPayments || [])];
    extras[i] = { ...extras[i], ...patch };
    return { ...d, fields: { ...d.fields, extraPayments: extras } };
  });

  // m27015 A2：句中项目不存在/多候选时，在草稿卡上同页改选项目——走 update_draft 让服务端
  // 校验权限并解除「项目未定」标记；切项目会派生新草稿（switchedFrom），页面跟着切过去。
  const pickProject = async (pid) => {
    const cur = draftRef.current;
    if (!pid || !cur || confirmBusyRef.current || costResolveBusyRef.current || costResolveUnknownRef.current) return;
    setBusy(true); setErr(null);
    try {
      const r = await api("/api/ai", { method: "POST", body: { action: "update_draft", input: {
        draftId: cur.draftId,
        // 只有用户在项目选择器里明确选定，才允许解除 unknown/ambiguous；普通编辑不得清标记。
        patch: { projectId: pid, selectProject: true },
        expectedRevision: cur.revision ?? null,
      } } });
      const fields = { ...r.fields };
      if (fields.accountId == null) fields.accountId = "";
      const nextPid = Number(r.projectId || fields.projectId || pid);
      selectionSeq.current += 1;
      const ctx = syncDraftProjectContext(fields, nextPid, { invalidate: false });
      const next = {
        draftId: r.draftId ?? cur.draftId, fields: ctx.fields,
        revision: r.revision ?? 1, evidence: cur.evidence,
        savedFields: cloneDraftFields(ctx.fields),
        projectId: ctx.pid || nextPid,
        contextChanged: ctx.switched,
      };
      updateDraftState(next);
      setDone(null);
    } catch (e) { setErr(e); }
    setBusy(false);
  };

  const f = draft?.fields;
  const costOnly = f?.kind === "cost_only";
  const income = f?.kind === "income" || f?.direction === "in";
  const isLot = f && (f.kind === "lot" || f.op === "advance" || f.op === "recovery");
  // P0②：与服务端同一套规则先算一遍——明细有冲突（单位错配/计价数量≤0/合计对不上）就不让点确认。
  const costCentForCheck = f && (f.cost || f.amount) ? Math.round(Number(f.cost || f.amount) * 100) : null;
  const lineCheck = f && !isLot ? validateLines(f.items, Number.isFinite(costCentForCheck) ? costCentForCheck : null) : { issues: [] };
  const lineIssues = lineCheck.issues || [];
  const canConfirm = f && f.businessDate && !f.costConflict && lineIssues.length === 0
    && draft?.state !== "discarded"
    // m27015 A2：句中点名的项目不存在（projectUnknown）或有多个候选（projectAmbiguous）时，
    // 用户还没选定记到哪个项目——禁止确认，先在草稿里选项目。
    && !f.projectUnknown && !f.projectAmbiguous && !f.splitRequired
    && (isLot
    ? (f.op && f.amount && f.accountId && f.lotId)
    : (costOnly
      ? (f.cost || f.amount)
        // 只确认成本时没有主付款账户；每笔附加付款仍必须单独选定账户，
        // 否则服务端会在写库前拒绝。已付款主单的附加付款可继承主账户。
        && (!(f.extraPayments || []).length
          || (f.extraPayments || []).every((e) => e && (e.accountId ?? f.accountId)))
      : (f.amount && f.accountId && (!income || f.direction === "in"))));
  // 与服务端 conflictResolution 同一口径：必须相对最近一次服务端保存的 base，
  // 实际改动过财务字段且明细校验通过；只改描述/账户、改回原值或空勾选都不能解除。
  const costConflictDirty = !!f?.costConflict && hasConflictFinancialChange(draft);
  const canResolveCostConflict = !!f?.costConflict
    && costConflictDirty
    && lineIssues.length === 0
    && !busy
    && !conflict
    && !confirmRetry
    && !costResolveUnknown;

  const resolveCostConflict = async () => {
    const cur = draftRef.current;
    if (!cur || !cur.fields?.costConflict || confirmBusyRef.current
      || confirmRetryRef.current || costResolveBusyRef.current || costResolveUnknownRef.current) return;
    if (!hasConflictFinancialChange(cur)) {
      setErr({ message: "请先实际修改产生冲突的金额、数量、明细或其他财务字段；只改描述/账户或直接勾选不能解除冲突。" });
      return;
    }
    const costRaw = cur.fields.cost ?? cur.fields.amount;
    const costCent = costRaw != null && costRaw !== "" ? Math.round(Number(costRaw) * 100) : null;
    const checked = validateLines(cur.fields.items, Number.isFinite(costCent) ? costCent : null);
    if ((checked.issues || []).length) {
      setErr({ message: "明细校验仍有问题，请先按提示修正后再解除冲突。" });
      return;
    }
    const patch = { ...cur.fields };
    // 项目未定标记与冲突标记都不通过本次 patch 提交：服务端会保留 base 中的标记，
    // 只有明确的项目选择/满足条件的 resolveCostConflict 才能分别解除。
    delete patch.projectUnknown;
    delete patch.projectAmbiguous;
    delete patch.selectProject;
    delete patch.resolveCostConflict;
    delete patch.costConflict;
    // 解除冲突不是切项目；不要携带 projectId 触发“必须明确选择项目”的服务端守卫。
    delete patch.projectId;
    const input = {
      draftId: cur.draftId,
      // 提交当前完整字段，保证服务端能看到本次财务变化。
      patch,
      resolveCostConflict: true,
      expectedRevision: cur.revision ?? null,
    };
    const my = ++costResolveSeq.current;
    const mySelection = selectionSeq.current;
    costResolveBusyRef.current = true;
    setBusy(true); setErr(null); setConflict(null); setCostResolveMsg("");
    try {
      const r = await api("/api/ai", { method: "POST", body: { action: "update_draft", input } });
      const now = draftRef.current;
      if (my !== costResolveSeq.current || mySelection !== selectionSeq.current
        || !now || now.draftId !== cur.draftId) return;
      const fields = { ...r.fields };
      if (fields.accountId == null) fields.accountId = "";
      const revision = r.revision ?? ((Number(now.revision) || 0) + 1);
      updateDraftState({
        ...now,
        draftId: r.draftId ?? now.draftId,
        projectId: r.projectId ?? now.projectId,
        fields,
        savedFields: cloneDraftFields(fields),
        revision,
        state: r.state || now.state || "editing",
      });
      costResolveUnknownRef.current = null;
      setCostResolveUnknown(null);
      setCostResolveMsg(fields.costConflict
        ? "服务端仍保留成本冲突，请继续按原话核对并修正财务字段。"
        : `已按当前核对后的账目解除冲突并保存（v${revision}）。请继续核对其他字段，再确认入账。`);
    } catch (e) {
      const now = draftRef.current;
      if (my !== costResolveSeq.current || mySelection !== selectionSeq.current
        || !now || now.draftId !== cur.draftId) return;
      const prePost = e.status && e.status < 500 && e.code !== "ALREADY_DECIDED";
      if (prePost) {
        // VERSION/校验错误发生在写入前：没有未知保存结果，可在读取/修正后重新操作。
        costResolveUnknownRef.current = null;
        setCostResolveUnknown(null);
        if (e.code === "VERSION" || e.code === "DRAFT_SUPERSEDED") {
          setConflict({ code: e.code, draftId: cur.draftId });
        }
      } else {
        // 网络/5xx/ALREADY_DECIDED：无法判断是否已保存。保留同一请求仅供核对，
        // 不提供“按原请求重试”，更不能在未知结果上盲目再次 update_draft。
        costResolveUnknownRef.current = input;
        setCostResolveUnknown(input);
      }
      setErr(e);
    } finally {
      if (my === costResolveSeq.current) {
        costResolveBusyRef.current = false;
        setBusy(false);
      }
    }
  };

  const executeConfirm = async (input) => {
    if (confirmBusyRef.current || costResolveBusyRef.current || costResolveUnknownRef.current) return;
    confirmBusyRef.current = true;
    setBusy(true); setErr(null); setConflict(null);
    try {
      const r = await api("/api/ai", { method: "POST", body: { action: "confirm", input } });
      confirmRetryRef.current = null;
      setConfirmRetry(null);
      clearDraft();
      // 兼容直接回执与 { receipt } 包装；保留顶层字段和完整 receipts/extraReceipts。
      const receipt = r.receipt ? { ...r, ...r.receipt } : { ...r };
      receipt.revision = r.revision ?? receipt.revision;
      if (receipt.projectId == null) receipt.projectId = Number(input.fields.projectId) || null;
      setDone(receipt); setText(""); setUnlinkMsg(null);
    } catch (e) {
      // 网络/5xx/ALREADY_DECIDED 时无法确定是否已落账：保留同一份 draftId+revision+fields，
      // 只允许原请求重试。VERSION/SUPERSEDED/校验错误发生在落账前，可放弃重试并核对版本。
      // VERSION/SUPERSEDED 是服务端在落账前拒绝；ALREADY_DECIDED/网络错误/5xx 则无法确定结果，
      // 必须保留同一请求，优先靠同 revision+同 fields 回放，或读取草稿/回执核对。
      const prePost = e.status && e.status < 500 && e.code !== "ALREADY_DECIDED";
      if (prePost) {
        confirmRetryRef.current = null;
        setConfirmRetry(null);
        if (e.code === "VERSION" || e.code === "DRAFT_SUPERSEDED") {
          setConflict({ code: e.code, draftId: input.draftId });
        }
      } else {
        confirmRetryRef.current = input;
        setConfirmRetry(input);
      }
      setErr(e);
    } finally {
      confirmBusyRef.current = false;
      setBusy(false);
    }
  };

  const confirm = async (override) => {
    const cur = draftRef.current;
    if (!cur || confirmBusyRef.current) return;
    if (confirmRetryRef.current) {
      setErr({ message: "上一次确认结果未知，可能已经入账。请使用「按原内容重试确认」，或先核对草稿状态；不能修改字段后重新提交。" });
      return;
    }
    const f = { ...(cur.fields || {}), ...(override || {}) };
    if (f.accountId !== "" && f.accountId != null) f.accountId = Number(f.accountId);
    // P0②：提交时带草稿实际归属项目（跨项目记账时与页面项目不同），服务端校验一致。
    f.projectId = Number(f.projectId != null && f.projectId !== "" ? f.projectId : (cur.projectId || projectIdRef.current));
    // C1：同一 revision + 同一 fields 的丢响应重试由服务端回放原回执；改字段不是重试，必须先核对。
    await executeConfirm({ draftId: cur.draftId, fields: f, expectedRevision: cur.revision ?? null });
  };

  const retryConfirmation = async () => {
    const input = confirmRetryRef.current;
    if (!input || confirmBusyRef.current) return;
    await executeConfirm(input);
  };

  const reconcileDraft = async (forceServer = false) => {
    const cur = draftRef.current;
    if (!cur || confirmBusyRef.current || costResolveBusyRef.current) return;
    const checkingCostResolve = !!costResolveUnknownRef.current;
    const mySelection = selectionSeq.current;
    setBusy(true); setErr(null);
    try {
      const r = await api("/api/ai", { method: "POST", body: { action: "get_draft", input: { draftId: cur.draftId, projectId: projectIdRef.current } } });
      // 读取期间用户已主动切项目/打开别的草稿：旧读取不能复活已清理的 draftRef。
      if (mySelection !== selectionSeq.current || draftRef.current?.draftId !== cur.draftId) return;
      if (r.receipt || r.state === "confirmed") {
        const receipt = r.receipt ? { ...r.receipt, revision: r.revision ?? r.receipt.revision } : r;
        confirmRetryRef.current = null;
        setConfirmRetry(null);
        costResolveUnknownRef.current = null;
        setCostResolveUnknown(null);
        clearDraft();
        setDone(receipt);
        return;
      }
      if (r.state === "discarded") {
        const next = { ...cur, state: "discarded", supersededBy: r.supersededBy ?? null, revision: r.revision ?? cur.revision };
        updateDraftState(next);
        confirmRetryRef.current = null;
        setConfirmRetry(null);
        costResolveUnknownRef.current = null;
        setCostResolveUnknown(null);
        setConflict({ code: "DRAFT_SUPERSEDED", draftId: cur.draftId, supersededBy: r.supersededBy ?? null });
        return;
      }
      if (!forceServer && (r.revision !== cur.revision || JSON.stringify(r.fields) !== JSON.stringify(cur.fields))) {
        setConflict({ code: "VERSION", draftId: cur.draftId, serverRevision: r.revision, serverFields: r.fields });
        return;
      }
      const fields = { ...r.fields };
      if (fields.accountId == null) fields.accountId = "";
      const ctx = syncDraftProjectContext(fields, r.projectId ?? fields.projectId ?? draftProjectOf(cur), { invalidate: false });
      const next = {
        ...cur, fields: ctx.fields,
        projectId: ctx.pid || draftProjectOf(cur),
        contextChanged: ctx.switched,
        savedFields: cloneDraftFields(ctx.fields),
        revision: r.revision, state: r.state || "editing",
      };
      updateDraftState(next);
      confirmRetryRef.current = null;
      setConfirmRetry(null);
      setConflict(null);
      if (checkingCostResolve) {
        costResolveUnknownRef.current = null;
        setCostResolveUnknown(null);
        setCostResolveMsg(fields.costConflict
          ? `已重新读取：服务端仍是 v${r.revision}，本次解除请求未保存。请核对当前财务字段后重新点击解除；不会自动覆盖服务端内容。`
          : `已重新读取：冲突已在服务端解除并保存为 v${r.revision}，可以继续核对后确认。`);
      }
    } catch (e) { setErr(e); }
    finally { setBusy(false); }
  };

  const discard = async () => {
    const cur = draftRef.current;
    if (!cur || confirmBusyRef.current || confirmRetryRef.current) return;
    try { await api("/api/ai", { method: "POST", body: { action: "discard", input: { draftId: cur.draftId } } }); } catch {}
    clearDraft();
  };

  // 另一标签页改选项目后，旧草稿会被服务端废弃并派生新草稿；显式打开它，不能继续确认旧 id。
  const openReplacementDraft = async () => {
    const replacementId = conflict?.supersededBy;
    if (!replacementId || confirmBusyRef.current) return;
    setBusy(true); setErr(null);
    try {
      const r = await api("/api/ai", { method: "POST", body: { action: "get_draft", input: { draftId: replacementId } } });
      if (!r.fields) throw new Error("新草稿内容读取失败，请刷新后从草稿链接打开");
      const fields = { ...r.fields };
      if (fields.accountId == null) fields.accountId = "";
      const nextPid = draftProjectOf(r) || draftProjectOf(fields);
      if (nextPid) selectionSeq.current += 1;
      const ctx = syncDraftProjectContext(fields, nextPid, { invalidate: false });
      updateDraftState({
        draftId: replacementId, fields: ctx.fields, revision: r.revision ?? 1,
        savedFields: cloneDraftFields(ctx.fields), contextChanged: ctx.switched,
        state: r.state || "editing", evidence: draftRef.current?.evidence, projectId: ctx.pid || nextPid,
      });
      costResolveUnknownRef.current = null;
      setCostResolveUnknown(null);
      setCostResolveMsg("");
      setConflict(null);
    } catch (e) { setErr(e); }
    finally { setBusy(false); }
  };

  // 主单业务号/项目优先取主回执；专户旧响应没有 receipts 时退回顶层。
  const doneMainReceipt = done ? ((done.receipts || []).find((r) => r.slot === "main") || null) : null;
  const doneProjectId = Number(done?.projectId ?? doneMainReceipt?.projectId) || Number(draftProjectOf(draft)) || Number(projectIdRef.current) || 0;
  const doneBusinessNo = done?.businessNo || doneMainReceipt?.businessNo || "";
  const doneReceipts = done ? (done.receipts || done.extraReceipts || []) : [];
  const SOURCE_LABEL = { model: "外部模型", mock: "本地规则（未启用外部模型）", fallback: "外部模型失败，已回退本地规则解析" };
  const EXAMPLES = [
    { label: "买材料", text: "2025年10月18号买了防堵网1张，花了20元，给了项目部测试甲签收，地下车库来用的，结算单价95元" },
    { label: "未付款·只确认成本", text: "2025年10月18号，地库排水用铜电线，规格3*4平方，100米，进货单价10.10元，进货金额1010.00元，交付单价13.60元，结算金额1360.00元" },
    { label: "人工/台班", text: "11月3日挖机台班3小时花了600元" },
  ];
  return (
    <div className="wrap">
      <TopBar title="一句话记账" />
      {!draft && !done && (
        <div className="panel">
          <label>原话（例：11月3日买结构胶2支花了25元）</label>
          <label>当前项目（可在本页切换，切换后重新解析）</label>
          <select data-testid="record-project" value={projectId || ""} onChange={(e) => {
            changePageProject(Number(e.target.value) || 0);
          }}>
            <option value="">请选择项目</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <textarea data-testid="record-text" rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="说一句话，先出草稿，确认后才扣款" />
          <div className="chips" data-testid="record-examples">
            <span className="chips-label">快捷示例（点击填入）：</span>
            {EXAMPLES.map((x) => (
              <button key={x.label} type="button" className="chip" data-testid={`example-${x.label}`} onClick={() => setText(x.text)}>{x.label}</button>
            ))}
          </div>
          {/* m21307 §5：有草稿时这里执行「确认记账」命令，而不是把命令再解析成新业务 */}
          <button className="primary" data-testid="record-parse" disabled={!text.trim() || busy} onClick={() => submit()}>{draft ? (busy ? "处理中…" : "执行") : (busy ? "解析中…" : "生成草稿")}</button>
        </div>
      )}
      {draft && (
        <div className="panel" data-testid="draft-panel">
          <h3>草稿（可编辑，未入账）</h3>
          <p className="hint" data-testid="draft-project">📁 页面项目：{projectName || "（未选择）"}</p>
          <p className="hint" data-testid="draft-context-project">草稿项目 ID：{Number(f?.projectId ?? draft?.projectId ?? projectId) || "—"}；当前账户/分类目录：{projectName || "（未选择）"}</p>
          {draft.contextChanged ? (
            <p className="warn" data-testid="draft-context-switched">已按草稿实际项目切换账户、分类和专户目录；原项目的账户、分类、专户、原单、预付选择已清除，请重新核对选择。</p>
          ) : null}
          {f && f.projectId && Number(f.projectId) !== Number(projectId) ? (
            <p className="warn" data-testid="draft-final-project">⚠️ 本笔最终记到「{(projects.find((x) => x.id === Number(f.projectId)) || {}).name || ("项目" + f.projectId)}」（与页面项目不同，按草稿项目锁定）</p>
          ) : null}
          {/* m27015 A2：句中点名的项目不存在 → 同页改选后才能确认，绝不静默落到页面项目。 */}
          {f && f.projectUnknown ? (
            <div className="panel" data-testid="draft-project-unknown" style={{ borderColor: "#b33" }}>
              <p className="err-code">记录里点名的项目「{f.projectUnknown.name ?? (f.projectUnknown.projectId != null ? "项目" + f.projectUnknown.projectId : "未指名")}」不存在，本笔还没有入账项目。</p>
              <label>本笔记到哪个项目（必选）</label>
              <select data-testid="draft-project-pick" value="" onChange={(e) => pickProject(Number(e.target.value))}>
                <option value="">请选择项目</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
          ) : null}
          {/* m27015 A2：句中点名的项目匹配多个候选 → 同页选定后才能确认。 */}
          {f && f.projectAmbiguous ? (
            <div className="panel" data-testid="draft-project-ambiguous" style={{ borderColor: "#b33" }}>
              <p className="err-code">记录里点名的项目「{f.projectAmbiguous.name ?? "未指名"}」匹配到多个项目，请选定一个：</p>
              {(f.projectAmbiguous.candidates || []).map((c) => (
                <button key={c.key ?? c.id} type="button" data-testid={`draft-project-option-${c.id ?? c.key}`} style={{ display: "block", margin: "4px 0" }} onClick={() => pickProject(Number(c.projectId ?? c.id ?? (String(c.key || "").match(/(\d+)$/)?.[1] || 0)))}>记到「{c.name}」</button>
              ))}
            </div>
          ) : null}
          {f && f.splitRequired ? (
            <div className="panel" data-testid="draft-split-required" style={{ borderColor: "#b33" }}>
              <p className="err-code">{f.splitRequired.message || "一句话里检测到第二笔采购，不能合并确认。"}</p>
              <p className="hint">请把第二笔采购拆成单独一句话重新记账；当前草稿不会丢失，也不能通过改选项目或清空标记绕过。</p>
            </div>
          ) : null}
          <p className="hint" data-testid="draft-meta">草稿 #{draft.draftId}{draft.revision ? ` · 版本 v${draft.revision}` : ""}</p>
          <p className="hint" data-testid="draft-local-edit-note">普通字段修改先暂存在本页，点「确认入账」时随完整 fields 和当前版本一起提交；只有明确选择项目会立即调用 update_draft。</p>
          {/* m21307 §5：文字入口也支持手输命令（「确认记账」/「只记成本」），
              命令作用于当前草稿并携带页面上已编辑的字段；不会被解析成新业务。 */}
          <label>对这条草稿下命令（可选：确认记账 / 只记成本）</label>
          <div className="row">
            <input data-testid="draft-cmd" value={cmd} onChange={(e) => setCmd(e.target.value)} placeholder="输入命令后回车"
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); runCmd(); } }} />
            <button data-testid="draft-cmd-run" onClick={runCmd}>执行命令</button>
          </div>

          <p className="hint" data-testid="draft-evidence">
            解析来源：{SOURCE_LABEL[draft.evidence?.parseSource] || draft.evidence?.parseSource || "—"}
            {draft.evidence?.parseReason && draft.evidence?.parseReason !== "ok" ? `（${draft.evidence.parseReason}）` : ""}
            {draft.evidence?.modelVersion ? ` · 模型 ${draft.evidence.modelVersion}` : ""}
            {draft.evidence?.requestId ? ` · 请求 ${draft.evidence.requestId}` : ""}
          </p>
          {isLot ? (
            <>
              <label>专户动作</label>
              <div className="seg">
                <button className={f.op === "advance" || !f.op ? "on" : ""} data-testid="draft-lot-advance" onClick={() => set("op", "advance")}>专户付出</button>
                <button className={f.op === "recovery" ? "on" : ""} data-testid="draft-lot-recovery" onClick={() => set("op", "recovery")}>专户收回</button>
              </div>
              <label>{f.op === "recovery" ? "收回金额（元）" : "付出金额（元）"}</label>
              <input data-testid="draft-lot-amount" inputMode="decimal" value={f.amount || ""} onChange={(e) => set("amount", e.target.value)} placeholder="待确认" />
              <label>付款账户（必选）</label>
              <select data-testid="draft-lot-account" value={f.accountId ?? ""} onChange={(e) => set("accountId", e.target.value)}>
                <option value="">请选择账户</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
              <label>挂哪个专户（保证金/借款）</label>
              <select data-testid="draft-lot-lot" value={f.lotId ?? ""} onChange={(e) => { const lot = lots.find((l) => l.id === Number(e.target.value)); set("lotId", e.target.value); if (lot) set("lotName", `${lot.counterparty}·${lot.lot_no}`); }}>
                <option value="">请选择专户</option>
                {lots.map((l) => <option key={l.id} value={l.id}>{l.counterparty} · {l.lot_no}（{l.kind === "deposit" ? "保证金" : "借款"}，未回收 {fmtCent(l.outstanding_cent)}）</option>)}
              </select>
              {lots.length === 0 && <p className="hint" data-testid="draft-no-lot">当前项目没有专户，请主管理在「系统管理」先建保证金/借款专户。</p>}
              <p className="hint" data-testid="draft-lot-hint">保证金/借款不计成本、不计可用资金，只跟踪往来；收回不得超过未回收额。</p>
            </>
          ) : (
          <>
          <label>方向</label>
          <div className="seg">
            <button className={f.direction === "out" ? "on" : ""} onClick={() => set("direction", "out")}>支出</button>
            <button className={f.direction === "in" ? "on" : ""} onClick={() => set("direction", "in")}>收入</button>
          </div>
          <label>入账方式</label>
          <div className="seg">
            <button className={costOnly ? "on" : ""} data-testid="draft-kind-cost" onClick={() => set("kind", "cost_only")}>未付款·只确认成本</button>
            <button className={!costOnly ? "on" : ""} data-testid="draft-kind-paid" onClick={() => set("kind", "expense")}>已付款</button>
          </div>
          {costOnly ? (
            <>
              <label>成本金额（进货金额，元）</label>
              <input data-testid="draft-cost" inputMode="decimal" value={f.cost || f.amount || ""} onChange={(e) => set("cost", e.target.value)} />
              <p className="hint" data-testid="draft-pay-pending">句中没有付款事实：实付金额与付款账户待确认，确认后只确认成本、不动现金。</p>
            </>
          ) : (
            <>
              <label>实付金额（元）</label>
              <input data-testid="draft-amount" inputMode="decimal" value={f.amount} onChange={(e) => set("amount", e.target.value)} placeholder="待确认" />
              <label>付款账户（必选，只列你有权限的账户）</label>
              <select data-testid="draft-account" value={f.accountId ?? ""} onChange={(e) => set("accountId", e.target.value)}>
                <option value="">请选择账户</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
              {accounts.length === 0 && <p className="hint" data-testid="draft-no-account">当前项目没有你可用的付款账户，请联系主管理建账户并授权。</p>}
            </>
          )}
          <label>业务日期</label>
          <input data-testid="draft-date" type="date" value={f.businessDate}
            onChange={(e) => { set("businessDate", e.target.value); set("dateFilledFromHint", false); }} />
          {f.dateFilledFromHint && (
            <p className="hint" data-testid="draft-date-hint">句里没说日期，已填「今天」供核对，可直接改成实际业务日期。</p>
          )}
          <label>类别（可留空→待分类）</label>
          <select data-testid="draft-category" value={f.category || ""} onChange={(e) => set("category", e.target.value)}>
            <option value="">待分类</option>
            {categories.filter((c) => c.code !== "unclassified").map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
          </select>
          {f.categoryHint && <p className="hint" data-testid="draft-category-hint">按项目分类建议：{f.categoryHint}（界面简称「{f.category}」，请核对所关联的明细分类）</p>}
          {(f.items || []).length > 0 && (
            <div data-testid="draft-items">
              <label>材料明细（可核对编辑）</label>
              {f.items.map((it, i) => <ItemEditor key={i} item={it} index={i} onChange={setItem} />)}
            </div>
          )}
          <label>摘要</label>
          <input data-testid="draft-desc" value={f.description || ""} onChange={(e) => set("description", e.target.value)} />
          {/* m24193 ⑥：一句话里的第二笔付款要能逐笔核销到旧单；金额相同的单必须用户选。 */}
          {Array.isArray(f.extraPayments) && f.extraPayments.length > 0 && (
            <div data-testid="draft-extra-payments">
              <label>句中其它付款（逐笔核对）</label>
              {f.extraPayments.map((e, i) => (
                <div className="panel" key={i} data-testid={`draft-extra-${i}`}>
                  <p data-testid={`draft-extra-text-${i}`}>
                    {e.quote || e.text || "另一笔付款"} · {e.amount} 元 · 付款日 {e.payDate || e.businessDate || "—"}
                    {e.payee ? ` · 收款方 ${e.payee}` : ""}{e.repayOld ? " · 还旧欠" : ""}
                  </p>
                  <label>这笔付款的账户{costOnly ? "（必选）" : "（留空则用主单账户）"}</label>
                  <select data-testid={`draft-extra-account-${i}`}
                    value={e.accountId ?? (costOnly ? "" : (f.accountId ?? ""))}
                    onChange={(ev) => setExtra(i, { accountId: ev.target.value ? Number(ev.target.value) : "" })}>
                    <option value="">{costOnly ? "请选择账户" : "同主单账户"}</option>
                    {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                  {costOnly && !(e.accountId ?? f.accountId) && (
                    <p className="hint" data-testid={`draft-extra-account-required-${i}`}>主单只确认成本、不动现金；这笔附加付款必须单独选付款账户。</p>
                  )}
                  {e.repayOld && (
                    <>
                      <label>核销哪张原单（金额相同的单必须你来选）</label>
                      <select data-testid={`draft-extra-target-${i}`} value={e.linkTargetEventId ?? ""}
                        onChange={(ev) => setExtra(i, { linkTargetEventId: ev.target.value ? Number(ev.target.value) : null })}>
                        <option value="">不核销（只按本次付款入账）</option>
                        {openDocs.map((d) => (
                          <option key={d.eventId} value={d.eventId}>
                            {d.businessDate} · {d.counterparty || d.payee || "无往来方"} · 欠 {fmtCent(d.payableCent)} · {d.businessNo}
                          </option>
                        ))}
                      </select>
                      {openDocs.length === 0 && (
                        <p className="hint" data-testid={`draft-extra-nodocs-${i}`}>
                          本项目没有找到该往来方未结清的原单：这笔只按付款入账，不关联旧单。
                        </p>
                      )}
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
          {/* m24193 ⑥：「还有多少预付款可以抵扣」要能在页面直接抵到本笔，只写关联、不新增现金。 */}
          {prepaySources.length > 0 && (
            <div data-testid="draft-prepay">
              <label>用预付款抵扣本笔（可选）</label>
              <p className="hint" data-testid="draft-prepay-avail">
                本项目还有 {prepaySources.map((s) => `${s.businessDate} ${fmtCent(s.unappliedCent)}`).join("、")} 的预付款可用。
              </p>
              <select data-testid="draft-prepay-source" value={f.prepayApply?.sourceCashLineId ?? ""}
                onChange={(ev) => set("prepayApply", ev.target.value ? { ...(f.prepayApply || {}), sourceCashLineId: Number(ev.target.value) } : null)}>
                <option value="">不抵扣</option>
                {prepaySources.map((s) => (
                  <option key={s.cashLineId} value={s.cashLineId}>
                    {s.businessDate} · 可用 {fmtCent(s.unappliedCent)} · {s.businessNo}
                  </option>
                ))}
              </select>
              {f.prepayApply?.sourceCashLineId != null && (
                <input data-testid="draft-prepay-amount" inputMode="decimal" placeholder="抵扣金额（元）"
                  value={f.prepayApply.amount ?? ""}
                  onChange={(ev) => set("prepayApply", { ...f.prepayApply, amount: ev.target.value })} />
              )}
            </div>
          )}
          </>
          )}
          {confirmRetry && (
            <div className="panel" data-testid="draft-confirm-unknown" style={{ borderColor: "#b8860b" }}>
              <p className="err-code">确认请求的结果暂不能确定。请先按原内容重试，或查询草稿/回执；不要改金额后重新入账。</p>
              <div className="row">
                <button className="primary" data-testid="draft-confirm-retry" disabled={busy} onClick={retryConfirmation}>按原内容重试确认</button>
                <button data-testid="draft-reconcile" disabled={busy} onClick={() => reconcileDraft(false)}>查询是否已入账</button>
              </div>
            </div>
          )}
          {conflict && (
            <div className="panel" data-testid="draft-conflict" style={{ borderColor: "#b33" }}>
              {conflict.code === "DRAFT_SUPERSEDED" || draft?.state === "discarded" ? (
                <>
                  <p className="err-code">该草稿已因切换项目被废弃，不能再确认。请打开服务端派生的新草稿核对后入账。</p>
                  {conflict.supersededBy && (
                    <button className="primary" data-testid="draft-open-replacement" disabled={busy} onClick={openReplacementDraft}>打开新项目草稿 #{conflict.supersededBy}</button>
                  )}
                </>
              ) : (
                <>
                  <p className="err-code">草稿版本冲突：服务端已是 v{conflict.serverRevision ?? "?"}，当前页面基于 v{draft?.revision ?? "?"}。为避免覆盖另一标签页的修改，本次没有提交。</p>
                  {conflict.serverFields && (
                    <p className="hint" data-testid="draft-server-fields">
                      服务端内容：{conflict.serverFields.sourceText || conflict.serverFields.description || "（无原话）"}
                      {conflict.serverFields.amount ? ` · 实付 ${conflict.serverFields.amount}` : ""}
                      {conflict.serverFields.cost ? ` · 成本 ${conflict.serverFields.cost}` : ""}
                    </p>
                  )}
                  <div className="row">
                    <button data-testid="draft-reconcile" disabled={busy} onClick={() => reconcileDraft(false)}>重新读取核对</button>
                    <button className="primary" data-testid="draft-use-server" disabled={busy} onClick={() => reconcileDraft(true)}>采用服务端内容并继续</button>
                  </div>
                </>
              )}
            </div>
          )}
          <Err e={err} />
          {/* P0②：明细冲突就地提示并阻止确认（服务端还会再拦一次） */}
          {f && f.costConflict && (
            <div className="panel" data-testid="draft-cost-conflict" style={{ borderColor: "#b33" }}>
              <p className="err-code">{f.costConflict.reason === "discount" ? "优惠后的采购金额不明确，不能按已付清入账：" : f.costConflict.reason === "remaining_settlement" ? "尾款与前手付款/预付抵扣无法对账，不能入账：" : f.costConflict.reason === "workday_quantity" ? "工日数量或人工总成本不明确，不能入账：" : f.costConflict.reason === "unit_mismatch" ? "机械数量与成本单价的单位不一致，不能入账：" : "采购口径自相矛盾，不能入账："}</p>
              <p className="err-code" data-testid="draft-cost-conflict-text">
                {f.costConflict.reason === "discount"
                  ? `原话提到优惠/折扣，且写入的合计 ${f.costConflict.stated ?? "?"} 元与「数量 × 单价」算出的 ${f.costConflict.computed ?? "?"} 元不一致。请核对优惠金额、实际成本与实付金额后再确认，系统不会自行猜测优惠口径。`
                  : f.costConflict.reason === "remaining_settlement"
                    ? "只识别到「剩余/尾款已付清」，但没有可核对的本单前手付款或预付抵扣，无法证明总成本与实付金额一致。请补充前手付款、预付抵扣或明确的总金额；不要直接把尾款当成全部实付。"
                    : f.costConflict.reason === "workday_quantity"
                      ? "「人数」不是「工日数」。请把原话改成明确的总工日数（如「2工日，每工日300元」），或补充明确的人工总成本（如「人工费600元」）后重新解析；不能用部分付款额冒充总成本。"
                      : f.costConflict.reason === "unit_mismatch"
                        ? `机械工作时间的单位是「${f.costConflict.stated || "?"}」，成本单价却按「${f.costConflict.computed || "?"}」计算。小时与台班没有默认换算率，不能直接相乘；请改成同单位单价或补充明确的总机械费后重新解析。`
                        : <>采购买入写明的合计 {f.costConflict.stated ?? "?"} 元，与「数量 × 单价」算出的 {f.costConflict.computed ?? "?"} 元不一致。请核对数量、单价与合计后修改草稿。</>}
              </p>
              <p className="hint">系统不替你猜优惠、金额、工日或归属。请先直接修改上方金额、数量、单价或明细，核对原话后再由你明确解除；只改描述/账户或空勾选不能解除。</p>
              <div className="row">
                <button
                  className="primary"
                  data-testid="draft-resolve-cost-conflict"
                  disabled={!canResolveCostConflict}
                  onClick={resolveCostConflict}
                >{busy ? "正在保存解除…" : "我已核对原话/金额，按当前修正后的账目解除冲突并保存"}</button>
                {costResolveUnknown && (
                  <button data-testid="draft-cost-resolve-reconcile" disabled={busy} onClick={() => reconcileDraft(false)}>重新读取核对</button>
                )}
              </div>
              <p className="hint" data-testid="draft-cost-conflict-gate">
                {costResolveUnknown
                  ? "上一次解除请求的结果未知，可能已经保存。请先重新读取草稿核对；在确认服务端版本前，不会再次发送同一修改。"
                  : conflict
                    ? "请先处理上方版本冲突；重新读取或明确采用服务端内容后，再决定是否解除。"
                    : !costConflictDirty
                      ? "尚未检测到相对上次服务端保存版本的财务字段变化。请先实际修改金额、成本、数量、明细或其他财务字段；改回原值后也不能解除。"
                      : lineIssues.length > 0
                        ? "财务字段已有修改，但明细校验仍未通过。请先修正上方列出的明细问题，再解除冲突。"
                        : "已检测到财务字段修改且明细校验通过。此操作会先保存当前完整草稿字段并递增版本，不会直接入账；保存成功后仍需你确认。"}
              </p>
              {costResolveUnknown && (
                <p className="err-code" data-testid="draft-cost-resolve-unknown">保存请求超时或服务端结果不明，不能判断是否已解除。请重新读取草稿；不要盲目重复提交。</p>
              )}
            </div>
          )}
          {/* 解除成功后 f.costConflict 会消失，因此结果提示必须放在冲突面板外。 */}
          {costResolveMsg && <p className="hint" data-testid="draft-cost-resolve-message">{costResolveMsg}</p>}
          {lineIssues.length > 0 && (
            <div className="panel" data-testid="draft-line-issues" style={{ borderColor: "#b33" }}>
              <p className="err-code">明细有冲突，不能入账：</p>
              {lineIssues.map((x, i) => (
                <p key={i} className="err-code" data-testid={`draft-line-issue-${i}`}>
                  {x.index != null ? `第 ${x.index + 1} 行 · ` : ""}{x.message}（{x.code}）
                </p>
              ))}
            </div>
          )}
          <div className="row">
            <button className="primary" data-testid="draft-confirm" disabled={busy || !canConfirm} onClick={() => confirm()}>{busy ? "入账中…" : costOnly ? "确认成本入账" : "确认入账"}</button>
            <button data-testid="draft-discard" onClick={discard}>丢弃</button>
          </div>
        </div>
      )}
      {done && (
        <div className="panel" data-testid="record-done">
          <h3>已入账</h3>
          <p data-testid="done-kind">业务号 {doneBusinessNo || "—"} · {
            // P1③：统一文案——「确认成本」是本次操作，「付款待核实 / 未付款 / 已付款」是独立状态。
            done.kind === "cost_only"
              ? `成本已确认 · ${done.payStatus === "unpaid" ? "未付款" : "付款待核实"}`
              : done.kind === "income" ? "收入" : "已付款"
          } {fmtCent(done.amountCent)}</p>
          {done.kind === "cost_only" && <p className="hint" data-testid="done-no-cash">本次只确认成本，未产生现金流水。</p>}
          {/* m21307 §11/§17：一句话可能含多笔独立业务，回执必须逐笔给业务号可核对，不能只显示主笔。 */}
          {doneReceipts.length > 0 && (
            <ul className="hint" data-testid="done-receipts">
              {doneReceipts.map((r, i) => (
                <li key={r.slot || r.eventId || r.businessNo || i} data-testid={`done-receipt-${r.slot || r.businessNo || i}`}>
                  {r.slot === "main" ? "本笔" : r.role === "payment" ? "附加付款" : r.role === "prepay_apply" ? "预付抵扣（原单）" : "附加业务"}：业务号 {r.businessNo || "—"}
                  {r.amountCent != null && (r.role !== "main" || r.amountCent > 0) ? ` · ${fmtCent(r.amountCent)}` : ""}
                  {r.linkedToEventId != null ? " · 已核销旧单" : ""}
                  {r.role === "prepay_apply" && r.payableCent != null ? ` · 本笔应付剩 ${fmtCent(r.payableCent)}` : ""}
                  {r.role === "prepay_apply" && r.linkId != null && (
                    <button data-testid={`done-unlink-${r.slot}`} style={{ marginLeft: 8 }} onClick={() => unlinkPrepay(r.linkId)}>解除抵扣</button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {unlinkMsg && <p className="hint" data-testid="done-unlink-msg">{unlinkMsg}</p>}
          {done.accountBalanceCent != null && <p>账户余额 {fmtCent(done.accountBalanceCent)}</p>}
          {done.classification?.method === "unclassified" && <p className="hint">已入待分类，可在待办中归类。</p>}
          <div className="row">
            <button className="primary" data-testid="done-next" onClick={() => { setDone(null); setUnlinkMsg(null); }}>再记一笔</button>
            {/* P1④：回执直接通往该笔明细——m27015 A3：跨项目记账时用回执里的实际项目，
                页面项目可能是「来源项目」，用它拼链接会查不到这笔账。 */}
            {doneBusinessNo && doneProjectId > 0 && (
              <button data-testid="done-view-entry" onClick={() => router.push(`/ledger?project=${doneProjectId}&bizno=${encodeURIComponent(doneBusinessNo)}`)}>查看本笔</button>
            )}
          </div>
        </div>
      )}
      {!draft && !done && <Err e={err} />}
    </div>
  );
}

export default function RecordPage() {
  return <Suspense fallback={<div className="wrap">加载中…</div>}><RecordInner /></Suspense>;
}
