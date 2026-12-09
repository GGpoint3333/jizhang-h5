// 语音优先会话（3.0 T03/T04 真实语音闭环）。
// 会话只承载「转写文本」：真实音频由本机自有 ASR（sherpa-onnx）转写，见 lib/asr.mjs；
// 转写文本在此做出站姓名脱敏，业务模型只接触脱敏后文字。
// 口令（确认记账/确认记成本/金额改 N/谁付的/结束会话）在此解析分发，绑定草稿版本。
import { randomBytes } from "node:crypto";
import { tx } from "./db.mjs";
import { require } from "./money.mjs";
import { units } from "./money.mjs";
import { validateLines } from "./pricing.mjs";
import { requireProject, requireAction, audit, canPostAccount, postableAccounts } from "./perm.mjs";
import { sensitiveNames, redactPayload } from "./privacy.mjs";
import { parseUtterance } from "./parse.mjs";
import { candidateContract } from "./candidate-contract.mjs";
import { parseCommand } from "./speechcmd.mjs";
import { recordDraft, queryAsk } from "./gateway.mjs";
import { confirmDraft, confirmLotDraft, updateDraft, discardDraft, payStatusOf } from "./draft.mjs";
import { asrStatus, ttsStatus } from "./asr.mjs";

function err(code) { const e = new Error(code); e.code = code; return e; }

const SESSION_TTL_MS = 30 * 60 * 1000;
const STATES = new Set(["waiting_input", "listening", "transcribing", "parsing", "awaiting_supplement", "readback", "awaiting_confirm", "submitting", "done", "paused", "failed", "cancelled"]);
const CLOSED = new Set(["cancelled", "done"]);

export { asrStatus, ttsStatus };

export function startVoiceSession(db, user, { projectId, mode = "record" }) {
  requireProject(db, user, projectId);
  if (mode === "record") { if (user.role === "owner") throw err("DENIED"); }
  if (mode === "query") requireAction(db, user, "query");
  const token = "vs/" + randomBytes(8).toString("hex");
  const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const info = tx(db, () => {
    const i = db.prepare("INSERT INTO voice_session(user_id,project_id,mode,state,expires_at) VALUES(?,?,?,'waiting_input',?)")
      .run(user.id, projectId, mode, expires);
    audit(db, { requestId: token, seq: 1, actorId: user.id, projectId, action: "voice_start", objectType: "voice_session", objectKey: String(i.lastInsertRowid), after: { mode } });
    return Number(i.lastInsertRowid);
  });
  return { sessionId: info, state: "waiting_input", asr: asrStatus(db), tts: ttsStatus(db) };
}

function loadSession(db, user, sessionId, { allowClosed = false } = {}) {
  const s = db.prepare("SELECT * FROM voice_session WHERE id=?").get(sessionId);
  if (!s) throw err("NOT_FOUND");
  if (s.user_id !== user.id) throw err("DENIED");
  if (s.expires_at <= new Date().toISOString()) throw err("SESSION_EXPIRED");
  if (!allowClosed && CLOSED.has(s.state)) throw err("SESSION_CLOSED");
  return s;
}

// 已结束会话只允许原确认请求重放和只读状态查询，不能继续 segment/readback/end。
function loadConfirmSession(db, user, sessionId) {
  const s = loadSession(db, user, sessionId, { allowClosed: true });
  if (s.state === "cancelled") throw err("SESSION_CLOSED");
  return s;
}

function loadOwnedDraft(db, user, draftId) {
  const draft = db.prepare("SELECT * FROM entry_draft WHERE id=?").get(draftId);
  if (!draft) throw err("NOT_FOUND");
  if (draft.owner_id !== user.id) throw err("DENIED");
  // 回执/字段只能返回给仍有该项目权限的本人，避免仅凭会话 id 读取越权草稿。
  requireProject(db, user, draft.project_id);
  return draft;
}

// 明确选择候选项目会经 update_draft 生成 successor，并把旧草稿置为 discarded。
// 只沿本会话原 active_draft 的 superseded_by 链推进，绝不接受前端任意 draftId；
// voiceConfirm 不调用它，避免旧请求在项目切换后误确认新草稿。
function advanceSessionDraft(db, user, s) {
  let draft = loadOwnedDraft(db, user, s.active_draft_id);
  let nextId = Number(draft.superseded_by || 0);
  for (let i = 0; i < 20 && draft.state === "discarded" && nextId > 0; i += 1) {
    const next = loadOwnedDraft(db, user, nextId);
    if (Number(next.id) === Number(s.active_draft_id)) break;
    draft = next;
    nextId = Number(draft.superseded_by || 0);
  }
  if (Number(draft.id) !== Number(s.active_draft_id)) {
    db.prepare("UPDATE voice_session SET active_draft_id=?, updated_at=datetime('now') WHERE id=? AND user_id=?")
      .run(draft.id, s.id, user.id);
    s.active_draft_id = draft.id;
  }
  return draft;
}

// 新前端在项目候选切换后会显式携带当前 draftId。只允许定位到本会话草稿的
// superseded_by 后继链，不能凭任意 id 确认他人/其他项目草稿；旧确认不带 id 时
// 仍只认 active_draft_id，避免项目切换后的迟到请求误确认新草稿。
function resolveConfirmDraft(db, user, s, requestedDraftId = null) {
  const activeId = Number(s.active_draft_id);
  let draft = loadOwnedDraft(db, user, activeId);
  if (requestedDraftId == null || Number(requestedDraftId) === activeId) return draft;
  const targetId = Number(requestedDraftId);
  for (let i = 0; i < 20; i += 1) {
    if (Number(draft.id) === targetId) {
      db.prepare("UPDATE voice_session SET active_draft_id=?, updated_at=datetime('now') WHERE id=? AND user_id=?")
        .run(draft.id, s.id, user.id);
      s.active_draft_id = draft.id;
      return draft;
    }
    const nextId = Number(draft.superseded_by || 0);
    if (draft.state !== "discarded" || !nextId) break;
    draft = loadOwnedDraft(db, user, nextId);
  }
  throw err("DRAFT_SUPERSEDED");
}

// 按账户名模糊匹配（「示例单位付的」→ 示例单位公司），并校验不可越权用别的账户。
function resolveAccountName(db, user, projectId, name) {
  const acc = db.prepare(
    "SELECT a.id,a.name FROM cash_account a JOIN project_account pa ON pa.account_id=a.id WHERE pa.project_id=? AND a.name LIKE ? ORDER BY a.id LIMIT 1"
  ).get(projectId, `%${name}%`);
  if (!acc) throw err("ACCOUNT");
  if (!canPostAccount(db, user, projectId, acc.id)) throw err("ACCOUNT");
  return acc;
}

// m13039 付款补充账户匹配：只在当前项目可用账户中按名称精确匹配。
// 唯一命中 → 返回 account；0 个或 >1 个同名 → 返回候选列表，让用户选（保留已识别的实付金额）。
function matchAccountUnique(db, user, projectId, name) {
  const rows = db.prepare(
    "SELECT a.id,a.name FROM cash_account a JOIN project_account pa ON pa.account_id=a.id WHERE pa.project_id=? AND a.name = ? ORDER BY a.id"
  ).all(projectId, name);
  const allowed = rows.filter((r) => canPostAccount(db, user, projectId, r.id));
  if (allowed.length === 1) return { account: allowed[0], candidates: [] };
  if (allowed.length === 0) {
    // 未知账户：保留实付金额，同时给出本项目全部可入账账户供用户选择，而不是空候选。
    const all = db.prepare("SELECT a.id,a.name FROM cash_account a JOIN project_account pa ON pa.account_id=a.id WHERE pa.project_id=? ORDER BY a.id").all(projectId)
      .filter((r) => canPostAccount(db, user, projectId, r.id));
    return { account: null, candidates: all.map((r) => r.name) };
  }
  return { account: null, candidates: allowed.map((r) => r.name) };
}

// 按专户名称定位（「投标保证金」「经管人A借款」→ receivable_lot 的 counterparty 或 lot_no 匹配）。
function resolveLotName(db, user, projectId, name) {
  const lot = db.prepare(
    "SELECT id,counterparty,lot_no FROM receivable_lot WHERE project_id=? AND (counterparty LIKE ? OR lot_no LIKE ?) ORDER BY id LIMIT 1"
  ).get(projectId, `%${name}%`, `%${name}%`);
  if (!lot) throw err("NOT_FOUND");
  return lot;
}

function recordEvent(db, sessionId, seq, clientEventId, kind, textRedacted, fields) {
  db.prepare("INSERT INTO voice_event(session_id,seq,client_event_id,kind,text_redacted,fields_json) VALUES(?,?,?,?,?,?)")
    .run(sessionId, seq, clientEventId, kind, textRedacted, fields ? JSON.stringify(fields) : null);
}
function bumpSession(db, sessionId, seq, state, activeDraftId, queryCtx) {
  db.prepare("UPDATE voice_session SET active_draft_id=?, state=?, query_context_json=?, event_seq=?, updated_at=datetime('now') WHERE id=?")
    .run(activeDraftId, state, queryCtx, seq, sessionId);
}

// 提交一个转写文本分段。record：首段出草稿、后续段补字段/纠错；query：首段出答案、后续段追问继承。
// 口令在 record 会话有活动草稿时优先分发（确认/金额/账户/结束）。
export async function submitVoiceSegment(db, user, { sessionId, clientEventId, text, kind = "segment" }) {
  const s = loadSession(db, user, sessionId);
  require(text && text.trim().length > 0, "BAD_INPUT");
  require(clientEventId && clientEventId.length > 0, "BAD_INPUT");
  if (s.mode === "record" && s.active_draft_id) advanceSessionDraft(db, user, s);

  const names = sensitiveNames(db);
  const { redacted, map } = redactPayload({ text }, names);
  const redText = redacted.text;
  const rawText = String(text || "").trim();

  const dup = db.prepare("SELECT id,seq,fields_json,kind FROM voice_event WHERE session_id=? AND client_event_id=?").get(sessionId, clientEventId);
  if (dup) {
    return { sessionId, replay: true, seq: dup.seq, fields: dup.fields_json ? JSON.parse(dup.fields_json) : null, localMap: map, draftId: s.active_draft_id, state: s.state };
  }

  const seq = s.event_seq + 1;

  // m13039：每次 segment 返回都带草稿卡（含 missing/lineIssues/payStatus），
  // 让前端「当前可执行」提示与服务端入账校验始终同源，避免修改后缺项提示丢失。
  // 项目以草稿行为准：句中点名的其他项目/待定候选不能被会话页面项目覆盖。
  const cardOf = (fields, draftId = s.active_draft_id) => {
    const row = draftId ? db.prepare("SELECT project_id,state,superseded_by FROM entry_draft WHERE id=?").get(draftId) : null;
    return draftCard(fields, row?.project_id ?? s.project_id, db, row);
  };

  // —— 口令分发（record 会话且有活动草稿）——
  if (s.mode === "record" && s.active_draft_id) {
    // 句中点名其他项目或明确选择候选后，草稿可能已迁到 successor。账户/专户必须按
    // 草稿当前所属项目解析，不能继续用会话创建时的页面项目，否则会绑错项目账户/专户。
    const activeProjectId = Number(db.prepare("SELECT project_id FROM entry_draft WHERE id=?").get(s.active_draft_id)?.project_id ?? s.project_id);
    // 账户名/专户名是真实名称，转写后会被脱敏成代号；口令分发与 DB 匹配须用原文，其余口令用脱敏文本。
    const cmd = parseCommand(redText);
    const cmdRaw = parseCommand(rawText);
    // 账户/专户口令以原文为准（「经管人A付的」「挂在投标保证金专户」脱敏后名称变代号，无法定位真实账户/专户）。
    if (cmdRaw.cmd === "account" || cmdRaw.cmd === "lot") { cmd.cmd = cmdRaw.cmd; cmd.accountName = cmdRaw.accountName; cmd.lotName = cmdRaw.lotName; }
    // m13039 付款补充的账户名同样是真实名称，必须以原文为准（脱敏后「测试记账账户」变代号，精确匹配会落空）。
    if (cmdRaw.cmd === "payment" && cmdRaw.accountName) cmd.accountName = cmdRaw.accountName;
    if (cmd.cmd === "confirm") {
      // 取消强制回读：字段齐全且无冲突时可直接确认；回读只是可选操作，
      // 未播放 / 静音 / 无音色 / 播放失败都不影响符合条件的草稿确认。
      const cf = voiceConfirm(db, user, { sessionId, expectedRevision: null, mode: cmd.mode });
      recordEvent(db, sessionId, seq, clientEventId, "confirm_request", redText, { decision: cmd.mode });
      return { sessionId, seq, replay: false, localMap: map, kind: "confirm", ...cf };
    }
    if (cmd.cmd === "amount") {
      const patch = { amount: cmd.amount };
      if (cmd.target === "paid" || cmd.target === "any" || cmd.target === "amount") {
        // 「实付改二十二」只改实付；「改成 22.5」兜底也只改实付金额。
        patch.amount = cmd.amount;
        patch.kind = "expense";
      }
      const r = updateDraft(db, user, { draftId: s.active_draft_id, patch });
      tx(db, () => { recordEvent(db, sessionId, seq, clientEventId, "correction", redText, r.fields); bumpSession(db, sessionId, seq, "awaiting_supplement", r.draftId, s.query_context_json); });
      return { sessionId, seq, replay: false, localMap: map, draftId: r.draftId, fields: r.fields, revision: r.revision, card: cardOf(r.fields, r.draftId), state: "awaiting_supplement", corrected: "amount" };
    }
    if (cmd.cmd === "cost") {
      // 「成本改成 N」：只改成本金额（保持 cost_only 语义不变）。
      let f = JSON.parse(db.prepare("SELECT fields_json FROM entry_draft WHERE id=?").get(s.active_draft_id).fields_json);
      const patch = { cost: cmd.value };
      if (f.kind === "cost_only") patch.cost = cmd.value; else { patch.kind = "cost_only"; patch.cost = cmd.value; }
      const r = updateDraft(db, user, { draftId: s.active_draft_id, patch });
      tx(db, () => { recordEvent(db, sessionId, seq, clientEventId, "correction", redText, r.fields); bumpSession(db, sessionId, seq, "awaiting_supplement", r.draftId, s.query_context_json); });
      return { sessionId, seq, replay: false, localMap: map, draftId: r.draftId, fields: r.fields, revision: r.revision, card: cardOf(r.fields, r.draftId), state: "awaiting_supplement", corrected: "cost" };
    }
    if (cmd.cmd === "settle_unit") {
      // 「结算价改成 N」：只改结算单价（不动进货单价/实付/类别）。
      const items = applyCmdToItems(db, s.active_draft_id, (line) => ({ ...line, settle_unit: cmd.value }));
      const r = updateDraft(db, user, { draftId: s.active_draft_id, patch: { items } });
      tx(db, () => { recordEvent(db, sessionId, seq, clientEventId, "correction", redText, r.fields); bumpSession(db, sessionId, seq, "awaiting_supplement", r.draftId, s.query_context_json); });
      return { sessionId, seq, replay: false, localMap: map, draftId: r.draftId, fields: r.fields, revision: r.revision, card: cardOf(r.fields, r.draftId), state: "awaiting_supplement", corrected: "settle_unit" };
    }
    if (cmd.cmd === "location") {
      const patch = applyLocationCmd(db, s.active_draft_id, cmd);
      const r = updateDraft(db, user, { draftId: s.active_draft_id, patch });
      tx(db, () => { recordEvent(db, sessionId, seq, clientEventId, "correction", redText, r.fields); bumpSession(db, sessionId, seq, "awaiting_supplement", r.draftId, s.query_context_json); });
      return { sessionId, seq, replay: false, localMap: map, draftId: r.draftId, fields: r.fields, revision: r.revision, card: cardOf(r.fields, r.draftId), state: "awaiting_supplement", corrected: "location" };
    }
    if (cmd.cmd === "account") {
      const acc = resolveAccountName(db, user, activeProjectId, cmd.accountName);
      const r = updateDraft(db, user, { draftId: s.active_draft_id, patch: { accountId: acc.id, accountName: acc.name } });
      tx(db, () => { recordEvent(db, sessionId, seq, clientEventId, "supplement", redText, r.fields); bumpSession(db, sessionId, seq, "awaiting_supplement", r.draftId, s.query_context_json); });
      return { sessionId, seq, replay: false, localMap: map, draftId: r.draftId, fields: r.fields, revision: r.revision, card: cardOf(r.fields, r.draftId), accountName: acc.name, state: "awaiting_supplement", corrected: "account" };
    }
    if (cmd.cmd === "item") {
      // m13039 品名纠错：只改首个明细的品名，保留数量/单价/成本/入账方式。复用草稿卡就地编辑的字段更新逻辑。
      const items = applyCmdToItems(db, s.active_draft_id, (line, i) => (i === 0 ? { ...line, item_name: cmd.value } : line));
      const r = updateDraft(db, user, { draftId: s.active_draft_id, patch: { items } });
      tx(db, () => { recordEvent(db, sessionId, seq, clientEventId, "correction", redText, r.fields); bumpSession(db, sessionId, seq, "awaiting_supplement", r.draftId, s.query_context_json); });
      return { sessionId, seq, replay: false, localMap: map, draftId: r.draftId, fields: r.fields, revision: r.revision, card: cardOf(r.fields, r.draftId), state: "awaiting_supplement", corrected: "item" };
    }
    if (cmd.cmd === "payment") {
      // m13039 付款补充：只更新实付金额 + 付款状态 + 可唯一匹配的付款账户，绝不碰采购明细/品名/数量/单价/成本/入账方式。
      // 账户只在当前项目可用账户中精确匹配：唯一命中才选中；0 或多个同名 → 保留实付金额，提示用户选择。
      // payHint=paid：付款补充是明确的付款事实，不能被首句残留的「未付款」压住付款状态。
      const patch = { amount: cmd.amount, payHint: "paid" };
      let accountCandidates = [];
      if (cmd.accountName) {
        const m = matchAccountUnique(db, user, activeProjectId, cmd.accountName);
        if (m.account) { patch.accountId = m.account.id; patch.accountName = m.account.name; }
        else accountCandidates = m.candidates;
      }
      if (!patch.accountId && !cmd.accountName) {
        // m19642：用户没点名账户、且项目只有一个可用付款账户时直接用它；
        // 点名了但匹配不到/多个同名时保持候选，绝不替用户猜。
        const accs = postableAccounts(db, user, activeProjectId);
        if (accs.length === 1) { patch.accountId = accs[0].id; patch.accountName = accs[0].name; }
      }
      const r = updateDraft(db, user, { draftId: s.active_draft_id, patch });
      tx(db, () => { recordEvent(db, sessionId, seq, clientEventId, "supplement", redText, r.fields); bumpSession(db, sessionId, seq, "awaiting_supplement", r.draftId, s.query_context_json); });
      return { sessionId, seq, replay: false, localMap: map, draftId: r.draftId, fields: r.fields, revision: r.revision, card: cardOf(r.fields, r.draftId), state: "awaiting_supplement", corrected: "payment", accountCandidates };
    }
    if (cmd.cmd === "category") {
      // 类别澄清：把多候选/未定类别固定下来，同时清掉歧义候选（下次回读不再反问）。
      const f = JSON.parse(db.prepare("SELECT fields_json FROM entry_draft WHERE id=?").get(s.active_draft_id).fields_json);
      const patch = { category: cmd.category, categoryCandidates: [], categoryHint: undefined };
      const r = updateDraft(db, user, { draftId: s.active_draft_id, patch });
      tx(db, () => { recordEvent(db, sessionId, seq, clientEventId, "correction", redText, r.fields); bumpSession(db, sessionId, seq, "awaiting_supplement", r.draftId, s.query_context_json); });
      return { sessionId, seq, replay: false, localMap: map, draftId: r.draftId, fields: r.fields, revision: r.revision, card: cardOf(r.fields, r.draftId), state: "awaiting_supplement", corrected: "category" };
    }
    if (cmd.cmd === "lot") {
      // 专户澄清：给保证金/借款草稿挂上专户（lotId），问清挂哪个专户后回读。
      const lot = resolveLotName(db, user, activeProjectId, cmd.lotName);
      const r = updateDraft(db, user, { draftId: s.active_draft_id, patch: { lotId: lot.id, lotName: `${lot.counterparty}·${lot.lot_no}` } });
      tx(db, () => { recordEvent(db, sessionId, seq, clientEventId, "supplement", redText, r.fields); bumpSession(db, sessionId, seq, "awaiting_supplement", r.draftId, s.query_context_json); });
      return { sessionId, seq, replay: false, localMap: map, draftId: r.draftId, fields: r.fields, revision: r.revision, card: cardOf(r.fields, r.draftId), lotName: `${lot.counterparty}·${lot.lot_no}`, state: "awaiting_supplement", corrected: "lot" };
    }
    if (cmd.cmd === "end") {
      const r = endVoiceSession(db, user, { sessionId, outcome: "cancelled" });
      tx(db, () => recordEvent(db, sessionId, seq, clientEventId, "supplement", redText, null));
      return { sessionId, seq, replay: false, localMap: map, ...r };
    }
  }

  // —— 普通转写文本：出草稿 / 出答案 / 补字段 ——
  let result, nextState, activeDraftId = s.active_draft_id, nextQueryCtx = s.query_context_json;

  if (s.mode === "query") {
    const prev = s.query_context_json ? JSON.parse(s.query_context_json) : null;
    // m18048 §3：语音/转写入口与「普通查账」入口共用同一套服务端澄清协议。
    // 澄清选项的回传（点击或键入选项词）必须带上上一轮的 pending，由服务端解释，
    // 不能在前端根据页面文案反推；切项目/换问句时服务端会校验 pending 作用域并拒绝旧选项。
    const q = await queryAsk(db, user, { projectId: s.project_id, text: redText,
      inherit: prev?.intent || null, ...(prev?.pending ? { pending: prev.pending } : {}) });
    // 只保存服务端返回的、仍有效的澄清上下文（非 clarify 结果不保留 pending，防止旧选项串到下一题）。
    nextQueryCtx = JSON.stringify({ text: redText, projectId: s.project_id, intent: q.intent || null,
      ...(q.result_state === "clarify" && q.pending ? { pending: q.pending } : {}) });
    result = { ...q, state: "waiting_input" };
    nextState = "waiting_input";
  } else if (!s.active_draft_id) {
    let r = await recordDraft(db, user, { projectId: s.project_id, text: redText });
    activeDraftId = r.draftId;
    // 初始录入若句中明确给出付款账户：只在「本项目可用、当前用户有权」账户中精确匹配。
    // 唯一命中→预填供核对；找不到/重名→保留金额与明细并给出候选与原因，绝不擅自选一个。
    let accountCandidates = [], accountMissing = "";
    // 账户名是真实名称，转写后会被脱敏成代号；必须以原文为准去匹配（否则永远匹配不到）。
    const rawAcctName = (parseUtterance(rawText, undefined).accountName) || (r.fields && r.fields.accountName) || "";
    if (rawAcctName) {
      const m = matchAccountUnique(db, user, r.projectId ?? s.project_id, rawAcctName);
      if (m.account) {
        const upd = updateDraft(db, user, { draftId: r.draftId, patch: { accountId: m.account.id, accountName: m.account.name } });
        r = { ...r, fields: upd.fields };
      } else {
        accountCandidates = m.candidates || [];
        accountMissing = rawAcctName;
      }
    }
    result = { draftId: r.draftId, projectId: r.projectId ?? s.project_id, revision: db.prepare("SELECT revision FROM entry_draft WHERE id=?").get(r.draftId).revision, fields: r.fields, parseSource: r.parseSource, parseReason: r.parseReason, requestId: r.requestId, card: cardOf(r.fields, r.draftId), state: "awaiting_supplement", accountCandidates, accountMissing };
    nextState = "awaiting_supplement";
  } else {
    const patch = parseUtterance(redText, undefined);
    cleanPatch(patch);
    const r = updateDraft(db, user, { draftId: s.active_draft_id, patch });
    result = { draftId: r.draftId, fields: r.fields, revision: r.revision, card: cardOf(r.fields, r.draftId), state: "awaiting_supplement" };
    nextState = "awaiting_supplement";
  }

  tx(db, () => {
    recordEvent(db, sessionId, seq, clientEventId, kind, redText, result.fields);
    bumpSession(db, sessionId, seq, nextState, activeDraftId, nextQueryCtx);
  });

  return { sessionId, seq, replay: false, localMap: map, redacted: redText, ...result };
}

// 去掉补充解析中的空值与整句兜底，避免覆盖已识别字段。
function cleanPatch(p) {
  for (const k of Object.keys(p)) {
    if (p[k] == null || p[k] === "" || p[k] === undefined) delete p[k];
  }
  delete p.description;
  if (p.amount === "") delete p.amount;
}

// 取草稿 items（首个明细行兜底）并施加变更。
function applyCmdToItems(db, draftId, fn) {
  const draft = db.prepare("SELECT fields_json FROM entry_draft WHERE id=?").get(draftId);
  const f = JSON.parse(draft.fields_json);
  const items = (f.items || []).map((it, i) => fn(it, i));
  return items;
}

// 用途/位置：追加=与已有 location 拼接（顿号分隔，去重结尾）；替换=覆盖。
function applyLocationCmd(db, draftId, cmd) {
  const draft = db.prepare("SELECT fields_json FROM entry_draft WHERE id=?").get(draftId);
  const f = JSON.parse(draft.fields_json);
  const cur = String(f.location || "").trim();
  const v = String(cmd.value || "").trim();
  const location = cmd.mode === "append"
    ? (cur ? (cur.endsWith(v) ? cur : `${cur}、${v}`) : v)
    : v;
  // 同步首条材料明细的位置字段（详情与回读都以字段为准）
  const items = (f.items || []).map((it, i) => (i === 0 ? { ...it, location } : it));
  return { location, items };
}

// 回读：把当前草稿字段口播成一句话返回（客户端受控 TTS）。保留代号，附 localMap 供界面/播报复原名。
export function voiceReadback(db, user, { sessionId, draftId = null }) {
  const s = loadSession(db, user, sessionId);
  if (s.mode !== "record") throw err("BAD_ACTION");
  if (!s.active_draft_id) throw err("NOT_FOUND");
  advanceSessionDraft(db, user, s);
  const draft = draftId != null ? resolveConfirmDraft(db, user, s, draftId) : loadOwnedDraft(db, user, s.active_draft_id);
  const f = JSON.parse(draft.fields_json);
  const sentence = buildReadback(f, draft.project_id, db);
  tx(db, () => {
    db.prepare("UPDATE voice_session SET state='awaiting_confirm', updated_at=datetime('now') WHERE id=?").run(sessionId);
  });
  return { sessionId, draftId: s.active_draft_id, projectId: draft.project_id, revision: draft.revision, readback: sentence, fields: f, card: draftCard(f, draft.project_id, db, draft), state: "awaiting_confirm" };
}

export function buildReadback(f, projectId, db) {
  const proj = db.prepare("SELECT name FROM project WHERE id=?").get(projectId);
  const parts = [`${proj?.name || "该项目"}`];
  // 日期
  if (f.businessDate) parts.push(`${f.businessDate}`);
  // 专户往来（保证金/借款）：付出/收回 + 金额 + 付款账户 + 挂哪个专户。
  const isLot = f.kind === "lot" || f.op === "advance" || f.op === "recovery";
  if (isLot) {
    parts.push(f.op === "recovery" ? `，专户收回 ${f.amount || "待确认"} 元` : `，专户付出 ${f.amount || "待确认"} 元`);
    if (f.accountName) parts.push(`，${f.accountName}付`);
    if (f.lotName) parts.push(`，记在 ${f.lotName}`);
    else if (f.lotId) parts.push(`，专户 ${f.lotId}`);
    if (f.category) parts.push(`，${f.category}`);
    if (f.description && !parts.some((p) => p.includes(f.description))) parts.push(`，${f.description}`);
    return parts.join("");
  }
  // 成本/实付（分清单字段，双价可核对）
  const costOnly = f.kind === "cost_only";
  if (f.direction === "in") {
    parts.push(`收入 ${f.amount} 元`);
  } else if (costOnly) {
    // 区分「明确未付」与「付款状态未说明」（m09211 优先修②）：
    // 原话写了「未付/赊/欠」才是未付；没提付款才算「付款状态未说明」，不能混写成「未付款」。
    const cp = payStatusOf(f);
    const prefix = cp === "unpaid" ? "成本已确认 · 未付款" : "成本已确认 · 付款待核实";
    parts.push(`${prefix} ${f.cost || f.amount} 元`);
  } else {
    parts.push(`实付 ${f.amount || "待确认"} 元`);
  }
  const items = f.items || [];
  if (items.length) {
    const it = items[0];
    if (it.item_name) parts.push(`，${it.item_name}${it.spec ? `（${it.spec}）` : ""}`);
    // P0②：实物数量与计价数量分开念。普通材料两者相同，只念一遍；
    // 出现「5 个，按 2.4 平方计价」时两组都念，并说明金额按计价数量算。
    const physicalQty = it.qty || "";
    const pricedQty = it.priced_qty || "";
    const physicalUnit = it.unit || "";
    const pricedUnit = it.priced_unit || physicalUnit;
    const split = pricedQty && physicalQty && String(pricedQty) !== String(physicalQty);
    if (split) {
      parts.push(`${physicalQty}${physicalUnit}（按 ${pricedQty}${pricedUnit} 计价）`);
    } else if (physicalQty && physicalUnit) {
      parts.push(`${physicalQty}${physicalUnit}`);
    }
    const qtyForMoney = Number(split ? pricedQty : physicalQty);
    if (it.buy_unit) parts.push(`，进货单价每${pricedUnit || physicalUnit} ${it.buy_unit} 元`);
    if (it.settle_unit) parts.push(`，结算单价每${pricedUnit || physicalUnit} ${it.settle_unit} 元`);
    // 数量×单价参考金额（双价核对；有计价数量时按计价数量算，与入账金额一致）
    if (Number.isFinite(qtyForMoney) && (it.buy_unit || it.settle_unit)) {
      if (it.buy_unit && Number.isFinite(qtyForMoney * Number(it.buy_unit))) parts.push(`，进货合计 ${money2(qtyForMoney * Number(it.buy_unit))} 元`);
      if (it.settle_unit && Number.isFinite(qtyForMoney * Number(it.settle_unit))) parts.push(`，结算合计 ${money2(qtyForMoney * Number(it.settle_unit))} 元`);
    }
    if (it.recipient) parts.push(`，签收人 ${it.recipient}`);
  }
  // 付款状态（三态区分，E03）
  const pay = payStatusOf(f);
  if (pay === "paid") parts.push(`，已付${f.accountName ? ` ${f.accountName}付` : ""}`);
  else if (pay === "unpaid") parts.push("，未付");
  else if (pay === "unknown" && f.direction !== "in" && !costOnly) parts.push("，付款状态未说明");
  if (f.accountName) parts.push(`，${f.accountName}付`);
  else if (f.accountId && !f.accountName) parts.push(`，账户 ${f.accountId}`);
  if (f.category) parts.push(`，${f.category}`);
  // 摘要（人工/机械等无明细时用；材料句则已由品名/规格覆盖）
  if (f.description && !parts.some((p) => p.includes(f.description))) parts.push(`，${f.description}`);
  const loc = f.location || items[0]?.location;
  if (loc && !parts.some((p) => p.includes(loc))) parts.push(`，用途/位置 ${loc}`);
  return parts.join("");
}

// 草稿卡：把结构化字段分列返回给前端（E01/R01——完整字段留卡片，「读完整内容」展示全量）。
export function draftCard(f, projectId, db, draft = null) {
  const proj = db.prepare("SELECT name FROM project WHERE id=?").get(projectId);
  const items = (f.items || []).map((it) => ({
    item_name: it.item_name || "", spec: it.spec || "", qty: it.qty || "", unit: it.unit || "",
    // P0②：计价数量与计价单位（未说「按 N 平方计价」时为空，前端不显示第二组字段）。
    priced_qty: it.priced_qty || "", priced_unit: it.priced_unit || "", price_unit: it.price_unit || "",
    buy_unit: it.buy_unit || "", buy_amount: it.buy_amount || "", settle_unit: it.settle_unit || "",
    settle_amount: it.settle_amount || "", recipient: it.recipient || "", location: it.location || "",
  }));
  // 明细行校验结果（与服务端入账同一套规则）：有问题时前端标红并禁用确认。
  const costCentForCheck = f.cost || f.amount ? units(String(f.cost || f.amount)) : null;
  const { issues, computedCostCent, computedSettleCent } = validateLines(f.items, costCentForCheck);
  return {
    candidate: candidateContract(f, projectId),
    projectId: Number(projectId) || null, project: proj?.name || "",
    state: draft?.state || "editing", supersededBy: draft?.superseded_by ?? null,
    projectUnknown: f.projectUnknown || null, projectAmbiguous: f.projectAmbiguous || null,
    businessDate: f.businessDate || "", businessDateHint: f.businessDateHint || "",
    direction: f.direction || "out",
    kind: f.kind || "", op: f.op || "", cost: f.cost || "", amount: f.amount || "", costConflict: f.costConflict || null,
    payStatus: payStatusOf(f), accountId: f.accountId ?? "", accountName: f.accountName || "",
    lotId: f.lotId ?? "", lotName: f.lotName || "",
    category: f.category || "", categoryHint: f.categoryHint || "", categoryCandidates: f.categoryCandidates || [],
    location: f.location || "", description: f.description || "", items,
    lineIssues: issues,
    computedCost: computedCostCent != null ? (computedCostCent / 100).toFixed(2) : "",
    computedSettle: computedSettleCent != null ? (computedSettleCent / 100).toFixed(2) : "",
    missing: missingFields(f),
  };
}

// 可定位缺项（E04/R03）：按字段名返回缺项 + 当前可执行动作。
export function missingFields(f) {
  const miss = [];
  if (f.projectUnknown) {
    miss.push({ field: "project", label: `项目「${f.projectUnknown.name ?? "未指名"}」不存在，请先选择一个项目` });
  } else if (f.projectAmbiguous) {
    miss.push({ field: "project", label: `项目「${f.projectAmbiguous.name ?? "未指名"}」有多个候选，请先选定一个项目` });
  }
  if (!f.businessDate) miss.push({ field: "businessDate", label: "业务日期" });
  if (f.direction === "in") return miss;
  // 专户往来（保证金/借款）：付出 advance / 收回 recovery，需金额、付款账户、专户，且无「费用类别」概念。
  if (f.kind === "lot" || f.op === "advance" || f.op === "recovery") {
    if (!f.op) miss.push({ field: "op", label: "付出/收回" });
    if (!f.amount) miss.push({ field: "amount", label: (f.op === "recovery" ? "收回金额" : "付出金额") });
    if (!f.accountId) miss.push({ field: "accountId", label: "付款账户" });
    if (!f.lotId) miss.push({ field: "lotId", label: "专户（保证金/借款，说「挂在XX专户」或选一项）" });
    return miss;
  }
  if (f.kind !== "cost_only") {
    if (!f.amount) miss.push({ field: "amount", label: "实付金额" });
    // 有实付金额但缺付款账户 → 只提示一次「付款账户」（E04 去重）。
    if (f.amount && !f.accountId) miss.push({ field: "accountId", label: "付款账户" });
  } else if (!f.cost && !f.amount) {
    miss.push({ field: "cost", label: "成本金额" });
  }
  // 费用类别：多类别词歧义（有 categoryCandidates）或类别未定 → 必须反问澄清，不硬猜兜底。
  if (Array.isArray(f.categoryCandidates) && f.categoryCandidates.length > 0) {
    miss.push({ field: "category", label: `费用类别（请澄清：${f.categoryCandidates.join("/")}）`, options: f.categoryCandidates });
  } else if (!f.category) {
    miss.push({ field: "category", label: "费用类别" });
  }
  return miss;
}

function money2(n) { return (Math.round(n * 100) / 100).toFixed(2); }

// 确认入账：绑定草稿版本 + 幂等（requestKey=draft/<id>）。「确认记账」/「确认记成本」都走这里。
// 已取消强制回读：字段齐全且无冲突即可直接确认；缺字段/冲突由 confirmDraft/assertLines 拒绝并提示。
export function voiceConfirm(db, user, { sessionId, expectedRevision, mode = "paid", draftId = null }) {
  const s = loadConfirmSession(db, user, sessionId);
  if (s.mode !== "record") throw err("BAD_ACTION");
  if (!s.active_draft_id) throw err("NOT_FOUND");
  const draft = resolveConfirmDraft(db, user, s, draftId);
  const editing = draft.state === "editing";
  const f = JSON.parse(draft.fields_json || "{}");
  const isLot = f.kind === "lot" || f.op === "advance" || f.op === "recovery";
  if (editing) {
    // m18048 §4：金额冲突优先于补类别拦截——冲突句必须先让用户核对金额，不能因缺类别先反问掩盖冲突。
    if (f.costConflict) throw err("COST_CONFLICT");
    // 类别未澄清/未定：拒绝确认，先反问补类别（缺项由 missingFields 反馈）。专户往来无类别概念，跳过。
    if (!isLot && (!f.category || (Array.isArray(f.categoryCandidates) && f.categoryCandidates.length > 0))) throw err("NEED_CATEGORY");
    // 专户往来必备：付出/收回、金额、付款账户、专户。
    if (isLot) {
      if (!f.op) throw err("BAD_INPUT");
      if (!f.amount || !f.accountId || !f.lotId) throw err("NEED_CATEGORY");
    }
    // 严格绑定草稿版本（E05/R04）：前端须传回读时的 revision；为兼容旧链路，仅传 null 时按当前版本确认。
    if (expectedRevision != null && draft.revision !== Number(expectedRevision)) throw err("VERSION");
  }
  const fields = { ...f };
  if (mode === "cost") fields.kind = "cost_only";
  // m13940：原为「只记成本」的草稿若已补实付金额，按支出确认（成本+现金）；否则账本只入成本、
  // 现金不变，与「已付 18.00」回执/明细不一致。确认时才升级，避免付款补充阶段改动入账方式。
  else if (fields.kind === "cost_only" && Number(fields.amount) > 0) fields.kind = "expense";
  // m19642：确认时若已是支出但未点名付款账户，且项目只有一个可用账户 → 用它（回执写明名称）；
  // 多个账户仍拒绝并提示选择，绝不猜账户。已确认草稿的最终 fields 已含首次自动选出的账户，
  // 重试不得重新选账户，否则账户授权/数量变化会让确认指纹漂移或挡住原回执回放。
  if (editing && fields.kind === "expense" && !fields.accountId) {
    const accs = postableAccounts(db, user, draft.project_id);
    if (accs.length === 1) { fields.accountId = accs[0].id; fields.accountName = accs[0].name; }
    else throw err("NEED_ACCOUNT");
  }
  // m27015 C1：editing 时 voice 服务端可能刚做过 mode 规范化/唯一账户补全，必须把刚读到的
  // 当前 revision 交给 confirm*，否则省略 revision 的防覆盖校验会把这些服务端派生修改误判为旧内容。
  // 客户端若传了 expectedRevision，上面已先核对，不能借此绕过双标签版本冲突。
  // 非 editing 时仍传客户端原值，由 confirm* 比较 confirmed_revision + 确认内容指纹：
  // 只有同版本、同 mode 规范化结果的丢响应重试才 replayReceipt；不同内容仍 ALREADY_DECIDED。
  const confirmInput = {
    draftId: draft.id,
    fields,
    expectedRevision: editing ? draft.revision : (expectedRevision ?? null),
  };
  const result = isLot
    ? confirmLotDraft(db, user, confirmInput)
    : confirmDraft(db, user, confirmInput);
  tx(db, () => {
    db.prepare("UPDATE voice_session SET state='done', updated_at=datetime('now') WHERE id=?").run(sessionId);
  });
  return { sessionId, draftId: draft.id, projectId: draft.project_id, state: "done", ...result, readbackConfirm: true };
}

export function endVoiceSession(db, user, { sessionId, outcome = "done" }) {
  const s = loadSession(db, user, sessionId);
  const st = STATES.has(outcome) ? outcome : "cancelled";
  return tx(db, () => {
    db.prepare("UPDATE voice_session SET state=?, updated_at=datetime('now') WHERE id=?").run(st, sessionId);
    return { sessionId, state: st };
  });
}

export function voiceSessionStatus(db, user, { sessionId, draftId = null }) {
  // done 是确认成功后的正常状态：丢响应后必须仍能查询原草稿/回执。cancelled 也允许只读核查，
  // 但 loadSession 仍禁止它继续 segment/readback/end。
  const s = loadSession(db, user, sessionId, { allowClosed: true });
  let draft = null;
  if (s.active_draft_id) {
    advanceSessionDraft(db, user, s);
    draft = draftId != null ? resolveConfirmDraft(db, user, s, draftId) : loadOwnedDraft(db, user, s.active_draft_id);
  }
  const fields = draft ? JSON.parse(draft.fields_json || "{}") : null;
  const receipt = draft?.state === "confirmed" && draft.receipt_json ? JSON.parse(draft.receipt_json) : null;
  return {
    sessionId, state: s.state, sessionState: s.state, mode: s.mode,
    draftId: s.active_draft_id, projectId: draft?.project_id ?? s.project_id,
    revision: draft?.revision ?? null, draftState: draft?.state ?? null,
    confirmedRevision: draft?.confirmed_revision ?? null,
    supersededBy: draft?.superseded_by ?? null,
    fields, receipt, card: draft ? draftCard(fields, draft.project_id, db, draft) : null,
    asr: asrStatus(db), tts: ttsStatus(db),
  };
}
