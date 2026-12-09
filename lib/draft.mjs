// 草稿确认入账：只有本人确认才扣款；确认前余额不动。
// 复用 postEntry（幂等 requestKey=draft/<id>），成功后 entry_draft→confirmed 并挂 posted_event。
import { tx } from "./db.mjs";
import { require } from "./money.mjs";
import { requireProject, audit } from "./perm.mjs";
import { postEntry, postLot } from "./ledger.mjs";
import { linkPayment, findPrepaySources } from "./payment.mjs";

function err(code) { const e = new Error(code); e.code = code; return e; }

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
    // 只有「同一已入账版本」的重试才拿回原回执：客户端必须带上它确认时的 revision。
    // 不带版本号的重复确认按 ALREADY_DECIDED 拒绝（防止误把新业务当成重试吞掉）。
    if (draft.receipt_json && expectedRevision != null && Number(expectedRevision) <= Number(draft.revision)) {
      requireProject(db, user, draft.project_id);
      const stored = JSON.parse(draft.receipt_json);
      return { ...stored, replay: true, confirmed: true };
    }
    throw err("ALREADY_DECIDED");
  }
  // 旧版本 / 基于旧版本的未确认修改仍按版本冲突处理（不覆盖别人的新改动）。
  if (expectedRevision != null && Number(expectedRevision) !== draft.revision) throw err("VERSION");
  requireProject(db, user, draft.project_id);
  const f = { ...JSON.parse(draft.fields_json), ...(fields || {}) };
  // P0②：提交项目与草稿归属必须一致，防止「切到别的项目后继续旧草稿」写错项目。
  if (f.projectId != null && Number(f.projectId) !== draft.project_id) throw err("PROJECT_MISMATCH");
  // m18048 §4：明细/同口径金额冲突必须由服务端硬拦——前端 lineIssues 禁用按钮只是提示，
  // 直接调 confirmDraft 绕过前端时不能写入错误金额（规格：冲突时阻止自动入账）。
  if (f.costConflict) {
    const c = f.costConflict;
    const e = new Error(`采购口径自相矛盾：写明的合计 ${c.stated ?? "?"} 元，与「数量×单价」算出的 ${c.computed ?? "?"} 元不一致；请核对数量、单价与合计后再入账`);
    e.code = "COST_CONFLICT";
    throw e;
  }
  // cost_only（句中无付款事实，仅确认成本）：不要求付款账户，金额取进货/结算成本
  const isCostOnly = f.kind === "cost_only";
  if (isCostOnly) require(f.cost || f.amount, "BAD_INPUT");
  require(isCostOnly ? (f.cost || f.amount) : f.amount, "BAD_INPUT");
  require(!isCostOnly ? f.accountId : true, "BAD_INPUT");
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
    const result = postEntry(db, user, input);
    const receipts = [];
    const extras = Array.isArray(f.extraPayments) ? f.extraPayments : [];
    if (extras.length && !isCostOnly && !f.accountId) throw err("NEED_ACCOUNT");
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
      if (linkedToEventId == null && e.repayOld) {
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
    const costCent = Math.round(Number(f.cost ?? f.amount ?? 0) * 100);
    // m21307 §16：重放路径 postEntry 不带业务号，回执必须仍能对上原单，否则「响应丢失后找回回执」
    // 拿到的是没有业务号的半截回执（红线：回执与账本业务号不一致）。
    const businessNo = result.businessNo || db.prepare(
      "SELECT d.business_no FROM ledger_event e JOIN business_doc d ON d.id=e.doc_id WHERE e.id=?"
    ).get(result.eventId)?.business_no;
    const docId = result.docId ?? db.prepare("SELECT doc_id FROM ledger_event WHERE id=?").get(result.eventId)?.doc_id;
    // §17：回执按子项展示项目、金额含义与业务号，不能只回一个笼统「金额65元」。
    receipts.unshift({ slot: "main", role: isCostOnly ? "cost_only" : (f.kind === "income" ? "income" : "purchase"), businessNo, eventId: result.eventId, costCent, amountCent: result.accountDeltaCent != null ? Math.abs(result.accountDeltaCent) : null });
    // m21307 §11：附加付款会各自动一笔现金，主笔 postEntry 返回的余额只是「主笔之后」的快照；
    // 整批提交后必须按账本重算一次余额，否则回执余额比账本少（实测回执 -38.00、账本 -83.00）。
    let accountBalanceCent = result.accountBalanceCent ?? null;
    const usedAccount = !isCostOnly && f.accountId != null && f.accountId !== "" ? Number(f.accountId) : null;
    if (usedAccount != null) {
      accountBalanceCent = db.prepare("SELECT coalesce(sum(amount_cent),0) AS n FROM posted_cash WHERE project_id=? AND account_id=?").get(draft.project_id, usedAccount).n;
    }
    const receipt = { ...result, businessNo, docId, draftId, confirmed: true, payStatus, costCent, receipts, extraReceipts: receipts.slice(1), accountBalanceCent, confirmedAt: new Date().toISOString() };
    // m24193 ⑤：回执持久化到草稿，断网/超时后重试凭同一 draftId 取回原回执（含全部子业务号）。
    db.prepare("UPDATE entry_draft SET receipt_json=?, confirmed_at=?, revision=revision+1 WHERE id=?").run(JSON.stringify(receipt), receipt.confirmedAt, draftId);
    // 最后才把草稿置为 confirmed（draft_origin 触发器要求 state 变更前仍为 editing）。
    db.prepare("UPDATE entry_draft SET state='confirmed', posted_event=?, fields_json=?, revision=revision+1 WHERE id=? AND state='editing'")
      .run(result.eventId, JSON.stringify(f), draftId);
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
export function confirmLotDraft(db, user, { draftId, fields }) {
  const draft = db.prepare("SELECT * FROM entry_draft WHERE id=?").get(draftId);
  if (!draft) throw err("NOT_FOUND");
  if (draft.owner_id !== user.id) throw err("DENIED");
  if (draft.state !== "editing") throw err("ALREADY_DECIDED");
  requireProject(db, user, draft.project_id);
  const f = { ...JSON.parse(draft.fields_json), ...(fields || {}) };
  // P0②：提交项目与草稿归属必须一致。
  if (f.projectId != null && Number(f.projectId) !== draft.project_id) throw err("PROJECT_MISMATCH");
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
    db.prepare("UPDATE entry_draft SET state='confirmed', posted_event=?, fields_json=?, revision=revision+1 WHERE id=? AND state='editing'")
      .run(result.eventId, JSON.stringify(f), draftId);
    audit(db, { requestId: "lotdraft-confirm/" + draftId, seq: 1, actorId: user.id, projectId: draft.project_id, action: "confirm_lot_draft", objectType: "entry_draft", objectKey: String(draftId), after: { eventId: result.eventId, op: f.op, lotId: Number(f.lotId) } });
    return { ...result, draftId, confirmed: true };
  });
}

// 按稳定草稿 ID 恢复草稿（E05/R05）：本人 editing 草稿可定位、携带版本与全字段。
// 已确认(confirmed)/已丢弃(discarded)的草稿不可再恢复（只在 editing 态返回）。
export function getDraft(db, user, { draftId }) {
  const draft = db.prepare("SELECT * FROM entry_draft WHERE id=?").get(draftId);
  if (!draft) throw err("NOT_FOUND");
  if (draft.owner_id !== user.id) throw err("DENIED");
  if (draft.state !== "editing") throw err("ALREADY_DECIDED");
  const fields = JSON.parse(draft.fields_json || "{}");
  return { draftId, projectId: draft.project_id, revision: draft.revision, state: draft.state, fields };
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
  const f = { ...JSON.parse(draft.fields_json), ...(patch || {}) };
  // 切项目：先校验新项目权限，再清掉旧付款账户（旧账户属于旧项目，切过去就不该继续带着），
  // 并强制 fields.projectId 与新项目一致；草稿归属同步改写，确认时由 PROJECT_MISMATCH 锁死。
  let projectId = draft.project_id;
  const switching = patch && patch.projectId != null && Number(patch.projectId) !== draft.project_id;
  if (switching) {
    projectId = Number(patch.projectId);
    requireProject(db, user, projectId);
    // 切项目 = 换一笔账：草稿「origin 不可变」（DDL 触发器禁止改 project_id），
    // 因此新建一版草稿（同一 run 链），旧账户必须清掉；旧草稿保持 editing，
    // 它带着旧项目归属，再提交会被 PROJECT_MISMATCH 拒绝（流水增量为 0）。
    delete f.accountId;
    f.projectId = projectId;
    return tx(db, () => {
      const rid = "draft-switch/" + draftId + "/" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const ri = db.prepare("INSERT INTO llm_run(request_id,user_id,project_id,mode,model_version,prompt_version,input_redacted,intent_json,status,parse_source,fallback_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
        .run(rid, user.id, projectId, "record", draft.model_version || "rule-v1", draft.prompt_version || "p1", null, JSON.stringify({ switchedFrom: draftId }), "parsed", "rule", "project_switch");
      const di = db.prepare("INSERT INTO entry_draft(run_id,owner_id,project_id,fields_json,state) VALUES(?,?,?,?,'editing')")
        .run(Number(ri.lastInsertRowid), user.id, projectId, JSON.stringify(f));
      const newId = Number(di.lastInsertRowid);
      audit(db, { requestId: rid, seq: 1, actorId: user.id, projectId, action: "switch_draft_project", objectType: "entry_draft", objectKey: String(newId), after: { from: draftId, accountCleared: true } });
      return { draftId: newId, projectId, fields: f, revision: 1, switchedFrom: draftId };
    });
  }
  return tx(db, () => {
    // WHERE 带 revision 条件：两个并发更新同时过了上面的读检查时，后提交者命中 0 行 → VERSION，
    // 不会静默覆盖前者的修改（DDL draft_revision 只保证 +1 单调，不防丢更新）。
    const hit = db.prepare("UPDATE entry_draft SET fields_json=?, revision=revision+1 WHERE id=? AND revision=?")
      .run(JSON.stringify(f), draftId, draft.revision);
    if (Number(hit.changes) !== 1) throw err("VERSION");
    return { draftId, projectId, fields: f, revision: draft.revision + 1 };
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

