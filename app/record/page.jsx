"use client";
// 一句话记账：原话 → 服务端脱敏模型网关 → 可编辑草稿（entry_draft）→ 补付款账户 → 本人确认才扣款。
// 确认前余额不动；重复确认幂等（requestKey=draft/<id>）；老板只读。
// 工单整改：句中无付款事实→实付/账户待确认，可只确认成本（cost_only）；草稿展示并编辑材料明细；
// 展示本次请求的解析来源证据（requestId + parseSource + 回退原因）；不再自动选中首个账户。
import { useEffect, useState, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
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
  const params = useSearchParams();
  const router = useRouter();
  // P0②：项目上下文统一——URL param 优先，其次 localStorage，打开草稿时以草稿所属项目为准。
  const [projectId, setProjectId] = useState(() => Number(params.get("project") || 0));
  const draftParam = params.get("draft");
  const [text, setText] = useState("");
  const [cmd, setCmd] = useState("");             // m21307 §5：草稿面板上的命令输入（确认记账/只记成本）
  const [draft, setDraft] = useState(null);       // {draftId, fields, evidence}
  const [accounts, setAccounts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [lots, setLots] = useState([]);
  const [projectName, setProjectName] = useState("");
  const [projects, setProjects] = useState([]);  // m11808 Issue1：草稿顶部始终显示项目名
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [done, setDone] = useState(null);
  // m24193 ⑥：页面上要能「选旧单核销」和「用预付款抵扣」，不能只在接口里支持。
  const [openDocs, setOpenDocs] = useState([]);
  const [prepaySources, setPrepaySources] = useState([]);
  const today = new Date().toISOString().slice(0, 10);

  useEffect(() => {
    if (!loaded || !user || !projectId) return;
    api("/api/projects").then((d) => {
      setProjects(d.projects || []);
      const p = (d.projects || []).find((x) => x.id === projectId);
      setAccounts(p?.postableAccounts || []);
      setCategories(p?.categories || []);
      setProjectName(p?.name || "");
    }).catch(setErr);
    // 专户列表（保证金/借款）——记账命中 kind=lot 时反选挂哪个专户
    api("/api/accounts?project=" + projectId).then((d) => setLots(d.lots || [])).catch(() => {});
  }, [loaded, user, projectId]);

  // P0②：URL 没带 project 时回退 localStorage 记住的当前项目。
  useEffect(() => {
    if (!loaded || !user || projectId) return;
    const saved = Number(localStorage.getItem("jz-project") || 0);
    if (saved) setProjectId(saved);
  }, [loaded, user, projectId]);

  // E05/R05：从首页「继续」进入时按 draftId 恢复指定草稿（不新建替代）
  useEffect(() => {
    if (!loaded || !user || !projectId || !draftParam) return;
    api("/api/ai", { method: "POST", body: { action: "get_draft", input: { draftId: Number(draftParam) } } })
      .then((r) => {
        const fields = { ...r.fields };
        if (fields.accountId == null) fields.accountId = "";
        // P0②：草稿所属项目为准——恢复草稿时把当前项目切到草稿项目，并同步 localStorage。
        if (r.projectId && Number(r.projectId) !== projectId) {
          setProjectId(Number(r.projectId));
          localStorage.setItem("jz-project", String(r.projectId));
        }
        setDraft({ draftId: r.draftId, fields, evidence: null, revision: r.revision });
      })
      .catch(setErr);
  }, [loaded, user, projectId, draftParam]);

  // m24193 ⑥：草稿里有「另还旧欠」但还没指定核销哪张原单时，就把本项目未结清的原单列出来给用户选。
  // 金额相同的两张单绝不自动挑（服务端 AMBIGUOUS_TARGET 也会拦），必须用户点。
  useEffect(() => {
    const extras = draft?.fields?.extraPayments;
    if (!draft || !Array.isArray(extras) || !projectId) { setOpenDocs([]); return; }
    const need = extras.some((e) => e && e.repayOld && e.linkTargetEventId == null);
    if (!need) { setOpenDocs([]); return; }
    const who = extras.find((e) => e?.repayOld && e.linkTargetEventId == null)?.payee || draft.fields.recipient || "";
    api("/api/ai", { method: "POST", body: { action: "open_docs", input: { projectId, payee: who, limit: 10 } } })
      .then((r) => setOpenDocs(r.docs || [])).catch(() => setOpenDocs([]));
    
  }, [draft, projectId]);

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
  // m24193 ⑥：可抵扣的预付款（本项目还没用完的外付现金）。
  useEffect(() => {
    if (!draft || !projectId) { setPrepaySources([]); return; }
    api("/api/ai", { method: "POST", body: { action: "prepay_sources", input: { projectId } } })
      .then((r) => setPrepaySources(r.sources || [])).catch(() => setPrepaySources([]));
  }, [draft?.draftId, projectId, prepayBump]);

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
    setErr(null); setDone(null); setBusy(true);
    try {
      const r = await api("/api/ai", { method: "POST", body: { action: "record", input: { projectId, text, today } } });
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
      setDraft({
        draftId: r.draftId, fields,
        evidence: { requestId: r.requestId, parseSource: r.parseSource, parseReason: r.parseReason, modelVersion: r.modelVersion },
      });
    } catch (e) { setErr(e); }
    setBusy(false);
  };
  const set = (k, v) => setDraft((d) => ({ ...d, fields: { ...d.fields, [k]: v, ...(k === "cost" ? { costSource: "manual", costExplicit: true } : {}) } }));
  const setItem = (i, next) => setDraft((d) => {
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
  const setExtra = (i, patch) => setDraft((d) => {
    const extras = [...(d.fields.extraPayments || [])];
    extras[i] = { ...extras[i], ...patch };
    return { ...d, fields: { ...d.fields, extraPayments: extras } };
  });

  const f = draft?.fields;
  const costOnly = f?.kind === "cost_only";
  const isLot = f && (f.kind === "lot" || f.op === "advance" || f.op === "recovery");
  // P0②：与服务端同一套规则先算一遍——明细有冲突（单位错配/计价数量≤0/合计对不上）就不让点确认。
  const costCentForCheck = f && (f.cost || f.amount) ? Math.round(Number(f.cost || f.amount) * 100) : null;
  const lineCheck = f && !isLot ? validateLines(f.items, Number.isFinite(costCentForCheck) ? costCentForCheck : null) : { issues: [] };
  const lineIssues = lineCheck.issues || [];
  const canConfirm = f && f.businessDate && !f.costConflict && lineIssues.length === 0 && (isLot
    ? (f.op && f.amount && f.accountId && f.lotId)
    : (costOnly
      ? (f.cost || f.amount)
      : (f.amount && f.accountId)));

  const confirm = async (override) => {
    setBusy(true); setErr(null);
    try {
      const f = draft.fields;
      const fields = { ...f, ...(override || {}) };
      if (fields.accountId !== "" && fields.accountId != null) fields.accountId = Number(fields.accountId);
      // P0②：提交时带草稿归属项目（跨项目记账时与页面项目不同），服务端校验一致。
      fields.projectId = Number(f.projectId != null && f.projectId !== "" ? f.projectId : projectId);
      const r = await api("/api/ai", { method: "POST", body: { action: "confirm", input: { draftId: draft.draftId, fields } } });
      setDone(r); setDraft(null); setText(""); setUnlinkMsg(null);
    } catch (e) { setErr(e); }
    setBusy(false);
  };

  const discard = async () => {
    try { await api("/api/ai", { method: "POST", body: { action: "discard", input: { draftId: draft.draftId } } }); } catch {}
    setDraft(null);
  };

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
            const v = Number(e.target.value) || 0;
            setProjectId(v);
            syncProject(v);
            // 切项目即清掉旧草稿，避免把上一项目的草稿当成本项目继续确认。
            setDraft(null); setDone(null); setErr(null);
          }}>
            <option value="">未选择</option>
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
          {f && f.projectId && Number(f.projectId) !== Number(projectId) ? (
            <p className="warn" data-testid="draft-final-project">⚠️ 本笔最终记到「{(projects.find((x) => x.id === Number(f.projectId)) || {}).name || ("项目" + f.projectId)}」（与页面项目不同，按草稿项目锁定）</p>
          ) : null}
          <p className="hint" data-testid="draft-meta">草稿 #{draft.draftId}{draft.revision ? ` · 版本 v${draft.revision}` : ""}</p>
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
          <Err e={err} />
          {/* P0②：明细冲突就地提示并阻止确认（服务端还会再拦一次） */}
          {f && f.costConflict && (
            <div className="panel" data-testid="draft-cost-conflict" style={{ borderColor: "#b33" }}>
              <p className="err-code">采购口径自相矛盾，不能入账：</p>
              <p className="err-code" data-testid="draft-cost-conflict-text">
                采购买入写明的合计 {f.costConflict.stated ?? "?"} 元，与「数量 × 单价」算出的 {f.costConflict.computed ?? "?"} 元不一致。请核对数量、单价与合计后修改草稿。
              </p>
            </div>
          )}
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
          <p data-testid="done-kind">业务号 {done.businessNo} · {
            // P1③：统一文案——「确认成本」是本次操作，「付款待核实 / 未付款 / 已付款」是独立状态。
            done.kind === "cost_only"
              ? `成本已确认 · ${done.payStatus === "unpaid" ? "未付款" : "付款待核实"}`
              : done.kind === "income" ? "收入" : "已付款"
          } {fmtCent(done.amountCent)}</p>
          {done.kind === "cost_only" && <p className="hint" data-testid="done-no-cash">本次只确认成本，未产生现金流水。</p>}
          {/* m21307 §11/§17：一句话可能含多笔独立业务，回执必须逐笔给业务号可核对，不能只显示主笔。 */}
          {Array.isArray(done.receipts) && done.receipts.length > 1 && (
            <ul className="hint" data-testid="done-receipts">
              {done.receipts.map((r) => (
                <li key={r.slot} data-testid={`done-receipt-${r.slot}`}>
                  {r.role === "payment" ? "附加付款" : r.role === "prepay_apply" ? "预付抵扣" : "本笔"}：业务号 {r.businessNo || "—"}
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
            {/* P1④：回执直接通往该笔明细 */}
            {done.businessNo && (
              <button data-testid="done-view-entry" onClick={() => router.push(`/ledger?project=${projectId}&bizno=${encodeURIComponent(done.businessNo)}`)}>查看本笔</button>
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
