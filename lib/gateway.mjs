// 模型网关：隔离环境默认本地规则引擎（mock），可配置外部网关。
// 一切出站载荷先经 redactPayload；llm_run 记录脱敏后输入；模型不接触 SQL、不直接写账。
// record 模式→entry_draft（须本人确认）；query 模式→只读 metric_def 参数化查询。
import { randomBytes } from "node:crypto";
import { tx } from "./db.mjs";
import { require, units } from "./money.mjs";
import { requireProject, requireAction, audit } from "./perm.mjs";
import { sensitiveNames, redactPayload } from "./privacy.mjs";
import { parseUtterance, splitSpec } from "./parse.mjs";
import { answerQuery } from "./metrics.mjs";
import { validateLines } from "./pricing.mjs";
import { confirmDraft, confirmLotDraft } from "./draft.mjs";

function err(code) { const e = new Error(code); e.code = code; return e; }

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
  const PARTY_STOP = "(?=成本|单价|多少钱|多少|结算|交付|实付|付款|付|还|结|支|金额|总额|一共|合计|花了|花掉|支出|收入|到账|进货|进价|数量|买了|进了|采购|余额|账户|发票|开票|签收人|收货人|供应商|经手人|收款人|收款方|且|和|以及|，|,|。|\\s|$)";
  const pidM = t.match(/项目\s*(\d+)/);
  if (pidM) intent.projectId = Number(pidM[1]);
  let supM = t.match(new RegExp("供应商\\s*(?!的)([^，,。\\s且和以及]{1,16}?)" + PARTY_STOP));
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
  const rcpM = t.match(new RegExp("(?:签收人|收款人|收货人|经手人)\\s*([^，,。\\s且和以及]{1,12}?)" + PARTY_STOP));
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
  if (intent.recipient) cItem = cItem.replace(new RegExp("签收人\\s*" + escapeRe(intent.recipient)), " ");
  cItem = cItem.replace(/\s+/g, " ").trim();
  // 从清洗串 c 剥掉已抽中的项目/供应商/签收人片段，供后续品名/单位抽取。
  let cc = c;
  if (pidM) cc = cc.replace(/项目\s*\d+/g, " ");
  if (supM) cc = cc.replace(/供应商\s*[^，,。\s且和以及]{2,16}/g, " ");
  if (rcpM) cc = cc.replace(/签收人\s*[^，,。\s且和以及]{2,12}/g, " ");
  cc = cc.replace(/\s+/g, " ").trim();
  // 类别判定用 tNoParty：剥掉供应商/签收人片段，防「验收丁广告」里的「广告」被误当费用分类。
  const tNoParty = t
    .replace(/供应商\s*[^，,。\s且和以及]{2,16}/g, " ")
    .replace(/签收人\s*[^，,。\s且和以及]{2,12}/g, " ");
  // 项目：句中明确指定优先
  const pm = cc.match(/(示例甲地|示例乙地|示例单位)/);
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
  const res = (f.kind === "lot" || f.op)
    ? confirmLotDraft(db, user, { draftId: draft.id, fields: f })
    : confirmDraft(db, user, { draftId: draft.id, fields: f });
  return { ...res, command: "confirmed" };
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
  requireProject(db, user, projectId);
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
  // m14807 #1：句中「记到X / 项目N」指定的目标项目优先于页面项目——
  // 解析出 projectName/projectId 后查库、校验权限，把 draft 锁定到目标项目（而非页面项目），
  // confirmDraft 的 PROJECT_MISMATCH 校验再保证确认时项目不变。无句中项目则沿用页面 projectId。
  let targetProject = projectId;
  const pf = out.fields || {};
  if (pf.projectId) {
    const p = db.prepare("SELECT id FROM project WHERE id=? AND archived=0").get(pf.projectId);
    if (p) targetProject = p.id;
  }
  if (!pf.projectId && pf.projectName) {
    // m21307 §6：项目名不唯一时不得静默挑一个（错项目=红线）——保留页面项目并回候选让用户选。
    const hits = db.prepare("SELECT id,name FROM project WHERE name LIKE ? AND archived=0").all(`%${pf.projectName}%`);
    if (hits.length === 1) targetProject = hits[0].id;
    else if (hits.length > 1) out.fields.projectAmbiguous = { name: pf.projectName, candidates: hits };
  }
  if (targetProject !== projectId) requireProject(db, user, targetProject);
  return tx(db, () => {
    const ri = db.prepare(
      "INSERT INTO llm_run(request_id,user_id,project_id,mode,model_version,prompt_version,input_redacted,intent_json,status,parse_source,fallback_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
    ).run(requestId, user.id, targetProject ?? null, "record", cfg.model_version, cfg.prompt_version, JSON.stringify(redacted), JSON.stringify(out.intent || {}), "parsed", source, reason);
    const runId = Number(ri.lastInsertRowid);
    const fields = { ...out.fields, projectId: targetProject };
    // 付款状态提示：模型可能把原话裁短（「地磅安装，成本1000元，还没付钱」只留「地磅安装」），
    // 故按用户原话先记下口头提示，供 payStatusOf 判定「未付款 vs 付款待核实」。
    if (/未付|没付|赊|欠|还没付|没付钱|未付钱|还没给钱|没有付钱|没结/.test(String(text || ""))) fields.payHint = "unpaid";
    const di = db.prepare("INSERT INTO entry_draft(run_id,owner_id,project_id,fields_json,state) VALUES(?,?,?,?,'editing')")
      .run(runId, user.id, targetProject, JSON.stringify(fields));
    audit(db, { requestId, seq: 1, actorId: user.id, projectId: targetProject, action: "record_draft", objectType: "entry_draft", objectKey: String(di.lastInsertRowid), after: { redacted: true, parse_source: source, parse_reason: reason } });
    // map 仅本地返回给当前用户界面恢复；不写入 llm_run
    return { runId, draftId: Number(di.lastInsertRowid), fields, redactedInput: redacted, localMap: map, requestId, parseSource: source, parseReason: reason, modelVersion: cfg.model_version };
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

export async function queryAsk(db, user, { projectId, text, period, inherit, today, pending }) {
  requireAction(db, user, "query");
  require(text && text.trim().length > 0, "BAD_INPUT");
  const cfg = modelConfig(db);
  const names = sensitiveNames(db);
  const todayIso = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "")) ? today : new Date().toISOString().slice(0, 10);
  const { redacted, map } = redactPayload({ text, today: todayIso }, names);
  const requestId = "llm/" + randomBytes(8).toString("hex");
  // m17015：澄清回传。只有「整句就是一个口径选择词」才沿用 pending 的作用域（项目/期间/类别），
  // 用户改问别的材料或切项目时 pending 一律失效——上一轮待澄清范围绝不串到新问题。
  let chosen = resolvePendingChoice(text, pending);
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
  // 项目解析：句中指定优先，否则用页面当前项目；切换须校验权限
  let targetProject = projectId;
  // m14807：句中「项目4」→ intent.projectId 数字直通（须存在且未归档），权限由 answerQuery 校验。
  if (intent.projectId) {
    const p = db.prepare("SELECT id FROM project WHERE id=? AND archived=0").get(intent.projectId);
    if (p) targetProject = p.id;
  }
  if (intent.project) {
    const p = db.prepare("SELECT id FROM project WHERE name LIKE ? AND archived=0").get(`%${intent.project}%`);
    if (p) targetProject = p.id;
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








