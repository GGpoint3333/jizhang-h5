// 草稿确认入账：只有本人确认才扣款；确认前余额不动。
// 复用 postEntry（幂等 requestKey=draft/<id>），成功后 entry_draft→confirmed 并挂 posted_event。
import { createHash } from "node:crypto";
import { tx } from "./db.mjs";
import { require, units } from "./money.mjs";
import { requireProject, audit } from "./perm.mjs";
import { postEntry, postLot, postTransfer } from "./ledger.mjs";
import { linkPayment, findPrepaySources } from "./payment.mjs";
import { validateLines } from "./pricing.mjs";
import { candidateContract } from "./candidate-contract.mjs";

function err(code) { const e = new Error(code); e.code = code; return e; }

// 确认指纹只绑定真正影响入账的字段。description/sourceText 等展示文字允许在重试时原样回传，
// 但金额、项目、账户、明细、附加付款、核销/预付选择任一不同，都不能被当成同一次确认回放。
const CONFIRM_FIELDS = [
  "projectId", "direction", "kind", "op", "amount", "cost", "accountId", "category",
  "businessDate", "businessDateHint", "description", "supplier", "recipient", "location",
  "items", "labor", "machine", "refSettle", "split", "weights", "costSplit",
  "prepay", "isPrepay", "prepayApply", "extraPayments", "lotId",
  "fromProject", "toProject", "fromAccount", "toAccount",
];
function confirmationFields(f) {
  const out = {};
  for (const k of CONFIRM_FIELDS) if (f[k] !== undefined) out[k] = f[k];
  return out;
}
function normalizeConfirmedFields(f) {
  // 与 postEntry 的方向归一保持同一合同：收入不得携带采购成本、明细、附加付款或
  // 预付抵扣。opening 是独立期初类型，不能因 direction=in 被改成营业收入。
  if (f.kind === "opening" || f.kind === "lot" || f.kind === "transfer" || !(f.kind === "income" || f.direction === "in")) return f;
  const normalized = {
    ...f,
    kind: "income", direction: "in", cost: "", items: [], labor: null, machine: null,
    refSettle: "", costSplit: null, split: null, weights: null, costConflict: null,
    extraPayments: [], prepayApply: null,
  };
  return normalized;
}
function confirmationHash(f) {
  return createHash("sha256").update(JSON.stringify(confirmationFields(f))).digest("hex");
}
function sameConfirmation(draft, fields, expectedRevision) {
  return draft.state === "confirmed" && draft.receipt_json
    && draft.confirmed_revision != null
    && expectedRevision != null && Number(expectedRevision) === Number(draft.confirmed_revision)
    && draft.confirmation_hash === confirmationHash(normalizeConfirmedFields(fields));
}
function replayReceipt(db, user, draft) {
  requireProject(db, user, draft.project_id);
  const stored = JSON.parse(draft.receipt_json);
  return { ...stored, replay: true, confirmed: true, revision: draft.revision };
}
function assertProjectResolved(base, supplied, draft) {
  // 以服务端持久化的原始 fields 为准：payload 里的 projectUnknown:null 不能洗白解析阶段的阻断。
  // 解除标记的唯一入口是 updateDraft(selectProject:true)，它会清除标记并递增 revision。
  const f = { ...base, ...(supplied || {}) };
  if (f.projectId != null && Number(f.projectId) !== draft.project_id) throw err("PROJECT_MISMATCH");
  for (const source of [base, f]) {
    if (source.splitRequired) {
      const e = new Error(source.splitRequired.message || "一句话包含多笔采购，请拆成多笔后分别确认");
      e.code = "SPLIT_REQUIRED";
      throw e;
    }
    if (source.projectUnknown) {
      const e = new Error(`记录里点名的项目「${source.projectUnknown.name ?? (source.projectUnknown.projectId != null ? "项目" + source.projectUnknown.projectId : "未指名")}」不存在，请先在草稿里改选一个项目再确认`);
      e.code = "PROJECT_UNKNOWN";
      throw e;
    }
    if (source.projectAmbiguous) {
      const e = new Error(`记录里点名的项目「${source.projectAmbiguous.name ?? "未指名"}」匹配到多个候选，请先在草稿里选定一个项目再确认`);
      e.code = "PROJECT_AMBIGUOUS";
      throw e;
    }
  }
}

function sameValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function isBlank(v) {
  return v == null || v === "" || (Array.isArray(v) && v.length === 0);
}
function sameSuppliedValue(key, next, previous) {
  if (sameValue(next, previous)) return true;
  // 旧页面在确认时才选择“这笔附加付款核销哪张旧单”，原草稿数组项没有 linkTargetEventId。
  // 只允许为原本未指定核销目标的数组项补一个目标；金额、收款方、日期及已有核销目标的变更
  // 仍属于内容不同的编辑，省略 revision 时必须拒绝。
  if (key === "extraPayments" && Array.isArray(next) && Array.isArray(previous) && next.length === previous.length) {
    return next.every((item, i) => {
      const old = previous[i];
      if (!item || typeof item !== "object" || !old || typeof old !== "object") return false;
      const copy = { ...item };
      for (const linkKey of ["linkTargetEventId", "linkId"]) {
        if ((old[linkKey] == null || old[linkKey] === "") && copy[linkKey] != null) delete copy[linkKey];
      }
      return sameValue(copy, old);
    });
  }
  return false;
}
function assertOmittedRevisionDoesNotOverwrite(base, supplied) {
  // 旧客户端不传 expectedRevision 时，只允许补全草稿中原本缺失的字段（例如选择账户/类别/日期）。
  // 若显式回传了与服务端不同的金额、项目、明细或核销选择，就无法区分“本次修改”和“旧页面旧内容”，
  // 必须按 VERSION 拒绝；新页面会携带当前 revision，允许在确认时提交同版编辑。
  if (!supplied || typeof supplied !== "object") return;
  for (const k of CONFIRM_FIELDS) {
    if (!Object.hasOwn(supplied, k)) continue;
    if (sameSuppliedValue(k, supplied[k], base[k])) continue;
    if (isBlank(base[k]) && !isBlank(supplied[k])) continue;
    throw err("VERSION");
  }
}

// 只有用户实际修正了产生冲突的财务字段，并通过明细算术校验，才允许解除 costConflict。
// 单独传 costConflict:null / resolveCostConflict:true、只改描述或只换账户都不能解除。
const CONFLICT_FINANCIAL_FIELDS = ["kind", "direction", "amount", "cost", "items", "labor", "machine", "extraPayments", "prepayApply", "split", "weights", "costSplit"];
function conflictResolution(base, patch, f, explicitFlag) {
  if (!base.costConflict) return false;
  const changed = CONFLICT_FINANCIAL_FIELDS.some((k) => Object.hasOwn(patch || {}, k) && !sameValue(base[k], f[k]));
  if (!changed) {
    if (explicitFlag === true) throw err("COST_CONFLICT");
    return false;
  }
  if (explicitFlag !== true) return false;
  const costRaw = f.cost ?? f.amount;
  const costCent = costRaw != null && costRaw !== "" ? units(costRaw) : null;
  const checked = validateLines(f.items, costCent);
  if (checked.issues.length) {
    const e = err(checked.issues[0].code || "COST_CONFLICT");
    e.detail = checked.issues;
    throw e;
  }
  return true;
}
function assertCostConflict(base, supplied, f, { resolve = false, patch = null } = {}) {
  if (!base.costConflict) {
    if (f.costConflict) throw err("COST_CONFLICT");
    return false;
  }
  const resolved = conflictResolution(base, patch || supplied || {}, f, resolve);
  if (!resolved) throw err("COST_CONFLICT");
  return true;
}

// m24193 ④：按「收款方 + 旧单业务日期 + 未结清」找可核销旧单；0 或多张都不猜。
function openDocsFor(db, { projectId, payee, businessDate, excludeEventId }) {
  const rows = db.prepare("SELECT event_id, business_no, business_date, counterparty, payee, cost_cent, linked_cent FROM v_open_doc WHERE project_id=?").all(projectId);
  return rows.filter((r) => r.event_id !== excludeEventId
    && (r.cost_cent || 0) - (r.linked_cent || 0) > 0
    && (!payee || String(r.payee || "").includes(payee) || String(r.counterparty || "").includes(payee))
    && (!businessDate || r.business_date === businessDate))
    .map((r) => ({ ...r, payable_cent: (r.cost_cent || 0) - (r.linked_cent || 0) }));
}

export function confirmDraft(db, user, { draftId, fields, expectedRevision = null }) {
  const draft = db.prepare("SELECT * FROM entry_draft WHERE id=?").get(draftId);
  if (!draft) throw err("NOT_FOUND");
  if (draft.owner_id !== user.id) throw err("DENIED");
  // m24193 ⑤：确认成功后的响应丢失 → 客户端重试必须拿回**原回执与全部子业务号**，
  // 而不是 ALREADY_DECIDED。前提：当前用户仍是草稿主人，且仍有该项目权限。
  if (draft.state !== "editing") {
    const finalFields = { ...JSON.parse(draft.fields_json || "{}"), ...(fields || {}) };
    if (sameConfirmation(draft, finalFields, expectedRevision)) return replayReceipt(db, user, draft);
    throw err(draft.state === "discarded" ? "DRAFT_SUPERSEDED" : "ALREADY_DECIDED");
  }
  // 旧版本 / 基于旧版本的未确认修改仍按版本冲突处理（不覆盖别人的新改动）。
  if (expectedRevision != null && Number(expectedRevision) !== Number(draft.revision)) throw err("VERSION");
  requireProject(db, user, draft.project_id);
  const base = JSON.parse(draft.fields_json || "{}");
  // 项目阻断/错项目优先于旧字段版本检查：既保留既有 PROJECT_MISMATCH/PROJECT_UNKNOWN 错误码，
  // 也避免旧 payload 借 VERSION 之外的路径绕过项目归属核验。
  assertProjectResolved(base, fields, draft);
  // revision=1 表示草稿创建后从未 update：首次确认补类别/账户/拆分/核销是既有合法编辑。
  // 一旦 update 到 rev>1，省略 rev 的旧 payload 就不能覆盖已保存修改（C1 红线）。
  if (expectedRevision == null && Number(draft.revision) !== 1) assertOmittedRevisionDoesNotOverwrite(base, fields);
  const f = normalizeConfirmedFields({ ...base, ...(fields || {}) });
  // m18048 §4：明细/同口径金额冲突必须由服务端硬拦——前端 lineIssues 禁用按钮只是提示，
  // 直接调 confirmDraft 绕过前端时不能写入错误金额（规格：冲突时阻止自动入账）。
  // 只有 updateDraft 的显式核对+实际财务修正才能解除；confirm 传 costConflict:null 无效。
  assertCostConflict(base, fields, f);
  // cost_only（句中无付款事实，仅确认成本）：不要求付款账户，金额取进货/结算成本
  const isTransfer = f.kind === "transfer";
  const isCostOnly = f.kind === "cost_only";
  if (isCostOnly) require(f.cost || f.amount, "BAD_INPUT");
  require(isCostOnly ? (f.cost || f.amount) : f.amount, "BAD_INPUT");
  require(!isCostOnly && !isTransfer ? f.accountId : true, "BAD_INPUT");
  if (isTransfer) {
    const fromProject = Number(f.fromProject ?? draft.project_id);
    const toProject = Number(f.toProject);
    const fromAccount = Number(f.fromAccount ?? f.accountId);
    const toAccount = Number(f.toAccount);
    require(fromProject === Number(draft.project_id), "PROJECT_MISMATCH");
    require([fromProject, toProject, fromAccount, toAccount].every(Number.isInteger)
      && fromProject > 0 && toProject > 0 && fromAccount > 0 && toAccount > 0, "BAD_INPUT");
    require(fromAccount !== toAccount || fromProject !== toProject, "SAME_ACCOUNT");
    require(!(Array.isArray(f.extraPayments) && f.extraPayments.length) && !f.prepayApply, "BAD_INPUT");
  }
  // 缺日期：确认时回退到「建议今天」（businessDateHint）。用户在确认卡上已核对过建议日期，
  // 确认即视为接受该日期；不再静默默认，也不让缺日期阻断入账。
  const businessDate = f.businessDate || f.businessDateHint || "";
  require(businessDate, "BAD_INPUT");
  const input = {
    projectId: draft.project_id, businessDate, direction: f.direction || "out",
    amount: isCostOnly ? (f.cost || f.amount) : f.amount,
    accountId: isCostOnly ? undefined : Number(f.accountId), description: f.description || "",
    location: f.location || undefined, counterparty: f.supplier || undefined, recipient: f.recipient || undefined,
    category: f.category || undefined, kind: f.kind === "lot" || f.kind === "transfer" ? undefined : f.kind,
    items: f.items, labor: f.labor, machine: f.machine,
    // m21307 §24-D：人工/机械的一口价参考额（男工 2人×260 → 参考 520；搬运工一口价 600）
    // 必须随确认落到 item_line.line_settle_cent，否则明细有参考额却查不到。
    refSettle: f.refSettle || undefined,
    // 付款/成本拆分透传（验收工单A）：草稿确认与直接 API 走同一校验路径
    split: f.split, weights: f.weights, cost: isCostOnly ? (f.cost || f.amount) : f.cost, costSplit: f.costSplit,
    // m25923：预付款是 pay_only 的**子类**，必须显式标记，否则「还有多少预付款可以抵扣」
    // 会把还旧欠、付结算款一并算进去。
    isPrepay: f.prepay === true || f.isPrepay === true,
    requestKey: "draft/" + draftId,
    // m21307 §16：写入 ledger_event.draft_id，配合唯一索引防「同草稿换 requestKey 并发双写」。
    draftId,
  };
  // m21307 §16：入账与草稿状态变更必须在同一事务——旧实现 postEntry 自带事务先提交，
  // 再另起事务更新草稿，两步之间崩溃会留下「流水已 posted、草稿仍 editing、posted_event 永空」的半态。
  // tx() 可重入（内层用 SAVEPOINT），故把整段包进一个 tx，postEntry 内部失败即整体回滚。
  // m21307 §11/§17：一句话里的附加独立业务（「另还昨天旧欠45元」）在同一事务内逐笔入账，
  // 任一笔校验不过 → 整批零回滚；每笔占自己的 draft_slot，重复确认同一槽位被唯一索引挡住。
  return tx(db, () => {
    let result;
    if (isTransfer) {
      result = postTransfer(db, user, {
        fromProject: Number(f.fromProject ?? draft.project_id),
        toProject: Number(f.toProject),
        fromAccount: Number(f.fromAccount ?? f.accountId),
        toAccount: Number(f.toAccount),
        amount: f.amount,
        businessDate,
        description: f.description || "账户调拨",
        requestKey: "draft/" + draftId,
        draftId: draft.id,
        draftSlot: "main",
      });
      result.accountDeltaCent = -Math.round(Number(f.amount) * 100);
    } else {
      result = postEntry(db, user, input);
    }
    const receipts = [];
    const extras = isTransfer ? [] : (Array.isArray(f.extraPayments) ? f.extraPayments : []);
    if (extras.some((e) => e && (e.accountId ?? f.accountId) == null)) throw err("NEED_ACCOUNT");
    extras.forEach((e, i) => {
      const cent = Math.round(Number(e.amount) * 100);
      require(Number.isFinite(cent) && cent > 0, "BAD_INPUT");
      // m24193 ④：付款发生日与被偿还原单的业务日期分开。
      // 「另还昨天欠老王的45元」→ 钱是**今天**付的（现金流出记今天），但抵的是 12-01 的旧单。
      const payDate = e.payDate || e.paidOn || businessDate;
      const r = postEntry(db, user, {
        projectId: draft.project_id,
        businessDate: payDate,
        direction: e.repayOld ? "out" : (e.direction || "out"),
        kind: e.kind || "pay_only",
        amount: e.amount,
        // 附加还款默认从同一账户出；句中/草稿里另指定账户则覆盖。绝不猜账户。
        accountId: Number(e.accountId ?? f.accountId),
        description: e.quote || e.text || `另付款 ${e.amount} 元`,
        category: e.category || undefined,
        // 实际收款方单独落到 ledger_event.payee，供「给老王付了多少」类查询与核销追溯。
        payee: e.payee || e.recipient || f.recipient || undefined,
        requestKey: `draft/${draftId}/pay${i}`,
        draftId,
        draftSlot: `pay${i}`,
      });
      // §12/m24193 ④：指明了抵哪张原单才核销；未指明但给了「昨天」日期时，按
      // 收款方 + 旧单业务日期 + 尚未结清 唯一匹配；0 或多张一律不猜（红线：核错旧单）。
      let linkId = null;
      let linkedToEventId = e.linkTargetEventId ?? null;
      // 只有明确指向“旧欠/旧账/前账/昨天等历史单”的还款才允许自动找唯一旧单。
      // 仅以“还”开头（例如“还有钢筋30元已付”被误当还款）不得自动核销到本批
      // 刚创建的主单或其他当期单；没有明确旧欠依据时只记现金、不猜核销。
      const explicitOldDebt = /旧欠|旧账|前账|之前|昨天|昨日|前天|上次|指定原单|linkTarget/i.test(String(e.quote || "") + " " + String(e.repayDate || ""));
      if (linkedToEventId == null && e.repayOld && explicitOldDebt) {
        const cands = openDocsFor(db, { projectId: draft.project_id, payee: e.payee || e.recipient || f.recipient, businessDate: e.repayDate || e.targetDate, maxCent: cent, excludeEventId: r.eventId });
        if (cands.length === 1) linkedToEventId = cands[0].event_id;
        else if (cands.length > 1) {
          const ex = new Error(`有 ${cands.length} 张未结清旧单都能对上这笔还款（${cands.map((c) => c.business_no).join("、")}），请指定还哪一笔`);
          ex.code = "AMBIGUOUS_TARGET";
          ex.candidates = cands.map((c) => ({ eventId: c.event_id, businessNo: c.business_no, businessDate: c.business_date, counterparty: c.counterparty, payableCent: c.payable_cent }));
          throw ex;
        }
        // cands.length === 0：没有可核销旧单 → 仍记这笔付款（现金真实），但不关联；回执标注未关联。
      }
      if (linkedToEventId != null) {
        const lk = linkPayment(db, user, { cashLineId: r.cashLineId, targetEventId: linkedToEventId, linkedCent: e.amount });
        linkId = lk.linkId;
      }
      receipts.push({ slot: `pay${i}`, role: "payment", businessNo: r.businessNo, eventId: r.eventId, amountCent: cent, payDate, linkId, linkedToEventId, targetDate: linkedToEventId == null ? (e.repayDate || e.targetDate || null) : null });
    });
    // m21307 §12/§24-C：「用预付抵300」不是新的现金动作，而是把**已发生的付款现金行**关联到本笔到货原单。
    // 只写 payment_link（关联），现金流水一行都不新增/不改动；抵扣额超本笔待核销额由 trigger+服务层双重挡。
    // 抵扣来源必须唯一可判定：用户指定 cashLineId 最好；否则按项目+金额+日期找，0 个 → NO_PREPAY，
    // 多个 → AMBIGUOUS_PREPAY 让用户选（猜错=核错旧单，红线）。
    if (f.prepayApply && f.prepayApply.amount) {
      const applyCent = Math.round(Number(f.prepayApply.amount) * 100);
      require(Number.isFinite(applyCent) && applyCent > 0, "BAD_INPUT");
      const targetEventId = f.prepayApply.targetEventId ?? result.eventId;
      let srcId = f.prepayApply.sourceCashLineId ?? null;
      if (srcId == null) {
        const cands = findPrepaySources(db, { projectId: draft.project_id, cent: applyCent, beforeDate: businessDate, excludeEventId: result.eventId });
        if (cands.length === 0) throw err("NO_PREPAY");
        if (cands.length > 1) {
          const e = new Error(`可抵扣的预付款有 ${cands.length} 笔（${cands.map((c) => c.business_no).join("、")}），请指定抵哪一笔`);
          e.code = "AMBIGUOUS_PREPAY";
          e.candidates = cands.map((c) => ({ cashLineId: c.cash_line_id, businessNo: c.business_no, eventId: c.event_id, businessDate: c.business_date, unappliedCent: c.unapplied_cent }));
          throw e;
        }
        srcId = cands[0].cash_line_id;
      }
      const lk = linkPayment(db, user, { cashLineId: srcId, targetEventId, linkedCent: String(applyCent / 100) });
            const srcDoc = db.prepare("SELECT d.business_no FROM cash_line c JOIN ledger_event e ON e.id=c.event_id JOIN business_doc d ON d.id=e.doc_id WHERE c.id=?").get(srcId);
      receipts.push({ slot: "apply0", role: "prepay_apply", businessNo: srcDoc?.business_no || null, amountCent: applyCent, linkId: lk.linkId, cashLineId: srcId, targetEventId, payableCent: lk.payableCent });
    }
    // 幂等重放：postEntry 命中同 requestKey 已入账时，草稿可能仍是 editing（上次崩溃留下的半态）。
    // 此时补齐草稿，返回原回执，绝不重复入账（提交成功但响应丢失 → 再请求找回原回执）。
    // 注意顺序：draft_origin 触发器禁止在 state 已非 editing 后再 UPDATE，故先写回执、再改状态。
    audit(db, { requestId: "draft-confirm/" + draftId, seq: 1, actorId: user.id, projectId: draft.project_id, action: "confirm_draft", objectType: "entry_draft", objectKey: String(draftId), after: { eventId: result.eventId, replay: !!result.replay, extraSlots: receipts.map((x) => x.slot) } });
    // P1③：回执要区分「付款待核实 / 未付款 / 已付款」，把付款状态随结果返回。
    // 部分付款场景须能区分成本与实付：costCent=本次确认的成本，amountCent=实付。
    const payStatus = payStatusOf(f);
    const costCent = (f.kind === "income" || f.kind === "transfer") ? 0 : Math.round(Number(f.cost ?? f.amount ?? 0) * 100);
    // m21307 §16：重放路径 postEntry 不带业务号，回执必须仍能对上原单，否则「响应丢失后找回回执」
    // 拿到的是没有业务号的半截回执（红线：回执与账本业务号不一致）。
    const businessNo = result.businessNo || db.prepare(
      "SELECT d.business_no FROM ledger_event e JOIN business_doc d ON d.id=e.doc_id WHERE e.id=?"
    ).get(result.eventId)?.business_no;
    const docId = result.docId ?? db.prepare("SELECT doc_id FROM ledger_event WHERE id=?").get(result.eventId)?.doc_id;
    // §17：回执按子项展示项目、金额含义与业务号，不能只回一个笼统「金额65元」。
    receipts.unshift({ slot: "main", role: isTransfer ? "transfer" : (isCostOnly ? "cost_only" : (f.kind === "income" ? "income" : "purchase")), businessNo, eventId: result.eventId, costCent, amountCent: result.accountDeltaCent != null ? Math.abs(result.accountDeltaCent) : null });
    // m21307 §11：附加付款会各自动一笔现金，主笔 postEntry 返回的余额只是「主笔之后」的快照；
    // 整批提交后必须按账本重算一次余额，否则回执余额比账本少（实测回执 -38.00、账本 -83.00）。
    let accountBalanceCent = result.accountBalanceCent ?? null;
    const usedAccount = isTransfer
      ? Number(f.fromAccount ?? f.accountId)
      : (!isCostOnly && f.accountId != null && f.accountId !== "" ? Number(f.accountId) : null);
    if (usedAccount != null) {
      accountBalanceCent = db.prepare("SELECT coalesce(sum(amount_cent),0) AS n FROM posted_cash WHERE project_id=? AND account_id=?").get(draft.project_id, usedAccount).n;
    }
    // m27015 A3：回执携带本笔实际入账的项目——跨项目记账时与页面项目不同，
    // 前端「查看本笔」用它跳到正确的账本页，不得用页面项目拼链接。
    const receipt = { ...result, kind: isTransfer ? "transfer" : result.kind, businessNo, docId, draftId, projectId: draft.project_id, confirmed: true, payStatus, costCent, receipts, extraReceipts: receipts.slice(1), accountBalanceCent, confirmedAt: new Date().toISOString() };
    // m24193 ⑤：回执持久化到草稿，断网/超时后重试凭同一 draftId 取回原回执（含全部子业务号）。
    // m27015 C1：同时绑定确认前 revision 与最终入账字段指纹；只有同一请求的丢响应重试才回放。
    const hash = confirmationHash(f);
    const bound = db.prepare("UPDATE entry_draft SET receipt_json=?, confirmed_at=?, confirmed_revision=?, confirmation_hash=?, revision=revision+1 WHERE id=? AND state='editing' AND revision=?")
      .run(JSON.stringify(receipt), receipt.confirmedAt, draft.revision, hash, draftId, draft.revision);
    if (bound.changes !== 1) throw err("VERSION");
    // 最后才把草稿置为 confirmed（draft_origin 触发器要求 state 变更前仍为 editing）。
    const decided = db.prepare("UPDATE entry_draft SET state='confirmed', posted_event=?, fields_json=?, revision=revision+1 WHERE id=? AND state='editing'")
      .run(result.eventId, JSON.stringify(f), draftId);
    if (decided.changes !== 1) throw err("VERSION");
    return receipt;
  });
}

export function discardDraft(db, user, { draftId }) {
  const draft = db.prepare("SELECT * FROM entry_draft WHERE id=?").get(draftId);
  if (!draft) throw err("NOT_FOUND");
  if (draft.owner_id !== user.id) throw err("DENIED");
  if (draft.state !== "editing") throw err("ALREADY_DECIDED");
  return tx(db, () => {
    db.prepare("UPDATE entry_draft SET state='discarded', revision=revision+1 WHERE id=? AND state='editing'").run(draftId);
    audit(db, { requestId: "draft-discard/" + draftId, seq: 1, actorId: user.id, projectId: draft.project_id, action: "discard_draft", objectType: "entry_draft", objectKey: String(draftId) });
    return { draftId, discarded: true };
  });
}

// 专户草稿确认（保证金/借款）：不走 postEntry，改走 postLot（advance 付出 / recovery 收回）。
// 草稿要求有 op（advance|recovery）、金额、付款账户、专户 lotId；requestKey='lotdraft/'+id 幂等。
export function confirmLotDraft(db, user, { draftId, fields, expectedRevision = null }) {
  const draft = db.prepare("SELECT * FROM entry_draft WHERE id=?").get(draftId);
  if (!draft) throw err("NOT_FOUND");
  if (draft.owner_id !== user.id) throw err("DENIED");
  if (draft.state !== "editing") {
    const finalFields = { ...JSON.parse(draft.fields_json || "{}"), ...(fields || {}) };
    if (sameConfirmation(draft, finalFields, expectedRevision)) return replayReceipt(db, user, draft);
    throw err(draft.state === "discarded" ? "DRAFT_SUPERSEDED" : "ALREADY_DECIDED");
  }
  if (expectedRevision != null && Number(expectedRevision) !== Number(draft.revision)) throw err("VERSION");
  requireProject(db, user, draft.project_id);
  const base = JSON.parse(draft.fields_json || "{}");
  // 项目阻断/错项目优先于旧字段版本检查：既保留既有 PROJECT_MISMATCH/PROJECT_UNKNOWN 错误码，
  // 也避免旧 payload 借 VERSION 之外的路径绕过项目归属核验。
  assertProjectResolved(base, fields, draft);
  // revision=1 表示草稿创建后从未 update：首次确认补类别/账户/拆分/核销是既有合法编辑。
  // 一旦 update 到 rev>1，省略 rev 的旧 payload 就不能覆盖已保存修改（C1 红线）。
  if (expectedRevision == null && Number(draft.revision) !== 1) assertOmittedRevisionDoesNotOverwrite(base, fields);
  const f = { ...base, ...(fields || {}) };
  require(f.op === "advance" || f.op === "recovery", "BAD_INPUT");
  require(f.amount, "BAD_INPUT");
  require(f.accountId, "BAD_INPUT");
  require(f.lotId, "BAD_INPUT");
  const businessDate = f.businessDate || f.businessDateHint || "";
  require(businessDate, "BAD_INPUT");
  const input = {
    projectId: draft.project_id, op: f.op, amount: f.amount,
    accountId: Number(f.accountId), lotId: Number(f.lotId),
    businessDate, description: f.description || (f.op === "advance" ? "保证金/借款付出" : "保证金/借款收回"),
    requestKey: "lotdraft/" + draftId,
  };
  // m21307 §16：同 confirmDraft，入账与草稿状态变更合并为一个事务，消除半态。
  return tx(db, () => {
    const result = postLot(db, user, input);
    const doc = db.prepare("SELECT d.business_no FROM ledger_event e JOIN business_doc d ON d.id=e.doc_id WHERE e.id=?").get(result.eventId);
    const receipt = { ...result, businessNo: doc?.business_no || null, draftId, projectId: draft.project_id, confirmed: true, confirmedAt: new Date().toISOString() };
    const hash = confirmationHash(f);
    const bound = db.prepare("UPDATE entry_draft SET receipt_json=?, confirmed_at=?, confirmed_revision=?, confirmation_hash=?, revision=revision+1 WHERE id=? AND state='editing' AND revision=?")
      .run(JSON.stringify(receipt), receipt.confirmedAt, draft.revision, hash, draftId, draft.revision);
    if (bound.changes !== 1) throw err("VERSION");
    const decided = db.prepare("UPDATE entry_draft SET state='confirmed', posted_event=?, fields_json=?, revision=revision+1 WHERE id=? AND state='editing'")
      .run(result.eventId, JSON.stringify(f), draftId);
    if (decided.changes !== 1) throw err("VERSION");
    audit(db, { requestId: "lotdraft-confirm/" + draftId, seq: 1, actorId: user.id, projectId: draft.project_id, action: "confirm_lot_draft", objectType: "entry_draft", objectKey: String(draftId), after: { eventId: result.eventId, op: f.op, lotId: Number(f.lotId) } });
    return receipt;
  });
}

// 按稳定草稿 ID 恢复草稿（E05/R05）：本人 editing 草稿可定位、携带版本与全字段。
// confirmed 草稿只返回持久化回执供「响应丢失后找回」，不会重新变成可编辑草稿。
export function getDraft(db, user, { draftId }) {
  const draft = db.prepare("SELECT * FROM entry_draft WHERE id=?").get(draftId);
  if (!draft) throw err("NOT_FOUND");
  if (draft.owner_id !== user.id) throw err("DENIED");
  const fields = JSON.parse(draft.fields_json || "{}");
  requireProject(db, user, draft.project_id);
  const base = { draftId, projectId: draft.project_id, revision: draft.revision, state: draft.state, fields, candidate: candidateContract(fields, draft.project_id) };
  if (draft.state === "confirmed") return { ...base, receipt: draft.receipt_json ? JSON.parse(draft.receipt_json) : null, confirmedRevision: draft.confirmed_revision };
  if (draft.state === "discarded") return { ...base, supersededBy: draft.superseded_by, discarded: true };
  return base;
}

// 补一句更新草稿（如「是示例单位付的」）：仅 editing 可改，revision+1（DDL draft_revision 强制）。
// m21307 §16/§18：updateDraft 支持 expectedRevision 乐观锁。同页连续纠错由服务端按当前版本串行
// （语音会话里的修订链），但双标签/断线重连后拿的是旧版本时，必须报 VERSION 而不是静默覆盖——
// 否则「A 改数量、B 改金额」后确认的那一笔用的是被覆盖掉的字段组合，等于错金额入账。
// 不传 expectedRevision 时保持旧行为（服务端刚写完的同源调用方，如语音分段），避免误伤串行链路。
export function updateDraft(db, user, { draftId, patch, expectedRevision }) {
  const draft = db.prepare("SELECT * FROM entry_draft WHERE id=?").get(draftId);
  if (!draft) throw err("NOT_FOUND");
  if (draft.owner_id !== user.id) throw err("DENIED");
  if (draft.state !== "editing") throw err("ALREADY_DECIDED");
  if (expectedRevision != null && Number(expectedRevision) !== Number(draft.revision)) throw err("VERSION");
  const base = JSON.parse(draft.fields_json);
  const unresolved = !!(base.projectUnknown || base.projectAmbiguous);
  // 项目未定的草稿，只有用户从候选里明确选择（selectProject:true）才能解除标记。
  // 普通文本编辑/旧客户端回传的 projectUnknown:null 一律忽略，不能把「未确定」洗成已确定。
  if (unresolved && patch && patch.projectId != null && patch.selectProject !== true) throw err("PROJECT_SELECTION_REQUIRED");
  const { projectUnknown: _ignoreUnknown, projectAmbiguous: _ignoreAmbiguous, splitRequired: _ignoreSplit,
    selectProject: _select, resolveCostConflict: _resolveFlag, ...safePatch } = patch || {};
  // 已存在的财务冲突不能靠 patch.costConflict:null 洗掉。只有下面的显式核对+实际财务修正
  // 成功后才删除；普通描述/账户更新可以保存，但冲突继续阻止确认。
  if (base.costConflict) delete safePatch.costConflict;
  const f = { ...base, ...safePatch };
  if (base.costConflict) {
    const resolved = conflictResolution(base, patch || {}, f, patch?.resolveCostConflict === true);
    if (resolved) delete f.costConflict;
    else f.costConflict = base.costConflict;
  }
  const selecting = !!(patch && patch.selectProject === true && patch.projectId != null);
  const requestedProject = patch && patch.projectId != null ? Number(patch.projectId) : draft.project_id;
  if (selecting) requireProject(db, user, requestedProject);
  // 已确定项目的旧客户端仍可用 projectId 表达「改到另一项目」；它本身就是一次明确选择。
  if (!selecting && requestedProject !== draft.project_id) {
    if (patch && patch.projectId != null) requireProject(db, user, requestedProject);
    else throw err("PROJECT_SELECTION_REQUIRED");
  }
  if (selecting) {
    delete f.projectUnknown;
    delete f.projectAmbiguous;
    f.projectId = requestedProject;
  } else {
    if (base.projectUnknown) f.projectUnknown = base.projectUnknown;
    if (base.projectAmbiguous) f.projectAmbiguous = base.projectAmbiguous;
    if (f.projectId == null) f.projectId = draft.project_id;
  }
  // 多采购必须拆单，不能通过选项目、普通编辑或切项目洗掉。
  if (base.splitRequired) f.splitRequired = base.splitRequired;
  const switching = requestedProject !== draft.project_id;
  if (switching) {
    const projectId = requestedProject;
    requireProject(db, user, projectId);
    // 切项目 = 换一笔账：origin 不可变（DDL 禁止改 project_id），所以新建草稿并把旧草稿
    // 同事务废弃、记录 superseded_by。旧标签即使再提交旧 draftId 也不能产生第二笔/错项目账。
    delete f.accountId;
    delete f.prepayApply;
    delete f.lotId;
    delete f.refSettle;
    if (Array.isArray(f.extraPayments)) {
      f.extraPayments = f.extraPayments.map((e) => {
        const next = { ...e };
        delete next.linkTargetEventId;
        delete next.linkId;
        return next;
      });
    }
    f.projectId = projectId;
    return tx(db, () => {
      const rid = "draft-switch/" + draftId + "/" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const ri = db.prepare("INSERT INTO llm_run(request_id,user_id,project_id,mode,model_version,prompt_version,input_redacted,intent_json,status,parse_source,fallback_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
        .run(rid, user.id, projectId, "record", draft.model_version || "rule-v1", draft.prompt_version || "p1", null, JSON.stringify({ switchedFrom: draftId }), "parsed", "rule", "project_switch");
      const di = db.prepare("INSERT INTO entry_draft(run_id,owner_id,project_id,fields_json,state) VALUES(?,?,?,?,'editing')")
        .run(Number(ri.lastInsertRowid), user.id, projectId, JSON.stringify(f));
      const newId = Number(di.lastInsertRowid);
      const old = db.prepare("UPDATE entry_draft SET state='discarded', superseded_by=?, revision=revision+1 WHERE id=? AND state='editing' AND revision=?")
        .run(newId, draftId, draft.revision);
      if (Number(old.changes) !== 1) throw err("VERSION");
      audit(db, { requestId: rid, seq: 1, actorId: user.id, projectId, action: "switch_draft_project", objectType: "entry_draft", objectKey: String(newId), after: { from: draftId, accountCleared: true, oldDiscarded: true } });
      return { draftId: newId, projectId, fields: f, revision: 1, switchedFrom: draftId, previousDraftId: draftId };
    });
  }
  return tx(db, () => {
    // WHERE 带 revision 条件：两个并发更新同时过了上面的读检查时，后提交者命中 0 行 → VERSION，
    // 不会静默覆盖前者的修改（DDL draft_revision 只保证 +1 单调，不防丢更新）。
    const hit = db.prepare("UPDATE entry_draft SET fields_json=?, revision=revision+1 WHERE id=? AND revision=?")
      .run(JSON.stringify(f), draftId, draft.revision);
    if (Number(hit.changes) !== 1) throw err("VERSION");
    return { draftId, projectId: draft.project_id, fields: f, revision: draft.revision + 1 };
  });
}

// 草稿付款状态（E03/R03）：只要读草稿字段即可判定，不写库。
// income=收入；paid=已付（有付款账户）；unpaid=未付（句中明确未付）；unknown=未知（未说明付款状态）。
// 判定文本 = 摘要 + 用户原话（模型可能把原话裁短，例如「地磅安装，成本1000元，还没付钱」只留「地磅安装」）。
const UNPAID_RE = /未付|没付|赊|欠|还未付|尚未付|没付款|没付钱|未付钱|还没给钱|没有付钱|没结|未结清/;

function payText(f) {
  return `${f.description || ""} ${f.sourceText || ""}`;
}

export function payStatusOf(f) {
  if (!f) return "unknown";
  if (f.direction === "in") return "income";
  const t = payText(f);
  const amt = Number(f.amount), cost = Number(f.cost);
  const hasPay = Number.isFinite(amt) && amt > 0;
  // 补齐付款 / 明确付款事实（payHint=paid）优先于首句残留的「未付款」措辞。
  if (f.payHint === "paid" && hasPay) {
    return Number.isFinite(cost) && cost > amt + 0.001 ? "partial" : "paid";
  }
  // 句中明确「未付/赊账」措辞 → 未付（用户可说「赊账20元」，此时的金额是欠款/成本而非已付）。
  if (UNPAID_RE.test(t)) return "unpaid";
  if (hasPay) {
    return Number.isFinite(cost) && cost > amt + 0.001 ? "partial" : "paid";
  }
  if (f.payHint === "unpaid") return "unpaid";
  if (f.kind === "cost_only") return "unknown";
  if (f.accountId != null && f.accountId !== "") return "paid";
  return "unknown";
}

