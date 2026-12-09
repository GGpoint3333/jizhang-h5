// 模型网关：隔离环境默认本地规则引擎（mock），可配置外部网关。
// 一切出站载荷先经 redactPayload；llm_run 记录脱敏后输入；模型不接触 SQL、不直接写账。
// record 模式→entry_draft（须本人确认）；query 模式→只读 metric_def 参数化查询。
import { randomBytes } from "node:crypto";
import { tx } from "./db.mjs";
import { require, units } from "./money.mjs";
import { requireProject, requireAction, audit, visibleProjects } from "./perm.mjs";
import { sensitiveNames, redactPayload } from "./privacy.mjs";
import { parseUtterance, splitSpec } from "./parse.mjs";
import { answerQuery } from "./metrics.mjs";
import { validateLines } from "./pricing.mjs";
import { candidateContract } from "./candidate-contract.mjs";
import { confirmDraft, confirmLotDraft } from "./draft.mjs";

function err(code) { const e = new Error(code); e.code = code; return e; }

// 项目名/编号只在当前用户可见项目内解析；精确匹配优先于包含匹配。
// 返回 { project, hits }：project 唯一确定；否则 hits 为候选（0=不存在/不可见，>1=需澄清）。
function resolveProjectReference(db, user, ref) {
  const all = visibleProjects(db, user);
  const id = ref?.projectId != null && ref.projectId !== "" ? Number(ref.projectId) : null;
  if (id != null && Number.isInteger(id) && id > 0) {
    const hit = all.find((p) => Number(p.id) === id);
    return { project: hit || null, hits: hit ? [hit] : [] };
  }
  const name = String(ref?.name || "").trim();
  if (!name) return { project: null, hits: [] };
  const foldCode = (v) => String(v ?? "").toLocaleLowerCase("en-US");
  const exact = all.filter((p) => String(p.name) === name || (p.code && foldCode(p.code) === foldCode(name)));
  if (exact.length === 1) return { project: exact[0], hits: exact };
  if (exact.length > 1) return { project: null, hits: exact };
  const folded = foldCode(name);
  const hits = all.filter((p) => String(p.name).includes(name) || (p.code && foldCode(p.code).includes(folded)));
  return { project: hits.length === 1 ? hits[0] : null, hits };
}

// m27015 / stage51：句中项目只能从当前用户可见项目的真实 name/code 生成。
// 位置限定在句首、「项目」之后或明确的改记动词之后，避免把供应商/品名里的同名字符误当项目。
// 弱介词「在/到」只在没有前文项目时作为首次线索；已经出现一个项目后，不把普通「在供应商…」
// 自动当成第二个项目。
const PROJECT_LEAD_RE = /^\s*(?:(?:请问|帮我|麻烦|请|查一下|查询|查查|查|看看|看一下|我想问下|想问下|问下|还有|以及|然后|那么|那|那个|这|一笔|这笔|本笔)\s*)*/;
const PROJECT_ASSIGN_RE = /(?:记到|记在|记入|计入|入到|入在|写到|放在|放到|换到|选到|算到|归到|落到|花在|走(?=[^，,。；;!?！？]{0,10}项目))/g;
const PROJECT_WEAK_VERB_RE = /(?:在|到)/g;
const PROJECT_CONJUNCTION_RE = /(?:以及|还有|然后|和|与|跟|及|、|\/)/g;
const GENERIC_PROJECT_TOKEN_RE = /^(?:整个|全部|所有|所有的|哪个|哪些|每个|各个|另外|其他|其它|任意|什么|某个|这个|那个|上述|以下|该|本|[一二三四五六七八九十两几\d]{1,3}个)$/;
const GENERIC_PROJECT_PHRASES = new Set([
  "项目", "项目部", "其他项目", "其它项目", "整个项目", "全部项目", "所有项目", "这个项目", "那个项目",
  "该项目", "本项目", "每个项目", "各个项目", "哪个项目", "哪些项目", "某个项目", "任意项目", "各项目",
]);
const PROJECT_BUSINESS_START_RE = /^(?:总成本|成本|总额|总金额|金额|明细|供应商|签收人|收货人|经手人|人工|男工|女工|大工|小工|技工|普工|杂工|工人|材料|小料|机械|广告|电费|水费|运费|工资|房租|租赁|维修|结算|付款|支出|收入|发票|开票|余额|账户|利润|花费|费用|货款|账款|进展|多少|怎么样|如何|买|卖|进|购|花|付|收)/;
const PROJECT_ASSIGN_CATEGORY_RE = /^(?:小料|广告|人工|男工|女工|大工|小工|技工|普工|杂工|工人|机械|材料|其他杂费|项目部其他|防水费用|防水辅助材料|成本|总额|金额|供应商|签收人|收货人|经手人|结算|付款|支出|收入|发票|开票|余额|账户|利润|花费|费用|货款|账款|运费|电费|水费)(?:费|费用|成本|款|支出)?$/;
const PROJECT_ASSIGN_STOP_RE = /(?:未付款|没付款|未付清|已付清|已付款|已付|未付|买|卖|进|购|成本|总额|金额|明细|供应商|签收人|收货人|经手人|人工|男工|女工|大工|小工|技工|普工|杂工|工人|材料|小料|机械|结算|付款|支出|收入|发票|开票|余额|账户|利润|花费|费用|货款|账款)/;

function assignmentCandidate(text, start, extendMixed = false) {
  const rest = text.slice(start);
  const ascii = rest.match(/^[A-Za-z0-9_-]{2,20}(?![A-Za-z0-9_])/);
  if (ascii && (!extendMixed || !/^[\u4e00-\u9fa5]/.test(rest.slice(ascii[0].length)))) return ascii[0];
  const clause = rest.match(/^[^\s，,。；;!?！？]+/);
  if (!clause) return null;
  let token = clause[0];
  const stop = token.match(PROJECT_ASSIGN_STOP_RE);
  if (stop && stop.index >= 2) token = token.slice(0, stop.index);
  if (token.length < 2 || token.length > 20) return null;
  if (extendMixed) {
    if (!/^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/.test(token)) return null;
  } else if (!/^[\u4e00-\u9fa5]+$/.test(token)) return null;
  return token;
}

// 短精确名后仍紧跟中文/字母数字时，不能把短名当作完整提及。只有业务词、
// 停顿、并列连接、「呢」或可选「项目」后缀才构成名称边界。
function exactProjectMentionBoundary(text, end, said) {
  let after = end;
  if (!String(said).endsWith("项目") && text.slice(after, after + 2) === "项目") after += 2;
  const rest = text.slice(after);
  if (!rest || /^[\s，,。；;!?！？]/.test(rest)) return true;
  if (/^呢(?:\s|$|[，,。；;!?！？])/.test(rest)) return true;
  if (/^(?:以及|还有|然后|和|与|跟|及|、|\/)/.test(rest)) return true;
  return PROJECT_BUSINESS_START_RE.test(rest)
    || /^(?:已确认|未确认|已结算|未结算|已结清|未结清|已付款|未付款|已付清|未付清|已收款|未收款|一共|总共|合计|目前|现在|本期|本月|上月|今天|今年|去年|分别|的|里|中)/.test(rest);
}

function nonProjectAssignmentName(name) {
  const s = String(name || "").trim();
  return PROJECT_ASSIGN_CATEGORY_RE.test(s)
    || PROJECT_ASSIGN_CATEGORY_RE.test(s.replace(/项目$/, ""));
}

// 独立短句「火星呢 / 999呢」可作为省略的项目追问；只收中文短名和纯数字编号。
// DN100 等字母数字型号不在此列，避免被误判为未知项目。
function standaloneProjectFollowUp(text, start, said) {
  if (!/^(?:[\u4e00-\u9fa5]{2,16}|\d{1,12})$/.test(String(said || ""))) return false;
  return /^呢(?:\s|$|[，,。；;!?！？])/.test(text.slice(start + said.length));
}

function projectStartPositions(text) {
  const positions = new Map();
  const add = (start, cleanStart, explicit, weak = false, assign = false, lead = false) => {
    if (!Number.isInteger(start) || start >= text.length) return;
    const old = positions.get(start);
    if (!old) {
      positions.set(start, { start, cleanStart, explicit, weak, assign, lead });
      return;
    }
    // 同一位置可能同时被「记到T4」和弱介词「到T4」命中：强线索优先。
    positions.set(start, {
      start,
      cleanStart: explicit && !old.explicit ? cleanStart : old.cleanStart,
      explicit: old.explicit || explicit,
      weak: old.weak && weak,
      assign: old.assign || assign,
      lead: old.lead || lead,
    });
  };
  for (const m of text.matchAll(/项目/g)) {
    let s = m.index + 2;
    while (s < text.length && /\s/.test(text[s])) s += 1;
    add(s, m.index, true, false);
  }
  for (const m of text.matchAll(PROJECT_ASSIGN_RE)) {
    let s = m.index + m[0].length;
    while (s < text.length && /\s/.test(text[s])) s += 1;
    add(s, s, false, false, true);
  }
  for (const m of text.matchAll(PROJECT_WEAK_VERB_RE)) {
    let s = m.index + m[0].length;
    while (s < text.length && /\s/.test(text[s])) s += 1;
    add(s, s, false, true);
  }
  // 逐句求句首（允许「请问/查一下/那」等引导词）。逗号后的「T4呢」也是独立线索。
  const clauseRe = /[^，,。；;!?！？\n]+/g;
  for (const m of text.matchAll(clauseRe)) {
    const lead = m[0].match(PROJECT_LEAD_RE);
    let s = m.index + (lead ? lead[0].length : 0);
    // 日期被掩成空格后，「请问2026年11月…」的项目起点也要越过这些空格。
    while (s < text.length && /\s/.test(text[s])) s += 1;
    add(s, s, false, false, false, true);
  }
  // 「T3以及T4」「T3、T4」是并列提及；采购品名里的「和T9电缆」因后接非业务词，
  // 不会仅因 codeLike 被当成未知项目。
  for (const m of text.matchAll(PROJECT_CONJUNCTION_RE)) {
    let s = m.index + m[0].length;
    while (s < text.length && /\s/.test(text[s])) s += 1;
    add(s, s, false, false, false, true);
  }
  return [...positions.values()].sort((a, b) => a.start - b.start || a.cleanStart - b.cleanStart);
}

function projectAliasList(p) {
  return [String(p.name || ""), String(p.code || "")].filter((s) => s.length >= 2);
}

function asciiWordChar(ch) { return !!ch && /[A-Za-z0-9_]/.test(ch); }

const PROJECT_DATE_RE = /20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号]?|20\d{2}\s*年\s*\d{1,2}\s*月|20\d{2}\s*年|\d{1,2}\s*月\s*\d{1,2}\s*[日号]?|\d{1,2}\s*月/g;

// 「2026年11月项目总成本」里的年月是期间，不是项目名。项目扫描前把日期替换为等长空白，
// 位置索引仍与原句一致；但若日期恰好落在可见 name/code 内（如真实项目「2026年11月项目」），
// 必须保留该段，不能把真实项目误降级成页面项目。
function maskDateLikeTextForProjects(text, projects) {
  const t = String(text || "");
  const lower = t.toLocaleLowerCase("en-US");
  const aliasRanges = [];
  // 只保护位于明确项目位置且完整成词的别名，避免库中恰好有「11月」这类短名时，
  // 把「2026年11月项目总成本」里的普通日期也保留下来。
  for (const pos of projectStartPositions(t)) {
    for (const p of projects) {
      for (const alias of projectAliasList(p)) {
        const fold = alias.toLocaleLowerCase("en-US");
        if (!lower.startsWith(fold, pos.start)) continue;
        const end = pos.start + alias.length;
        if (!exactProjectMentionBoundary(t, end, alias)) continue;
        aliasRanges.push({ start: pos.start, end });
      }
    }
  }
  const overlapsAlias = (start, end) => aliasRanges.some((r) => start < r.end && r.start < end);
  let out = "";
  let cursor = 0;
  for (const m of t.matchAll(PROJECT_DATE_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    out += t.slice(cursor, start);
    out += overlapsAlias(start, end) ? m[0] : " ".repeat(m[0].length);
    cursor = end;
  }
  return out + t.slice(cursor);
}

function genericBareProject(text, start, said, explicit, exactHits = []) {
  if (explicit) return false;
  // 「其他项目 / 这个项目」也可能是用户真实的项目全名。服务端可见项目中存在
  // 精确同名项目（含多个同名候选）时，必须按该引用解析或澄清，不能当泛称而
  // 静默回落页面项目；没有精确命中时才沿用泛称语义。
  if (exactHits.length) return false;
  const token = said.replace(/项目$/, "");
  if (GENERIC_PROJECT_PHRASES.has(said) || GENERIC_PROJECT_TOKEN_RE.test(token)) {
    // 「其他项目二期」是具体名称；只有泛称后接业务词/停顿才整体跳过。
    const rest = text.slice(start + said.length);
    if (!rest || /^[\s，,。；;!?！？]/.test(rest) || PROJECT_BUSINESS_START_RE.test(rest)) return true;
  }
  return false;
}

// 收集一句话里所有显式项目线索。返回 primary（首个片段）、refs、projects、unknownRefs、
// ambiguousRefs、multipleProjects；只有「唯一可见项目且没有任何未知/多候选」时 project 才非空。
// 数字「项目999」沿用既有语义：按项目 id 解析，而不是把 999 当 code。
function groundProjectReference(db, user, text) {
  const all = visibleProjects(db, user);
  const t = maskDateLikeTextForProjects(String(text || ""), all);
  const positions = projectStartPositions(t);
  const found = [];
  const numeric = [...t.matchAll(/项目\s*(\d{1,12})(?![A-Za-z0-9_])/g)];
  for (const m of numeric) {
    const projectId = Number(m[1]);
    const resolved = resolveProjectReference(db, user, { projectId });
    found.push({
      ...resolved, said: `项目${projectId}`, name: null, projectId,
      start: m.index, end: m.index + m[0].length, explicit: true, priority: 3,
    });
  }
  const maxAlias = all.length ? Math.max(...all.flatMap(projectAliasList).map((s) => s.length)) : 0;
  const foldedAliases = all.map((p) => projectAliasList(p).map((a) => ({ raw: a, fold: a.toLocaleLowerCase("en-US") })));
  for (const pos of positions) {
    const { start, cleanStart, explicit } = pos;
    // 「T3…在T4」中的普通「在」可能只是地点/供应商；首个明确项目之后不再把弱介词当第二项目。
    const earlier = found.some((m) => m.end <= start) || found.some((m) => m.start <= start && m.end > start);
    const priorClause = /[，,。；;!?！？]/.test(t.slice(0, start));
    if (pos.weak && earlier) continue;
    let exactBest = null;
    let partialBest = null;
    for (let len = 2; len <= Math.min(maxAlias, 20, t.length - start); len += 1) {
      const said = t.slice(start, start + len);
      if (/[\s，,。；;!?！？]/.test(said)) break;
      const fold = said.toLocaleLowerCase("en-US");
      const prefix = foldedAliases.some((aliases) => aliases.some((a) => a.fold.startsWith(fold)));
      if (!prefix) break;
      const end = start + len;
      // code 必须是完整字母数字片段：T3 不得从 XT3/T3A 中抽出。
      if (/^[A-Za-z0-9_-]+$/.test(said) && asciiWordChar(t[end])) continue;
      const hits = all.filter((p) => String(p.name) === said
        || (p.code && String(p.code).toLocaleLowerCase("en-US") === fold));
      const item = { said, start, end, cleanStart, explicit, pos, hits };
      if (hits.length) exactBest = item;
      else partialBest = item;
    }
    const exactBoundaryOk = exactBest && exactProjectMentionBoundary(t, exactBest.end, exactBest.said);
    let chosen = exactBoundaryOk ? exactBest : (partialBest || exactBest);
    if (!exactBoundaryOk && chosen && (pos.assign || pos.lead || explicit)) {
      // 「测试项目九期」是比可见短名更长的连续名称；不能让「测试项目」前缀把它洗白。
      const longer = assignmentCandidate(t, start, true);
      if (longer && longer.length > chosen.said.length) {
        chosen = { said: longer, start, end: start + longer.length, cleanStart, explicit, pos, hits: [] };
      }
    }
    if (!chosen || (!exactBoundaryOk && exactBest && chosen === exactBest)) {
      const raw = t.slice(start).match(/^[A-Za-z0-9_-]{2,20}/);
      if (raw && (!chosen || raw[0].length > chosen.said.length)) {
        const end = start + raw[0].length;
        chosen = { said: raw[0], start, end, cleanStart, explicit, pos, hits: [] };
      } else if (pos.assign || (pos.lead && /^[\u4e00-\u9fa5]{2,16}呢(?:\s|$|[，,。；;!?！？])/.test(t.slice(start)))) {
        // 明确改派介词后允许中文裸名（「记到火星」）；独立短句「火星呢 / 999呢」
        // 也按省略的项目追问处理。是否存在/有权限仍只由 visibleProjects 判定。
        let said = assignmentCandidate(t, start);
        if (!pos.assign && said?.endsWith("呢")) said = said.slice(0, -1);
        if (said && (pos.assign || !/多少|怎么|如何|什么|是不是|是多少/.test(said))) {
          chosen = { said, start, end: start + said.length, cleanStart, explicit, pos, hits: [] };
        }
      }
    }
    if (!chosen || genericBareProject(t, start, chosen.said, explicit, chosen.hits || [])) continue;
    if (pos.assign && !(chosen.hits || []).length && nonProjectAssignmentName(chosen.said)) continue;
    // 句首/弱介词后的「示例甲地供应商/示例甲地厂家」是往来方，不是项目；明确「示例甲地项目」或
    // 「记到示例甲地」仍按项目解析。
    if (!explicit && !pos.assign && !chosen.said.endsWith("项目")
      && !t.slice(chosen.end, chosen.end + 2).startsWith("项目")
      && /^(?:供应商|供货商|厂家|签收人|收货人|经手人|收款人)/.test(t.slice(chosen.end))) continue;
    const candidate = chosen.said;
    const codeLike = /^[A-Za-z]\d{1,6}[A-Za-z0-9_-]{0,10}$/.test(candidate)
      || /^\d{1,8}[A-Za-z]{1,6}$/.test(candidate);
    const atLead = !!pos.lead;
    const followedByBusiness = /^(?:买|卖|进|购|成本|总额|明细|男工|女工|大工|小工|技工|普工|杂工|工人|材料|机械|结算|付款|支出|收入|费用|货款|多少|呢|，|,|。|；|;|\s|$)/.test(t.slice(chosen.end));
    const bareFollowUp = atLead && (earlier || priorClause)
      && standaloneProjectFollowUp(t, start, candidate)
      && !nonProjectAssignmentName(candidate);
    if (bareFollowUp) {
      // 「进货价呢 / 结构胶呢」是指标或品名追问，不是项目省略句。
      const clause = t.slice(start).match(/^[^，,。；;!?！？]+/)?.[0] || "";
      const localIntent = parseQueryIntent(clause);
      if (localIntent.metric || localIntent.item || localIntent.supplier
        || localIntent.recipient || localIntent.category) continue;
    }
    const numericId = /^\d{1,12}$/.test(candidate) && (pos.assign || explicit || bareFollowUp);
    const resolved = numericId
      ? resolveProjectReference(db, user, { projectId: Number(candidate) })
      : resolveProjectReference(db, user, { name: candidate });
    if (!resolved.hits.length) {
      // 明确改派介词后的任意完整短名/编号都是项目线索（「记到火星」「记到999」）。
      // 句首只收短字母数字 code 或「已知短名+更长连续名称」，避免把普通业务问句当项目。
      const extendedKnown = !!exactBest && !exactBoundaryOk && candidate.length > exactBest.said.length;
      if ((pos.assign || (codeLike && (atLead || explicit)) || bareFollowUp || extendedKnown)
        && (pos.assign || followedByBusiness || bareFollowUp)) {
        found.push({
          project: null, hits: [], said: candidate, name: numericId ? null : candidate,
          projectId: numericId ? Number(candidate) : null,
          start: chosen.cleanStart, end: chosen.end, explicit, priority: 1,
        });
      }
      continue;
    }
    let end = chosen.end;
    // 「示例甲地项目 / T3项目」中「项目」是后缀，不属于真实 name/code，清理时一并掩掉。
    if (!candidate.endsWith("项目") && t.slice(end, end + 2) === "项目") end += 2;
    found.push({
      ...resolved, said: candidate, name: numericId ? null : candidate,
      projectId: numericId ? Number(candidate) : null,
      start: chosen.cleanStart, end, explicit, priority: 2,
    });
  }

  // 显式「项目X」：即使 X 只有一个字符、或后接「买/成本」，也不能被当成无项目。
  for (const m of t.matchAll(/项目\s*([A-Za-z][A-Za-z0-9_-]{0,19})(?![A-Za-z0-9_])/g)) {
    if (/^(?:cost|paid|payment|supplier|material|labor|machine|balance)$/i.test(m[1])) continue;
    found.push({
      project: null, hits: [], said: m[1], name: m[1], projectId: null,
      start: m.index, end: m.index + m[0].length, explicit: true, priority: 1,
    });
  }
  for (const m of t.matchAll(/项目\s*([\u4e00-\u9fa5]{2,10}?)(?=买|卖|进|购|成本|总额|明细|供应商|签收人|结算|付款|支出|收入|发票|余额|费用|货款|账款|，|,|。|；|;|\s|$)/g)) {
    // 「项目部」是泛称而不是一个待解析的项目名；未知项目「项目X部…」不在此豁免。
    if (m[1].startsWith("部") || PROJECT_BUSINESS_START_RE.test(m[1])) continue;
    found.push({
      project: null, hits: [], said: m[1], name: m[1], projectId: null,
      start: m.index, end: m.index + m[0].length, explicit: true, priority: 1,
    });
  }
  // 「X项目」按紧邻的位置起点取 X，而不是贪婪吞掉「记到/交给」等前文。
  // 每个「项目」后缀只取最近的有效起点；与真实 name/code 重叠时由已知项目优先。
  for (const m of t.matchAll(/项目/g)) {
    if (t.slice(m.index + 2, m.index + 3) === "部") continue;
    const before = positions
      .filter((p) => p.start <= m.index && m.index - p.start >= 2 && m.index - p.start <= 10)
      .sort((a, b) => b.start - a.start)[0];
    if (!before) continue;
    const token = t.slice(before.start, m.index);
    if (!token || /[\s，,。；;!?！？]/.test(token)) continue;
    if (GENERIC_PROJECT_TOKEN_RE.test(token) || GENERIC_PROJECT_PHRASES.has(`${token}项目`)
      || PROJECT_BUSINESS_START_RE.test(token)
      || /(?:给了|交给|给到|支付给|付给|汇给|转给)$/.test(token)) continue;
    found.push({
      project: null, hits: [], said: `${token}项目`, name: `${token}项目`, projectId: null,
      start: before.start, end: m.index + 2, explicit: false, priority: 1,
    });
  }

  // 同一文字片段可能同时被「项目X」「X项目」和真实别名扫到：已知/数字 id 优先，
  // 只保留一个 mention，避免把同一项目的重复构造误算成多个项目。
  found.sort((a, b) => b.priority - a.priority || (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const refs = [];
  const overlaps = (a, b) => a.start < b.end && b.start < a.end;
  for (const m of found) {
    if (refs.some((r) => overlaps(r, m))) continue;
    refs.push(m);
  }
  refs.sort((a, b) => a.start - b.start || a.end - b.end);
  if (!refs.length) return null;

  const byId = new Map();
  const candidatesById = new Map();
  for (const r of refs) {
    if (r.project) byId.set(Number(r.project.id), r.project);
    for (const p of r.hits || []) candidatesById.set(Number(p.id), p);
  }
  const projects = [...byId.values()];
  const allCandidates = [...candidatesById.values()];
  const unknownRefs = refs.filter((r) => !(r.hits || []).length);
  const ambiguousRefs = refs.filter((r) => (r.hits || []).length > 1);
  const multipleProjects = projects.length > 1;
  const hasUnresolved = unknownRefs.length > 0 || ambiguousRefs.length > 0;
  const primary = refs[0];
  const project = !hasUnresolved && projects.length === 1 ? projects[0] : null;
  return {
    ...primary,
    project,
    hits: multipleProjects || ambiguousRefs.length ? allCandidates : (primary.hits || []),
    refs, primary, projects, allCandidates, unknownRefs, ambiguousRefs, multipleProjects,
    firstProject: primary.project || projects[0] || null,
    saidAll: refs.map((r) => r.said).join("、"),
  };
}

function maskProjectMention(text, ground) {
  const t = String(text || "");
  const refs = ground?.refs?.length ? ground.refs : (ground ? [ground] : []);
  const ranges = refs
    .filter((r) => Number.isInteger(r.start) && Number.isInteger(r.end) && r.end > r.start)
    .map((r) => ({ start: Math.max(0, r.start), end: Math.min(t.length, r.end) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  let out = "";
  let cursor = 0;
  for (const r of merged) {
    out += t.slice(cursor, r.start) + " ".repeat(Math.max(1, r.end - r.start));
    cursor = r.end;
  }
  return (out + t.slice(cursor)).replace(/[ \t]+/g, " ");
}

const QUERY_PROJECT_CLEAN_KEYS = ["metric", "item", "unit", "priceSide", "keyword", "direction", "qty", "supplier", "recipient", "category", "categorySet", "stateFilter"];

function projectScope(projectId, said, metric) {
  return { projectId: projectId ?? null, project: said || null, period: null, metric: metric || "project_cost" };
}

function missingProjectAnswer(intent, said, metric) {
  return {
    metric_code: metric || intent?.metric || "project_cost",
    scope: projectScope(null, said, intent?.metric), period_start: null, period_end: null,
    result_state: "missing", value_scaled: null, value_unit: "cent", display: null,
    detail: null, evidence: [], message: `没有找到项目「${said}」：该项目不存在、已归档或您无权查看，请核对项目编号/名称后重问；未按页面项目金额代替回答。`,
  };
}

function ambiguousProjectAnswer(db, user, intent, hits, said, text) {
  const options = hits.slice(0, 12).map((p) => ({ id: p.id, key: String(p.id), label: p.name, text: p.name, title: p.name }));
  return {
    metric_code: intent?.metric || "project_cost", scope: projectScope(null, said, intent?.metric),
    period_start: null, period_end: null, result_state: "clarify", value_scaled: null, value_unit: "cent", display: null,
    question: `「${said}」匹配到多个可见项目（${hits.map((p) => p.name).join("、")}），请选择要查询的项目：`,
    options, detail: hits.map((p) => ({ projectId: p.id, option: p.name, code: p.code })), evidence: [],
    message: `项目「${said}」匹配到多个可见项目（${hits.map((p) => p.name).join("、")}），未报任何单项目金额。请选择具体项目；选择只继续本次问题，不会改动其他页面的项目。`,
    pending: { kind: "project", name: said, originalText: text, options, userId: user.id, projectId: null },
  };
}

// m24193 ②：查询前核对「用户明确要求的条件」是否真的落成了取数条件。
// 只在原句确实点了往来方（供应商/收款人/签收人/经手人，或「给某某付了」）时才守；
// 解析不出来就不许按整个项目回答（线上「上周供应商不存在的公司付款多少」答 5000 的根因）。
function partyNames(db, projectId, kind) {
  if (!projectId) return [];
  if (kind === "supplier") {
    return db.prepare("SELECT DISTINCT counterparty AS v FROM business_doc WHERE project_id=? AND counterparty IS NOT NULL AND trim(counterparty)<>''").all(projectId).map((r) => r.v);
  }
  return db.prepare("SELECT DISTINCT payee AS v FROM ledger_event WHERE project_id=? AND payee IS NOT NULL AND trim(payee)<>''").all(projectId).map((r) => r.v);
}

function partyCandidate(text, kind) {
  const t = String(text || "");
  const re = kind === "supplier"
    ? /(?:供应商|供货商|供货方|厂家)\s*[:：]?\s*([^\s，,。；;？?]{1,24})/u
    : /(?:(?:收款人|签收人|收货人|经手人|收款方)\s*[:：]?\s*|给\s*)([^\s，,。；;？?]{1,24})/u;
  const m = t.match(re);
  if (!m) return "";
  return m[1].replace(/(?:实际|一共|总共|合计|付款|支付|付了|花了|多少|几|钱|元|的).*$/u, "").slice(0, 20);
}

function wantsParty(text, kind) {
  const t = String(text || "");
  if (kind === "supplier") return /供应商|供货商|供货方|厂家/.test(t);
  return /收款人|签收人|收货人|经手人|收款方/.test(t) || /给\s*[^\s，,。]{1,8}\s*(?:付|还|结)/.test(t);
}

export function checkPartyCondition(db, projectId, text, intent) {
  const intentObj = intent || {};
  for (const kind of ["supplier", "recipient"]) {
    // 用户明确点了往来方（原句有「供应商/收款人/签收人」）时，凡是**涉及钱怎么付**的问法，
    // 即使解析层已抽出条件，也必须核对它在项目里真实存在：点了一个不存在的供应商
    // 却按整个项目报价是红线。纯成本/数量筛选保持原有过滤行为（不在这里拦截）。
    const explicit = wantsParty(text, kind);
    const paymentish = /付款|支付|实付|支出|花了|付了|开支/.test(text)
      || ["outflow", "supplier_paid", "invoice_paid"].includes(intentObj.metric);
    if (!explicit) continue;
    if (intentObj[kind] && !paymentish) continue;
    const cand = intentObj[kind] || partyCandidate(text, kind);
    if (!cand) continue;
    const label = kind === "supplier" ? "供应商" : "收款人/签收人";
    const known = partyNames(db, projectId, kind);
    const hitsOf = (v) => known.filter((n) => String(n).includes(v) || v.includes(String(n)));
    const hits = cand ? hitsOf(cand) : [];
    const periodLabel = intentObj.period && (intentObj.period.label || `${intentObj.period.start} ~ ${intentObj.period.end}`);
    const projName = projectId ? (db.prepare("SELECT name FROM project WHERE id=?").get(projectId)?.name || null) : null;
    const scope = { project: intentObj.project || projName, projectId: projectId || null, period: periodLabel || null };
    if (!cand) {
      return {
        metric_code: "unresolved", scope, intent: intentObj, period_start: null, period_end: null,
        result_state: known.length ? "clarify" : "unverifiable",
        value_scaled: null, value_unit: null, display: null, detail: [],
        question: known.length
          ? `你要查的是哪个${label}？（本项目有：${known.slice(0, 8).join("、")}）`
          : `这个项目还没有登记${label}，无法按${label}核对。`,
        options: known.slice(0, 8).map((n) => ({ label: n, text: n })),
        message: known.length ? `请先指明${label}，未按整个项目回答。` : `没有可用的${label}记录，未按整个项目回答。`,
        pending: known.length ? { kind: "party", options: known.slice(0, 8), projectId } : null,
      };
    }
    if (hits.length === 0) {
      return {
        metric_code: "unresolved", scope, intent: intentObj, period_start: null, period_end: null,
        result_state: "unverifiable", value_scaled: null, value_unit: null, display: null, detail: [],
        message: `本项目没有找到${label}「${cand}」，未按整个项目金额代替回答。${known.length ? `现有${label}：${known.slice(0, 8).join("、")}` : ""}`,
      };
    }
    if (hits.length > 1) {
      return {
        metric_code: "unresolved", scope, intent: intentObj, period_start: null, period_end: null,
        result_state: "clarify", value_scaled: null, value_unit: null, display: null, detail: [],
        question: `有多个${label}名称含「${cand}」，请指明是哪一个：`,
        options: hits.slice(0, 8).map((n) => ({ label: n, text: n })),
        message: `名称不唯一，未按整个项目回答。请选择具体${label}。`,
        pending: { kind: "party", options: hits.slice(0, 8), projectId },
      };
    }
    // 唯一命中：把规范全名回填给取数层（用户写的是简称也算落实了条件）
    intentObj[kind] = hits[0];
  }
  return null;
}

export function modelConfig(db) {
  return db.prepare("SELECT * FROM model_config WHERE id=1").get();
}

// 本地规则引擎（mock）：record→草稿字段；query→意图（项目/期间/指标/对象/单位）。
// 与外部网关同一接口形状；测试用模拟网关抓载荷断言原名 0 次。
export function mockModel(mode, redactedInput) {
  if (mode === "record") {
    const fields = parseUtterance(redactedInput.text, redactedInput.today);
    return { intent: { kind: "record" }, fields };
  }
  const _qi = parseQueryIntent(redactedInput.text, redactedInput.today);
  Object.defineProperty(_qi, "text", { value: redactedInput.text, enumerable: false, configurable: true });
  return { intent: _qi };
}

// 问句意图解析（本地规则；外部模型同样只返回意图，不返回 SQL）。
const CAT_RE = /(小料|广告|人工|机械|项目部其他|其他杂费|防水费用|防水辅助材料)/;
// m19642 §2C：「材料」在产品分类表里不是一个类别，而是集合口径——
// 小料=辅材，防水费用/防水辅助材料=防水材料；人工/机械/广告/杂费不属于材料。
// 显式说出某一类别（「小料成本」）仍按单类别统计；泛说「材料」按本集合汇总。
export const MATERIAL_CATEGORY_NAMES = ["小料", "防水费用", "防水辅助材料"];
const ITEM_RE = /(结构胶|防堵网|玻璃胶|卷材|涂料|铜电线|防爆插头|砂浆|干混沙浆|水泥|沙子|碎石|方灯|排风扇|防水材料|免钉胶|桁架板|抗震板|瓷砖)/;

// 品名噪声：自然问法里的指示代词/来源词/相对时间词（「那一块进货的」「上个月」），
// 不剥掉就会把「上个月头灯」整串当品名去匹配明细，永远查不到（用户 m10900 报的失败样本）。
const ITEM_NOISE_RE = /^(?:那一块|那一个|那一张|那一支|那一只|那一套|这个|那个|这些|那些|刚才|上次|上次买|买的|进的|进货的|采购的|买的那个|上个月|这个月|本月|上月|上个季度|今年|去年|上周|这周|本周|今天|昨天)+/;
const REL_PERIOD_RE = /(上个季度|上个月|这个月|本月|上月|今年|去年|上周|这周|本周|今天|昨天)/;

// m14807 #6 接地校验：模型输出的文本/金额/枚举必须能在原句或后端支持集合中找到依据，否则丢弃，
// 防模型瞎编品名、供应商、凭空金额、非法 kind（规格：禁止静默放宽/编造，单靠模型自报置信度不能通过）。
const VALID_QUERY_METRICS = new Set(["project_cost", "item_cost", "item_reference", "prepay_available", "category_cost", "item_qty", "unit_price",
  "settlement", "invoice_paid", "supplier_paid", "managed_balance", "flow_keyword", "cost_breakdown", "draft_status", "unresolved",
  // m17015：实际付款汇总、「已确认未付款」差额，以及两种先澄清再取数的口径选择项。
  "outflow", "settlement_unpaid", "clarify_cost_vs_paid", "clarify_settle", "clarify_qty_vs_cost", "item_balance",
  // m18048 §4：待确认结算单 / 未确认参考额（只读口径，不新增 metric_def，落库归 unresolved）
  "settlement_pending", "settlement_reference"]);
// 记账 kind 白名单 = schema.sql ledger_event CHECK 枚举（模型不得返回非法枚举，否则 confirmDraft 会崩）。
const VALID_RECORD_KINDS = new Set(["expense", "income", "cost_only", "pay_only", "opening", "transfer", "advance", "recovery", "reclass", "reverse"]);
// 文本片段是否在原句中出现（归一化空白与全/半角标点；空片段视为已接地，由调用方决定是否保留）。
const groundedIn = (text, frag) => {
  if (frag == null || frag === "") return true;
  const norm = (s) => String(s).replace(/\s+/g, "").replace(/，/g, ",").replace(/。/g, ".");
  return norm(text).includes(norm(String(frag)));
};
// 金额数字是否在原句中出现：按数值比较（容忍模型把「20」规范化成「20.00」、或原文带「元/块」单位）。
// 扫描原句中的所有数字 token，任一与模型数值在分以内相等即视为已接地；模型凭空编造的数字（如 9999）必被丢弃。
const numberGrounded = (text, numStr) => {
  if (numStr == null || numStr === "") return true;
  const n = Number(String(numStr).replace(/[^\d.]/g, ""));
  if (!Number.isFinite(n)) return false;
  const src = String(text || "");
  const re = /\d+(?:\.\d+)?/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const t = Number(m[0]);
    if (Number.isFinite(t) && Math.abs(t - n) < 0.005) return true;
  }
  return false;
};

// 相对时间词 → 具体期间（m10900 第2步：项目/日期/品名/单位/指标分别解析）。
// 不做这层，「今天小料花了多少」会按全部期间汇总，等于答错口径。
export function relPeriod(rel, todayIso) {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(String(todayIso || "")) ? todayIso : new Date().toISOString().slice(0, 10);
  const [y, m, d] = base.split("-").map(Number);
  const iso = (dt) => dt.toISOString().slice(0, 10);
  const shift = (days) => new Date(Date.UTC(y, m - 1, d + days));
  const daysIn = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  const monthRange = (yy, mm) => ({ start: `${yy}-${String(mm).padStart(2, "0")}-01`, end: `${yy}-${String(mm).padStart(2, "0")}-${String(daysIn(yy, mm)).padStart(2, "0")}` });
  const label = (s, e, extra) => `${s === e ? s : `${s} ~ ${e}`}${extra || ""}`;
  if (rel === "今天") { const s = base; return { start: s, end: s, label: `${s}（今天）` }; }
  if (rel === "昨天") { const s = iso(shift(-1)); return { start: s, end: s, label: `${s}（昨天）` }; }
  if (rel === "本周" || rel === "这周") {
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=周日
    const back = dow === 0 ? 6 : dow - 1; // 周一为首日
    const s = iso(shift(-back)); const e = iso(shift(-back + 6));
    return { start: s, end: e, label: label(s, e, "（本周）") };
  }
  if (rel === "上周") {
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const back = (dow === 0 ? 6 : dow - 1) + 7;
    const s = iso(shift(-back)); const e = iso(shift(-back + 6));
    return { start: s, end: e, label: label(s, e, "（上周）") };
  }
  if (rel === "本月" || rel === "这个月") { const r = monthRange(y, m); return { ...r, label: label(r.start, r.end, "（本月）") }; }
  if (rel === "上月" || rel === "上个月") {
    const py = m === 1 ? y - 1 : y; const pm = m === 1 ? 12 : m - 1;
    const r = monthRange(py, pm); return { ...r, label: label(r.start, r.end, "（上个月）") };
  }
  if (rel === "今年") { const s = `${y}-01-01`, e = `${y}-12-31`; return { start: s, end: e, label: `${y}年` }; }
  if (rel === "去年") { const s = `${y - 1}-01-01`, e = `${y - 1}-12-31`; return { start: s, end: e, label: `${y - 1}年` }; }
  if (rel === "上个季度") {
    const q = Math.floor((m - 1) / 3); // 0..3 当前季度
    const py = q === 0 ? y - 1 : y; const pq = q === 0 ? 3 : q - 1;
    const sm = pq * 3 + 1;
    const s = `${py}-${String(sm).padStart(2, "0")}-01`;
    const e = `${py}-${String(sm + 2).padStart(2, "0")}-${String(daysIn(py, sm + 2)).padStart(2, "0")}`;
    return { start: s, end: e, label: label(s, e, "（上个季度）") };
  }
  return null;
}

// 名目现金收支识别（「竞标报名费支出多少钱」「卖废品收入多少」）：
// 只有名目本身带「费/款/钱/销/支/报名费…」这类非材料词时才算名目关键词口径，
// 否则「今天材料接头花了多少」会被误判成名目查询而丢失材料口径（stage10 回归）。
// 返回 {keyword, direction} 或 null。
export function flowKwOf(t) {
  const s = String(t || "");
  if (/成本|单价|结算|进价|交货|交付|供应商|开票|发票|余额|还剩/.test(s)) return null;
  if (!/(?:支出|花了|花掉|付了|付款|支出了|收入|收到|收了|到账|进账).{0,3}多少/.test(s)) return null;
  const km = s.match(/([\u4e00-\u9fa5A-Za-z0-9]{2,12}?)(?:支出|花了|花掉|付了|付款|支出了|收入|收到|收了|到账|进账)/);
  if (!km) return null;
  const kw = km[1];
  // 材料/类别词不是名目（「材料接头花了多少」要按材料成本答）。
  if (!/[费款钱销支]/.test(kw)) return null;
  if (/小料|广告|人工|机械|防水|杂费|待分类|材料/.test(kw)) return null;
  return { keyword: kw, direction: /收入|收到|收了|到账|进账/.test(s) ? "in" : "out" };
}

export function parseQueryIntent(text, today) {
  const t = String(text || "");
  const intent = { project: null, projectId: null, period: null, metric: null, item: null, unit: null, priceSide: null, keyword: null, direction: null, qty: null, supplier: null, recipient: null };
  // 问句成分剥离（P0②/P1④）：去掉「查/帮我查/请问/多少钱/是多少/多少/呢/吗/啊/一下」等成分，
  // 避免「查男工」「多少钱」这类词被误吞进品名或日期。保留原句 t 供后续方向/口径判断，用清洗后的 c 抽对象。
  const c = t
    .replace(/请问|帮我|麻烦|请/, "")
    .replace(/是多少|多少钱|多少|一共|总共|合计/, "")
    .replace(/呢|吗|啊|吧|呀|嘛/, "")
    .replace(/^(?:查|查询|看看|看一下|帮我看看)/, "")
    .replace(/^(?:不存在|没有|无)\s*/, "")
    // m12643：剥掉「那一块/这个/那个」等指示词 + 逗号，避免「电表，那一块成本」被逗号阻断品名抽取、
    // 「那一块」又被当成单价触发词。指示词不是品名的一部分。
    .replace(/那一块|那一个|那一张|那一支|那一只|那一套|这块|这个|那个|这些|那些/g, "")
    // m13441：剥掉「已确认」这个结算状态限定词，避免它被 gm 正则的 `(?=\s*结算)` 前瞻
    // 吸收进品名（「已确认结算」→ item=「已确认」；「男工已确认结算」→ item=「男工已确认」）。
    // 剥后 c=「结算」/「男工 结算」，品名抽取得到正确对象。原句 t 仍保留「已确认」供口径闸门判定。
    .replace(/已确认\s*/g, "")
    .replace(/[，,]/g, " ")
    .replace(/20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号]?/g, "")
    .replace(/20\d{2}\s*年\s*\d{1,2}\s*月/g, "")
    .replace(/20\d{2}\s*年/g, "")
    // 无年份日期（「11月4日」「10月」）也要剥，否则「男工11月4日结算多少钱」会把日期并进品名。
    .replace(/\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g, "")
    .replace(/\d{1,2}\s*月/g, "")
    .replace(REL_PERIOD_RE, "");
  // m14807：从原句 t 抽项目 id / 供应商 / 签收人（lookahead 停在口径词，避免把「成本/多少钱」
  // 吞进人名），再从清洗串 c 与类别判定串里剥掉这些片段——防「供应商验收丁广告」里的「广告」
  // 被 CAT_RE 误当费用分类、防「项目4」残留干扰。
  // 同一角色词可能是名称本身的一部分（如「测试供应商甲」「测试签收人乙」），
  // 不能在第二个「供应商/签收人」处提前截断；只让另一角色词或口径词终止。
  const PARTY_STOP_CORE = "成本|单价|多少钱|多少|结算|交付|实付|付款|付|还|结|支|金额|总额|一共|合计|花了|花掉|支出|收入|到账|进货|进价|数量|买了|买的|采购的|进的|进了|采购|余额|账户|发票|开票";
  const PARTY_STOP_END = "且|和|以及|，|,|。|\\s|$";
  const SUPPLIER_STOP = `(?=${PARTY_STOP_CORE}|签收人|收货人|经手人|收款人|收款方|${PARTY_STOP_END})`;
  const RECIPIENT_STOP = `(?=${PARTY_STOP_CORE}|供应商|供货商|供货方|厂家|${PARTY_STOP_END})`;
  const pidM = t.match(/项目\s*(\d+)/);
  if (pidM) intent.projectId = Number(pidM[1]);
  let supM = t.match(new RegExp("供应商\\s*(?!的)([^，,。\\s且和以及]{1,24}?)" + SUPPLIER_STOP));
  if (supM && /^(?:付款|付|还|结|支|成本|单价|多少|金额|总额|收款人|签收人|收货人|经手人|供应商)/.test(supM[1])) supM = null;
  let invSup = null, invItem = null;
  if (!supM) {
    // m17015：倒装语序——「合成供应商A供应商的防水材料成本」「合成供应商B供应的桁架板成本」
    const a = t.match(/([^，,。\s且和以及]{1,12}?)供应商(?:的)?([^，,。\s且和以及]{2,12})/);
    const b = t.match(/([^，,。\s且和以及]{2,12}?)(?:供应的|供的|提供的)([^，,。\s且和以及]{2,12})/);
    const stripWhen = (x) => String(x || "").replace(/^(?:上周|本周|上星期|上个月|上月|本月|今天|昨天|前天|今年|去年)/, "");
    if (a) { invSup = stripWhen(a[1]); invItem = a[2]; }
    else if (b) { invSup = stripWhen(b[1]); invItem = b[2]; }
  }
  if (supM && /^(?:付款|付|还|结|支|成本|单价|多少|金额|总额|收款人|签收人|收货人|经手人|供应商)/.test(supM[1])) supM = null;
  if (supM) intent.supplier = supM[1];
  else if (invSup) intent.supplier = invSup;
  const rcpM = t.match(new RegExp("(?:签收人|收款人|收货人|经手人)\\s*([^，,。\\s且和以及]{1,24}?)" + RECIPIENT_STOP));
  if (rcpM) intent.recipient = rcpM[1];
  if (!intent.metric && (intent.supplier || intent.recipient) && /付款|支出|花了|实付|开支|付了/.test(t)) intent.metric = "outflow";
  // m14807：供应商/签收人抽取的 lookahead 只停在口径词（成本/多少钱…），若供应商名带常见后缀
  // （广告/材料/公司…）且后缀后还跟了一个品名词（「供应商验收丁广告导向牌成本」），非贪婪会把
  // 品名吞进人名（supplier="验收丁广告导向牌"）。截断到后缀处，品名留给下面的 cItem 抽取。
  const PARTY_SUFFIX = /(广告|材料|五金|建材|公司|厂|店|商行|经营部|实业|贸易|科技|工程|装饰|供应|配送|批发|零售|机械|租赁)/;
  const truncateParty = (raw) => {
    let s = String(raw || "");
    // 「签收人验收丁的导向牌」：「的」是人名/物主与品名的分隔，截在「的」之前。
    const de = s.indexOf("的");
    if (de >= 2) s = s.slice(0, de);
    // 「测试供应商甲」这类名称本身以「供应商」为角色词，不能只按「供应」截断。
    if (/^(?:测试)?(?:供应商|供货商|供货方|厂家)[甲乙丙丁戊己庚辛壬癸0-9A-Za-z_-]+$/.test(s)) return s;
    const m = s.match(PARTY_SUFFIX);
    if (!m) return s;
    const after = s.slice(m.index + m[0].length);
    return after.length >= 2 ? s.slice(0, m.index + m[0].length) : s;
  };
  if (intent.supplier) intent.supplier = truncateParty(intent.supplier);
  if (intent.recipient) intent.recipient = truncateParty(intent.recipient);
  const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // cItem：品名抽取专用串——剥掉「项目N」与已截断的精确供应商/签收人片段。
  // 否则「项目3导向牌成本」会抽出「项目3导向牌」被 itemGuard（含「项目」）拒绝，兜底落到 project_cost
  // （用户复现的「任意材料名成本问句被误路由成项目总额」）；「供应商验收丁广告导向牌成本」剥掉人名后
  // 剩下「导向牌成本」才能抽出正确品名。cc/tNoParty 仍用贪婪剥除（类别判定要去掉整段人名含吞掉的品名）。
  let cItem = c.replace(/项目\s*\d+/g, " ");
  if (intent.supplier) cItem = cItem.replace(new RegExp("供应商\\s*" + escapeRe(intent.supplier)), " ");
  if (intent.recipient) cItem = cItem.replace(new RegExp("(?:签收人|收款人|收货人|经手人)\\s*" + escapeRe(intent.recipient)), " ");
  cItem = cItem.replace(/\s+/g, " ").trim();
  // 从清洗串 c 剥掉已抽中的项目/供应商/签收人片段，供后续品名/单位抽取。
  let cc = c;
  if (pidM) cc = cc.replace(/项目\s*\d+/g, " ");
  if (intent.supplier) cc = cc.replace(new RegExp("供应商\\s*" + escapeRe(intent.supplier)), " ");
  if (intent.recipient) cc = cc.replace(new RegExp("(?:签收人|收款人|收货人|经手人)\\s*" + escapeRe(intent.recipient)), " ");
  cc = cc.replace(/\s+/g, " ").trim();
  // 类别判定用 tNoParty：剥掉供应商/签收人片段，防「验收丁广告」里的「广告」被误当费用分类。
  const tNoParty = t
    .replace(/供应商\s*[^，,。\s且和以及]{2,16}/g, " ")
    .replace(/签收人\s*[^，,。\s且和以及]{2,12}/g, " ");
  // 项目：句中明确指定优先
  // m27015 A2：除既有三项目名外，支持通用「X项目」抽取——「测试项目成本是多少」这类直接点名
  // 项目名的问句必须路由到该项目（重名则澄清），不得静默落到页面项目。
  // 既有句式「项目+项目名」（如「项目测试项目已确认结算多少钱」）先剥前导「项目」，否则会把
  // 「项目测试项目」整体当项目名（库中无此名 → 误答没有找到项目）。
  // 泛指说法（整个/全部/所有/哪个/N个…项目）不是项目名，不得误抽，否则常见问句会被答成「没有找到项目」。
  const GENERIC_PROJECT_PREFIX_RE =
    /^(?:整个|全部|所有|所有的|哪个|每个|各个|各个的|另外|其他|其它|任意|什么|某个|这个|那个|上述|以下|[一二三四五六七八九十两几\d]{1,3}个)$/;
  let pm = cc.match(/(示例甲地|示例乙地|示例单位)/);
  if (!pm) {
    const pcc = cc.replace(/^项目(?=[\u4e00-\u9fa5A-Za-z0-9])/, "");
    const g = pcc.match(/([\u4e00-\u9fa5A-Za-z0-9]{2,10}项目)/);
    if (g && !GENERIC_PROJECT_PREFIX_RE.test(g[1].slice(0, -2))) pm = g;
  }
  if (pm) intent.project = pm[1];
  // 期间（支持「日」粒度，P0②）：用原句 t 抽「2025年11月4日」→ {year,month,day}
  const ym = t.match(/(20\d{2})\s*年(?:\s*(\d{1,2})\s*月)?(?:\s*(\d{1,2})\s*[日号])?/);
  if (ym) {
    intent.period = { year: Number(ym[1]), month: ym[2] ? Number(ym[2]) : null };
    if (ym[3]) intent.period.day = Number(ym[3]);
  } else {
    // 无年份的「11月4日」「10月」→ 按当年解析（账本记账期间就是当年，跨年问法用完整年月日）。
    const md = t.match(/(?:^|[^\d])(\d{1,2})\s*月\s*(?:(\d{1,2})\s*[日号])?/);
    if (md) {
      const now = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "")) ? today : new Date().toISOString().slice(0, 10);
      intent.period = { year: Number(now.slice(0, 4)), month: Number(md[1]) };
      if (md[2]) intent.period.day = Number(md[2]);
    }
  }
  // 相对时间词（今天/昨天/本周/上周/本月/上个月/今年/去年/上个季度）→ 具体起止日期。
  // 「今天小料花了多少」若不做这层会按全部期间汇总，答错口径（m10900 第2步）。
  if (!intent.period) {
    const rel = t.match(REL_PERIOD_RE);
    if (rel) {
      const rp = relPeriod(rel[1], today);
      if (rp) intent.period = rp;
    }
  }
  // 「截至 11 月 30 日」是从最早到期末的累计口径，不是 11 月 30 日当天。
  // 具体 y/m/d 交给 periodRange 构造 end；相对期间则只保留其 end 并清空 start。
  if (intent.period && /截至|截止|到[^，,。？?]*为止/.test(t)) {
    if (intent.period.end) {
      intent.period = { ...intent.period, start: null, label: `截至 ${intent.period.end}` };
    } else {
      intent.period.asOf = true;
    }
  }
  if (/全部|所有|一共|总共|合计/.test(t) && !ym && !intent.period) intent.period = null;
  // 对象与单位（先抽：单价查询 + 按材料成本查询共用）。品名抽取用 cItem（已剥项目N/人名片段）。
  const im = cItem.match(ITEM_RE);
  if (im) { const ci = String(im[1]).replace(/的$/, ""); if (ci && ci.length >= 2) intent.item = ci; }
  // m17015：倒装句「X供应商的Y成本」里 Y 是品名（只在不与已抽品名冲突时采用）。
  if (invItem) {
    const cand = String(invItem).replace(/^的/, "").replace(/(?:成本|单价|价格|多少钱|多少|费用|支出|一共|合计|呢|吗|？|\?)+$/, "").trim();
    if (cand && cand.length >= 2) intent.item = cand;
  }
  // 泛指材料名（未枚举进 ITEM_RE 的新材料）：句中「XX + 单价/成本/数量/买了/进货」里的名词短语。
  // 让「铸铁地沟盖板成本/单价/买了几个」这类任意品名也能命中，而不是整句落到项目级口径。
  // 抽到后剥掉指示代词/来源词/相对时间前缀（「那一块进货的」「上个月」），否则品名带噪声查不到明细。
  const cleanItem = (s) => {
    let v = String(s || "");
    for (let i = 0; i < 4; i += 1) {
      const next = v.replace(ITEM_NOISE_RE, "").replace(/^的/, "").replace(/的$/, "");
      if (next === v) break;
      v = next;
    }
    // 剥掉尾随的数量+单位（含中文数字）：「材料接头一箱」「职责牌5个」→ 品名本身。
    const stripped = v.replace(/[一二两三四五六七八九十\d.]+\s*(?:平方米|平方|平|只|支|张|米|个|套|桶|卷|箱|盒|袋|包|吨|公斤|斤|块|对|台|班|人)$/, "").trim();
    return stripped.length >= 2 ? stripped : v.trim();
  };
  // 品名候选过滤：排除口径词/泛称/数量开头（「三套」不是品名），
  // 也排除类别词（「广告成本多少」问的是分类成本，不是叫「广告」的材料）。
  const itemGuard = (s) => Boolean(s) && s.length >= 2
    && !/项目|供应商|签收人|每项|各项|各类|分类|总|全部|一共|合计|多少|什么|这个|那个|费用|成本|款|材料|这|那|查|查询|看看/.test(s)
    // m17015：「还有没」「还差多少」这类疑问残片不是品名（B-qry-15 曾抽出 item=还有没）。
    && !/^(?:还有|还差|还欠|剩余|没|未)/.test(s)
    && !CAT_RE.test(s)
    && !/^[一二两三四五六七八九十\d]+\s*[套个支张只米平卷桶吨对块台班人]/.test(s);
  if (!intent.item) {
    // ② 品名在后（先跑，更精确）：句中有明确来源词/指示词边界时，边界后的名词才是品名。
    // 「那一块进货的材料接头多少钱」「买的头灯多少钱」「地库排水买的三相四线电表，那一块成本多少钱」
    // 必须在 ① 之前：否则 ① 会从句首贪婪吞掉「地库排水买的三相四线电表」整段（带位置+买的前缀）。
    // lookahead 加 \s*：逗号被剥成空格后「电表 成本」中间有空格，不带 \s* 会漏匹配。
    // m13441：lookahead 增补「进货|进价」。「地库排水买的头灯，进货单价多少钱一个」剥逗号后
    // c=「地库排水买的头灯 进货单价 一个」，「买的」后品名「头灯」紧跟空格+「进货」；原 lookahead
    // 只认 单价/成本/...，被「进货」隔开匹配不到 → am 落空 → ① gm 从串首贪婪吞掉「地库排水买的头灯」
    // 整段当品名。增补后 am 先命中「头灯」，品名正确。
    const am = cItem.match(/(?:进货的|进的|买的|采购的|那块|这块|那个|这个)([\u4e00-\u9fa5A-Za-z0-9]{2,16}?)(?=\s*(?:多少钱|单价|成本|结算|交付|数量|进货|进价|一(?:平方米|平方|平|个|套|只|支|张|米)|$))/);
    if (am && itemGuard(am[1])) {
      const cleaned = cleanItem(am[1]);
      if (itemGuard(cleaned)) intent.item = cleaned;
    }
  }
  if (!intent.item) {
    // ① 品名在前：「铸铁地沟盖板成本」「职责牌多少钱一平方」
    const gm = cItem.match(/([\u4e00-\u9fa5A-Za-z0-9]{2,16}?)(?=\s*(?:单价|成本|结算|交付|进货|买了|进了|采购|数量|多少个|几个|花了|花掉|用掉|用了|支出|一共买了|一(?:平方米|平方|平|只|支|张|米|个|套|桶|卷|箱|盒|袋|包|对|块|台|班|人)|每(?=米|平|个|套|只|支|张|对)))/);
    if (gm && itemGuard(gm[1])) {
      const cleaned = cleanItem(gm[1]);
      if (itemGuard(cleaned)) intent.item = cleaned;
    }
  }
  // 单位归一（与 pricing.normUnit 同口径）：明细里存「平方/平方米」，口语说「一平/一平方」都要能对上，
  // 否则「职责牌多少钱一平方」会按单位「平」过滤明细，永远查不到（用户 m10900 报的失败样本）。
  const normU = (u) => {
    const s = String(u ?? "").trim();
    if (!s) return null;
    if (s === "只") return "支";
    if (s === "平" || s === "平方") return "平方米";
    return s;
  };
  // 「那一块/这块/哪一块」是指示词不是「一块」的数量单位——负向后顾排除，否则会抽成 unit=块。
  // m12643：同时支持「每对」「每平方」（无「一」字），否则 unit=null 会从上一题继承单位 → 串口径。
  const um = c.match(/(?<![那这哪])(?:一|每)(平方米|平方|平|只|支|张|米|个|套|桶|卷|箱|盒|袋|包|对|块|台|班|人)/);
  if (um) intent.unit = normU(um[1]);
  // m21307 §15：「多少钱一个人」「每人多少钱」问的是人工，单位必须落「人」；
  // 上一条正则先命中「一个」会把 unit 误设成「个」，导致按「个」过滤人工明细。
  const um2 = c.match(/(?<![那这哪])(?:一|每)\s*(?:个\s*)?(人|位)/);
  if (um2) intent.unit = "人";
  // 数量×单位（「三套」「2个」「五支」）：用于「三套结算多少钱」这类按数量算参考额。
  const qm = c.match(/(?<![那这哪])([一二两三四五六七八九十\d]+)\s*(平方米|平方|平|套|个|支|张|只|米|卷|桶|吨|箱|盒|袋|包|对|块|台|班|人)/);
  if (qm && !intent.qty) {
    const cn = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
    intent.qty = String(/^\d+$/.test(qm[1]) ? Number(qm[1]) : (cn[qm[1]] ?? NaN));
    if (intent.qty === "NaN") intent.qty = null;
    if (!intent.unit) intent.unit = normU(qm[2]);
  }
  // 口径切换（追问用）：「材料成本/按材料成本」无具体品名、无类别 → 切到 item_cost，item 留空由 queryAsk 继承。
  // 只匹配明确说「材料」的切换句，避免误吞「项目成本一共多少/示例乙地项目成本」这类 project_cost 问法。
  // m18048 §3：独立问句「本月材料成本多少」没有上一题品名可继承，必须按材料类别汇总（category_cost），
  // 不能落 item_cost 却 item 为空而答「请指定材料品名」；追问（「那材料成本呢」）才继承品名走 item_cost。
  if (/成本/.test(c) && !intent.item && !CAT_RE.test(c) && /(材料成本|按材料成本|算材料成本|材料成本多少|材料成本一共)/.test(c) && !/项目|分类|各项|每项/.test(c)) {
    if (/^(那|这)/.test(String(t)) || /呢/.test(String(t))) {
      intent.metric = "item_cost";
    } else {
      intent.metric = "category_cost";
      intent.categorySet = MATERIAL_CATEGORY_NAMES;
    }
    return intent;
  }
  // 指标（用原句 t 判定口径；清洗后的 c 只用于抽对象/单位/数量，见上）。
  // m17015：「已明确问已确认但没付」→ 差额口径；「还有多少没结算」→ 先澄清两种口径。
  // 这两类必须排在 unit_price 链之前：原句里有「结算」且品名被误抽成「还有没」，
  // 否则会落成「还有没 的结算单价」答非所问（B-qry-15 实测）。
  // m18048 §4：待确认结算单（尚未确认，reference 来源）与未确认参考额（已确认版本上的 reference）
  // 是两个独立口径，必须分开答，不能拿已确认结算额或全项目付款冲减。
  // 「阀门未确认结算参考额」虽含「未确认结算」，但问的是某一品名的参考额，
  // 不是待确认结算单列表。先保留品名并走 item_reference，避免提前分支丢掉对象。
  const referenceItem = (() => {
    const m = t.match(/^(?:单笔)?([\u4e00-\u9fa5A-Za-z0-9]{2,16}?)(?=(?:未确认|待确认).{0,6}(?:参考额|结算参考))/)
      || t.match(/^([\u4e00-\u9fa5A-Za-z0-9]{2,16}?)(?=单笔(?:未确认|待确认).{0,6}参考额)/);
    if (!m) return null;
    const cleaned = cleanItem(m[1]).replace(/^单笔|单笔$/g, "");
    return itemGuard(cleaned) ? cleaned : null;
  })();
  if (referenceItem && /参考额|参考结算|结算参考/.test(t)) {
    intent.metric = "item_reference";
    intent.stateFilter = "unconfirmed";
    intent.item = referenceItem;
    const cc0 = t.match(CAT_RE);
    if (cc0) intent.category = cc0[1];
    return intent;
  }
  if (/(?:待确认|未确认)\s*(?:结算|单)/.test(t) && !/已确认/.test(t)) {
    intent.metric = "settlement_pending";
    intent.item = null;
    const cc0 = t.match(CAT_RE);
    if (cc0) intent.category = cc0[1];
    return intent;
  }
  // m25923：预付款可用额（「还有多少预付款可以抵扣」）——这是预付款未被核销掉的余额，
  // 与「支出/成本/应付」都不是同一口径，必须单列，不能退回 outflow 或 project_cost。
  if (/预付/.test(t) && /(还有|剩|可(?:以)?\s*(?:抵扣|用|抵)|余额|多少)/.test(t)) {
    intent.metric = "prepay_available";
    intent.item = null;
    return intent;
  }
  // m24193 ①：把「金额口径」与「确认状态」分开识别。
  // 「单笔男工未确认参考额是多少」= 口径=参考额、状态=未确认 → 走 item_reference（未确认参考额，保留品名）；
  // 不能因为句中出现「男工」就退回 item_cost（旧行为线上答 380 的采购成本）。
  if (/参考额|参考结算|结算参考/.test(t) && /未确认|待确认|单笔/.test(t) && !/每\s*(?:人|位|米|平|个|套|只|支|张|卷|袋|桶|箱|盒|块|台|班|吨|公斤|千克|件)|单价/.test(t)) {
    // 品名/工种可能还没被通用品名规则抽出来（「单笔男工未确认参考额」）——这里补抽一次工种名。
    const refItem = intent.item || (t.match(/([\u4e00-\u9fa5]{1,4}(?:工|员))(?=未确认|参考额|的|多少|是)/)?.[1]) || null;
    if (refItem) {
      intent.metric = "item_reference";
      intent.stateFilter = "unconfirmed";
      intent.item = refItem;
      const cc0 = t.match(CAT_RE);
      if (cc0) intent.category = cc0[1];
      return intent;
    }
  }
  // 「未确认参考额」是结算版本上的登记参考额总额口径；必须排除「男工结算参考额」这类
  // 带工种/单价语义的问法（那是 unit_price，stage13 回归）。
  if (/未确认参考额|参考额(?:一共|总共|合计|多少|是多少)?\s*[？?]?$/.test(t) && !/每|单价|人|工|平方|米|只|支|个/.test(t)) {
    intent.metric = "settlement_reference";
    intent.item = null;
    const cc0 = t.match(CAT_RE);
    if (cc0) intent.category = cc0[1];
    return intent;
  }
  if (/已确认/.test(t) && /(?:还没|没|未)\s*付/.test(t)) {
    intent.metric = "settlement_unpaid";
    intent.item = null;
    const cc0 = t.match(CAT_RE);
    if (cc0) intent.category = cc0[1];
    return intent;
  }
  if (/(?:还|尚)?(?:有)?(?:多少|几).{0,6}(?:没|未)\s*(?:结算|付)|(?:没|未)\s*结算|(?:还差|还欠|欠).{0,6}(?:多少|钱)/.test(t)
    // m17015：「还有多少没付」这类省略了「付款」二字的说法也要能澄清（不能静默当作项目总额）。
    && /结算|付款|付钱|付/.test(t) && !/单价|多少钱一|每(?=方|米|平|个|套|只|支|张|卷|袋|桶|箱|盒|块|台|班|人|吨|公斤|千克|件)/.test(t)) {
    intent.metric = "clarify_settle";
    intent.item = null;
    const cc0 = t.match(CAT_RE);
    if (cc0) intent.category = cc0[1];
    return intent;
  }
  // m17015：「材料费/费用花了多少」没有约定「花了」是成本还是实际付款 → 必须先问口径，
  // 保留项目/期间/材料条件；不能直接按类别成本或项目总额回答（B-qry-05）。
  if (/(?:材料费|材料|费用|花销)/.test(t) && /花了|花掉|花费|支出|用了|用掉/.test(t)
    && !/成本|实付|实际支付|实际付款|单价|结算|进价|冲|抵/.test(t) && !flowKwOf(t)) {
    intent.metric = "clarify_cost_vs_paid";
    intent.categorySet = MATERIAL_CATEGORY_NAMES; // 材料=集合口径（小料+防水材料），不是单类别
    return intent;
  }
  // m17015：仅有期间 + 「支出/花了/付了」且无品名、无分类、无名目 → 实际付款汇总。
  // 必须排除已抽到品名的情况（「今天材料接头花了多少」是材料成本，不是项目实际付款）。
  if (intent.period && !intent.item && /支出|花了|花掉|付了|付款|支出了/.test(t) && !CAT_RE.test(tNoParty) && !flowKwOf(t)
    && !/成本|单价|结算|余额|还剩/.test(t)) {
    intent.metric = "outflow";
    intent.direction = "out";
    return intent;
  }
  // m18048 §2 数量问法：「买了多少米/卷/公斤」「还剩多少米」等。
  // 显式单位走 item_qty（含公斤/千克别名，归一由 metrics UNIT_ALIASES 负责）；无单位的「买了多少」
  // 不能静默答数量或金额，改走 clarify_qty_vs_cost；「还剩/剩余」是库存结存口径，本系统没有库存链，
  // 走 item_balance 明确无法核实，绝不复用采购数量。
  // m21307 §15：单位表必须与 lib/parse.mjs UNIT_WORDS、lib/metrics.mjs EXPLICIT_QTY_UNITS 对齐；
  // 此前缺「方/立方米」，导致「沙子买了多少方」被吞进澄清、「每方多少钱」不走单价。
  const QTY_UNIT_RE = "米|个|支|张|卷|吨|袋|包|桶|箱|盒|套|块|台|班|人|公斤|千克|平方米|平方|方|立方米|平";
    if (new RegExp(`(?:还剩|剩余|还有)\\s*(?:多少|几)\\s*(?:${QTY_UNIT_RE})`).test(t)) {
    intent.metric = "item_balance";
    return intent;
  }
  if (new RegExp(`(?:买了|进了|采购了|用了)\\s*(?:多少|几)\\s*(?:${QTY_UNIT_RE})`).test(t)
    || new RegExp(`多少\\s*(?:${QTY_UNIT_RE})\\s*(?:呢|吗|？|\\?|$)`).test(t)) {
    intent.metric = "item_qty";
    // 只有显式「多少X」「几X（真实量词）」才设单位分桶；「几个」是泛指计数（历史「铸铁盖板 20 块」
    // 问「买了几个」应仍答 20），不能因「几个」误设 unit="个" 而把块记录排除（stage3 B6 回归）。
    // m21307 §15：「几卷」虽无数字，仍显式指定了卷 → 必须设 unit，否则 100 米会被拿来回答几卷。
    const uq = t.match(new RegExp(`(多少|几)\\s*(${QTY_UNIT_RE})`));
    if (uq) {
      const u = normU(uq[2]);
      if (!(uq[1] === "几" && u === "个")) intent.unit = u;
    }
    return intent;
  }
  // 「买了多少」「采购了多少」没给单位 → 数量还是金额由用户选（禁止静默取数）。
  if (/(?:买了|采购了|进了)\s*多少/.test(t) && !/多少钱|多少钱一|花了|花掉|成本|费用|单价|价/.test(t) && !intent.unit) {
    intent.metric = "clarify_qty_vs_cost";
    return intent;
  }
  // m17015：供应商维度的账（「供应商验收丁广告的账一共多少」）→ supplier_paid。
  if (/供应商/.test(t) && /(?:的账|的款|一共|总共|合计|支出|花了多少)/.test(t) && !/单价|结算|发票|开票/.test(t)) {
    intent.metric = "supplier_paid";
    return intent;
  }
  // m17015：工种/机械的分类问法——「焊工人工费」「木工工资」「吊车台班费」是分类成本，
  // 工种/机械类别作为条件保留（item 存工种名），不扩大到全体人工/机械。
  // m21307 §24-D：工种表必须与 parse.mjs:246 的 laborM 同一张表（旧表缺男工/女工/大工/技工/力工…，
  // 导致「男工每人多少钱」「男工结算参考额多少钱」整条落空答「有多种含义」）。
  const workM = t.match(/(男工|女工|大工|小工|技工|普工|杂工|壮工|点工|工人|力工|装卸工|临时工|架子工|钢筋工|木工|瓦工|电工|焊工|管道工|油漆工|混凝土工|搬运工|司机|吊车工|塔吊工)/);
  // 「已确认结算」是结算口径，不能被工种的分类成本分支抢走（历史顺序缺陷一并修掉）。
  if (workM && !/已确认\s*结算/.test(t)) {
    // 问单价/每人口径，或问结算参考额 → 走 unit_price（明细口径），不能答类别成本合计。
    const asksUnit = /单价|每\s*(?:人|个|位|天|班)|多少钱一\s*(?:人|个|位|天|班)/.test(t);
    const asksSettle = /结算|交付/.test(t) && !/项目结算|结算支付|支付结算|结算.*支付/.test(t);
    if (asksUnit || asksSettle) {
      intent.item = intent.item || workM[1];
      intent.metric = "unit_price";
      intent.priceSide = asksSettle ? "settle" : (/进货|进价|买的|采购价/.test(t) ? "buy" : null);
      if (!intent.unit && asksUnit && /每\s*(?:人|个|位)/.test(t)) intent.unit = "人";
      return intent;
    }
    // m21307：只有句中明确说「人工费/工资/工钱/点工/人工」这类**类别词**才按分类成本汇总；
    // 「男工成本多少」问的是这笔人工明细的成本（stage3 m10003 回归：380 元），必须继续往下走
    // item_cost 链（item=工种名），不能被抢成 category_cost。
    if (/人工费|工资|工钱|点工|人工|费/.test(t)) {
      intent.metric = "category_cost";
      intent.category = "人工";
      intent.item = workM[1];
      return intent;
    }
    // m21307 §24-D：工种就是这笔明细的品名，「男工一共多少钱」「搬运工支出多少」问的是该工种
    // 的成本合计（item_cost），不能落 ambiguous 答「有多种含义」。类别汇总只在上面带类别词时走。
    intent.item = intent.item || workM[1];
    intent.metric = "item_cost";
    return intent;
  }
  if (/(?:台班费|机械费)/.test(t) || (/(?:吊车|挖机|挖掘机|铲车|推土机|装载机|塔吊)/.test(t) && /多少钱|多少|合计|一共/.test(t))) {
    intent.metric = "category_cost";
    intent.category = "机械";
    return intent;
  }
  // m13441：明确问「已确认结算」必须优先判为 settlement，且排在整个 unit_price 链之前。
  // 否则「男工已确认结算」会被下一行的 `intent.item && /结算/` 分支当成材料结算单价（item=男工已
  // 经在上面抽好），答单价而不是已确认结算总额。清洗 c 已剥掉「已确认」，故品名正确；这里用原句 t
  // 检测「已确认结算」这个状态限定，保留已解析的 item/category/period/project（支持附日期/品名/项目）。
  if (/已确认\s*结算/.test(t)) {
    intent.metric = "settlement";
    intent.confirmedOnly = true;
    const cc = t.match(CAT_RE);
    if (cc) intent.category = cc[1];
    return intent;
  }
  // m12643：`一块` 作为数量/单价触发词时排除「那一块/这块/哪一块」指示词，否则「电表，那一块成本」
  // 会被误判成单价查询而不是成本查询（用户实测：识别到电表却走单价，没查回 ¥65 成本）。
  if (/单价|多少钱一|一只|一支|一张|一平|一平方米|一对|一箱|一盒|一袋|一包|一桶|一卷|一件|(?<![那这哪])一块|一台|一班|一人|一吨|一公斤|每(?=方|立方米|米|平|个|套|只|支|张|桶|卷|件|吨|公斤|对|人|位|天|班|袋|包|箱|盒|块|台)|结算价|结算单价|交付价|交付单价|进货价|进货单价|进价|多少钱进的|进货.*多少钱/.test(t)) {
    intent.metric = "unit_price";
    // 「职责牌结算多少钱一平方」问的是结算侧单价，不能默认成本侧。
    if (/结算|交付/.test(t) && !/结算.*支付|支付.*结算|项目结算/.test(t)) intent.priceSide = "settle";
    // m12643：问进货单价/进价 → priceSide=buy，主答案显示进货口径。
    // 否则 priceSide=null 时（旧逻辑只有 settle 分支）连续查询会从上一题继承 settle，
    // 把「设备贴纸进货单价」答成结算价 ¥3.00，而进货价 ¥0.80 只在明细里。
    else if (/进货价|进货单价|进价|多少钱进的|进货.*单价/.test(t)) intent.priceSide = "buy";
  }
  // 有具体材料 + 「结算/交付」→ 材料结算单价口径（「头灯结算多少钱」「职责牌结算多少钱一平方」），
  // 必须排在下面的成本兜底之前，否则会被当成成本金额。
  else if (intent.item && /结算|交付价|交付单价|结算价/.test(t) && !/结算.*支付|支付.*结算|结算支付|项目结算|^\s*结算/.test(t) && !/^(?:小料|广告|人工|机械|防水费用|防水辅助材料|项目部其他|其他杂费|待分类)\s*结算/.test(t)) {
    intent.metric = "unit_price";
    intent.priceSide = "settle";
  }
  // 名目现金收支（「竞标报名费支出多少钱」）：名目带费/款/钱/销/支且问收支 → flow_keyword。
  // 必须排在材料成本分支之前：加了「支出/花了」品名前瞻后，「竞标报名费支出多少钱」会被抽成
  // item=竞标报名费 落到 item_cost，答成材料成本（stage3 回归发现的串口径）。
  // 关键：条件里必须带「名目含费/款/钱/销/支」的判定，否则「今天材料接头花了多少」会被本分支
  // 吞掉却不设 metric，落到 ambiguous（stage10 回归发现）。
  else if (flowKwOf(t)) {
    const fk = flowKwOf(t);
    intent.metric = "flow_keyword";
    intent.keyword = fk.keyword;
    intent.direction = fk.direction;
  }
  // 买入成本问法（「头灯买了多少钱」「买的电表花了多少」）：问的是成本金额，不是数量。
  else if (intent.item && /买了多少|买成|花了多少|花了多少钱|采购花了|买的.*花/.test(t)) intent.metric = "item_cost";
  // 有具体材料 + 「多少钱/花了/成本/费用」→ 该材料的成本金额（「买的头灯多少钱」）。
  // 类别词（小料/广告/人工…）不算材料，交给下面的 category_cost 分支。
  else if (intent.item && !CAT_RE.test(t) && /多少钱|花了|成本|费用/.test(t)) intent.metric = "item_cost";
  else if (/(?:买了|进了|采购|进货|数量|多少个|几个)/.test(t) && !/多少钱|花了|成本|价|费用/.test(t)) intent.metric = "item_qty";
  else if (intent.qty && /结算|交付价|交付单价|结算价/.test(t)) {
    intent.metric = "unit_price";
    intent.priceSide = "settle";
  }
  // P1③：有具体材料 + 「结算多少钱」→ 材料结算单价口径（unit_price settle）。
  // 排除「结算支付」这类项目结算支付口径；「头灯结算多少钱」是材料结算，必须命中本分支。
  // 但「小料结算了多少」等类别词开头是分类结算（settlement），不是材料单价。
  else if (intent.item && !/^(?:小料|广告|人工|机械|防水费用|防水辅助材料|项目部其他|其他杂费|待分类)\s*结算/.test(t) && /结算|交付价|交付单价|结算价/.test(t) && !/结算.*支付|支付.*结算|结算支付|项目结算|^\s*结算/.test(t)) {
    intent.metric = "unit_price";
    intent.priceSide = "settle";
  }
  else if (/结算.*支付|支付.*结算|结算支付|结算总额|结算了多少钱/.test(t)) intent.metric = "settlement_pay";
  else if (/项目结算|结算总额|结算了?多少|结算额|^\s*结算/.test(t) || new RegExp(CAT_RE.source + "\\s*结算").test(t)) {
    intent.metric = "settlement";
    const cc = t.match(CAT_RE);
    if (cc) intent.category = cc[1];
  }
  else if (/开票|票上|发票/.test(t)) intent.metric = "invoice_paid";
  // 类别词 + 「花了/支出/用了」→ 该类别成本（「今天小料花了多少」「10月18日小料花了多少」）。
  // 必须排在 flow_keyword 之前：类别是口径，不是名目关键词。
  // m14807：用 tNoParty（已剥供应商/签收人）判定类别，防供应商名里的分类词误触发。
  else if (CAT_RE.test(tNoParty) && /花了|花掉|花费|支出|用了|用掉|采购/.test(t) && !/结算|交付|单价|进价/.test(t)) {
    intent.metric = "category_cost";
    const cc = tNoParty.match(CAT_RE);
    if (cc) intent.category = cc[1];
  }
  else if (/供应商.*实付|实付.*供应商/.test(t)) intent.metric = "supplier_paid";
  else if (/余额|账户.*钱|还剩/.test(t)) intent.metric = "managed_balance";
  else if (/入账了吗|入账没有|入账状态|入没入账|记了吗|记账状态|草稿状态|确认了吗/.test(t)) {
    intent.metric = "draft_status";
    const km = t.match(/([\u4e00-\u9fa5A-Za-z0-9]{2,12}?)(?:这条|那笔|入账了吗|入账没有|入没入账|记了吗)/);
    if (km && !/刚才|刚刚|这条|那笔|什么|哪个|这个|那个/.test(km[1])) intent.keyword = km[1];
  }
  else if (flowKwOf(t)) {
    const fk = flowKwOf(t);
    intent.metric = "flow_keyword";
    intent.keyword = fk.keyword;
    intent.direction = fk.direction;
  }
  else if (/成本/.test(t)) {
    // m14807：类别判定用 tNoParty（剥掉供应商/签收人），防供应商名里的「广告」被当费用分类。
    const single = tNoParty.match(CAT_RE);
    const breakdown = /每项|各项|每一项|各类|分类明细|成本明细|各多少/.test(t);
    const hasParty = !!(intent.supplier || intent.recipient);
    if (!intent.item && !single && !breakdown) {
      // 用清洗后的 c（已剥指示词「那一块」/逗号/日期）抽「X成本」，
      // 否则「电表，那一块成本」会从原句 t 抽到紧邻「成本」的「那一块」当品名（m12643 实测 bug）。
      const mm = c.match(/([\u4e00-\u9fa5A-Za-z0-9]{2,16})\s*成本/);
      const cand = mm ? cleanItem(mm[1]) : "";
      if (itemGuard(cand)) {
        intent.item = cand;
      }
    }
    if ((intent.item || hasParty) && !single && !breakdown) {
      // 有具体品名，或有供应商/签收人筛选（即使没品名）→ 按材料明细成本口径，过滤条件在 metrics 层生效。
      intent.metric = "item_cost";
    } else if (breakdown && !single) {
      intent.metric = "cost_breakdown";
    } else if (!single && !intent.period && !intent.item && /^[那这]?成本\s*[？?]?$/.test(c.trim())) {
      // m18048 §3：无有效上下文只输「成本」不能默认报项目总额，必须请用户说明查什么。
      // 注意「本月成本」「项目成本」「人工成本」等有期间/项目/类别限定的问法仍走原口径。
      intent.metric = "unresolved";
    } else {
      intent.metric = single ? "category_cost" : "project_cost";
      if (single) intent.category = single[1];
    }
  }
  return intent;
}

// OpenAI 兼容聊天端点识别：预设与多数云厂商都以 /chat/completions 结尾。
// 自建适配器（本项目的捕获网关/历史 mock）走原来的 {mode,input,model,prompt} 协议。
function isOpenAiEndpoint(endpoint) {
  return /\/chat\/completions?(?:\?|$)/i.test(String(endpoint || ""));
}

const SYS_RECORD = "你是工程记账解析器。只输出一个 JSON 对象，不要任何多余文字或解释。字段：{\"intent\":{\"kind\":\"record\"},\"fields\":{\"direction\":\"out|in\",\"amount\":\"12.34\",\"businessDate\":\"YYYY-MM-DD\",\"category\":\"小料|广告|人工|机械|项目部其他|其他杂费|防水费用|防水辅助材料\",\"kind\":\"expense|cost_only|lot|transfer\",\"description\":\"摘要\",\"location\":\"位置\",\"items\":[{\"item_name\":\"结构胶\",\"spec\":\"3*4平方\",\"unit\":\"支\",\"qty\":\"2\",\"buy_unit\":\"12.50\",\"buy_amount\":\"25.00\",\"settle_unit\":\"15.00\",\"settle_amount\":\"30.00\",\"recipient\":\"签收人\",\"location\":\"位置\"}]}}。金额与数量必须是字符串，未知字段填空字符串，没有明细时省略 items。规则：amount 只填句中明确说出的实付金额；句中没有任何付款事实（只有进货/结算金额）时 amount 留空并把 kind 设为 cost_only；绝不把进货单价/交付单价当 amount。";
const SYS_QUERY = "你是工程记账查账意图解析器。只输出一个 JSON 对象，不要任何多余文字或解释。字段：{\"intent\":{\"metric\":\"project_cost|category_cost|item_cost|item_qty|cost_breakdown|unit_price|settlement|invoice_paid|supplier_paid|managed_balance|settlement_pay|flow_keyword|draft_status|unresolved\",\"category\":\"广告\",\"item\":\"结构胶\",\"unit\":\"支\",\"keyword\":\"竞标报名费\",\"direction\":\"out|in\",\"period\":{\"year\":2025,\"month\":11}}。不得输出 SQL。";

// 从模型文本里稳健抽取 JSON：直接解析→去掉 ```json 围栏→截取首个 { 到最后一个 }。
function extractJson(text) {
  const raw = String(text || "").trim();
  const tries = [raw];
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) tries.push(fence[1].trim());
  const first = raw.indexOf("{"), last = raw.lastIndexOf("}");
  if (first >= 0 && last > first) tries.push(raw.slice(first, last + 1));
  for (const t of tries) {
    try { const v = JSON.parse(t); if (v && typeof v === "object") return v; } catch {}
  }
  return null;
}

// 密钥解析：api_key_ref 既可写环境变量名（推荐，如 DEEPSEEK_API_KEY），
// 也可写粘贴进来的字面值。大写标识符优先查环境变量；查不到再按字面值用。
export function resolveApiKey(cfg) {
  const ref = cfg.api_key_ref;
  if (!ref) return null;
  const v = String(ref);
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(v)) {
    const fromEnv = process.env[v];
    return fromEnv || (v.startsWith("sk-") ? v : null);
  }
  return v;
}

// 对外展示/记录用掩码，绝不把字面值回传前端或写入证据。
export function maskKey(ref) {
  const v = String(ref || "");
  if (!v) return "";
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(v)) return v;
  return v.length <= 10 ? "***" : v.slice(0, 6) + "…" + v.slice(-4) + "（字面值，建议改存环境变量名）";
}

// 外部网关调用（配置启用时）。载荷已脱敏；失败绝不回退明文。
// OpenAI 兼容端点：用本地规则引擎作兜底（输入仍是脱敏文本），保证草稿可编辑、查账不中断。
// 返回 {result, source(model|fallback), reason(ok|MODEL_GATEWAY|MODEL_PARSE|MODEL_SHAPE)}。
// m14807 导出给三组对照实验的「纯模型」臂（不与规则合并，直接看模型原始输出）。
export async function callGateway(cfg, mode, redacted) {
  const key = resolveApiKey(cfg);
  if (isOpenAiEndpoint(cfg.endpoint)) {
    try {
      const body = {
        model: cfg.model_version,
        temperature: 0,
        max_tokens: 800,
        messages: [
          { role: "system", content: mode === "record" ? SYS_RECORD : SYS_QUERY },
          { role: "user", content: JSON.stringify(redacted) },
        ],
      };
      if (/deepseek/i.test(cfg.model_version || "") && cfg.thinking_off !== false) body.thinking = { type: "disabled" };
      const res = await fetch(cfg.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw err("MODEL_GATEWAY");
      const j = await res.json();
      const parsed = extractJson(j?.choices?.[0]?.message?.content);
      if (!parsed) throw err("MODEL_PARSE");
      if (mode === "record") {
        const fields = parsed.fields && typeof parsed.fields === "object" ? parsed.fields : null;
        if (!fields) throw err("MODEL_SHAPE");
        return { result: { intent: parsed.intent || { kind: "record" }, fields }, source: "model", reason: "ok", usage: j?.usage || null };
      }
      if (!parsed.intent || typeof parsed.intent !== "object") throw err("MODEL_SHAPE");
      return { result: { intent: parsed.intent }, source: "model", reason: "ok", usage: j?.usage || null };
    } catch (e) {
      // 兜底仍只用脱敏后的 redacted，绝不把原始 text 发给任何外部端点。
      return { result: mockModel(mode, redacted), source: "fallback", reason: e?.code || "MODEL_GATEWAY" };
    }
  }
  // m14807 #6c：非 OpenAI 分支也必须包 try/catch——端点不可达（DNS/连接拒绝/超时）时
  // fetch 直接抛 TypeError，若不兜底会冒泡到 recordDraft/queryAsk 让用户看到 500，且不回退规则。
  try {
    const res = await fetch(cfg.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ mode, input: redacted, model: cfg.model_version, prompt: cfg.prompt_version }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw err("MODEL_GATEWAY");
    return { result: await res.json(), source: "model", reason: "ok" };
  } catch (e) {
    return { result: mockModel(mode, redacted), source: "fallback", reason: e?.code || "MODEL_GATEWAY" };
  }
}

// 解析一次（record/query 共用）：给出 {out, source, reason}——外部网关=model/fallback，未启用=mock。
// m14807 导出给三组对照实验的「模型+规则+校验」臂（驱动生产代码，不重新实现 → 公平对照）。
export async function resolveParse(cfg, mode, redacted) {
  if (cfg.enabled && cfg.endpoint) {
    const r = await callGateway(cfg, mode, redacted);
    if (r.source === "model") {
      if (mode === "record") {
        // 模型字段与本地规则合并：规则补空/取更完整写法，不改模型判定的金额语义。
        r.result = { ...r.result, fields: reconcileFields(r.result.fields, parseUtterance(redacted.text, redacted.today)) };
      } else if (mode === "query") {
        // 查账意图：项目/期间/指标/对象/单位是对原话的确定性抽取，本地规则为准。
        // 外部模型可能漏判/误判项目名（把「示例乙地」落到页面默认项目），绝不能让句中明文信号被模型覆盖。
        // m14807 #6b：传原句 text 做接地，模型瞎编的品名/对象若无原文依据即丢弃。
        const _ri = reconcileQueryIntent(r.result.intent, parseQueryIntent(redacted.text, redacted.today), redacted.text);
        Object.defineProperty(_ri, "text", { value: redacted.text, enumerable: false, configurable: true });
        r.result = { ...r.result, intent: _ri };
      }
    }
    return { out: r.result, source: r.source, reason: r.reason };
  }
  return { out: mockModel(mode, redacted), source: "mock", reason: "ok" };
}

// ── 影子模式（m14807 规格第四节）─────────────────────────────────────────────
// 并行算「旧解析（用户当前看到的）」与「新解析（模型+规则+校验）」，把两者关键字段差异
// 写入 llm_shadow_log，然后**返回旧解析结果**：用户看到的答案与账本完全不变。
// 上线前用它证明新解析确实改善、且无退化；确认后再把 shadow 关掉、enabled 打开切正式。
const SHADOW_FIELDS = {
  record: ["kind", "op", "amount", "cost", "refSettle", "supplier", "recipient", "projectName", "projectId", "category", "location", "businessDate"],
  query: ["metric", "item", "supplier", "recipient", "category", "keyword", "project", "projectId", "unit", "priceSide", "qty", "direction"],
};
function shadowDiff(mode, a, b) {
  const diff = [];
  const norm = (v) => (v == null ? "" : String(v).trim());
  for (const k of SHADOW_FIELDS[mode] || []) {
    const av = a ? a[k] : undefined, bv = b ? b[k] : undefined;
    if (norm(av) !== norm(bv)) diff.push({ field: k, old: av ?? null, new: bv ?? null });
  }
  return diff;
}
// m21307 §22：影子评测必须**独立于用户响应**——主路径（规则答案）先返回，候选在后台跑，
// 既不改答案、也不给用户加延迟。旧实现是同步 await 候选：候选 20s 超时 = 用户白等 20s。
// 现在：① 同步算规则答案并立即返回；② 先落一行 state='pending'（带 user_seen_ms，即用户看到结果的耗时）；
// ③ 后台跑候选，结束时 UPDATE 回同一行（logged/timeout/error），记 done_at 供与用户时刻做差。
// 候选并发有上限（SHADOW_MAX_INFLIGHT），超了直接 dropped，绝不因为影子拖垮主流程。
export const SHADOW_GRACE_DEFAULT_MS = 25000;
let shadowGraceMs = Number(process.env.JIZHANG_SHADOW_GRACE_MS || SHADOW_GRACE_DEFAULT_MS);
export const SHADOW_MAX_INFLIGHT = Number(process.env.JIZHANG_SHADOW_MAX || 8);
export function shadowGrace() { return shadowGraceMs; }
// 测试钩子：缩短宽限期以便快速验证「主答案先返回、候选后结束」的顺序，不改生产默认值。
export function setShadowGrace(v) { shadowGraceMs = Number(v) > 0 ? Number(v) : SHADOW_GRACE_DEFAULT_MS; }
const shadowInflight = new Set();
// 供测试/运维等待后台候选结束（生产路径不调用；返回是否全部收敛）。
export async function drainShadow(maxMs = 30000) {
  const t0 = performance.now();
  while (shadowInflight.size > 0 && performance.now() - t0 < maxMs) {
    await Promise.race([...shadowInflight, new Promise((r) => setTimeout(r, 5))]);
  }
  return shadowInflight.size === 0;
}
export function shadowInflightCount() { return shadowInflight.size; }

export async function resolveParseShadow(db, cfg, mode, redacted, meta = {}) {
  const t0 = performance.now();
  const oldOut = mockModel(mode, redacted);
  const oldMs = performance.now() - t0;
  const a = mode === "record" ? oldOut.fields : oldOut.intent;
  let logId = null;
  try {
    const info = db.prepare(
      "INSERT INTO llm_shadow_log(at,project_id,actor_id,mode,text_redacted,old_source,new_source,old_fields,new_fields,agree,diff_json,old_ms,new_ms,user_seen_ms,state)" +
      " VALUES(?,?,?,?,?,?,?,?,?,0,NULL,?,?,?,'pending')"
    ).run(new Date().toISOString(), meta.projectId ?? null, meta.actorId ?? null, mode, redacted.text,
      "mock", "pending", JSON.stringify(a ?? {}), "{}", oldMs, null, oldMs);
    logId = Number(info.lastInsertRowid);
  } catch { /* 影子日志失败绝不影响用户答案 */ }

  if (logId == null || shadowInflight.size >= SHADOW_MAX_INFLIGHT) {
    // 无日志槽位或并发已满：不启动候选（工单「日志失败」分支），主答案照旧返回。
    if (logId != null) { try { db.prepare("UPDATE llm_shadow_log SET state='dropped', done_at=? WHERE id=?").run(new Date().toISOString(), logId); } catch {} }
    return { out: oldOut, source: "shadow", reason: "shadow:dropped", shadow: { agree: true, diff: [], newSource: "dropped", logId } };
  }

  const task = (async () => {
    const t1 = performance.now();
    let hybrid, state = "logged";
    try {
      hybrid = await Promise.race([
        resolveParse({ ...cfg, shadow: 0 }, mode, redacted),
        new Promise((_, rej) => { const h = setTimeout(() => rej(Object.assign(new Error("shadow timeout"), { code: "TIMEOUT" })), Number(cfg.shadow_grace_ms) > 0 ? Number(cfg.shadow_grace_ms) : shadowGraceMs); if (h.unref) h.unref(); }),
      ]);
    } catch (e) {
      hybrid = { out: oldOut, source: e?.code === "TIMEOUT" ? "timeout" : "error" };
      state = e?.code === "TIMEOUT" ? "timeout" : "error";
    }
    const newMs = performance.now() - t1;
    const b = mode === "record" ? hybrid.out?.fields : hybrid.out?.intent;
    const diff = shadowDiff(mode, a, b);
    try {
      db.prepare(
        "UPDATE llm_shadow_log SET new_source=?, new_fields=?, agree=?, diff_json=?, new_ms=?, done_at=?, state=? WHERE id=?"
      ).run(hybrid.source || "mock", JSON.stringify(b ?? {}), diff.length ? 0 : 1, JSON.stringify(diff),
        newMs, new Date().toISOString(), state, logId);
    } catch { /* 回写失败只影响观测，不影响账本 */ }
  })();
  const wrap = task.finally(() => shadowInflight.delete(wrap));
  shadowInflight.add(wrap);
  // 关键：这里 **不 await** —— 用户先拿到主路径答案。
  return { out: oldOut, source: "shadow", reason: "shadow:async", shadow: { agree: true, diff: [], newSource: "pending", logId } };
}

// 查账意图合并：规则（确定性关键词）为准，模型只在规则无法命中的字段上补足。
// m14807 #6b：text 为原句（脱敏后）。模型给的文本筛选条件（item/supplier/recipient/category/keyword）
// 必须能在原句中找到依据（接地），metric 必须是后端支持的指标集合，否则丢弃——
// 防模型凭空捏造品名/供应商导致「后端无法执行该筛选却仍报金额」（规格禁止放宽查询范围）。
export function reconcileQueryIntent(m, g, text) {
  if (!m || typeof m !== "object") return g || m;
  if (!g) return m;
  const out = { ...m };
  // m19642 §5：查账的语义筛选字段一律以**规则侧**为准（含「规则判空」）——这是规格
  // 「输出无依据不得报价」「漏筛选后报价即阻断」的直接落地：模型自报的项目/类别/关键词/
  // 方向/单价口径若规则没抽到，就不再采用（否则会多出无依据的筛选或额度）。
  // 模型只在自由文本字段（description/remark）与规则确实抽不到的补充信息上生效。
  for (const k of ["project", "projectId", "supplier", "recipient", "metric", "item", "unit", "category", "keyword", "direction", "priceSide", "qty"]) {
    out[k] = g[k] ?? null;
  }
  // m19642 §2C：材料集合口径必须从规则侧透传，模型不会产出 categorySet。
  if (Array.isArray(g.categorySet) && g.categorySet.length) out.categorySet = g.categorySet;
  if (g && Object.getOwnPropertyDescriptor(g, "text")) Object.defineProperty(out, "text", { value: g.text, enumerable: false, configurable: true });
  // 接地校验：模型保留的文本/枚举字段若无原文依据或不在支持集合内，丢弃（清空，交由规则或追问）。
  // 仅在调用方传入原句 text 时启用接地；未传 text 的旧调用保持向后兼容（不丢弃）。
  if (out.metric && !VALID_QUERY_METRICS.has(out.metric)) out.metric = null;
  // 规格：模型不能生成可信的项目ID/账户ID。projectId 只接受规则侧（服务端按权限解析）给出的，
  // 模型自报的 projectId 一律丢弃；project 名称也必须在原句可找到依据。
  if (!g.projectId) out.projectId = null;
  if (text) {
    for (const k of ["item", "supplier", "recipient", "category", "keyword", "project"]) {
      // 只对「模型带来的值」做接地：规则值可能是语义映射（吊车→机械、伙食费→项目部其他），
      // 原句里不一定出现该字面词，但它是服务端确定性推导，必须保留。
      const fromRule = g[k] != null && g[k] !== "" && out[k] === g[k];
      if (out[k] && !fromRule && !groundedIn(text, out[k])) out[k] = null;
    }
  }
  // 期间也以规则为准：原句无时间词时规则 period=null，
  // 模型自作主张的期间（如把「结构胶多少钱一只」错限到当前月）必须丢弃，否则会错过滤历史快照。
  out.period = g.period ?? null;
  return out;
}

// 模型字段与本地规则字段合并：模型为准，规则只补空、取更完整的文本写法。
export function reconcileFields(m, g) {
  if (!m || typeof m !== "object" || !g) return m || g;
  const out = { ...m };
  const longer = (a, b) => (b && (!a || String(b).includes(String(a)) && String(b).length > String(a).length) ? b : a);
  // 记账类型是确定性规则信号：句中命中「保证金/押金/借款/借出」→ kind=lot、op=advance|recovery，
  // 「调拨/转账」→ kind=transfer。外部模型不得把专户往来降级成普通 expense（否则走错入账链路）。
  if (g.kind === "lot" || g.kind === "transfer") {
    out.kind = g.kind;
    if (g.op) out.op = g.op;
    if (g.amount) out.amount = g.amount;
  }
  // 收入方向同样是确定性规则信号。外部模型即使返回 direction=out/kind=expense，
  // 也不能把“收到工程款”变成负现金和采购成本；模型不得补出额外付款/成本明细。
  if (g.kind === "income") {
    out.direction = "in";
    out.kind = "income";
    if (g.amount) out.amount = g.amount;
    out.cost = "";
    out.items = [];
    out.labor = null;
    out.machine = null;
    out.extraPayments = [];
    out.prepayApply = null;
    delete out.costConflict;
  }
  // m14807 #6a 接地：模型 kind 必须是后端支持的枚举（schema.sql CHECK 白名单），
  // 否则 confirmDraft/validateLines 会崩；非法枚举时回退到规则 g.kind。
  if (out.kind && !VALID_RECORD_KINDS.has(out.kind)) out.kind = g.kind || out.kind;
  // 人工/机械的身份信息（工种、人数、单位、单价）是确定性抽取，模型常漏 qty/unit 或写错工种。
  // 规则有劳动/机械对象时以规则为准（只补不删模型的其它字段），保证明细行可核对。
  if (g.labor && g.labor.workType) out.labor = { ...(out.labor || {}), ...g.labor };
  if (g.machine && (g.machine.workType || g.machine.item)) out.machine = { ...(out.machine || {}), ...g.machine };
  if (Array.isArray(out.items) && out.labor && out.labor.workType) {
    const row = out.items.find((x) => x && String(x.item_name || "") === String(out.labor.workType));
    if (row) {
      if (!row.qty && out.labor.qty) row.qty = out.labor.qty;
      if (!row.unit) row.unit = out.labor.unit || "人";
    }
  }
  // m14807 #6a 接地：金额是高风险字段——模型给的 amount/cost 数字必须在原句（g.description）中有依据，
  // 否则丢弃（用规则值或空）。防模型凭空编造金额、或把别处的数字搬过来（规格：禁止未确认自动写账/报错金额）。
  const origText = g.description || "";
  if (out.amount != null && out.amount !== "" && !numberGrounded(origText, out.amount)) out.amount = g.amount || "";
  if (out.cost != null && out.cost !== "" && !numberGrounded(origText, out.cost)) out.cost = g.cost || "";
  // m21307 §23 配置回退实测暴露的退化（**必须放在金额接地之后**，否则 out.amount 仍是模型原值判不准）：
  // 模型把「…只记成本/未付款」判成 expense，但它给的付款额因无原文依据被接地丢弃 →
  // out.amount 变空 → 草稿停在「expense 且无实付」，confirmDraft 直接 BAD_INPUT，用户确认不了
  // （比纯规则更差）。规则侧 cost_only 的来源是句中「只记成本/未付款/没付」等**用户显式指令**，
  // 模型不得推翻：没有可落账的付款额时一律回到规则口径。
  if (out.kind === "expense" && g.kind === "cost_only" && (out.amount == null || out.amount === "")) out.kind = "cost_only";
  // m18048 §4：同口径金额冲突必须在 hybrid 路径透传，供 confirmDraft 服务端硬拦，
  // 不能因模型输出没带 costConflict 而被静默丢弃（否则前端禁用按钮被绕过就写入错误金额）。
  if (g.costConflict && !out.costConflict) out.costConflict = g.costConflict;
  // m21307 §11：附加独立付款业务（「另还昨天旧欠45元」）以规则抽取为准整批透传。
  // 模型不参与拆分：它漏掉第二笔就等于「第二笔丢失」（红线），故这里只认规则结果。
  if (Array.isArray(g.extraPayments) && g.extraPayments.length) out.extraPayments = g.extraPayments;
  // m21307 §24-C：预付标记与「用预付抵N」同样只认规则（模型漏掉抵扣=漏记核销）。
  if (g.prepay) out.prepay = true;
  if (g.prepayApply) out.prepayApply = g.prepayApply;
  for (const k of ["description", "location"]) if (g[k] && !out[k]) out[k] = g[k];
  // m14807 #1：项目指令是句中明文信号，以规则为准；模型不得覆盖或丢弃（否则草稿错落到页面项目）。
  if (g.projectId) out.projectId = g.projectId;
  // m25923：预付标记只有规则能判定（「预付/定金」是业务语义），模型不得自行添加或删除。
  if (g.prepay !== undefined) out.prepay = g.prepay;
  // 项目指令（「记到测试项目」）不是地点：模型常把它塞进 location，必须清掉，
  // 否则草稿位置会显示项目名（任务书第四节「位置不含测试项目」）。
  if (out.location && g.projectName && String(out.location).includes(String(g.projectName))) delete out.location;
  if (g.projectName) out.projectName = g.projectName;
  // m14807：供应商是确定性抽取（句中「供应商X」），以规则为准；模型不得覆盖或丢弃。
  if (g.supplier !== undefined) out.supplier = g.supplier;
  // m19642 §5：类别与项目归属是高风险口径——规则判空时模型不得自行补一个（A-mp-10
  // 「租脚手架…租金600元」模型猜类别导致与旧解析不一致，破坏「原回归无退化」）。
  if (g.category !== undefined) out.category = g.category;
  // 签收人、结算参考额、明细的金额/单价/数量/单位都是「确定性规则」算出来的高风险字段：
  // 模型漏写或改写会造成四口径串栏（例如 600 参考额丢失、按量单价丢失导致成本校验被绕过）。
  // 因此规则有值时一律以规则为准；模型只在规则没有的补充字段（备注/规格/位置）上生效。
  if (g.recipient) out.recipient = g.recipient;
  if (g.refSettle) out.refSettle = g.refSettle;
  if (Array.isArray(g.items) && g.items.length) {
    const ruleRows = g.items;
    const modelRows = Array.isArray(out.items) ? out.items : [];
    out.items = ruleRows.map((ri, i) => {
      const mi = modelRows.find((x) => x && String(x.item_name || "") === String(ri.item_name || "")) || modelRows[i] || {};
      const merged = { ...mi, ...ri };
      // 规则没写的字段（如 spec/location 细分）才用模型的
      for (const k of ["spec", "location", "note"]) if (merged[k] == null && mi[k] != null) merged[k] = mi[k];
      return merged;
    });
  }
  // m14807 #6a 接地：模型编造的供应商若无原文依据，丢弃——不能让不存在的供应商落到账上。
  if (out.supplier && !groundedIn(g.description, out.supplier)) out.supplier = "";
  // 业务日期：规则是确定性抽取——句中无日期时规则 businessDate="" 且给出 businessDateHint（建议今天）。
  // 模型不得凭空把缺日期填成当天（否则可能记错期间）。规则判定缺日期时清掉模型的猜测，保留 hint 交确认卡核对。
  if (g.businessDate) out.businessDate = g.businessDate;
  else if (!g.businessDate && g.businessDateHint) {
    out.businessDate = "";
    out.businessDateHint = g.businessDateHint;
  }
  // 分类以规则为准（材料明细默认「小料」、关键词命中的确定性类别），
  // 防止外部模型把「防堵网」误归「其他杂费」等不稳定分类。
  if (Array.isArray(g.categoryCandidates) && g.categoryCandidates.length > 0) {
    // 规则判定为多类别歧义时，清掉模型唯一的猜测，保留候选交给会话反问澄清（不硬猜）。
    out.category = "";
    out.categoryCandidates = g.categoryCandidates;
    out.categoryHint = "";
  } else if (g.category) {
    out.category = g.category;
    out.categoryHint = g.categoryHint || out.categoryHint;
  } else if (g.categoryHint) out.categoryHint = g.categoryHint;
  if (out.location && g.location) out.location = longer(out.location, g.location);
  // 无付款事实时模型不得凭空给出实付金额（规则已判定 amount 空）
  if (!g.amount && g.kind === "cost_only") out.amount = "";
  if (g.cost && !out.cost) out.cost = g.cost;
  const mi = Array.isArray(out.items) ? out.items : [];
  const gi = Array.isArray(g.items) ? g.items : [];
  out.items = mi.map((it, i) => {
    const base = gi[i] || gi[0];
    if (!base) return it;
    const merged = { ...base, ...Object.fromEntries(Object.entries(it).filter(([, v]) => v !== "" && v != null)) };
    // 数量/单价以模型为准；单位/位置/签收取规则与模型里更完整的写法。
    for (const k of ["unit", "location", "recipient"]) merged[k] = longer(it[k], base[k]);
    // 品名：规则已把「三相四针」拆进 spec 时，模型若把规格粘进品名（如「三相四针防爆插头」），回退到规则的干净品名。
    merged.item_name = base.item_name && base.spec && it.item_name && String(it.item_name).endsWith(base.item_name) && it.item_name !== base.item_name
      ? base.item_name
      : longer(it.item_name, base.item_name);
    // 规格：规则（确定性抽取）优先；模型只在规则缺失时补。
    merged.spec = base.spec && String(base.spec) !== "" ? base.spec : (it.spec || "");
    // 进货单价/进货金额清除：原句无「进货单价/进货金额」事实（规则未解析出 buy_unit/buy_amount）时，
    // 模型不得把实付金额误填进进货单价或进货金额——「花了 N 元」是付款不是进价（防堵网线上回归）。
    const paidRaw = out.amount != null && out.amount !== "" ? out.amount : g.amount;
    const paidN = Number(paidRaw);
    if (!base.buy_unit && !base.buy_amount) {
      if (merged.buy_unit != null && merged.buy_unit !== ""
          && Number.isFinite(paidN) && Number.isFinite(Number(merged.buy_unit))
          && Number(merged.buy_unit) === paidN) delete merged.buy_unit;
      if (merged.buy_amount != null && merged.buy_amount !== ""
          && Number.isFinite(paidN) && Number.isFinite(Number(merged.buy_amount))
          && Number(merged.buy_amount) === paidN) delete merged.buy_amount;
    }
    return merged;
  });
  if (!mi.length && gi.length) out.items = gi;
  // m10900 第3步：明细能算出成本、而顶层成本为空时，直接带入明细成本（同一套计价规则），
  // 不让用户回首页手工补填。原话金额与明细计算冲突时不自动改，交给确认卡标红追问。
  const itemsForCost = Array.isArray(out.items) ? out.items : [];
  if (itemsForCost.length > 0) {
    const { computedCostCent } = validateLines(itemsForCost, null);
    const hasCost = out.cost != null && String(out.cost).trim() !== "";
    const hasAmount = out.amount != null && String(out.amount).trim() !== "";
    if (computedCostCent != null && computedCostCent > 0 && !hasCost) {
      const stated = hasAmount ? units(String(out.amount)) : null;
      if (stated == null || stated === computedCostCent) {
        out.cost = (computedCostCent / 100).toFixed(2);
      } else {
        // 原话金额与明细合计不一致：保留原话金额并标记冲突，确认卡要求核对后才入账。
        out.costConflict = { stated: (stated / 100).toFixed(2), computed: (computedCostCent / 100).toFixed(2) };
      }
    }
  }
  return out;
}

// 「测试连接」：只发一次脱敏样例请求，不写 model_config、不写 llm_run、不落任何业务数据。
export async function testModelConnection(db, cfgOverride) {
  // 只覆盖明确给出的字段（undefined 表示「用库里已存值」），避免留空反而清掉密钥。
  const picked = Object.fromEntries(Object.entries(cfgOverride || {}).filter(([, v]) => v !== undefined));
  const cfg = { ...modelConfig(db), ...picked };
  const sample = { text: "测试连接样例：买结构胶2支花了25元", today: new Date().toISOString().slice(0, 10) };
  const { redacted } = redactPayload(sample, sensitiveNames(db));
  if (!cfg.enabled || !cfg.endpoint) {
    return { ok: true, source: "mock", reason: "ok", model: cfg.model_version || "mock-v1", latencyMs: 0 };
  }
  const t0 = Date.now();
  try {
    const r = await callGateway(cfg, "record", redacted);
    return { ok: r.source === "model", source: r.source, reason: r.reason, model: cfg.model_version, latencyMs: Date.now() - t0 };
  } catch (e) {
    return { ok: false, source: "fallback", reason: e?.code || "MODEL_GATEWAY", model: cfg.model_version, latencyMs: Date.now() - t0 };
  }
}

// m21307 §2.5：确认命令的落地。绝不重新解析「确认记账」四个字生成新业务。
// 只认「整句就是一个口令」：文字记账框里既有口令也有业务句（「…只记成本」是业务口径，
// 不是命令），不能像语音通道那样做包含匹配，否则会把业务句吞成确认（speechcmd.mjs:53
// 的「只记成本」是包含式匹配，语音可用、文字不可用）。
const TEXT_COMMANDS = [
  { re: /^(?:请?确认记账|确认入账|确认这笔|确认这笔账)$/, cmd: "confirm", mode: "paid" },
  { re: /^(?:确认记成本|只记成本|仅记成本|确认只记成本)$/, cmd: "confirm", mode: "cost" },
  { re: /^(?:结束|退出|关闭)(?:会话|记账|账本)?$/, cmd: "end" },
];
function textCommand(text) {
  const t = String(text || "").replace(/[\s，。,.!！?？、;；:：]/g, "");
  if (!t || t.length > 12) return null; // 口令极短，长句一律当业务句
  if (/^(?:不要|别|不用|免了)/.test(t)) return null; // 否定不触发
  for (const c of TEXT_COMMANDS) if (c.re.test(t)) return c;
  return null;
}

function confirmCommand(db, user, { draftId, mode }) {
  let target = null;
  let candidates = [];
  if (draftId != null && Number(draftId) > 0) {
    target = db.prepare("SELECT id, project_id FROM entry_draft WHERE id=? AND owner_id=?").get(Number(draftId), user.id);
    if (!target) throw err("NO_DRAFT");
  } else {
    candidates = db.prepare(
      "SELECT d.id, d.project_id, p.name AS project_name, l.request_id FROM entry_draft d JOIN project p ON p.id=d.project_id JOIN llm_run l ON l.id=d.run_id WHERE d.owner_id=? AND d.state='editing' ORDER BY d.id DESC LIMIT 6"
    ).all(user.id);
    if (candidates.length === 0) throw err("NO_DRAFT");
    if (candidates.length > 1) {
      return {
        command: "confirm_ambiguous", draftId: null,
        candidates: candidates.map((c) => ({ draftId: c.id, project: c.project_name, requestId: c.request_id })),
        message: `有 ${candidates.length} 张待确认草稿，请先指明要确认哪一笔（或点草稿上的确认按钮）。`,
      };
    }
    target = candidates[0];
  }
  const draft = db.prepare("SELECT * FROM entry_draft WHERE id=?").get(target.id);
  const f = JSON.parse(draft.fields_json);
  if (mode === "cost") { f.kind = "cost_only"; f.amount = ""; }
  const expectedRevision = draft.state === "confirmed" ? draft.confirmed_revision : draft.revision;
  const res = (f.kind === "lot" || f.op)
    ? confirmLotDraft(db, user, { draftId: draft.id, fields: f, expectedRevision })
    : confirmDraft(db, user, { draftId: draft.id, fields: f, expectedRevision });
  return { ...res, command: "confirmed" };
}

// 本地草稿目前只结构化主采购和独立付款，不会可靠拆出第二笔采购。
// 检测分为三步：先按标点/连接词/完整金额或数量边界切片，再识别片段的商品头部，
// 最后把价格、付款、费用、人工、往来方和项目后缀作为补充字段处理。不能因为片段
// 末尾有“已付/送到/记到”就把整个“新商品+金额”丢掉。
const S51_NUM = String.raw`(?:\d+(?:\.\d+)?|[一二两三四五六七八九十百]+)`;
const S51_FACT_RE = new RegExp(
  S51_NUM + String.raw`\s*(?:元|块钱|平方米|平方|公斤|千克|公分|厘米|台班|工日|小时|分钟|个月|个|支|只|件|套|箱|袋|包|桶|卷|台|张|根|块|片|对|副|把|条|米|吨|方|斤|人|天)`,
);
const S51_BARE_NUM_RE = new RegExp(S51_NUM, "g");
const S51_BUY_RE = /(?:采购|购买|购入|购进|订购|进货|到货|买|购)(?![价方])/g;
const S51_DATE_RE = /\d{4}\s*[年\-/.]\s*\d{1,2}\s*(?:月|[月\-/.])\s*\d{0,2}\s*(?:日|号)?|\d{1,2}\s*月\s*\d{1,2}\s*(?:日|号)?/g;
const S51_FUNCTIONAL_RE = /^(?:另外|此外|同时|顺带|附带|然后|随后|接着|还有|再有|以及|今天|昨天|前天|明天|刚才|早上|上午|下午|晚上|这笔|那笔|本笔|本单|这单|该单|一笔|这|那|本|该|在|于|从|用|以|了|的|和|与|跟|及|另|再|又|已|未|没|还)+/;
const S51_SUPPLEMENT_GROUPS = [
  ["payment", /已付款|未付款|没付款|已付清|未付清|实付|已付|未付|没付|首付|支付|付款|付了|花了|预付|抵扣|抵账|剩余|余款|尾款|结清|还清|偿还|还款|已还|又还|还欠|旧欠|欠款|欠|付|花|还/],
  ["price", /进货单价|采购单价|结算单价|成本单价|进货金额|采购金额|成本金额|成本价|买价|单价|成本|进价|结算|金额|总价|总额|总金额|合计|共计|总共|一共|数量|规格|每(?:个|支|只|件|套|箱|袋|桶|卷|台|张|根|块|片|对|副|把|条|米|吨|方|斤|人)?|按|共/],
  ["fee", /运输费|运费|物流费|快递费|安装费|人工费|工钱|工资|税金|税费|押金|定金|质保金|优惠|折扣/],
  ["labor", /搬运工|装卸工|临时工|架子工|钢筋工|木工|瓦工|电工|焊工|管道工|油漆工|混凝土工|男工|女工|大工|小工|技工|普工|杂工|壮工|工人|人工|点工/],
  ["machine", /挖掘机|挖机|铲车|吊车|推土机|装载机|机械/],
  ["party", /供应商|签收人|收货人|购买方|采购人|经手人|经管人|联系人/],
  ["project", /记到|记在|记入|计入|入到|入在|写到|放在|放到|换到|选到|算到|归到|落到|送到|发到|运往|送往|项目/],
];

function s51Guard(quote) {
  return {
    reason: "multiple_purchases",
    quote: String(quote || "").trim().slice(0, 120),
    message: "一句话里检测到第二笔采购；请拆成两句话分别记账并各自核对项目、金额，不能合并确认。",
  };
}

function s51CleanItem(value) {
  let s = String(value || "").replace(/^[\s，,。；;：:、！!？?]+|[\s，,。；;：:、！!？?]+$/g, "");
  let previous;
  do {
    previous = s;
    s = s.replace(S51_FUNCTIONAL_RE, "").replace(/^(?:了|的)+/, "");
  } while (s !== previous);
  s = s.replace(/(?:了|的|用)$/, "").trim();
  // 项目/型号里的纯字母数字（T4、DN100）不是商品名；规格短语也不是新商品。
  if (!/[\u4e00-\u9fa5]/.test(s)) return "";
  if (/^(?:[A-Za-z]{0,8}\d{1,8}|\d|[一二两三四五六七八九十]+[相线缆芯针])/.test(s)) return "";
  if (/^(?:规格|型号|尺寸|备注|说明|约定|只记|日期)/.test(s)) return "";
  return s.slice(0, 40);
}

function s51FirstFact(s) {
  const unit = S51_FACT_RE.exec(s);
  if (unit) return { index: unit.index, text: unit[0], bare: false };
  // “成本65 / 水泥30”没有“元”时也可作为金额事实；但不把 T4、DN100 中的
  // 数字误当金额（其前一个字符是英文字母）。
  S51_BARE_NUM_RE.lastIndex = 0;
  let m;
  while ((m = S51_BARE_NUM_RE.exec(s))) {
    const before = m.index > 0 ? s[m.index - 1] : "";
    if (/[A-Za-z0-9.]/.test(before)) continue;
    const after = s[m.index + m[0].length] || "";
    if (/^[年月日号]/.test(after)) continue;
    return { index: m.index, text: m[0], bare: true };
  }
  return null;
}

export function s51Analyze(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const fact = s51FirstFact(s);
  const lead = fact ? s.slice(0, fact.index) : s;
  S51_BUY_RE.lastIndex = 0;
  let buy = null;
  let m;
  while ((m = S51_BUY_RE.exec(lead))) buy = m;
  const explicit = !!buy;
  const base = buy ? lead.slice(buy.index + buy[0].length) : lead;
  let supplementKind = null;
  let supplementIndex = -1;
  let supplementText = "";
  for (const [kind, re] of S51_SUPPLEMENT_GROUPS) {
    const hit = re.exec(base);
    // “还有钢筋30元”是并列商品，不是“还（huán）30元”的付款；
    // 否则“还”会被当成付款前缀并把钢筋误判为空商品。
    if (hit && kind === "payment" && hit[0] === "还" && /^还有/.test(base)) continue;
    if (hit && (supplementIndex < 0 || hit.index < supplementIndex)) {
      supplementKind = kind;
      supplementIndex = hit.index;
      supplementText = hit[0];
    }
  }
  const item = s51CleanItem(supplementIndex >= 0 ? base.slice(0, supplementIndex) : base);
  const rest = fact ? s.slice(fact.index + fact.text.length) : "";
  const paymentAfterFact = /已付|未付|没付|支付|付款|付了|预付|抵扣|剩余|余款|尾款|结清|还清|旧欠|欠款/.test(rest);
  const projectAfterFact = /记到|记在|记入|计入|写到|放到|送到|发到|运往|送往|项目/.test(rest);
  const costLike = /成本|进价|买价|单价|金额|总价|总额|合计|总共|一共/.test(s);
  const person = /^(?:老|小)[\u4e00-\u9fa5]{1,3}$/.test(item)
    || /^给(?:老|小)[\u4e00-\u9fa5]{1,3}$/.test(item);
  const nonGoods = supplementKind === "fee" || supplementKind === "labor"
    || supplementKind === "machine" || supplementKind === "party"
    || (supplementKind === "payment" && (!item || person))
    || (supplementKind === "project" && !item);
  const another = /另外|此外|再有|再买|又买|还有|接着|然后/.test(lead);
  const coordination = /以及|还有|和|与|跟/.test(item);
  return {
    raw: s, item, explicit, fact, costLike, supplementKind, supplementText,
    paymentBeforeFact: supplementKind === "payment",
    priceBeforeFact: supplementKind === "price",
    projectBeforeFact: supplementKind === "project",
    paymentAfterFact, projectAfterFact, person, nonGoods, another, coordination,
  };
}

function s51SameItem(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  return short.length >= 2 && long.includes(short);
}

function s51SharedTotalList(text) {
  // “电表、水泥、沙子，总成本100”只有一笔合并总额，本地无法拆明细；
  // 但“电表2个、单价30元”只有一个商品头部，不能当成多项 enumeration。
  if (!text.includes("、")) return null;
  const aggregate = /总成本|总金额|总价|总额|合计|总共|一共|成本|进价|采购金额|各/.test(text);
  if (!aggregate) return null;
  for (const clause of text.split(/[，,。；;!?！？\n]+/)) {
    if (!clause.includes("、")) continue;
    const entries = clause.split("、").map(s51Analyze);
    let goods = 0;
    for (const entry of entries) {
      if (!entry?.item || entry.nonGoods || /^(?:单价|买价|成本|数量|规格|型号)/.test(entry.item)) break;
      goods += 1;
      if (goods >= 2) return s51Guard(clause);
    }
  }
  return null;
}

export function detectAdditionalPurchase(text) {
  // voice 会先把真实人名/项目名脱敏成【人员1】等占位符；占位符编号不是金额，
  // 也不应被当成商品名。这里只给采购守卫做遮蔽，不改写传给解析器的原文。
  const original = String(text || "").replace(/【[^】]{1,40}】/g, " ");
  if (!original.trim()) return null;
  const sharedList = s51SharedTotalList(original);
  if (sharedList) return sharedList;

  // 日期先遮蔽，避免“12月2日”被当成金额事实。完整金额/数量后若紧接着另一个
  // 中文/字母片段，也建立边界，从而覆盖“65元水泥30元”这类无标点句子。
  const masked = original.replace(S51_DATE_RE, " ".repeat(0));
  const bounded = masked.replace(
    new RegExp(S51_NUM + String.raw`\s*(?:元|块钱|平方米|平方|公斤|千克|公分|厘米|台班|工日|小时|分钟|个月|个|支|只|件|套|箱|袋|包|桶|卷|台|张|根|块|片|对|副|把|条|米|吨|方|斤|人)(?=[\u4e00-\u9fa5A-Za-z])`, "g"),
    (match, offset, whole) => {
      const prev = offset > 0 ? whole[offset - 1] : "";
      return /[*×xX]/.test(prev) ? match : `${match}\u0001`;
    },
  );
  const clauses = bounded
    .split(/[，,。；;!?！？、\n\u0001]+|\.(?!\d)|(?=(?:另外|此外|同时|顺带|附带|然后|接着))/)
    .map((s) => s.trim())
    .filter(Boolean);

  const mainItems = [];
  let seenMainPurchase = false;
  for (const clause of clauses) {
    const candidate = s51Analyze(clause);
    if (!candidate || !candidate.item || candidate.nonGoods) continue;
    // 无动词的裸商品名（例如顿号枚举中的“水泥”）只有带金额/数量/成本标签时
    // 才构成一个采购事实；“买水泥”即使没写金额也视为明确的第二采购动作。
    if (!candidate.explicit && !candidate.fact && !candidate.costLike) continue;

    if (candidate.coordination && candidate.fact && !candidate.supplementKind) {
      return s51Guard(clause);
    }

    if (seenMainPurchase) {
      const same = mainItems.some((item) => s51SameItem(item, candidate.item));
      const sameOrderSupplement = same && !candidate.another && (
        candidate.paymentBeforeFact || candidate.priceBeforeFact
        || candidate.projectBeforeFact || candidate.paymentAfterFact
        || candidate.projectAfterFact
      );
      // “花了20元 / 实付36元”只有付款事实，没有新商品名；即使首句商品名因
      // 句式差异没有与空 item 匹配，也绝不是第二笔采购。
      const paymentOnlySupplement = !candidate.item
        || (/^(?:花了?|实付|已付|未付|没付|支付|付了|首付|预付|结清|还清|剩余|余款|尾款)/.test(candidate.raw)
          && !candidate.explicit);
      if (!sameOrderSupplement && !paymentOnlySupplement) return s51Guard(clause);
      continue;
    }

    seenMainPurchase = true;
    if (!mainItems.includes(candidate.item)) mainItems.push(candidate.item);
  }
  return null;
}

// 一句话记账：原话→脱敏→模型→草稿（editing）。老板拒绝（DDL deny_boss_record 亦强制）。
// m21307 §2.5：「确认记账」是对现有草稿的命令，不得再送自由文本解析生成新业务。
// 分派规则：明确口令 → 找该用户当前有效草稿（前端带 draftId 最优先；否则唯一 editing 草稿；
// 多个候选先核对不自动选）；没有待确认草稿 → 提示，绝不入账。查账路径天然只读不受影响。
export async function recordDraft(db, user, input) {
  const { projectId, text, today } = input || {};
  const cmd = textCommand(text);
  if (cmd?.cmd === "confirm") return confirmCommand(db, user, { projectId, draftId: input?.draftId, mode: cmd.mode });
  if (cmd?.cmd === "end") return { command: "end", message: "会话已结束；如需继续请重新输入一句话。" };
  if (projectId != null && projectId !== "") requireProject(db, user, projectId);
  if (user.role === "owner") throw err("DENIED");
  require(text && text.trim().length > 0, "BAD_INPUT");
  const cfg = modelConfig(db);
  const names = sensitiveNames(db);
  const { redacted, map } = redactPayload({ text, today: today || new Date().toISOString().slice(0, 10) }, names);
  const requestId = "llm/" + randomBytes(8).toString("hex");
  // 影子模式：只比较不改答案（spec 第四节）；否则走正式解析（enabled=1 混合臂 / enabled=0 纯规则）。
  const { out, source, reason } = cfg.shadow
    ? await resolveParseShadow(db, cfg, "record", redacted, { projectId, actorId: user.id })
    : await resolveParse(cfg, "record", redacted);
  // 句中明确项目优先；只在当前用户可见项目中解析，精确优先。0/多命中均不改变页面容器，
  // 但草稿带不可由普通字段编辑清除的待选择标记，确认前必须显式 selectProject。
  let targetProject = projectId;
  const pf = out.fields || {};
  const additionalPurchase = detectAdditionalPurchase(text);
  pf.splitRequired = additionalPurchase;
  const ground = groundProjectReference(db, user, text);
  const saidProject = ground
    ? null
    : (pf.projectId || pf.projectName
      ? { projectId: pf.projectId || null, name: pf.projectName || "" }
      : null);
  if (ground) {
    // 不让旧解析器把「T3买电表…」整段当成项目名，也不保留相互矛盾的旧 id。
    pf.projectId = ground.primary?.projectId ?? ground.firstProject?.id ?? null;
    pf.projectName = ground.primary?.projectId != null ? null : ground.primary?.said;
    pf.projectUnknown = null;
    pf.projectAmbiguous = null;
    if (ground.multipleProjects || ground.ambiguousRefs.length) {
      // 多项目/多候选不能静默选第一个；候选包含本句所有可见命中，供显式改选。
      pf.projectAmbiguous = {
        name: ground.saidAll,
        candidates: ground.allCandidates,
        reason: ground.multipleProjects ? "multiple_mentioned" : "ambiguous_name",
        mentions: ground.refs.map((r) => r.said),
      };
    }
    if (ground.unknownRefs.length) {
      const firstUnknown = ground.unknownRefs[0];
      pf.projectUnknown = {
        projectId: firstUnknown.projectId ?? null,
        name: firstUnknown.name ?? firstUnknown.said ?? null,
        mentions: ground.unknownRefs.map((r) => r.said),
      };
    }
    // 冲突时也把草稿容器落到首个可见项目；阻断标记未解除前不能确认，改选仍走
    // updateDraft(selectProject:true)。首个项目不可见时 firstProject 为 null，保留页面容器。
    if (ground.firstProject?.id != null) targetProject = ground.firstProject.id;
  } else if (saidProject) {
    const resolved = resolveProjectReference(db, user, saidProject);
    const saidName = pf.projectName || `项目${pf.projectId}`;
    if (resolved.project) targetProject = resolved.project.id;
    else if (resolved.hits.length > 1) {
      pf.projectAmbiguous = { name: saidName, candidates: resolved.hits };
      pf.projectUnknown = null;
    } else {
      pf.projectUnknown = { projectId: saidProject.projectId ?? null, name: saidProject.name ?? null };
      pf.projectAmbiguous = null;
    }
  }
  if (targetProject == null) throw err("PROJECT_REQUIRED");
  if (targetProject !== projectId) requireProject(db, user, targetProject);
  return tx(db, () => {
    const ri = db.prepare(
      "INSERT INTO llm_run(request_id,user_id,project_id,mode,model_version,prompt_version,input_redacted,intent_json,status,parse_source,fallback_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
    ).run(requestId, user.id, targetProject ?? null, "record", cfg.model_version, cfg.prompt_version, JSON.stringify(redacted), JSON.stringify(out.intent || {}), "parsed", source, reason);
    const runId = Number(ri.lastInsertRowid);
    const fields = { ...out.fields, projectId: targetProject };
    // 付款状态提示：模型可能把原话裁短（「地磅安装，成本1000元，还没付钱」只留「地磅安装」），
    // 故按用户原话先记下口头提示，供 payStatusOf 判定「未付款 vs 付款待核实」。
    // 同句可以同时有「本单已付 20」和「其余未付 / 另还旧欠未付」。
    // 本地解析已经明确本单付款时，不能再被整句里的「欠/未付」覆盖成 unpaid。
    if (fields.payHint !== "paid" && /未付|没付|赊|欠|还没付|没付钱|未付钱|还没给钱|没有付钱|没结/.test(String(text || ""))) fields.payHint = "unpaid";
    const di = db.prepare("INSERT INTO entry_draft(run_id,owner_id,project_id,fields_json,state) VALUES(?,?,?,?,'editing')")
      .run(runId, user.id, targetProject, JSON.stringify(fields));
    audit(db, { requestId, seq: 1, actorId: user.id, projectId: targetProject, action: "record_draft", objectType: "entry_draft", objectKey: String(di.lastInsertRowid), after: { redacted: true, parse_source: source, parse_reason: reason } });
    // map 仅本地返回给当前用户界面恢复；不写入 llm_run
    // m27015 C1：新建草稿 revision 恒为 1（entry_draft DDL 默认）——返回给前端，确认时作 expectedRevision 携带，
    // 服务端 confirmDraft 据此在「响应丢失重试」时回放原回执，而不是把重复确认当 ALREADY_DECIDED 拒掉。
    return { runId, draftId: Number(di.lastInsertRowid), fields, candidate: candidateContract(fields, targetProject), redactedInput: redacted, localMap: map, requestId, parseSource: source, parseReason: reason, modelVersion: cfg.model_version, revision: 1 };
  });
}

// 一句话查账：问句→脱敏→意图→只读预定义指标→query_answer+证据。不写流水。
// m17015：澄清选择词 → 合成 intent。只有「整句（去空白/标点）就是某个选择词」才生效，
// 且 pending 必须由本服务端上一轮发出（含 kind/options）。用户改问别的材料或切项目时整句不再是
// 选择词，pending 自然失效——上一轮待澄清范围不会串到新问题。
const PENDING_CHOICES = [
  { key: "cost", re: /^(?:成本|材料成本|本月材料成本|按成本)$/ },
  { key: "paid", re: /^(?:实付|实际付款|实际支付|本月实际付款|按实付)$/ },
  // m19642 §2：四个结算口径必须一一对应，不能把「待确认结算」映射到已确认 settlement。
  { key: "settlement_pending", re: /^(?:待确认结算|待确认|未确认结算|未确认)$/ },
  { key: "settlement", re: /^(?:已确认结算|已确认)$/ },
  { key: "settlement_unpaid", re: /^(?:已确认未付|已确认还没付|已确认未付款|未付)$/ },
  { key: "settlement_reference", re: /^(?:未确认参考额|参考额)$/ },
  { key: "qty", re: /^(?:数量|采购数量|多少数量|按数量)$/ },
];
export function resolvePendingChoice(text, pending) {
  if (!pending || typeof pending !== "object" || !pending.kind) return null;
  const s = String(text || "").replace(/[\s，。,.!！?？、]/g, "");
  const hit = PENDING_CHOICES.find((c) => c.re.test(s));
  if (!hit) return null;
  const allowed = Array.isArray(pending.options) ? pending.options : [];
  if (allowed.length && !allowed.includes(hit.key)) return null;
  const period = pending.period && typeof pending.period === "object" ? pending.period : null;
  const base = { project: null, projectId: null, period, metric: null, item: null, unit: null, priceSide: null,
    keyword: null, direction: null, qty: null, supplier: null, recipient: null, category: pending.category || null,
    categorySet: Array.isArray(pending.categorySet) && pending.categorySet.length ? pending.categorySet : null };
  const mk = (metric, extra) => ({ key: hit.key, projectId: pending.projectId ?? null, intent: { ...base, metric, ...extra } });
  if (pending.kind === "cost_vs_paid") {
    return hit.key === "cost" ? mk("category_cost") : mk("outflow", { direction: "out" });
  }
  if (pending.kind === "settle") {
    // m19642 §2：选择词 key 直接就是口径指标（settlement_pending / settlement /
    // settlement_unpaid / settlement_reference），不再用二元三元式把「待确认」错并到已确认。
    return mk(hit.key);
  }
  if (pending.kind === "qty_vs_cost") {
    // 保留澄清时绑定的品名（选项只是「数量/成本」，没有品名也要沿用原查询对象）。
    return hit.key === "qty"
      ? mk("item_qty", { item: pending.item || null, unit: null })
      : mk("item_cost", { item: pending.item || null });
  }
  return null;
}

export async function queryAsk(db, user, { projectId, text, period, inherit, today, pending, projectChoice }) {
  requireAction(db, user, "query");
  require(text && text.trim().length > 0, "BAD_INPUT");
  // A2：项目候选选择不是新问题。校验它确由当前用户、针对上一轮候选发出，然后重放原话；
  // 最终项目以服务端可见项目表为准，不能信任客户端回传的 projectId/name。
  let effectiveText = String(text);
  let projectChoiceId = null;
  if (pending && pending.kind === "project" && pending.userId === user.id) {
    const raw = String(text).trim();
    const allowed = Array.isArray(pending.options) ? pending.options : [];
    const selected = allowed.find((o) => String(o.id ?? o.key) === raw
      || String(o.text ?? o.name ?? o.title) === raw
      || (projectChoice?.projectId != null && Number(o.id ?? o.key) === Number(projectChoice.projectId)));
    if (selected) {
      const resolved = resolveProjectReference(db, user, { projectId: selected.id ?? selected.key });
      if (resolved.project && allowed.some((o) => Number(o.id ?? o.key) === Number(resolved.project.id))) {
        projectChoiceId = resolved.project.id;
        effectiveText = String(pending.originalText || pending.name || "");
        pending = null;
      }
    }
  }
  require(effectiveText.trim().length > 0, "BAD_INPUT");
  const cfg = modelConfig(db);
  const names = sensitiveNames(db);
  const todayIso = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "")) ? today : new Date().toISOString().slice(0, 10);
  const { redacted, map } = redactPayload({ text: effectiveText, today: todayIso }, names);
  const requestId = "llm/" + randomBytes(8).toString("hex");
  // m17015：澄清回传。只有「整句就是一个口径选择词」才沿用 pending 的作用域（项目/期间/类别），
  // 用户改问别的材料或切项目时 pending 一律失效——上一轮待澄清范围绝不串到新问题。
  let chosen = resolvePendingChoice(effectiveText, pending);
  // m18048 §3：澄清选项绑定项目/用户/查询版本。切项目或换用户后提交旧 pending 必须拒绝，
  // 不能用旧 pending 偷偷切回旧项目（原行为 :chosen.projectId 覆盖当前项目），也不能显示旧金额。
  if (chosen && pending) {
    if (pending.projectId != null && pending.projectId !== projectId) chosen = null;
    else if (pending.userId != null && pending.userId !== user.id) chosen = null;
  }
  let out, source, reason;
  if (chosen) {
    out = { intent: chosen.intent };
    source = "pending";
    reason = "user-clarify:" + chosen.key;
    // 作用域一致时保留当前项目（不再覆盖）；chosen.projectId 仅作审计留痕。
  } else {
    ({ out, source, reason } = cfg.shadow
      ? await resolveParseShadow(db, cfg, "query", redacted, { projectId, actorId: user.id })
      : await resolveParse(cfg, "query", redacted));
  }
  const intent = out.intent;
  const originalMetric = intent.metric;
  // 候选重放仍需识别原话中的项目片段，避免把“T3男工”整段当成品名；
  // 但最终项目与多候选阻断必须以用户刚选择的服务端候选为准。
  const ground = groundProjectReference(db, user, effectiveText);
  if (ground && Number.isInteger(ground.start)) {
    // 项目名同时可能被旧解析器吞进 item / 类别判定；掩掉所有已识别项目片段后重跑无 DB 解析器。
    // 多项目原句在候选重放时也必须清洗，否则“T3男工”会被当成品名；最终项目由 projectChoiceId 决定。
    const cleaned = parseQueryIntent(maskProjectMention(effectiveText, ground), todayIso);
    for (const key of QUERY_PROJECT_CLEAN_KEYS) {
      if (key in cleaned) intent[key] = cleaned[key];
    }
    if (intent.item) intent.item = intent.item.replace(/^(?:购买|采购|买进|买入|买|进|购入)/, "") || intent.item;
    if (cleaned.metric === "unresolved" && originalMetric === "project_cost"
      && !cleaned.item && !cleaned.category && !cleaned.supplier && !cleaned.recipient) {
      intent.metric = "project_cost";
    }
    intent.projectId = ground.projectId ?? null;
    intent.project = ground.projectId != null ? null : ground.said;
  } else if (ground) {
    intent.projectId = ground.projectId ?? null;
    intent.project = ground.projectId != null ? null : ground.said;
  }
  if (projectChoiceId != null) {
    intent.projectId = projectChoiceId;
    intent.project = null;
  }
  // m12643：追问继承只在「真追问」时发生，且只继承 item（换口径/换数量时保留上一题的品名）。
  // 独立新问题一律不继承：
  //   - period 不继承 → 默认查全部期间（上一题的日期绝不串到下一题）
  //   - priceSide 不继承 → 口径由本题明文决定（parse 已命中 buy/settle），上一题口径绝不串
  //   - metric/qty/unit 不继承 → 指标/数量/单位由本题决定（用户要求「单位留空直到本题明确指定」）
  // 追问判定：本题没有新品名/新日期/新类别/新关键词，且满足以下任一：
  //   (a) 句首「那/这」或句中含「呢」（「那进货价呢」「那结算价呢」）
  //   (b) 本题给了数量(qty)但没给品名（「三套结算多少钱」——数量已换，品名沿用上一题）
  const isFollowUp = !intent.item && !intent.period && !intent.category && !intent.keyword
    && (/^(那|这)/.test(String(text)) || /呢/.test(String(text)) || !!intent.qty);
  if (isFollowUp && inherit && typeof inherit === "object") {
    if (!intent.item && inherit.item) intent.item = inherit.item;
  }
  // 页面项目是本次会话的上下文：若它已被归档或授权被收回，明确返回 denied。
  // 唯一例外是本轮已明确选中/命中另一个可见项目（含跨项目歧义候选）；不能用失效页面
  // 项目拦截那句明确指向其他项目的查询，也不能借名称探测无权项目的候选。
  let pageProjectAllowed = true;
  if (projectId != null && projectId !== "") {
    try { requireProject(db, user, projectId); }
    catch { pageProjectAllowed = false; }
  }
  const hasResolvedOtherProject = projectChoiceId != null || !!ground?.project || (ground?.allCandidates?.length || 0) > 0;
  if (!pageProjectAllowed && !hasResolvedOtherProject) {
    return {
      metric_code: intent.metric || "unresolved",
      scope: projectScope(projectId, null, intent.metric),
      period_start: null, period_end: null, result_state: "denied",
      value_scaled: null, value_unit: "cent", display: null,
      detail: null, evidence: [], message: "超出项目可见范围，未查询任何金额。",
    };
  }
  // 同句出现两个不同项目、未知项目或同名多候选时，不能取第一个项目的金额。
  // 未知引用优先答 missing；其余给项目候选 clarify，pending 仍走既有项目选择重放。
  if (projectChoiceId == null && ground && (ground.multipleProjects || ground.ambiguousRefs.length || ground.unknownRefs.length)) {
    const firstUnknown = ground.unknownRefs[0];
    if (firstUnknown) {
      const said = firstUnknown.projectId != null ? `项目${firstUnknown.projectId}` : firstUnknown.said;
      return missingProjectAnswer(intent, said, intent.metric);
    }
    return ambiguousProjectAnswer(
      db, user, intent, ground.allCandidates, ground.saidAll || "多个项目", effectiveText,
    );
  }
  // 项目解析：句中明确指定优先，否则用页面当前项目。编号/名称都只在可见项目中解析；
  // 不存在、归档、越权统一为 missing，多个候选统一 clarify，绝不回落页面项目金额。
  let targetProject = projectId;
  if (intent.projectId || intent.project) {
    const ref = intent.projectId ? { projectId: intent.projectId } : { name: intent.project };
    const said = intent.projectId ? `项目${intent.projectId}` : String(intent.project);
    const resolved = resolveProjectReference(db, user, ref);
    if (resolved.project) targetProject = resolved.project.id;
    else if (resolved.hits.length > 1) return ambiguousProjectAnswer(db, user, intent, resolved.hits, said, effectiveText);
    else return missingProjectAnswer(intent, said, intent.metric);
  }
  // m24193 ②：执行前核对「用户明确要求的条件」是否真的变成了取数条件。
  // 句中点了往来方（供应商/收款方/签收人）却没解析出来时，绝不退回「整个项目」的金额。
  if (intent.metric === "flow_keyword" && (intent.supplier || intent.recipient)) intent.metric = "outflow";
  const partyGuard = checkPartyCondition(db, targetProject, text, intent);
  if (partyGuard) {
    partyGuard.pending = partyGuard.pending || null;
    return partyGuard;
  }
  const answer = answerQuery(db, user, { projectId: targetProject, intent, period: period || null });
  // m18048 §3：把当前用户与项目写进 pending，回传时由服务端核对作用域（防跨用户/跨项目重发旧选项）。
  if (answer && answer.pending) {
    answer.pending.userId = user.id;
    answer.pending.projectId = targetProject;
  }
  // m17015：query_answer.metric_code 有 REFERENCES metric_def、result_state 有 CHECK 枚举。
  // 澄清与「无法核对」不新增表枚举：落库时归到 unresolved/ambiguous 与 missing（审计口径），
  // 对外返回仍是真实口径（含 question/options/pending），故这里只影响持久化，不影响用户答案。
  // m18048 §2/§4：澄清类与「无法核对」口径（item_balance / settlement_pending / settlement_reference）
  // 都不新增 metric_def 枚举，落库统一归 unresolved，对外仍保留真实 metric_code / result_state。
  const dbMetric = (String(answer.metric_code || "").startsWith("clarify_") || answer.metric_code === "item_balance"
    || answer.metric_code === "settlement_pending" || answer.metric_code === "settlement_reference"
    || answer.metric_code === "item_reference" || answer.metric_code === "prepay_available") ? "unresolved" : answer.metric_code;
  const dbState = answer.result_state === "clarify" ? "ambiguous" : answer.result_state === "unverifiable" ? "missing" : answer.result_state;
  return tx(db, () => {
    const ri = db.prepare(
      "INSERT INTO llm_run(request_id,user_id,project_id,mode,model_version,prompt_version,input_redacted,intent_json,status,parse_source,fallback_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
    ).run(requestId, user.id, targetProject ?? null, "query", cfg.model_version, cfg.prompt_version, JSON.stringify(redacted), JSON.stringify(intent), answer.result_state === "denied" ? "denied" : "answered", source, reason);
    const runId = Number(ri.lastInsertRowid);
    const ai = db.prepare(
      "INSERT INTO query_answer(run_id,metric_code,scope_json,period_start,period_end,as_of,result_state,value_scaled,value_unit,detail_json) VALUES(?,?,?,?,?,?,?,?,?,?)"
    ).run(runId, dbMetric, JSON.stringify(answer.scope), answer.period_start ?? null, answer.period_end ?? null,
      new Date().toISOString(), dbState, answer.value_scaled ?? null, answer.value_unit ?? null,
      answer.detail ? JSON.stringify(answer.detail) : null);
    const answerId = Number(ai.lastInsertRowid);
    for (const ev of answer.evidence || []) {
      db.prepare("INSERT INTO answer_evidence(answer_id,event_id,source_id,settlement_version_id,invoice_version_id) VALUES(?,?,?,?,?)")
        .run(answerId, ev.event_id ?? null, ev.source_id ?? null, ev.settlement_version_id ?? null, ev.invoice_version_id ?? null);
    }
    audit(db, { requestId, seq: 1, actorId: user.id, projectId: targetProject ?? null, action: "query", objectType: "query_answer", objectKey: String(answerId), after: { metric: answer.metric_code, state: answer.result_state } });
    return { runId, answerId, requestId, parseSource: source, parseReason: reason, modelVersion: cfg.model_version, localMap: map, intent, ...answer };
  });
}








