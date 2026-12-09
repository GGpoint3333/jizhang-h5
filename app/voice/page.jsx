// 语音优先会话页（3.0 T03/T04）：无障碍大按钮 + 会话状态机 + 回读 + 确认。
// 诚实性：语音识别未配置时，页面明确降级为「手动输入（隔空转写未配置）」，绝不冒充语音交付。
"use client";
import { useEffect, useState, useRef, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { api, useSession, fmtCent, TopBar, Err, useProjectSync } from "@/components/shared.jsx";

const STATE_LABEL = {
  listening: "正在监听", transcribing: "正在转写", parsing: "解析草稿",
  awaiting_supplement: "等待补充", readback: "回读", awaiting_confirm: "等待确认",
  submitting: "提交中", done: "完成", paused: "暂停", failed: "失败", cancelled: "已取消", waiting_input: "等待输入",
};

const PAY_LABEL = { paid: "已付", partial: "部分已付", unpaid: "未付", unknown: "付款状态未说明", income: "收入" };
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
const draftProjectOf = (value) => num(value?.projectId ?? value?.card?.projectId ?? value?.fields?.projectId);
const doneProjectOf = (done, draft) => num(done?.projectId ?? done?.receipt?.projectId ?? draftProjectOf(draft));
const isNetworkUnknown = (e) => !e?.status || e.status >= 500 || e.code === "ALREADY_DECIDED" || e.code === "SESSION_CLOSED";

// @__DRAFT_REVISION_QUEUE_BEGIN__
// 同一草稿的所有 update_draft 必须串行：每个任务在真正发出请求时读取队首当前 revision，
// 成功后立即推进。这样日期/账户/位置/品名连续修改不会拿同一 revision 互相冲突，
// 也不会让较早的响应覆盖较新的服务端状态。队列只保存网络顺序，不保存 React 渲染快照。
class DraftRevisionQueue {
  constructor() {
    this.draftId = null;
    this.revision = null;
    this.tail = Promise.resolve();
    this.pending = 0;
    // 每个编辑键最多保留一个失败任务；成功前 flush 永远不会吞掉该错误。
    this.errors = new Map();
    this.failedTasks = new Map();
    this.halted = null;
    this.reviewError = null;
    this.generation = 0;
  }
  reset(draftId, revision) {
    this.draftId = draftId == null ? null : Number(draftId);
    this.revision = revision == null ? null : Number(revision);
    this.errors.clear();
    this.failedTasks.clear();
    this.halted = null;
    this.reviewError = null;
    this.generation += 1;
  }
  observe(draftId, revision) {
    if (draftId != null && Number(draftId) !== Number(this.draftId)) {
      this.draftId = Number(draftId);
      this.revision = revision == null ? null : Number(revision);
      return;
    }
    if (revision != null && (this.revision == null || Number(revision) > Number(this.revision))) {
      this.revision = Number(revision);
    }
  }
  applyExternal(draftId, revision) {
    this.observe(draftId, revision);
    this.halted = null;
    this.reviewError = null;
    this.errors.clear();
    this.failedTasks.clear();
  }
  enqueue(task, options = {}) {
    const key = options.key || "__default__";
    const run = async () => {
      this.pending += 1;
      const generation = this.generation;
      try {
        if (generation !== this.generation) {
          const e = new Error("草稿已读回或切换，请按最新内容重新修改");
          e.code = "STALE_DRAFT_GENERATION";
          throw e;
        }
        if (this.halted) throw this.halted;
        const result = await task({ draftId: this.draftId, expectedRevision: this.revision, generation });
        if (generation === this.generation && result) {
          if (result.draftId != null) this.draftId = Number(result.draftId);
          if (result.revision != null) this.revision = Number(result.revision);
          this.errors.delete(key);
          this.failedTasks.delete(key);
        }
        return result;
      } catch (e) {
        // 旧草稿/旧 generation 的迟到失败不得污染新草稿队列。
        if (generation === this.generation) {
          this.errors.set(key, e);
          // task 接收最新 draftId/revision；函数式 patch 在真正重试时基于最新 fields 重算。
          this.failedTasks.set(key, task);
          if (["VERSION", "DRAFT_SUPERSEDED", "ALREADY_DECIDED"].includes(e?.code)) {
            this.halted = e;
            this.reviewError = e;
          }
        }
        throw e;
      } finally {
        this.pending -= 1;
      }
    };
    const next = this.tail.then(run, run);
    // 调用方各自处理错误；tail 保持 resolved，避免一次 rejection 中断整个 Promise 链。
    this.tail = next.catch(() => {});
    return next;
  }
  async retryFailed({ excludeText = false } = {}) {
    // 确认按钮的再次点击是用户明确的“重试保存”：仅重试普通失败。
    // 文本输入由 BufferedDraftInput 的当前 local 值统一 flush，不能在这里用旧快照重复提交。
    // VERSION/跨标签冲突必须先读回，不能自动用旧 patch 覆盖。
    if (this.reviewError) return;
    for (const [key, task] of [...this.failedTasks.entries()]) {
      if (this.halted) break;
      if (excludeText && /^voice-(?:card-(?:item|location|cost-edit)|item-)/.test(key)) continue;
      await this.enqueue(task, { key });
    }
  }
  async flush() {
    await this.tail;
    if (this.reviewError) throw this.reviewError;
    const first = this.errors.values().next();
    if (!first.done) throw first.value;
  }
}
// @__DRAFT_REVISION_QUEUE_END__

function draftItemName(f) {
  const items = Array.isArray(f?.items) ? f.items : [];
  return items[0]?.item_name || f?.labor?.workType || f?.machine?.workType || "";
}
function draftItemQty(f) {
  const it = Array.isArray(f?.items) ? f.items[0] : null;
  if (!it) return "";
  const qty = it.priced_qty || it.qty || "";
  const unit = it.priced_unit || it.unit || "";
  return qty ? `${qty}${unit}` : "";
}

// @__VOICE_COST_EDIT_BEGIN__
// 与 app/record/page.jsx 的派生成本规则一致：只有系统推导、用户从未明示/手改的
// 单行成本，才随数量/单价重算。原话明示成本(text)或手动成本(manual + costExplicit)
// 绝不被数量编辑静默覆盖；不一致交给现有 validateLines/costConflict 阻止确认。
function voiceDerivedCost(fields, items) {
  if (!fields || fields.costSource !== "derived" || fields.costExplicit || items.length !== 1) return null;
  const it = items[0] || {};
  const hasPriced = it.priced_qty != null && String(it.priced_qty).trim() !== "";
  const q = Number(hasPriced ? it.priced_qty : it.qty);
  const b = Number(it.buy_unit);
  if (!Number.isFinite(q) || q <= 0 || !Number.isFinite(b) || b <= 0) return null;
  return {
    cost: (Math.round(q * b * 100) / 100).toFixed(2),
    costSource: "derived",
  };
}

function patchVoiceItem(base, index, key, value, fallbackItems = []) {
  const source = Array.isArray(base?.items) && base.items.length ? base.items : fallbackItems;
  const items = source.map((it, i) => i === index ? { ...it, [key]: value } : { ...it });
  const patch = { items };
  if (key === "qty" || key === "priced_qty" || key === "buy_unit") {
    const derived = voiceDerivedCost(base || {}, items);
    if (derived) Object.assign(patch, derived);
  }
  return patch;
}

function patchVoiceCost(value) {
  return { cost: value, costSource: "manual", costExplicit: true };
}

function voiceLineQuantity(it) {
  const hasPriced = it?.priced_qty != null && String(it.priced_qty).trim() !== "";
  return Number(hasPriced ? it.priced_qty : it?.qty);
}
function voiceLineAmount(it) {
  const q = voiceLineQuantity(it);
  const b = Number(it?.buy_unit);
  if (!Number.isFinite(q) || q <= 0 || !Number.isFinite(b) || b < 0) return "";
  return (Math.round(q * b * 100) / 100).toFixed(2);
}
function patchVoiceItemAmount(base, index, value, fallbackItems = []) {
  const source = Array.isArray(base?.items) && base.items.length ? base.items : fallbackItems;
  const q = voiceLineQuantity(source[index] || {});
  const raw = String(value ?? "").trim();
  if (!Number.isFinite(q) || q <= 0) {
    const e = new Error("请先填写大于 0 的计价数量，再修改本行金额");
    e.code = "QTY_REQUIRED";
    throw e;
  }
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) {
    const e = new Error("本行金额需为不超过两位小数的非负数");
    e.code = "PRECISION";
    throw e;
  }
  const unit = String(Number(raw) / q);
  if (!/^\d+(?:\.\d{1,2})?$/.test(unit)) {
    const e = new Error("该金额 ÷ 数量得到的单价超过两位小数，请直接修改进货单价");
    e.code = "PRECISION";
    throw e;
  }
  return patchVoiceItem(base, index, "buy_unit", unit, fallbackItems);
}
// @__VOICE_COST_EDIT_END__

// 品名/位置的本地输入缓冲：输入过程中只改 state，不发请求；失焦或确认前 flush 才提交。
// 外部草稿刷新（包括其他字段的串行 patch 响应）在聚焦期间不得覆盖这里的正在输入值。
function BufferedDraftInput({ draftId, value, testid, placeholder, disabled, registerFlush, commit, ariaLabel, inputMode }) {
  const serverValue = value ?? "";
  const [local, setLocal] = useState(serverValue);
  const [conflictServer, setConflictServer] = useState(null);
  const conflictServerRef = useRef(null);
  const localRef = useRef(serverValue);
  const committedRef = useRef(serverValue);
  const focusedRef = useRef(false);
  const composingRef = useRef(false);
  const blurWhileComposingRef = useRef(false);
  const inflightRef = useRef(null);
  const drainRef = useRef(null);
  const rejectedVersionRef = useRef(false);
  const lastDraftRef = useRef(draftId);
  const commitRef = useRef(commit);
  commitRef.current = commit;

  const setBoth = (v) => { localRef.current = v; setLocal(v); };

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onVersion = (event) => {
      if (event.detail?.testid === testid) rejectedVersionRef.current = true;
    };
    window.addEventListener("jz-voice-field-version", onVersion);
    return () => window.removeEventListener("jz-voice-field-version", onVersion);
  }, [testid]);

  useEffect(() => {
    const next = serverValue ?? "";
    const draftChanged = lastDraftRef.current !== draftId;
    lastDraftRef.current = draftId;
    if (draftChanged) {
      rejectedVersionRef.current = false;
      conflictServerRef.current = null;
      setConflictServer(null);
      setBoth(next);
      committedRef.current = next;
      return;
    }
    if (rejectedVersionRef.current && next !== localRef.current) {
      // 版本冲突读回的是其他标签的内容。不能用它静默替换用户刚输入且未保存的文本；
      // 保留我的文本作为待提交值，同时把服务端值明确展示给用户二选一。
      committedRef.current = next;
      conflictServerRef.current = next;
      setConflictServer(next);
      return;
    }
    if (rejectedVersionRef.current && next === localRef.current) {
      rejectedVersionRef.current = false;
      conflictServerRef.current = null;
      setConflictServer(null);
    }
    const dirty = localRef.current !== committedRef.current;
    const committing = Boolean(inflightRef.current || drainRef.current);
    // A 的旧响应可能在用户已经继续输入 AB 后才渲染。此时即使输入框已失焦，
    // 也不能用服务端 A 覆盖尚未确认/仍在串行保存的 AB，否则 drain 会把 A 再提交一次。
    if (!focusedRef.current && !committing && !dirty) {
      setBoth(next);
      committedRef.current = next;
    }
  }, [serverValue, draftId]);

  // 单个 drain 循环反复读取最新 local：首个请求在途时继续输入 AB，会在 A 成功后
  // 于同一轮确认前提交 AB。并发 flush 共用同一个 Promise，不会重复发同一快照。
  const flush = async () => {
    if (composingRef.current) {
      const e = new Error("请先结束中文输入法组字，再保存或确认");
      e.code = "IME_COMPOSING";
      throw e;
    }
    if (drainRef.current) return drainRef.current;
    const run = (async () => {
      while (true) {
        if (composingRef.current) {
          const e = new Error("请先结束中文输入法组字，再保存或确认");
          e.code = "IME_COMPOSING";
          throw e;
        }
        if (rejectedVersionRef.current || conflictServerRef.current !== null) {
          const e = new Error("VERSION：该字段存在跨标签冲突，请先选择“使用我的输入并保存”或“采用服务端内容”");
          e.code = "VERSION";
          throw e;
        }
        const v = localRef.current;
        if (v === committedRef.current) return;
        let result;
        try {
          result = await commitRef.current(v, testid);
        } catch (error) {
          if (["VERSION", "DRAFT_SUPERSEDED", "ALREADY_DECIDED"].includes(error?.code)) {
            rejectedVersionRef.current = true;
            conflictServerRef.current = serverValue;
            committedRef.current = serverValue;
            setConflictServer(serverValue);
          }
          throw error;
        }
        if (result && result.ok === false) {
          const error = result.error || new Error("保存失败");
          if (["VERSION", "DRAFT_SUPERSEDED", "ALREADY_DECIDED"].includes(error.code)) {
            rejectedVersionRef.current = true;
            conflictServerRef.current = serverValue;
            committedRef.current = serverValue;
            setConflictServer(serverValue);
          }
          throw error;
        }
        committedRef.current = v;
        if (localRef.current === v) return;
      }
    })();
    drainRef.current = run;
    try { await run; } finally {
      if (drainRef.current === run) drainRef.current = null;
    }
  };
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => {
    if (!registerFlush) return undefined;
    registerFlush(testid, () => flushRef.current());
    return () => registerFlush(testid, null);
  }, [registerFlush, testid]);

  const onBlur = () => {
    focusedRef.current = false;
    if (composingRef.current) { blurWhileComposingRef.current = true; return; }
    void flush().catch(() => {});
  };
  return (
    <div>
      <input
        data-testid={testid}
        aria-label={ariaLabel}
        value={local}
        disabled={disabled}
        placeholder={placeholder}
        inputMode={inputMode}
        onFocus={() => { focusedRef.current = true; }}
        onChange={(e) => setBoth(e.target.value)}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => {
          composingRef.current = false;
          if (blurWhileComposingRef.current) {
            blurWhileComposingRef.current = false;
            void flush().catch(() => {});
          }
        }}
        onBlur={onBlur}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !composingRef.current) {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />
      {conflictServer !== null && (
        <div className="readonly-note" data-testid={`${testid}-conflict`} style={{ marginTop: 4 }}>
          <b>该字段在其他标签页已变化。</b>
          <div className="hint">我的输入：{local || "（空）"}；服务端读回：{conflictServer || "（空）"}。请选择保留哪一份，确认仍被版本核对阻止。</div>
          <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
            <button type="button" className="chip" data-testid={`${testid}-use-mine`}
              onClick={() => {
                rejectedVersionRef.current = false;
                committedRef.current = conflictServerRef.current;
                conflictServerRef.current = null;
                setConflictServer(null);
                void flushRef.current().catch(() => {});
              }}>使用我的输入并保存</button>
            <button type="button" className="chip" data-testid={`${testid}-use-server`}
              onClick={() => {
                rejectedVersionRef.current = false;
                setBoth(conflictServerRef.current ?? "");
                committedRef.current = conflictServerRef.current ?? "";
                conflictServerRef.current = null;
                setConflictServer(null);
              }}>采用服务端内容</button>
          </div>
        </div>
      )}
    </div>
  );
}

// 草稿卡：摘要和确认主操作在前；低频字段/明细折叠，避免手机首屏被整张表占满。
function DraftCard({ draft, submitCategory, accounts, lots, submitPatch, onConfirm, onSelectProject, busy, locked, projectName, allProjects = [], registerTextFlush, summaryRef }) {
  const card = draft?.card || null;
  const f = draft?.fields || card || null;
  if (!f) return null;
  const items = Array.isArray(f.items) ? f.items : (card?.items || []);
  const isLot = f.kind === "lot" || f.op === "advance" || f.op === "recovery";
  const pay = card?.payStatus || f.payStatus || ((f.accountId || f.accountName) ? "paid" : (f.direction === "in" ? "income" : (f.kind === "cost_only" ? "unknown" : (f.amount ? "paid" : "unknown"))));
  const missing = card?.missing || [];
  const cats = card?.categoryCandidates || f.categoryCandidates || [];
  // P0②：明细行冲突（单位错配/计价数量≤0/合计对不上）——与服务端同一套规则，有冲突就不许确认。
  const lineIssues = card?.lineIssues || [];
  const needsCategory = missing.some((m) => m.field === "category");
  const needsAccount = missing.some((m) => m.field === "accountId");
  const needsDate = missing.some((m) => m.field === "businessDate");
  const projectIssue = f.projectUnknown || f.projectAmbiguous || null;
  const decided = ["confirmed", "discarded", "superseded"].includes(card?.state || draft?.state);
  const costConflict = card?.costConflict || f.costConflict || null;
  const candidate = card?.candidate || draft?.candidate || null;
  const hasAmount = Number(f.amount) > 0;
  const isCostOnly = f.kind === "cost_only" && !hasAmount;
  const canConfirm = !decided && !projectIssue && lineIssues.length === 0 && !needsCategory && !costConflict;
  const primaryAction = decided ? "该草稿已确认或已被新版本替代，不能重复编辑；请查询原回执或重新记一笔"
    : projectIssue ? (f.projectAmbiguous ? "项目有多个候选，请先在下方选定实际入账项目" : "未找到句中项目，请先在下方选定实际入账项目")
    : lineIssues.length > 0 ? `明细有冲突，请先修正：${lineIssues[0].message}`
    : costConflict ? `金额与明细不一致：原话 ${costConflict.stated}，按明细算 ${costConflict.computed}，请修正后确认`
    : needsCategory ? (cats.length ? `请澄清费用类别：${cats.join(" / ")}` : "请补充费用类别")
    : needsAccount && pay !== "unpaid" ? "请选择付款账户"
    : needsDate ? "请补充业务日期（或核对建议日期）"
    : missing.some((m) => m.field === "amount") ? "请补充实付金额"
    : missing.some((m) => m.field === "cost") ? "请补充成本金额"
    : isCostOnly ? "确认记成本" : "确认记账";
  const itemName = draftItemName(f);
  const itemQty = draftItemQty(f);
  const costText = f.cost || f.amount || "—";
  const paidText = pay === "unpaid" ? "0" : (f.amount || "待核实");
  const locationValue = f.location || items[0]?.location || "";
  const draftKey = draft?.draftId || draft?.id || null;

  // 离散字段仍可立即 patch；所有请求在父级同一 revision 队列中串行。
  const patchField = (k, v, editKey = `field-${k}`) => submitPatch({ [k]: v }, editKey);
  // 品名/位置使用函数式 patch：任务真正发出时基于最新服务端 fields 构造完整 items，
  // 避免两个输入框先后失焦时用渲染快照互相覆盖。
  const commitItemName = (v, editKey) => submitPatch((base) => {
    const list = Array.isArray(base.items) && base.items.length ? base.items : items;
    if (list.length) return { items: list.map((it, i) => i === 0 ? { ...it, item_name: v } : it) };
    if (base.labor?.workType) return { labor: { ...base.labor, workType: v } };
    if (base.machine?.workType) return { machine: { ...base.machine, workType: v } };
    return { items: [{ item_name: v }] };
  }, editKey || "voice-card-item");
  const commitLocation = (v, editKey) => submitPatch((base) => {
    const list = Array.isArray(base.items) && base.items.length ? base.items : items;
    return { location: v, items: list.map((it, i) => i === 0 ? { ...it, location: v } : it) };
  }, editKey || "voice-card-location");
  const commitCost = (v, editKey) => submitPatch(patchVoiceCost(v), editKey || "voice-card-cost-edit");
  const commitItemField = (i, field, v, editKey) => submitPatch(
    (base) => patchVoiceItem(base, i, field, v, items),
    editKey || `voice-item-${i}-${field}`,
  );
  const commitItemAmount = (i, v, editKey) => submitPatch(
    (base) => patchVoiceItemAmount(base, i, v, items),
    editKey || `voice-item-${i}-amount`,
  );
  const dateControl = (
    <input type="date" data-testid="voice-card-date" value={f.businessDate || ""}
      onChange={(e) => patchField("businessDate", e.target.value, "voice-card-date")} />
  );
  const accountControl = !isLot ? (
    <select data-testid="voice-card-account" value={f.accountId ?? ""} onChange={(e) => {
      const a = accounts.find((x) => x.id === Number(e.target.value));
      submitPatch({ accountId: e.target.value || null, accountName: a?.name || "" }, "voice-card-account");
    }}>
      <option value="">选付款账户</option>
      {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
    </select>
  ) : (
    <select data-testid="voice-card-lot-account" value={f.accountId ?? ""} onChange={(e) => {
      const a = accounts.find((x) => x.id === Number(e.target.value));
      submitPatch({ accountId: e.target.value || null, accountName: a?.name || "" }, "voice-card-account");
    }}>
      <option value="">选付款账户</option>
      {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
    </select>
  );
  const lotControl = (
    <select data-testid="voice-card-lot" value={f.lotId ?? ""} onChange={(e) => {
      const l = lots.find((x) => x.id === Number(e.target.value));
      submitPatch({ lotId: e.target.value || null, lotName: l ? `${l.counterparty}·${l.lot_no}` : "" });
    }}>
      <option value="">选专户（保证金/借款）</option>
      {lots.map((l) => <option key={l.id} value={l.id}>{l.counterparty} · {l.lot_no}（{l.kind === "deposit" ? "保证金" : "借款"}）</option>)}
    </select>
  );
  const unpaidCost = pay === "unpaid";
  const unknownPaymentCost = pay === "unknown" && isCostOnly;
  const income = f.direction === "in";
  // 未付/只确认成本不要求付款账户；日期可在确认时采用服务端建议，不在这里重复阻断。
  // 其余金额、项目、类别、明细和成本冲突仍按服务端 missing 严格阻断。
  const ignoredFields = new Set(["businessDate"]);
  if (unpaidCost || unknownPaymentCost || isCostOnly || income) ignoredFields.add("accountId");
  if (isCostOnly) ignoredFields.add("amount");
  const blockingMissing = missing.filter((m) => !ignoredFields.has(m.field));
  const canConfirmNow = canConfirm && blockingMissing.length === 0;
  const confirmMode = unpaidCost || unknownPaymentCost || isCostOnly ? "cost" : "paid";
  const confirmLabel = unpaidCost ? "确认成本（未付款）" : isCostOnly ? "确认记成本" : "确认记账";
  const detailsOpen = !decided && (!canConfirmNow || needsAccount || needsDate || needsCategory);
  const sourceText = f.sourceText || f.description || "";
  const firstMissing = blockingMissing[0] || null;
  const confirmButton = (
    <button className="primary" data-testid="voice-direct-confirm" disabled={busy || locked || !canConfirmNow}
      onClick={() => onConfirm && onConfirm(confirmMode)}
      style={{ width: "100%", minHeight: 50, fontSize: 18 }}>
      {busy ? "正在保存/确认…" : confirmLabel}
    </button>
  );
  return (
    <div className="panel" style={{ background: "var(--bg)", padding: 12 }} data-testid="voice-draft-card">
      <fieldset disabled={!!locked} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <div ref={summaryRef} tabIndex={-1} data-testid="voice-draft-summary"
        style={{ outline: "none", scrollMarginTop: 12 }}>
        <div className="row" style={{ justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
          <h3 style={{ margin: 0 }}>草稿已生成，请核对</h3>
          <span className="hint" data-testid="voice-draft-meta">草稿 #{draftKey || "—"}{draft?.revision != null ? ` · v${draft.revision}` : ""}</span>
        </div>
        {projectIssue && !decided && (
          <div className="readonly-note" data-testid="voice-project-required" style={{ marginTop: 8 }}>
            <b>{f.projectAmbiguous ? "项目不唯一" : "项目未确定"}</b>
            <span>（{projectIssue.name || "未指名"}）。请选择实际入账项目。</span>
            <div className="row" style={{ marginTop: 6, flexWrap: "wrap", gap: 4 }} data-testid="voice-project-candidates">
              {(f.projectAmbiguous?.candidates?.length ? f.projectAmbiguous.candidates : allProjects).map((p) => (
                <button type="button" className="chip" key={p.id} data-testid={`voice-project-pick-${p.id}`}
                  onClick={() => onSelectProject(p.id)}>{p.name || p.code || `项目 ${p.id}`}</button>
              ))}
            </div>
          </div>
        )}
        {decided && <p className="err-code" data-testid="voice-draft-decided">{card?.state === "discarded" ? "该草稿已被项目切换或新版本替代，不能再确认。" : "该草稿已确认，不能重复编辑；可查询状态找回原回执。"}</p>}
        <table className="voice-field-table" style={{ marginTop: 6 }}>
          <tbody>
            <tr><td>项目</td><td data-testid="voice-card-project">{card?.project || projectName || ""}</td></tr>
            <tr><td>品名/数量</td><td><b>{itemName || "待补充品名"}</b>{itemQty ? <span> · {itemQty}</span> : null}</td></tr>
            <tr><td>成本</td><td><b data-testid="voice-card-cost">{costText}</b> 元</td></tr>
            <tr><td>本次实付</td><td><b data-testid="voice-card-paid">{unpaidCost ? "0" : (f.amount || "待核实")}</b>{unpaidCost ? " 元（未付）" : f.amount ? " 元" : ""}</td></tr>
            <tr><td>付款状态</td><td data-testid="voice-card-pay-status">{PAY_LABEL[pay] || PAY_LABEL.unknown}</td></tr>
          </tbody>
        </table>
        {candidate?.amounts?.oldDebtPayments?.length > 0 && (
          <div className="readonly-note" data-testid="voice-old-debt-payments">
            <b>另外的旧欠付款（独立业务）</b>
            {candidate.amounts.oldDebtPayments.map((p, i) => (
              <p key={i}>第 {i + 1} 笔：{p.amount ?? "待补"} 元，收款方 {p.payee || "待核对"}；
                {p.targetEventId ? "已指定原单" : "原单待核对，不能猜测核销"}</p>
            ))}
          </div>
        )}
        {candidate?.amounts?.prepayApplied && <p className="hint" data-testid="voice-prepay-applied">预付款抵扣 {candidate.amounts.prepayApplied} 元（不新增现金支出）</p>}
        {unpaidCost && (
          <p className="hint" data-testid="voice-paid-zero" style={{ margin: "6px 0" }}>本次实付 0 元，不产生现金支出；无需选择付款账户。</p>
        )}
        {pay === "unknown" && !unpaidCost && (
          <p className="hint" data-testid="voice-pay-unknown" style={{ margin: "6px 0" }}>付款事实未说明，状态待核实；本次只确认已识别的成本，不会记现金支出。</p>
        )}
        {needsAccount && !unpaidCost && (
          <p className="err-code" data-testid="voice-account-required" style={{ margin: "6px 0" }}>若本次已经付款，请在下方选择付款账户；尚未付款则只需补充付款事实。</p>
        )}
        {costConflict && <p className="err-code" data-testid="voice-cost-conflict">金额与明细不一致：原话 {costConflict.stated}，按明细算 {costConflict.computed}，请先修正。</p>}
        {lineIssues.length > 0 && <p className="err-code" data-testid="voice-line-issues">{lineIssues[0].message}（{lineIssues[0].code}）</p>}
        {!canConfirmNow && !decided && (
          <p className="err-code" data-testid="voice-missing" style={{ margin: "6px 0" }}>
            {firstMissing ? `还需补充：${firstMissing.label}` : primaryAction}
          </p>
        )}
        {!canConfirmNow && !decided && <p className="hint" data-testid="voice-primary-action">{primaryAction}</p>}
        {canConfirmNow && <p className="hint" data-testid="voice-primary-action">核对无误后即可确认；品名/位置修改会在点击时自动保存。</p>}
        {canConfirmNow && (
          <div className="voice-confirm-bar" style={{ position: "sticky", bottom: 8, zIndex: 2, marginTop: 8, padding: "8px 0", background: "var(--bg)" }}>
            {confirmButton}
          </div>
        )}
        {!canConfirmNow && confirmButton}
      </div>

      <details style={{ marginTop: 8 }} data-testid="voice-edit-details" open={detailsOpen}>
        <summary style={{ minHeight: 36 }}>修改品名 / 位置 / 日期 / 账户</summary>
        <table className="voice-field-table">
          <tbody>
            <tr><td>品名</td><td>
              <BufferedDraftInput draftId={draftKey} value={itemName} testid="voice-card-item"
                ariaLabel="品名" disabled={!!locked} registerFlush={registerTextFlush} commit={commitItemName}
                placeholder="（无品名，点击填写）" />
            </td></tr>
            <tr><td>用途/位置</td><td>
              <BufferedDraftInput draftId={draftKey} value={locationValue} testid="voice-card-location"
                ariaLabel="用途或位置" disabled={!!locked} registerFlush={registerTextFlush} commit={commitLocation}
                placeholder="（点击填写用途/位置）" />
            </td></tr>
            <tr><td>总成本</td><td>
              <BufferedDraftInput draftId={draftKey} value={f.cost ?? f.amount ?? ""} testid="voice-card-cost-edit"
                ariaLabel="总成本" disabled={!!locked} registerFlush={registerTextFlush} commit={commitCost}
                placeholder="按明细或实付金额核对" inputMode="decimal" />
              <span className="hint"> 元；手改后作为明示总额，不随数量/单价自动覆盖</span>
            </td></tr>
            {!isCostOnly && <tr><td>本次实付</td><td>
              <BufferedDraftInput draftId={draftKey} value={f.amount ?? ""} testid="voice-card-paid-edit"
                ariaLabel="本次实付金额" disabled={!!locked} registerFlush={registerTextFlush}
                commit={(v) => submitPatch({ amount: v, payHint: v ? "paid" : "unknown" }, "voice-card-paid-edit")}
                placeholder="未说明请核对后填写" inputMode="decimal" /> 元
            </td></tr>}
            <tr><td>业务日期</td><td>
              {dateControl}
              {!f.businessDate && card?.businessDateHint
                ? <><b style={{ color: "var(--danger)" }}>缺日期</b> <span className="hint">建议 {card.businessDateHint}</span></>
                : null}
            </td></tr>
            <tr><td>付款账户</td><td>{accountControl}{unpaidCost ? <span className="hint">（未付无需选择；只有实际已付款时才选）</span> : null}</td></tr>
            {isLot && <tr><td>专户</td><td>{lotControl}</td></tr>}
            <tr><td>类别</td><td>{needsCategory ? <b style={{ color: "var(--danger)" }}>待澄清{cats.length ? `（${cats.join(" / ")}）` : ""}</b> : (f.category || "待分类")}</td></tr>
          </tbody>
        </table>
        {cats.length > 0 && (
          <div className="row" style={{ marginTop: 6, flexWrap: "wrap", gap: 4 }} data-testid="voice-category-pick">
            {cats.map((c) => (
              <button key={c} data-testid={`voice-cat-${c}`} className="chip" style={{ cursor: "pointer" }} onClick={() => submitCategory(c)}>{c}</button>
            ))}
          </div>
        )}
        {draft?.accountCandidates?.length > 0 && (
          <p className="err-code" data-testid="voice-account-candidates">
            付款账户「{draft.accountMissing || f.accountName || ""}」不唯一或无匹配，请选择：{draft.accountCandidates.join(" / ")}
          </p>
        )}
      </details>

      <details style={{ marginTop: 6 }} data-testid="voice-item-details">
        <summary style={{ minHeight: 36 }}>明细、摘要与金额核对</summary>
        <p className="hint">入账方式：{isCostOnly ? "只确认成本" : f.direction === "in" ? "收入" : "成本/付款"}</p>
        <p className="hint">摘要：{f.description || "—"}</p>
        {sourceText && <p className="hint" data-testid="voice-source-text">原话：{sourceText}</p>}
        {candidate?.evidence?.source && <p className="hint" data-testid="voice-candidate-source">成本来源：{candidate.evidence.source}</p>}
        {draftKey && <p className="hint"><a href={`/record?draft=${encodeURIComponent(draftKey)}`}>打开完整草稿编辑旧单关联和预付款</a></p>}
        {card?.costConflict ? <p className="hint">原话 {card.costConflict.stated}；明细计算 {card.costConflict.computed}</p> : null}
        {items.map((it, i) => {
          if (!it.item_name) return null;
          const hasPriced = it.priced_qty != null && String(it.priced_qty).trim() !== "";
          const split = hasPriced && String(it.priced_qty) !== String(it.qty);
          const unitForMoney = hasPriced ? (it.priced_unit || it.unit || "") : (it.unit || "");
          return (
            <div key={i} className="item-card" style={{ marginTop: 8 }}>
              <div className="row"><b>{it.item_name}</b>{it.spec ? <span className="hint">规格 {it.spec}</span> : null}</div>
              <p className="hint">
                实物数量 {it.qty || "—"}{it.unit || ""}
                {hasPriced && <>{" · "}计价数量 <b>{it.priced_qty}{it.priced_unit || ""}</b>{split ? <span className="hint">（金额按计价数量算）</span> : null}</>}
              </p>
              <p className="hint">
                进货单价 {it.buy_unit || "—"} 元/{unitForMoney}（进货金额 {it.buy_amount || "—"}）
                {" · "}结算单价 {it.settle_unit || "—"} 元/{unitForMoney}（结算金额 {it.settle_amount || "—"}）
              </p>
              {(it.recipient || it.location) && <p className="hint">签收 {it.recipient || "—"} ｜ 位置 {it.location || "—"}</p>}
              <div className="row" style={{ flexWrap: "wrap", gap: 8, marginTop: 6 }}>
                <label className="hint">实物数量{" "}
                  <BufferedDraftInput draftId={draftKey} value={it.qty ?? ""} testid={`voice-item-qty-${i}`}
                    ariaLabel={`第${i + 1}行实物数量`} inputMode="decimal" disabled={!!locked}
                    registerFlush={registerTextFlush} commit={(v) => commitItemField(i, "qty", v)} />
                </label>
                {hasPriced && <label className="hint">计价数量{" "}
                  <BufferedDraftInput draftId={draftKey} value={it.priced_qty ?? ""} testid={`voice-item-priced-qty-${i}`}
                    ariaLabel={`第${i + 1}行计价数量`} inputMode="decimal" disabled={!!locked}
                    registerFlush={registerTextFlush} commit={(v) => commitItemField(i, "priced_qty", v)} />
                </label>}
                <label className="hint">进货单价{" "}
                  <BufferedDraftInput draftId={draftKey} value={it.buy_unit ?? ""} testid={`voice-item-buy-${i}`}
                    ariaLabel={`第${i + 1}行进货单价`} inputMode="decimal" disabled={!!locked}
                    registerFlush={registerTextFlush} commit={(v) => commitItemField(i, "buy_unit", v)} />
                </label>
                <label className="hint">本行金额{" "}
                  <BufferedDraftInput draftId={draftKey} value={voiceLineAmount(it)} testid={`voice-item-amount-${i}`}
                    ariaLabel={`第${i + 1}行进货金额`} inputMode="decimal" disabled={!!locked}
                    registerFlush={registerTextFlush} commit={(v) => commitItemAmount(i, v)} />
                </label>
              </div>
            </div>
          );
        })}
        {lineIssues.length > 0 && (
          <div data-testid="voice-line-issues-all">
            {lineIssues.map((x, i) => (
              <p key={i} className="err-code" data-testid={`voice-line-issue-${i}`}>
                {x.index != null ? `第 ${x.index + 1} 行 · ` : ""}{x.message}（{x.code}）
              </p>
            ))}
          </div>
        )}
      </details>
      </fieldset>
    </div>
  );
}

function VoiceInner() {
  const { user, loaded } = useSession();
  const params = useSearchParams();
  const router = useRouter();
  const syncProject = useProjectSync();
  // A1：URL/localStorage 只是候选，登录后必须先加载可见项目并校验；绝不自动落到首个/默认项目。
  const urlPid = num(params.get("project"));
  const mode = params.get("mode") === "query" ? "query" : "record";
  const [projectId, setProjectId] = useState(0);
  const [projectReady, setProjectReady] = useState(false);
  const [allProjects, setAllProjects] = useState([]);

  const [session, setSession] = useState(null);
  const [text, setText] = useState("");
  const [readback, setReadback] = useState(null);
  const [readbackDone, setReadbackDone] = useState(false);
  const [done, setDone] = useState(null);
  const [answer, setAnswer] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [asr, setAsr] = useState(null);
  const [draft, setDraft] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [lots, setLots] = useState([]);
  const [projectName, setProjectName] = useState("");
  const [mic, setMic] = useState("idle");
  const [ttsLocal, setTtsLocal] = useState(null);
  const [justTranscribed, setJustTranscribed] = useState(false);
  const [confirmRetry, setConfirmRetry] = useState(null);
  const [confirmStatus, setConfirmStatus] = useState(null);
  const [sessionNonce, setSessionNonce] = useState(0);
  const recRef = useRef(null);
  const streamRef = useRef(null);

  const projectIdRef = useRef(0);
  const modeRef = useRef(mode);
  const sessionRef = useRef(null);
  const draftRef = useRef(null);
  const viewSeq = useRef(0);
  const startSeq = useRef(0);
  const resourceSeq = useRef(0);
  const confirmBusyRef = useRef(false);
  const confirmContextRef = useRef(null);
  const patchQueueRef = useRef(null);
  if (!patchQueueRef.current) patchQueueRef.current = new DraftRevisionQueue();
  const textFlushersRef = useRef(new Map());
  const latestFieldsRef = useRef(null);
  const summaryRef = useRef(null);
  const lastSummaryDraftRef = useRef(null);
  const micStateRef = useRef("idle");
  const micStartingRef = useRef(false);
  const micStoppingRef = useRef(false);
  projectIdRef.current = projectId;
  modeRef.current = mode;
  sessionRef.current = session;
  draftRef.current = draft;
  if (draft?.fields) latestFieldsRef.current = draft.fields;
  const confirmLocked = !!confirmRetry || confirmBusyRef.current;
  const draftPid = draftProjectOf(draft);
  const resourcePid = draftPid || projectId;

  useEffect(() => {
    if (!loaded || !user) return;
    let alive = true;
    api("/api/projects").then((d) => {
      if (!alive) return;
      const list = d.projects || [];
      setAllProjects(list);
      const savedPid = typeof window !== "undefined" ? num(localStorage.getItem("jz-project")) : 0;
      const urlOk = !!urlPid && list.some((x) => num(x.id) === urlPid);
      const savedOk = !!savedPid && list.some((x) => num(x.id) === savedPid);
      if (savedPid && !savedOk) { try { localStorage.removeItem("jz-project"); } catch {} }
      const next = urlOk ? urlPid : savedOk ? savedPid : 0;
      if (urlPid && !urlOk) syncProject(next);
      else if (next && savedPid !== next) syncProject(next);
      setProjectId(next);
      projectIdRef.current = next;
      setProjectName(list.find((p) => num(p.id) === next)?.name || "");
      setProjectReady(true);
      if ((urlPid && !urlOk) || (savedPid && !savedOk)) {
        setErr({ message: "原项目无效、已归档或无权查看，已清除；请重新选择项目。系统不会自动改用其他项目。" });
      }
    }).catch((e) => {
      if (!alive) return;
      setAllProjects([]); setProjectId(0); setProjectReady(true); setErr(e);
    });
    return () => { alive = false; };
    // 仅登录就绪时校验一次，后续切换由 changeProject 主动更新。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, user]);

  // 切项目/模式立即作废旧响应；确认结果未知时 changeProject 会拒绝切换。
  useEffect(() => {
    const my = ++viewSeq.current;
    patchQueueRef.current.reset(null, null);
    latestFieldsRef.current = null;
    lastSummaryDraftRef.current = null;
    setSession(null); setDraft(null); setAnswer(null); setReadback(null);
    setReadbackDone(false); setDone(null); setErr(null); setJustTranscribed(false);
    setConfirmStatus(null);
    return () => { if (viewSeq.current === my) viewSeq.current += 1; };
  }, [projectId, mode]);

  // 新草稿出现后把视线带到摘要卡；只在草稿 id 变化时做一次，避免每次按键响应都抢焦点。
  useEffect(() => {
    const id = draft?.draftId || draft?.id || null;
    if (mode !== "record" || !id || lastSummaryDraftRef.current === id) return;
    lastSummaryDraftRef.current = id;
    const t = setTimeout(() => {
      try {
        summaryRef.current?.focus?.({ preventScroll: true });
        summaryRef.current?.scrollIntoView?.({ block: "start", behavior: "smooth" });
      } catch { summaryRef.current?.scrollIntoView?.({ block: "start" }); }
    }, 30);
    return () => clearTimeout(t);
  }, [draft?.draftId, draft?.id, mode]);

  function stillCurrent(pid, m, sid) {
    return projectIdRef.current === pid && modeRef.current === m &&
      (!sid || sessionRef.current?.sessionId === sid);
  }

  // 选定项目后才 start；无项目时不创建会话，避免草稿落到默认项目。
  useEffect(() => {
    if (!loaded || !user || !projectReady || !projectId) {
      if (projectReady && !projectId) setSession(null);
      return;
    }
    const pid = projectId, m = mode, my = ++startSeq.current;
    patchQueueRef.current.reset(null, null);
    latestFieldsRef.current = null;
    setSession(null); setDone(null); setAnswer(null); setDraft(null); setReadback(null);
    setConfirmRetry(null); setConfirmStatus(null);
    confirmContextRef.current = null;
    api("/api/voice", { method: "POST", body: { action: "start", input: { projectId: pid, mode: m } } })
      .then((d) => {
        if (my !== startSeq.current || !stillCurrent(pid, m)) return;
        setSession(d); setAsr(d.asr);
      })
      .catch((e) => { if (my === startSeq.current && stillCurrent(pid, m)) setErr(e); });
    return () => { if (startSeq.current === my) startSeq.current += 1; };
  }, [loaded, user, projectReady, projectId, mode, sessionNonce]);

  // 账户/专户跟随页面项目；若已明确切到草稿实际项目，则使用草稿项目，避免选到别项目账户。
  useEffect(() => {
    if (!projectReady || !projectId || !resourcePid) { setAccounts([]); setLots([]); return; }
    const pid = projectId, m = mode, rid = resourcePid, my = ++resourceSeq.current;
    const p = allProjects.find((x) => num(x.id) === pid);
    setProjectName(p?.name || "");
    setAccounts(p && num(p.id) === rid ? (p.postableAccounts || []) : []);
    api("/api/accounts?project=" + encodeURIComponent(rid)).then((d) => {
      if (my === resourceSeq.current && stillCurrent(pid, m)) setLots(d.lots || []);
    }).catch(() => { if (my === resourceSeq.current && stillCurrent(pid, m)) setLots([]); });
    // 项目目录已带 postableAccounts；跨项目草稿再从 accounts 接口取账户明细。
    if (!(p && num(p.id) === rid)) {
      api("/api/projects").then((d) => {
        const actual = (d.projects || []).find((x) => num(x.id) === rid);
        if (my === resourceSeq.current && stillCurrent(pid, m)) setAccounts(actual?.postableAccounts || []);
      }).catch(() => {});
    }
    return () => { if (resourceSeq.current === my) resourceSeq.current += 1; };
  }, [projectReady, projectId, mode, resourcePid, allProjects]);

  function changeProject(nextPid) {
    if (confirmBusyRef.current || confirmContextRef.current) {
      setErr({ message: "上一次确认正在处理或结果未知，可能已经入账。请先按原内容重试或查询状态/回读，暂不能切换项目。" });
      return;
    }
    const pid = num(nextPid);
    viewSeq.current += 1; startSeq.current += 1; resourceSeq.current += 1;
    projectIdRef.current = pid;
    setConfirmStatus(null); setConfirmRetry(null);
    setProjectId(pid); syncProject(pid);
  }

  // TTS 本地音色核验（必须在任何条件 return 之前挂载 hook，否则条件渲染导致 hooks 数量变化 → React #310）
  useEffect(() => {
    if (typeof window !== "undefined" && window.speechSynthesis) {
      checkLocalTts();
      window.speechSynthesis.onvoiceschanged = checkLocalTts;
      const t = setTimeout(checkLocalTts, 800);
      return () => { window.speechSynthesis.onvoiceschanged = null; clearTimeout(t); };
    }
  }, []);

  if (!loaded) return <div className="wrap">加载中…</div>;
  if (!user) { router.replace("/"); return null; }

  function requestGuard(pid, m, sid, gen) {
    return gen === viewSeq.current && stillCurrent(pid, m, sid);
  }

  function receiptDone(d, fallbackPid) {
    const receipt = d.receipt || {};
    const pid = num(d.projectId ?? receipt.projectId ?? fallbackPid);
    return {
      ...receipt, ...d, receipt, projectId: pid || null,
      businessNo: d.businessNo || receipt.businessNo || "",
      state: "done", confirmed: true,
    };
  }

  async function submitText(override) {
    const t = (override ?? text).trim();
    const curSession = sessionRef.current;
    if (!t || !curSession) return;
    if (confirmBusyRef.current || confirmContextRef.current) {
      setErr({ message: "上一次确认结果尚未核实。请先“查询状态/回读”或按原内容重试，暂不能发送新的修改。" });
      return;
    }
    const sid = curSession.sessionId, pid = projectIdRef.current, m = modeRef.current, gen = viewSeq.current;
    setBusy(true); setErr(null); setReadback(null); setDone(null); setAnswer(null);
    try {
      const clientEventId = `ev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const d = await api("/api/voice", { method: "POST", body: { action: "segment", input: { sessionId: sid, clientEventId, text: t, kind: "segment" } } });
      if (!requestGuard(pid, m, sid, gen)) return;
      if (m === "query") setAnswer(d);
      else if (d.state === "done") {
        // 语音口令确认成功也必须显示原回执；项目取服务端草稿/回执，而非当前页面项目。
        setDone(receiptDone(d, draftProjectOf(d) || pid));
        setReadback(null); setDraft(null); setConfirmRetry(null);
        confirmContextRef.current = null;
        setSession((s) => ({ ...s, state: "done", draftId: null }));
        setText("");
      } else {
        if (d.draftId && curSession?.draftId !== d.draftId) setReadbackDone(false);
        setSession((s) => ({ ...s, state: d.state, draftId: d.draftId, revision: d.revision }));
        if (d.fields) {
          const q = patchQueueRef.current;
          // 若本段响应早于已发出的字段 patch，不得用旧 fields/revision 覆盖队列的新状态。
          if (d.draftId !== q.draftId || q.revision == null || d.revision == null || Number(d.revision) >= Number(q.revision)) {
            q.applyExternal(d.draftId, d.revision);
            latestFieldsRef.current = d.fields;
            setDraft(d);
          }
        }
        setText("");
      }
    } catch (e) {
      if (requestGuard(pid, m, sid, gen)) setErr(e);
    } finally {
      setBusy(false);
    }
  }

  async function doReadback() {
    const cur = sessionRef.current;
    if (!cur) return;
    const sid = cur.sessionId, pid = projectIdRef.current, m = modeRef.current, gen = viewSeq.current;
    const draftId = draftRef.current?.draftId || cur.draftId || null;
    setBusy(true); setErr(null); setReadback(null);
    try {
      const d = await api("/api/voice", { method: "POST", body: { action: "readback", input: { sessionId: sid, draftId } } });
      if (!requestGuard(pid, m, sid, gen)) return;
      setReadback(d);
      if (d.card) {
        const next = { ...d, state: d.draftState || d.state, draftId: d.draftId || draftId };
        patchQueueRef.current.applyExternal(next.draftId, d.revision);
        if (d.fields) latestFieldsRef.current = d.fields;
        setDraft(next);
      }
      setReadbackDone(true);
      setSession((s) => ({ ...s, state: "awaiting_confirm", draftId: d.draftId || s.draftId, revision: d.revision }));
      // 回读只显示文字；本地语音由用户再次点击“听一遍”触发，绝不自动播放。
    } catch (e) {
      if (requestGuard(pid, m, sid, gen)) setErr(e);
    } finally {
      if (requestGuard(pid, m, sid, gen)) setBusy(false);
    }
  }

  function finishConfirmed(d, ctx) {
    const receipt = d.receipt || {};
    const actualPid = num(d.projectId ?? receipt.projectId ?? ctx?.projectId);
    setDone(receiptDone(d, actualPid));
    setReadback(null); setDraft(null); setConfirmRetry(null); setConfirmStatus(null);
    confirmContextRef.current = null;
    setSession((s) => ({ ...s, state: "done", draftId: d.draftId || s?.draftId || null }));
  }

  function registerTextFlush(testid, flush) {
    if (flush) textFlushersRef.current.set(testid, flush);
    else textFlushersRef.current.delete(testid);
  }

  // 确认前必须先把当前焦点输入和已排队的离散字段修改保存完。返回时队列 revision
  // 已是最后一次成功 patch 的 revision；确认请求只使用这个值，绝不使用旧渲染快照。
  async function flushDraftEdits() {
    for (const flush of [...textFlushersRef.current.values()]) await flush();
    await patchQueueRef.current.flush();
    const q = patchQueueRef.current;
    if (q.draftId != null && q.revision != null) {
      const current = draftRef.current;
      if (current) {
        draftRef.current = { ...current, draftId: q.draftId, revision: q.revision };
      }
    }
    return draftRef.current;
  }

  async function executeConfirm(modeConfirm, retry = false) {
    if (confirmBusyRef.current) return;
    const cur = sessionRef.current;
    if (!cur) return;
    let ctx;
    if (retry) {
      // 网络未知后的重试：严格沿用原 session/draft/revision/mode，不 flush、不重新 patch。
      if (!confirmContextRef.current) {
        setErr({ message: "没有可沿用的原确认上下文；请先查询状态，切勿直接重新记账。" });
        return;
      }
      ctx = confirmContextRef.current;
    } else if (confirmContextRef.current) {
      setConfirmStatus({ phase: "unknown", message: "上次确认结果仍未知。请按原内容重试，或先查询状态/回读；不要重新修改后再次确认。" });
      return;
    } else {
      // flush 期间也阻止重复点击；两个确认不能拿同一个旧 revision 并发发送。
      confirmBusyRef.current = true;
      setBusy(true); setErr(null);
      try {
        // 离散字段普通失败明确重试；文本由输入缓冲按当前 local 值重试。
        // 版本冲突仍由 reviewError 阻止，必须读回核对。
        await patchQueueRef.current.retryFailed({ excludeText: true });
        await flushDraftEdits();
      } catch (e) {
        confirmBusyRef.current = false;
        setBusy(false);
        if (e?.code === "IME_COMPOSING") { setErr(e); return; }
        setErr(e);
        const current = draftRef.current;
        const id = patchQueueRef.current.draftId || current?.draftId || cur.draftId;
        if ((e?.code === "VERSION" || e?.code === "DRAFT_SUPERSEDED") && !e.statusReviewed) {
          await queryConfirmStatus({ draftId: id, preserveError: e });
        }
        return;
      }
      const currentDraft = draftRef.current;
      const q = patchQueueRef.current;
      ctx = {
        sessionId: cur.sessionId,
        draftId: q.draftId || currentDraft?.draftId || cur.draftId || null,
        expectedRevision: q.revision ?? currentDraft?.revision ?? readback?.revision ?? cur.revision ?? null,
        mode: modeConfirm,
        projectId: num(currentDraft?.projectId) || projectIdRef.current,
      };
    }
    if (!ctx.draftId) {
      setErr({ message: "草稿尚未生成，不能确认。请先提交账目内容。" });
      return;
    }
    confirmContextRef.current = ctx;
    confirmBusyRef.current = true;
    const gen = viewSeq.current;
    setBusy(true); setErr(null);
    setConfirmStatus({ phase: "sending", message: retry ? "正在按原草稿、原版本、原确认方式重试…" : "正在确认…请求结果未知前请勿修改字段或切换项目。" });
    try {
      const d = await api("/api/voice", {
        method: "POST",
        body: { action: "confirm", input: {
          sessionId: ctx.sessionId, draftId: ctx.draftId,
          expectedRevision: ctx.expectedRevision, mode: ctx.mode,
        } },
      });
      if (gen !== viewSeq.current || ctx.sessionId !== sessionRef.current?.sessionId) return;
      finishConfirmed(d, ctx);
    } catch (e) {
      if (gen !== viewSeq.current || ctx.sessionId !== sessionRef.current?.sessionId) return;
      setErr(e);
      const unknown = isNetworkUnknown(e);
      if (unknown) {
        // 保留同一 sessionId/draftId/expectedRevision/mode；重试绝不重新 patch 或取新 revision。
        confirmContextRef.current = ctx;
        setConfirmRetry(ctx);
        setConfirmStatus({ phase: "unknown", message: "确认请求结果未知：可能已经入账。请按原内容重试，或先查询状态/回读；不要修改字段、换草稿或切换项目。" });
      } else {
        // 明确的确认前 4xx（VERSION/NEED_* 等）未过账，允许核对后修改；同时读回最新版本。
        confirmContextRef.current = null;
        setConfirmRetry(null);
        setConfirmStatus(null);
        if (e.code === "VERSION" || e.code === "DRAFT_SUPERSEDED" || e.code === "ALREADY_DECIDED") {
          await queryConfirmStatus({ ctx, preserveError: e });
        }
      }
    } finally {
      confirmBusyRef.current = false;
      setBusy(false);
    }
  }

  function doConfirm(modeConfirm) { return executeConfirm(modeConfirm, false); }

  async function queryConfirmStatus(opts = {}) {
    const cur = sessionRef.current;
    const ctx = opts.ctx || confirmContextRef.current || {
      sessionId: cur?.sessionId,
      draftId: opts.draftId || draftRef.current?.draftId || cur?.draftId || null,
      expectedRevision: draftRef.current?.revision ?? null,
      projectId: projectIdRef.current,
    };
    if (!ctx.sessionId) return;
    const gen = viewSeq.current;
    setBusy(true);
    if (!opts.preserveError) setErr(null);
    setConfirmStatus({ phase: "querying", message: "正在查询原草稿与确认回执…" });
    try {
      const d = await api("/api/voice", { method: "POST", body: { action: "status", input: { sessionId: ctx.sessionId, draftId: ctx.draftId } } });
      if (gen !== viewSeq.current || ctx.sessionId !== sessionRef.current?.sessionId) return;
      if (d.draftState === "confirmed" && d.receipt) {
        finishConfirmed({ ...d, ...d.receipt, receipt: d.receipt, state: "done" }, ctx);
        return;
      }
      if (d.draftState === "confirmed" && !d.receipt) {
        confirmContextRef.current = ctx; setConfirmRetry(ctx);
        setConfirmStatus({ phase: "unknown", message: "草稿已是 confirmed，但回执暂时无法读取；请稍后再次查询，切勿重新记账。" });
        return;
      }
      const nextDraft = {
        ...d, fields: d.fields, card: d.card, state: d.draftState,
        draftId: d.draftId || ctx.draftId, revision: d.revision,
      };
      patchQueueRef.current.reset(nextDraft.draftId, nextDraft.revision);
      if (nextDraft.fields) latestFieldsRef.current = nextDraft.fields;
      setDraft(nextDraft);
      if (d.card) setReadback({ ...d, readback: d.card?.readback || readback?.readback || "", card: d.card });
      setSession((s) => ({ ...s, state: d.state, draftId: d.draftId || ctx.draftId }));
      const decided = ["discarded", "superseded"].includes(d.draftState);
      const changed = ctx.expectedRevision != null && Number(d.revision) !== Number(ctx.expectedRevision);
      if (decided || changed || d.draftState !== "editing") {
        confirmContextRef.current = null; setConfirmRetry(null);
        setConfirmStatus({ phase: "conflict", message: decided
          ? `原草稿已被取代${d.supersededBy ? `，新草稿 #${d.supersededBy}` : ""}。已为你读回当前状态；请核对后在新草稿上操作，不会静默覆盖。`
          : `草稿版本已变化（当前 v${d.revision}）。已读回最新内容，请核对后再确认；原版本未被覆盖。` });
        if (!opts.preserveError) setErr({ code: "VERSION", message: `草稿版本已变化（当前 v${d.revision}），请核对后重新确认。` });
      } else {
        // 状态明确仍是同一未确认版本：可以解除“结果未知”锁，但保留原重试按钮上下文，避免用户重填。
        confirmContextRef.current = null; setConfirmRetry(null);
        setConfirmStatus({ phase: "editing", message: "已核实原草稿仍未确认，且版本未变。可按原内容重试，或核对/补充后再确认。" });
      }
      if (opts.preserveError) setErr(opts.preserveError);
    } catch (e) {
      if (gen !== viewSeq.current) return;
      setErr(e);
      confirmContextRef.current = ctx; setConfirmRetry(ctx);
      setConfirmStatus({ phase: "unknown", message: "状态查询失败，确认结果仍未知。请继续查询或按原内容重试，暂不要修改草稿或切换项目。" });
    } finally {
      setBusy(false);
    }
  }

  // 类别澄清：把「待澄清」类别确定下来（走 segment 口令，服务端 parseCommand 识为 category）。
  async function submitCategory(c) {
    const cur = sessionRef.current;
    if (!cur || confirmContextRef.current) return;
    try { await flushDraftEdits(); } catch (e) { setErr(e); return; }
    const sid = cur.sessionId, pid = projectIdRef.current, m = modeRef.current, gen = viewSeq.current;
    setBusy(true); setErr(null);
    try {
      const clientEventId = `ev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const d = await api("/api/voice", { method: "POST", body: { action: "segment", input: { sessionId: sid, clientEventId, text: c, kind: "correction" } } });
      if (!requestGuard(pid, m, sid, gen)) return;
      if (d.fields) setDraft(d);
      setSession((s) => ({ ...s, state: d.state, draftId: d.draftId }));
    } catch (e) {
      if (requestGuard(pid, m, sid, gen)) setErr(e);
    } finally { setBusy(false); }
  }

  // 草稿卡内直接改项目/账户/专户/文本：全部进入同一个串行 revision 队列。
  // patch 可以是函数，在真正发送时基于最近一次成功响应的 fields 构造，避免旧 items 整包覆盖。
  // 返回 { ok, data|error }，不把 rejection 丢给 React 事件处理器；文本 flush 会据此 reject。
  async function submitPatch(patch, editKey = "__default__") {
    const cur = sessionRef.current;
    const current = draftRef.current;
    const initialId = current?.draftId || cur?.draftId || patchQueueRef.current.draftId;
    if (!initialId || confirmContextRef.current) return { ok: false, error: new Error("草稿不可编辑或确认结果未知") };
    const q = patchQueueRef.current;
    if (q.draftId == null) q.reset(initialId, current?.revision ?? readback?.revision ?? cur?.revision ?? null);
    const sid = cur?.sessionId, gen = viewSeq.current;
    setErr(null);
    try {
      const d = await q.enqueue(async ({ draftId, expectedRevision, generation }) => {
        const base = latestFieldsRef.current || current?.fields || {};
        const finalPatch = typeof patch === "function" ? patch(base) : patch;
        return api("/api/ai", { method: "POST", body: {
          action: "update_draft",
          input: { draftId, patch: finalPatch, expectedRevision },
        } }).then((data) => ({ ...data, data, generation }));
      }, { key: editKey });
      const { data } = d;
      if (gen !== viewSeq.current || sid !== sessionRef.current?.sessionId) return { ok: true, data };
      if (d.generation !== q.generation) return { ok: false, error: Object.assign(new Error("草稿已读回，请核对后重试"), { code: "STALE_DRAFT_GENERATION" }) };
      const nextId = data.draftId || q.draftId;
      const nextDraft = { ...data, draftId: nextId, state: data.state || "editing", projectId: data.projectId, revision: data.revision };
      latestFieldsRef.current = data.fields || latestFieldsRef.current;
      draftRef.current = nextDraft;
      setDraft(nextDraft);
      setSession((s) => ({ ...s, state: "awaiting_supplement", draftId: nextId, revision: data.revision }));
      setReadback(null);
      if (data.switchedFrom) {
        setConfirmStatus({ phase: "switched", message: `已选择项目并生成新草稿 #${nextId}；请核对后再确认。` });
      }
      return { ok: true, data };
    } catch (e) {
      if (gen !== viewSeq.current) return { ok: false, error: e };
      setErr(e);
      if (e.code === "VERSION" || e.code === "DRAFT_SUPERSEDED" || e.code === "ALREADY_DECIDED") {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("jz-voice-field-version", { detail: { testid: editKey, code: e.code } }));
        }
        await queryConfirmStatus({ draftId: initialId, preserveError: e });
        e.statusReviewed = true;
      }
      return { ok: false, error: e };
    }
  }

  // 确认后跳转：记下一笔（重开 record 会话）/ 查看该笔实际项目的明细账。
  function nextRecord() {
    const actualPid = doneProjectOf(done, draft);
    if (actualPid && actualPid !== projectId) { changeProject(actualPid); return; }
    setDone(null); setDraft(null); setReadback(null); setSession(null);
    setSessionNonce((n) => n + 1);
    const q = new URLSearchParams({ project: String(projectId), mode: "record" });
    router.replace(`/voice?${q.toString()}`);
  }
  function viewLedger(pid = null, bizNo = "") {
    const actualPid = num(pid) || doneProjectOf(done, draft) || queryScopePid;
    if (!actualPid) {
      setErr({ message: "原回执没有项目 ID，无法安全打开该笔明细账；请从项目明细账中按业务号查找，不要使用当前页面项目兜底。" });
      return;
    }
    const q = new URLSearchParams({ project: String(actualPid) });
    if (bizNo) q.set("bizno", bizNo);
    router.push(`/ledger?${q.toString()}`);
  }

  // 回读本地 TTS：只在用户手势下触发，不自动播报（A07 播报不自触发）
  function speakLocal(t) {
    try {
      if (typeof window !== "undefined" && window.speechSynthesis) {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(t);
        u.lang = "zh-CN";
        // 优先绑定本地音色，避免含姓名的回读文本流向远程默认音色。
        const vs = window.speechSynthesis.getVoices() || [];
        const local = vs.find((v) => v.lang?.startsWith("zh") && v.localService === true);
        if (local) u.voice = local;
        window.speechSynthesis.speak(u);
      }
    } catch {}
  }

  // 核验本地音色：SpeechSynthesisVoice.localService===true 才是本机合成，否则回读文本可能外发。
  function checkLocalTts() {
    try {
      if (typeof window === "undefined" || !window.speechSynthesis) { setTtsLocal(false); return; }
      const vs = window.speechSynthesis.getVoices() || [];
      const local = vs.filter((v) => v.lang?.startsWith("zh") && v.localService === true);
      setTtsLocal(local.length > 0);
    } catch { setTtsLocal(false); }
  }

  function updateMic(next) {
    micStateRef.current = next;
    setMic(next);
  }

  // 麦克风录音 → 上传 /api/voice 转写。ref 状态与锁防止快速重复点击造成并发 start/stop。
  async function startRecording() {
    if (!session || micStateRef.current !== "idle" || micStartingRef.current || micStoppingRef.current) return;
    if (!asr?.ok) { setErr({ message: "语音转写未配置或不可用，请直接使用文字输入。" }); return; }
    setErr(null);
    micStartingRef.current = true;
    updateMic("requesting");
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        updateMic("denied");
        setErr({ message: "当前浏览器不支持麦克风录音，文字输入仍可正常使用。" });
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (micStateRef.current !== "requesting") {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      const recorder = new MediaRecorder(stream);
      recRef.current = recorder;
      const chunks = [];
      recorder.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        if (streamRef.current === stream) streamRef.current = null;
        if (recRef.current === recorder) recRef.current = null;
        micStoppingRef.current = false;
        const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
        if (!blob.size) { updateMic("idle"); return; }
        updateMic("transcribing");
        try {
          const d = await api("/api/voice", { method: "POST", raw: true, body: blob, headers: { "content-type": blob.type || "audio/webm" } });
          setText(d.text || "");
          updateMic("idle");
          setJustTranscribed(true); // 先预览可改，确认后再手动提交，不自动入账/查询。
        } catch (e) { updateMic("idle"); setErr(e); }
      };
      recorder.start();
      updateMic("recording");
    } catch (e) {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      recRef.current = null;
      updateMic("denied");
      setErr({ message: "麦克风权限被拒绝或设备不可用；文字输入仍可正常使用。" });
    } finally {
      micStartingRef.current = false;
    }
  }
  function stopRecording(andTranscribe = true) {
    const recorder = recRef.current;
    if (micStateRef.current !== "recording" || !recorder || recorder.state === "inactive" || micStoppingRef.current) return;
    if (!andTranscribe) {
      recorder.onstop = null;
      try { recorder.stop(); } catch {}
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      recRef.current = null;
      micStoppingRef.current = false;
      updateMic("idle");
      return;
    }
    // 只允许一次 stop；真正的转写由唯一 onstop 回调触发。
    micStoppingRef.current = true;
    try { recorder.stop(); } catch { micStoppingRef.current = false; updateMic("idle"); }
  }
  function discardRecording() {
    if (micStateRef.current === "recording") stopRecording(false);
    setText("");
  }

  const isOwner = user.role === "owner";
  const donePid = doneProjectOf(done, draft);
  const queryScopePid = num(answer?.scope?.projectId ?? answer?.pending?.projectId);
  return (
    <div className="wrap">
      <TopBar title={mode === "query" ? "查账" : "语音记账"} />
      <div className="panel">
        {/* m21307 §9：开口前必须看得见当前项目，并且能在本页切换（与文字记账一致）。 */}
        <label>当前项目（{mode === "query" ? "查账范围" : "入账前请核对"}，可在本页切换）</label>
        <select data-testid="voice-project" value={projectId || ""} disabled={confirmBusyRef.current || !!confirmContextRef.current}
          onChange={(e) => changeProject(Number(e.target.value) || 0)}>
          <option value="">请选择项目</option>
          {allProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <p className="hint" data-testid="voice-project-name">{mode === "query" ? "正在查：" : "本笔将记到："}{projectId ? (projectName || `项目 ${projectId}`) : "（未选择项目）"}</p>
        {projectReady && !projectId && <p className="readonly-note" data-testid="voice-no-project">请先选择项目；未选定项目前不会启动语音会话，也不会把草稿记到默认项目。</p>}
        {(confirmBusyRef.current || confirmContextRef.current) && <p className="readonly-note" data-testid="voice-project-locked">上次确认可能尚未完成，项目切换已锁定；请先按原内容重试或查询状态/回读。</p>}
        <details data-testid="voice-source-details" style={{ marginTop: 6 }}>
          <summary style={{ minHeight: 36 }}>语音服务与诊断（可选）</summary>
          {asr && !asr.ok && <p className="hint" data-testid="voice-asr-blocked">录音转写不可用：{asr.message}。请直接使用下方文字输入。</p>}
          {asr && asr.ok && <p className="hint" data-testid="voice-asr-ok">{asr.message}</p>}
          {ttsLocal === false && <p className="hint" data-testid="voice-tts-remote">未检测到本机离线音色；只显示文字回读，不会自动外放。</p>}
        </details>
        {/* m11808 Issue3：入账成功后不再显示「会话状态：完成」这行——「已入账」回执面板即状态，避免旧确认感残留。 */}
        {!(done && mode === "record") && (
          <p className="hint" data-testid="voice-state">会话状态：{!projectId ? "请先选择项目" : session ? (STATE_LABEL[session.state] || session.state) : "启动中…"}</p>
        )}
        {mic !== "idle" && (
          <p className="hint" data-testid="voice-mic-state">
            {mic === "requesting" ? "等待麦克风授权…" : mic === "recording" ? "正在录音…（点击「停止录音」转写）" : mic === "transcribing" ? "正在转写…" : mic === "denied" ? "麦克风不可用" : ""}
          </p>
        )}

        <details open={!draft && !done && !answer} data-testid="voice-input-details" style={{ marginTop: 10 }}>
          <summary style={{ minHeight: 40, fontSize: 17 }}>{mode === "query" ? "输入要查的问题" : "输入本笔账目（文字优先）"}</summary>
          <div style={{ marginTop: 8 }}>
            <textarea data-testid={mode === "query" ? "voice-query-text" : "voice-text"} rows={3} value={text}
              onChange={(e) => { setText(e.target.value); setJustTranscribed(false); }}
              placeholder={mode === "query" ? "例如：广告成本一共多少钱？" : "例如：11月3日买结构胶2支花了25元"} />
            <div className="row" style={{ marginTop: 8 }}>
              <button className="primary" data-testid={mode === "query" ? "voice-ask" : "voice-submit"}
                disabled={busy || confirmLocked || !projectId || !session || !text.trim()}
                onClick={() => { setJustTranscribed(false); submitText(); }}>
                {busy ? (mode === "query" ? "查询中…" : "处理中…") : (mode === "query" ? "查账" : "提交这句")}
              </button>
              {justTranscribed && <button data-testid="voice-re-record" onClick={discardRecording}>清空重录文字</button>}
            </div>
          </div>
        </details>

        {!done && !answer && (
          <div data-testid="voice-record-entry" style={{ marginTop: 10 }}>
            <button className={asr?.ok ? "bigentry" : ""} data-testid="voice-start-talk"
              disabled={!projectId || confirmLocked || !session || !asr?.ok || mic === "requesting" || mic === "transcribing" || mic === "denied"}
              onClick={() => (mic === "recording" ? stopRecording(true) : startRecording())}
              style={{ width: "100%", minHeight: asr?.ok ? 56 : 44, fontSize: 17, marginTop: 4 }}>
              {mic === "requesting" ? "等待麦克风授权…"
                : mic === "recording" ? "■ 停止录音并转写"
                : mic === "transcribing" ? "正在转写，请稍候…"
                : mic === "denied" ? "录音不可用（文字仍可使用）"
                : asr?.ok ? (mode === "query" ? "🎙️ 录音问账" : "🎙️ 录音一段")
                : "录音转写未配置（请用上方文字）"}
              {asr?.ok && mic !== "recording" && mic !== "transcribing" && mic !== "requesting" && (
                <small style={{ display: "block", fontWeight: 400 }}>先转写为文字，核对后再{mode === "query" ? "查账" : "提交"}</small>
              )}
            </button>
            {mic === "recording" && (
              <div className="row" style={{ marginTop: 6 }}>
                <button data-testid="voice-mic-cancel" onClick={discardRecording}>取消本次录音</button>
              </div>
            )}
            {justTranscribed && mic === "idle" && (
              <p className="hint" data-testid="voice-preview-hint">已转写，请核对上方文字后再点「{mode === "query" ? "查账" : "提交这句"}」。</p>
            )}
          </div>
        )}
        <Err err={err} />
        {confirmStatus && mode === "record" && !done && (
          <div className="panel" data-testid="voice-confirm-status" data-phase={confirmStatus.phase} role="status">
            <p className={confirmStatus.phase === "unknown" || confirmStatus.phase === "conflict" ? "readonly-note" : "hint"}>{confirmStatus.message}</p>
            {(confirmRetry || confirmStatus.phase === "unknown" || confirmStatus.phase === "querying") && (
              <div className="row" style={{ marginTop: 8 }}>
                {confirmRetry && <button className="primary" data-testid="voice-confirm-retry" disabled={busy}
                  onClick={() => executeConfirm(confirmRetry.mode, true)}>按原内容重试</button>}
                <button data-testid="voice-confirm-query" disabled={busy || !session}
                  onClick={() => queryConfirmStatus()}>查询状态/回读</button>
              </div>
            )}
          </div>
        )}
      </div>

      {mode === "record" && !done && session?.draftId && (
        <div data-testid="voice-draft" style={{ marginTop: 10 }}>
          <DraftCard draft={draft} submitCategory={submitCategory} accounts={accounts} lots={lots} submitPatch={submitPatch}
            onConfirm={doConfirm} onSelectProject={(pid) => submitPatch({ projectId: pid, selectProject: true })}
            busy={busy} locked={confirmLocked} allProjects={allProjects}
            registerTextFlush={registerTextFlush} summaryRef={summaryRef}
            projectName={allProjects.find((p) => Number(p.id) === Number(draftProjectOf(draft) || projectId))?.name || projectName}
            sessionState={session?.state} readbackDone={readbackDone} />
          <details style={{ marginTop: 6 }} data-testid="voice-readback-details">
            <summary style={{ minHeight: 36 }}>可选：听一遍 / 查看完整回读</summary>
            <button data-testid="voice-readback" disabled={busy || confirmLocked} onClick={doReadback} style={{ marginTop: 8 }}>生成回读（不自动播放）</button>
            {ttsLocal === true && readback && <button onClick={() => speakLocal(readback.readback)}>试听本机语音</button>}
          </details>
        </div>
      )}

      {readback && !done && (() => {
        const rbCard = readback.card || {};
        const rbMissing = rbCard.missing || [];
        const rbIssues = rbCard.lineIssues || [];
        const hasMissing = rbMissing.length > 0;
        const hasIssues = rbIssues.length > 0;
        const rbDecided = ["confirmed", "discarded", "superseded"].includes(rbCard.state || readback.state);
        const rbProjectIssue = !!(rbCard.projectUnknown || rbCard.projectAmbiguous);
        const rbBlocked = rbDecided || rbProjectIssue;
        return (
          <div className="panel" data-testid="voice-readback-panel">
            <h3>回读确认</h3>
            <p className="result" data-testid="voice-readback-text">{readback.readback}</p>
            <p className="hint">版本 v{readback.revision}。请口语确认「确认记账」或「确认记成本」。</p>
            {hasMissing || hasIssues || rbBlocked ? (
              <p className="readonly-note" data-testid="voice-readback-missing">
                {rbDecided
                  ? "该草稿已确认或已被取代，不能再次作为新账确认；请查询原回执或核对当前新草稿。"
                  : rbProjectIssue
                    ? "项目尚未明确，请先在草稿卡中选择候选项目；未解决前不能确认。"
                    : hasIssues
                      ? `明细有冲突：${rbIssues[0].message}。请先修正后再回读确认（当前不能入账）。`
                      : `还需补充：${rbMissing.map((m) => m.label).join("、")}。请先补全字段后再回读确认（当前不能入账）。`}
              </p>
            ) : (
              <div className="row">
                <button className="primary" data-testid="voice-confirm-paid" disabled={busy || confirmLocked} onClick={() => doConfirm("paid")}>确认记账</button>
                <button data-testid="voice-confirm-cost" disabled={busy || confirmLocked} onClick={() => doConfirm("cost")}>确认记成本</button>
              </div>
            )}
          </div>
        );
      })()}

      {done && mode === "record" && (
        <div className="panel" data-testid="voice-done">
          <h3>已入账</h3>
          <p data-testid="voice-done-kind">业务号 {done.businessNo} · {
            // P1③：统一文案——「确认成本」是操作，「付款待核实 / 未付款 / 已付款」是状态。
            done.kind === "cost_only"
              ? `成本已确认 · ${done.payStatus === "unpaid" ? "未付款" : "付款待核实"} ${fmtCent(done.amountCent)}`
              : done.kind === "income" ? `收入 ${fmtCent(done.amountCent)}`
              : done.payStatus === "partial"
                ? `部分已付 · 成本 ${fmtCent(done.costCent)} · 实付 ${fmtCent(done.amountCent)}`
                : `已付款 ${fmtCent(done.amountCent)}`
          }</p>
          {done.kind === "cost_only" && <p className="hint" data-testid="voice-done-no-cash">本次只确认成本，未产生现金流水。</p>}
          <div className="row" style={{ marginTop: 8 }}>
            <button className="primary" data-testid="voice-next" onClick={nextRecord}>记下一笔</button>
            {/* P1④：回执直接通往该笔明细 */}
            {done.businessNo && donePid && (
              <button data-testid="voice-view-entry" onClick={() => viewLedger(donePid, done.businessNo)}>查看本笔</button>
            )}
            {done.businessNo && !donePid && (
              <button data-testid="voice-view-entry-disabled" disabled title="原回执没有项目 ID，不能使用当前页面项目猜测跳转">查看本笔（缺少项目ID）</button>
            )}
            {done.businessNo && !donePid && <p className="readonly-note">原回执未携带项目 ID，已禁用跨项目“查看本笔”；请按业务号在正确项目中查找。</p>}
            <button data-testid="voice-goto-ledger" onClick={() => viewLedger()}>查看明细账</button>
          </div>
        </div>
      )}

      {answer && (
        <div className="panel" data-testid="voice-answer">
          {/* missing/unverifiable 的 message 就是主答案，只在 h3 渲染一次；testid 保留给回归测试。 */}
          <h3 data-testid={answer.result_state === "missing" ? "voice-missing" : answer.result_state === "unverifiable" ? "voice-unverifiable" : undefined}>{answer.message}</h3>
          {/* m18048：语音/转写入口与「普通查账」展示同一套澄清协议——选项由服务端 pending 校验，前端只回传选项文本 */}
          {answer.result_state === "clarify" && (
            <div data-testid="voice-clarify">
              {answer.question && answer.question !== answer.message && <p className="readonly-note">{answer.question}</p>}
              <div className="row">
                {(answer.options || []).map((o) => (
                  <button key={o.key} type="button" data-testid={`voice-option-${o.key}`} disabled={busy}
                    onClick={() => submitText(o.text || o.title)}>{o.title}</button>
                ))}
              </div>
            </div>
          )}
          <details data-testid="voice-query-diagnostics" style={{ marginTop: 8 }}>
            <summary style={{ minHeight: 36 }}>查询口径、语音与诊断</summary>
            <p className="hint" data-testid="voice-scope">指标：{answer.metric_code || "—"} ｜ 状态：{answer.result_state}{queryScopePid ? ` ｜ 原单项目 #${queryScopePid}` : ""}</p>
            <p className="hint">语音转写：{asr?.ok ? (asr.message || "可用") : "未配置或不可用，使用文字查账"}</p>
            <p className="hint">本机语音合成：{ttsLocal === true ? "可用" : ttsLocal === false ? "未检测到本机离线音色（不会自动播放）" : "检测中"}</p>
          </details>
          {answer.result_state === "value" && answer.value_scaled != null && (
            // m18048 §2：数量类指标必须显示「值+单位」，不能硬编码成「元」（问数量答金额是最严重的错）。
            <p className="result" data-testid="voice-value">
              {answer.display || (/cent/.test(answer.value_unit || "") || !answer.value_unit
                ? `${fmtCent(answer.value_scaled)} 元`
                : `${(answer.value_scaled / 100).toFixed(answer.value_scaled % 100 === 0 ? 0 : 2)} ${answer.value_unit}`)}
            </p>
          )}
          {Array.isArray(answer.detail) && answer.detail.length > 0 && (
            <div data-testid="voice-detail">
              {answer.detail.map((d, i) => (
                <div key={i} className="todo-item"><b>{d.title || d.item || d.category || d.account || d.internal_no || d.option}</b>
                  <span className="ledger-sub">{d.cost != null ? `${d.cost} 元` : d.value != null ? `${d.value} 元` : ""}{d.history ? " ｜ 含历史快照" : ""}{d.buy_unit != null ? `进货 ${d.buy_unit} 元/${d.unit}` : ""}{d.settle_unit != null ? ` ｜ 结算 ${d.settle_unit} 元/${d.unit}` : ""}{d.qty != null ? ` ｜ ${d.qty} ${d.unit}` : ""}{d.message ? ` ｜ ${d.message}` : ""}</span>
                  {(() => {
                    const bizNo = d.business_no || d.businessNo || "";
                    const detailPid = num(d.projectId ?? d.project_id) || queryScopePid;
                    if (!bizNo) return null;
                    return detailPid
                      ? <a className="link" data-testid={`voice-query-open-${i}`} href={`/ledger?project=${detailPid}&bizno=${encodeURIComponent(bizNo)}`}>打开原单 {bizNo}</a>
                      : <span className="hint" data-testid={`voice-query-open-disabled-${i}`}>原单未带项目 ID，不能使用当前页面项目猜测跳转。</span>;
                  })()}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function VoicePage() {
  return <Suspense fallback={<div className="wrap">加载中…</div>}><VoiceInner /></Suspense>;
}
