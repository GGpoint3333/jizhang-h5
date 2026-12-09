// 只读预定义指标引擎：与报表同一授权过滤；答案带口径/期间/来源/证据。
// 模型只给意图，取数一律走这里；汇总先过滤权限再求和；回钻按明细权限。
// 历史快照（archive_fact，经试导入核对的只读事实）与实时 posted 合并，口径注明「含历史快照」。
import { requireProject, requireAction, isFullScope, canSeeDoc, canSeeBalance } from "./perm.mjs";
import { units } from "./money.mjs";

function err(code) { const e = new Error(code); e.code = code; return e; }
const fmt = (cent) => (cent / 100).toFixed(2);
function shanghaiBusinessDate(value) {
  const text = value == null ? "" : String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  // SQLite CURRENT_TIMESTAMP 是无时区的 UTC；不能让运行机器的本地时区把它误当本地时间。
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text)
    ? text.replace(" ", "T") + "Z" : text;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(date);
    const get = (type) => parts.find((p) => p.type === type)?.value;
    const y = get("year"), m = get("month"), d = get("day");
    return y && m && d ? `${y}-${m}-${d}` : "";
  } catch {
    return "";
  }
}

// 历史事实：ISO 日期才可参与期间过滤；非 ISO（如「2015年11月30日」待核年份）只在无期间约束时计入。
// dimensionKey=null → 该指标全部维度；'' → 仅总表维度。
function archiveFacts(db, projectId, metric, dimensionKey, range) {
  const rows = dimensionKey === null
    ? db.prepare("SELECT id, source_id, dimension_key, date_text, amount_text, unit, quality FROM archive_fact WHERE project_id=? AND metric=?").all(projectId, metric)
    : db.prepare("SELECT id, source_id, dimension_key, date_text, amount_text, unit, quality FROM archive_fact WHERE project_id=? AND metric=? AND dimension_key=?").all(projectId, metric, dimensionKey);
  return rows.filter((r) => {
    // m19642 线上回归：调用方会传 range=null 表示「只看有没有历史记录」，不能再读 range.start。
    if (!range || (!range.start && !range.end)) return true;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date_text || "")) return false;
    if (range.start && r.date_text < range.start) return false;
    if (range.end && r.date_text > range.end) return false;
    return true;
  });
}
const archiveSum = (rows) => rows.reduce((s, r) => s + units(r.amount_text), 0);
const archiveEvidence = (rows) => rows.filter((r) => r.source_id != null).map((r) => ({ source_id: r.source_id }));
const HIST = "（含历史快照）";

function periodRange(intent, period) {
  // 句中期间优先；否则页面期间；都没有→全部期间
  const p = intent.period || period;
  if (!p) return { start: null, end: null, label: "全部期间" };
  // 「截至…」是从最早到期末的累计口径，不是 y/m/d 当天或整月区间。
  // 只有 asOf 标记走这一分支；普通年月日行为完全不变。
  if (p.asOf && p.year) {
    const m = p.month ? String(p.month).padStart(2, "0") : null;
    if (p.month && p.day) {
      const d = String(p.day).padStart(2, "0");
      return { start: null, end: `${p.year}-${m}-${d}`, label: `截至 ${p.year}年${p.month}月${p.day}日` };
    }
    if (p.month) {
      const last = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
      return { start: null, end: `${p.year}-${m}-${String(last).padStart(2, "0")}`, label: `截至 ${p.year}年${p.month}月` };
    }
    return { start: null, end: `${p.year}-12-31`, label: `截至 ${p.year}年` };
  }
  // 「日」粒度（P0②）：2025年11月4日 → 精确到当天
  if (p.year && p.month && p.day) {
    const m = String(p.month).padStart(2, "0");
    const d = String(p.day).padStart(2, "0");
    return { start: `${p.year}-${m}-${d}`, end: `${p.year}-${m}-${d}`, label: `${p.year}年${p.month}月${p.day}日` };
  }
  if (p.year && p.month) {
    const m = String(p.month).padStart(2, "0");
    const last = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
    return { start: `${p.year}-${m}-01`, end: `${p.year}-${m}-${String(last).padStart(2, "0")}`, label: `${p.year}年${p.month}月` };
  }
  if (p.year) return { start: `${p.year}-01-01`, end: `${p.year}-12-31`, label: `${p.year}年` };
  // 相对时间词（今天/上周/上个月…）由 gateway.relPeriod 直接给出起止与可读标签。
  if (p.start || p.end) return { start: p.start || null, end: p.end || null, label: p.label || `${p.start || "起"} ~ ${p.end || "今"}` };
  return { start: null, end: null, label: "全部期间" };
}

function dateFilter(alias, range, col = "business_date") {
  const clauses = [], params = [];
  if (range.start) { clauses.push(`${alias}.${col}>=?`); params.push(range.start); }
  if (range.end) { clauses.push(`${alias}.${col}<=?`); params.push(range.end); }
  return { sql: clauses.length ? " AND " + clauses.join(" AND ") : "", params };
}

// 单位别名（m10900 第1步「查询与明细同一筛选口径」）：同一计量单位在明细里可能存「平方/平方米/平」，
// 口语又常说「一平/一平方」。只做精确等值过滤会漏查，必须按等价类匹配。
const UNIT_ALIASES = {
  "平方米": ["平方米", "平方", "平", "m2", "㎡"],
  "平方": ["平方", "平方米", "平", "m2", "㎡"],
  "平": ["平", "平方", "平方米", "m2", "㎡"],
  "支": ["支", "只"],
  "只": ["只", "支"],
  // m18048 §2：公斤/千克同为质量单位，是合法别名；「个/块」「米/卷」无等价关系，见下方注释。
  "公斤": ["公斤", "千克", "kg", "KG"],
  "千克": ["千克", "公斤", "kg", "KG"],
};
// m18048 §2 可审查的单位字典：只有下列单位可被「多少X」显式指定后分桶核算。
// 等价类见 UNIT_ALIASES；「个/块」「米/卷」不在同一等价类，显式问「多少个」不能拿「块」充数。
const EXPLICIT_QTY_UNITS = new Set(["米", "平方米", "平方", "平", "公斤", "千克", "吨", "方", "袋", "包",
  "个", "块", "支", "只", "张", "卷", "桶", "箱", "盒", "套", "台", "班", "人"]);
function unitAliases(u) {
  const s = String(u ?? "").trim();
  if (!s) return null;
  return UNIT_ALIASES[s] || [s];
}
function unitMatches(rowUnit, wanted) {
  const al = unitAliases(wanted);
  if (!al) return true;
  return al.includes(String(rowUnit ?? "").trim());
}
// 明细行的「计价单位」可能落在三处：实物单位 unit、计价数量单位 priced_unit、单价所属单位 price_unit。
// 查「X 多少钱一平方」时必须三者一起看，否则「5 个按 2.4 平方计价」的行会被当成「不是按平方计价」漏掉。
function unitMatchesAny(row, wanted) {
  const al = unitAliases(wanted);
  if (!al) return true;
  return [row.unit, row.priced_unit, row.price_unit]
    .some((u) => al.includes(String(u ?? "").trim()));
}
// 「日期无匹配」判定：同一对象在**不限期间**时是否有记录，用于区分「日期没有这笔」与「根本没这个品名」。
// m13441：品名匹配必须支持「查询词包含存储品名」的反向命中。账本里材料常以短名入库
// （item_name=「电表」、spec 空或=「三相四线」），用户却用长词「三相四线电表」查询；
// 旧 SQL `item_name LIKE '%三相四线电表%'` 永远不命中，而「电表」能命中 → 同一条记录长词查不到。
// 同时保留规格区分力：若明细记了 spec=「单相」，查「三相四线电表」不得混算进来。
function itemMatches(name, spec, query) {
  const n = String(name || "").trim();
  const s = String(spec || "").trim();
  const q = String(query || "").trim();
  if (!q) return false;
  // UI1206、YJV22、DN100 等字母数字型号是强区分标记。查询明确带标记而品名/规格
  // 都没有该标记时，不能走「短品名无规格 → 全部命中」的回退，否则会把其他型号汇总进来。
  const modelTokens = q.toUpperCase().match(/[A-Z]+\d+[A-Z0-9._/-]*|\d+[A-Z]+[A-Z0-9._/-]*/g) || [];
  const storedModel = `${n} ${s}`.toUpperCase();
  if (modelTokens.some((token) => !storedModel.includes(token))) return false;
  if (n === q) return true;
  if (n && n.includes(q)) return true;       // 短查询「电表」命中长品名
  if (s && s.includes(q)) return true;       // 查询词落在规格里
  if (n && q.includes(n) && q.length > n.length) {
    const extra = q.replace(n, "");          // 长查询多出的部分（应是规格描述）
    if (!s) return true;                     // 短品名无规格 → 命中（无法区分规格，歧义另行提示）
    if (s.includes(extra)) return true;      // 规格与查询补充一致
    if (extra.includes(s)) return true;
    return false;                            // 规格冲突 → 排除，防止「单相」混进「三相四线」
  }
  return false;
}
// 在 itemMatches 命中的行里做规格区分的二次筛选：
//  - 仅当查询词比存储品名更长（含规格描述，如「单相电表」「三相四线电表」）时启用；
//  - 启用后，若存在 spec 非空且匹配的行，只保留这些明确规格行（防「单相」混进「三相四线」）；
//  - 找不到明确规格匹配时，回退到 spec 空的行（修复长词查不到，但短名查询不启用、仍合并全部规格）。
function filterItemRows(rows, query) {
  const matched = rows.filter((r) => itemMatches(r.item_name, r.spec, query));
  const q = String(query || "").trim();
  let extendSpec = false;
  for (const r of matched) {
    const n = String(r.item_name || "").trim();
    if (n && q.includes(n) && q.length > n.length) { extendSpec = true; break; }
  }
  if (extendSpec) {
    const withSpec = matched.filter((r) => String(r.spec || "").trim());
    if (withSpec.length) return withSpec;
  }
  return matched;
}
// 实时明细取数：放宽 SQL 预过滤（name/spec 双向 LIKE），再用 filterItemRows 精确判定。
// 供 item_cost / item_qty / unit_price 共用，保证三个指标的品名口径一致。
function liveItemRows(db, projectId, item, range) {
  const df = dateFilter("e", range);
  const rows = db.prepare(
    "SELECT i.id, i.item_name, i.spec, i.unit, i.priced_qty_hundredth, i.priced_unit, i.price_unit, " +
    "i.qty_hundredth, i.buy_unit_cent, i.settle_unit_cent, i.line_cost_cent, i.line_settle_cent, " +
    "i.recipient, " +
    "e.id AS event_id, e.business_date, d.id AS doc_id, d.recorder, d.description, d.business_no, d.counterparty " +
    "FROM item_line i JOIN ledger_event e ON e.id=i.event_id JOIN business_doc d ON d.id=e.doc_id " +
    "WHERE e.project_id=? AND e.state='posted' AND (i.item_name LIKE ? OR i.spec LIKE ? OR ? LIKE '%'||i.item_name||'%' OR ? LIKE '%'||i.spec||'%')" + df.sql
  ).all(projectId, `%${item}%`, `%${item}%`, item, item, ...df.params);
  return filterItemRows(rows, item);
}

// m14807：仅按供应商/签收人筛选、无具体品名时的取数——取项目全部已过账明细行（含 counterparty/recipient 列），
// 之后由 filterByParty 按 party 二次过滤。
function liveAllItemRows(db, projectId, range) {
  const df = dateFilter("e", range);
  return db.prepare(
    "SELECT i.id, i.item_name, i.spec, i.unit, i.priced_qty_hundredth, i.priced_unit, i.price_unit, " +
    "i.qty_hundredth, i.buy_unit_cent, i.settle_unit_cent, i.line_cost_cent, i.line_settle_cent, " +
    "i.recipient, " +
    "e.id AS event_id, e.business_date, d.id AS doc_id, d.recorder, d.description, d.business_no, d.counterparty " +
    "FROM item_line i JOIN ledger_event e ON e.id=i.event_id JOIN business_doc d ON d.id=e.doc_id " +
    "WHERE e.project_id=? AND e.state='posted'" + df.sql
  ).all(projectId, ...df.params);
}

// m14807：供应商/签收人筛选——按 business_doc.counterparty（供应商）与 item_line.recipient（签收人）二次过滤实时明细行。
// 不带筛选时不过滤（回归保护：普通查账不受影响）。供应商名/签收人名按「查询词包含存储值 或 存储值包含查询词」宽松匹配，
// 兼容「验收丁广告」（存储）vs 问句写「验收丁」等缩写场景。
function filterByParty(rows, intent) {
  const sup = String(intent?.supplier || "").trim();
  const rcp = String(intent?.recipient || "").trim();
  if (!sup && !rcp) return rows;
  return rows.filter((r) => {
    if (sup) {
      const stored = String(r.counterparty || "").trim();
      if (!stored) return false;
      if (!stored.includes(sup) && !sup.includes(stored)) return false;
    }
    if (rcp) {
      const stored = String(r.recipient || "").trim();
      if (!stored) return false;
      if (!stored.includes(rcp) && !rcp.includes(stored)) return false;
    }
    return true;
  });
}
// 不限期间判断该品名是否有任何实时记录（用于区分「日期无匹配」与「品名不存在」）。
function itemLiveExists(db, projectId, item, unit) {
  const rows = db.prepare(
    "SELECT i.item_name, i.spec, i.unit, i.priced_unit, i.price_unit FROM item_line i JOIN ledger_event e ON e.id=i.event_id " +
    "WHERE e.project_id=? AND e.state='posted' AND (i.item_name LIKE ? OR i.spec LIKE ? OR ? LIKE '%'||i.item_name||'%' OR ? LIKE '%'||i.spec||'%')"
  ).all(projectId, `%${item}%`, `%${item}%`, item, item);
  return filterItemRows(rows, item).some((r) => !unit || unitMatchesAny(r, unit));
}
function existsIgnoringRange(db, projectId, item, unit) {
  if (itemLiveExists(db, projectId, item, unit)) return true;
  const hist = db.prepare(
    "SELECT dimension_key, unit FROM archive_fact WHERE project_id=? AND metric IN('unit_price_buy','unit_price_settle','item_cost','item_qty') AND dimension_key LIKE ?"
  ).all(projectId, `${item}%`);
  // dimension_key 的「品名|单位」部分才是权威口径；unit 列存的是「元/支」这类带金额描述，不能直接比。
  return hist.some((r) => {
    const byKey = String((r.dimension_key || "").split("|")[1] ?? "").trim();
    if (!unit) return true;
    if (byKey) return unitAliases(unit).includes(byKey);
    return unitMatches(r.unit, unit);
  });
}
const DATE_MISS = "该材料账上有记录，但指定期间内没有匹配（日期无匹配）。可放宽日期或到流水账核对";

// 无年份日期（「11月4日」）按当年解析若落空，提示账上同月同日的实际年份——
// 否则用户会以为「没记过账」，而其实那笔记在别的年份（m10900 实测：男工 11月4日 实为 2025-11-04）。
function nearDateHint(db, projectId, item, range) {
  if (!range || !range.start || range.start !== range.end) return "";
  const md = range.start.slice(5);
  if (!/^\d{2}-\d{2}$/.test(md)) return "";
  const live = db.prepare(
    "SELECT i.item_name, i.spec, e.business_date FROM item_line i JOIN ledger_event e ON e.id=i.event_id " +
    "WHERE e.project_id=? AND e.state='posted' AND (i.item_name LIKE ? OR i.spec LIKE ? OR ? LIKE '%'||i.item_name||'%' OR ? LIKE '%'||i.spec||'%') AND substr(e.business_date,6)=?"
  ).all(projectId, `%${item}%`, `%${item}%`, item, item, md);
  const hit = filterItemRows(live, item)[0];
  if (hit) return `；账上同月同日有一笔 ${hit.business_date} 的「${item}」记录，若指的是那笔请写全年份`;
  const hist = db.prepare(
    "SELECT date_text FROM archive_fact WHERE project_id=? AND dimension_key LIKE ? AND substr(date_text,6)=? LIMIT 1"
  ).get(projectId, `${item}%`, md);
  if (hist?.date_text) return `；历史快照里同月同日有一笔 ${hist.date_text} 的「${item}」记录，若指的是那笔请写全年份`;
  return "";
}

// 主入口：intent={metric,category?,item?,unit?,project?}；返回统一答案形状。
export function answerQuery(db, user, { projectId, intent, period }) {
  const metric = intent.metric || "unresolved";
  const range = periodRange(intent, period);
  const scope = { projectId: projectId ?? null, project: projectId ? db.prepare("SELECT name FROM project WHERE id=?").get(projectId)?.name : null, period: range.label, metric };

  // 项目授权：无授权→denied（超出可见范围）
  if (projectId) {
    try { requireProject(db, user, projectId); } catch { return denied(metric, scope, range, "超出可见范围"); }
  }
  requireAction(db, user, "query");

  switch (metric) {
    case "project_cost": return projectCost(db, user, projectId, scope, range);
    case "category_cost": return categoryCost(db, user, projectId, intent, scope, range);
    case "item_reference": return itemReference(db, user, projectId, intent, scope, range);
    case "prepay_available": return prepayAvailable(db, user, projectId, intent, scope, range);
    case "item_cost": return itemCost(db, user, projectId, intent, scope, range);
    case "item_qty": return itemQty(db, user, projectId, intent, scope, range);
    case "outflow": return outflow(db, user, projectId, intent, scope, range);
    case "settlement_unpaid": return settlementUnpaid(db, user, projectId, intent, scope, range);
    // m18048 §4：两种此前缺失的结算口径，必须分开——独立待确认单（尚未确认）与已确认结算上的未确认参考额。
    case "settlement_pending": return settlementPending(db, user, projectId, intent, scope, range);
    case "settlement_reference": return settlementReference(db, user, projectId, intent, scope, range);
    case "clarify_cost_vs_paid": return clarifyCostVsPaid(projectId, intent, scope, range);
    case "clarify_settle": return clarifySettle(projectId, intent, scope, range);
    case "clarify_qty_vs_cost": return clarifyQtyVsCost(projectId, intent, scope, range);
    case "item_balance": return itemBalance(db, user, projectId, intent, scope, range);
    case "unit_price": return unitPrice(db, user, projectId, intent, scope, range);
    case "settlement": return settlementMetric(db, user, projectId, intent, scope, range);
    case "invoice_paid": return invoicePaid(db, user, projectId, scope, range);
    case "supplier_paid": return supplierPaid(db, user, projectId, scope, range);
    case "managed_balance": return managedBalance(db, user, projectId, scope, range);
    case "cost_breakdown": return costBreakdown(db, user, projectId, scope, range);
    case "settlement_pay": return settlementPayThree(db, user, projectId, scope, range);
    case "flow_keyword": return flowKeyword(db, user, projectId, intent, scope, range);
    case "draft_status": return draftStatus(db, user, projectId, intent, scope, range);
    default: return { metric_code: "unresolved", scope, period_start: range.start, period_end: range.end, result_state: "ambiguous", value_unit: "none",
      detail: [{ option: "project_cost", title: "项目已确认成本" }, { option: "category_cost", title: "项目分类成本" }, { option: "settlement", title: "已确认结算额" }, { option: "invoice_paid", title: "票上登记支付" }, { option: "managed_balance", title: "实际账户余额" }],
      evidence: [], message: "有多种账务含义，请选择口径" };
  }
}

function denied(metric, scope, range, message) {
  return { metric_code: metric, scope, period_start: range.start, period_end: range.end, result_state: "denied", value_unit: "cent", detail: null, evidence: [], message };
}
function missing(metric, scope, range, message) {
  return { metric_code: metric, scope, period_start: range.start, period_end: range.end, result_state: "missing", value_unit: "cent", detail: null, evidence: [], message };
}

// 项目成本：posted cost 分摊合计（含冲销负数）+ 历史快照 cost 事实；现场角色无项目汇总权→denied。
function projectCost(db, user, projectId, scope, range) {
  if (!projectId) return missing("project_cost", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("project_cost", scope, range, "权限不足：无项目汇总权");
  const df = dateFilter("e", range);
  const row = db.prepare(
    "SELECT coalesce(sum(l.amount_cent),0) AS n FROM posted_allocation l JOIN ledger_event e ON e.id=l.event_id WHERE l.project_id=? AND l.basis='cost'" + df.sql
  ).get(projectId, ...df.params);
  const evidence = db.prepare(
    "SELECT DISTINCT e.id AS event_id FROM posted_allocation l JOIN ledger_event e ON e.id=l.event_id WHERE l.project_id=? AND l.basis='cost'" + df.sql + " LIMIT 200"
  ).all(projectId, ...df.params);
  const hist = archiveFacts(db, projectId, "cost", "", range);
  const histCent = archiveSum(hist);
  if (row.n === 0 && evidence.length === 0 && histCent === 0 && hist.length === 0) return missing("project_cost", scope, range, `当前资料不足，无法统计${scope.project || "该项目"}成本`);
  const total = row.n + histCent;
  return { metric_code: "project_cost", scope, period_start: range.start, period_end: range.end, result_state: "value", value_scaled: total, value_unit: "cent", detail: hist.length ? [{ history_cent: histCent, history_count: hist.length }] : null, evidence: [...evidence, ...archiveEvidence(hist)], message: `${scope.project || "项目"}已确认成本合计 ${fmt(total)} 元${hist.length ? HIST : ""}` };
}

// 按材料名聚合成本（item_cost）：匹配实时 item_line.line_cost_cent + 历史快照 archive_fact metric='item_cost'（dimension_key=品名）。
// 与 unit_price 不同：这里返回成本金额（期间内该材料计入成本合计），不是单价。
// m24193 ①：未确认参考额（品名/工种维度）。与 item_cost（采购成本）分开：
// 成本看 line_cost_cent，参考额看 line_settle_cent（总额）或 settle_unit_cent×计价数量。
// 确认状态由 events 的结算/审批决定，这里只输出「未确认」口径，已确认金额走 settlement。
function itemReference(db, user, projectId, intent, scope, range) {
  if (!projectId) return missing("item_reference", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("item_reference", scope, range, "权限不足：无项目汇总权");
  const item = intent.item;
  if (!item && !(intent.supplier || intent.recipient)) return missing("item_reference", scope, range, "请指定材料或工种（例如「男工」「铜电线」）");
  const rows = (item ? liveItemRows(db, projectId, item, range) : liveAllItemRows(db, projectId, range))
    .filter((r) => canSeeDoc(db, user, { id: r.doc_id, recorder: r.recorder }));
  const visible = filterByParty(rows, intent);
  const refOf = (r) => {
    if (r.line_settle_cent != null) return r.line_settle_cent;
    const qty = r.priced_qty_hundredth != null ? r.priced_qty_hundredth : r.qty_hundredth;
    if (r.settle_unit_cent != null && qty != null) return Math.round((r.settle_unit_cent * qty) / 100);
    return 0;
  };
  const live = visible.filter((r) => refOf(r) > 0);
  scope.item = item || null;
  if (live.length === 0) {
    return missing("item_reference", scope, range,
      item ? `账上暂无「${item}」的结算参考额：可能未登记结算价，或已并入已确认结算（可问「已确认结算」）` : "账上暂无未确认的结算参考额");
  }
  const total = live.reduce((s, r) => s + refOf(r), 0);
  const partyParts = [];
  if (intent.supplier) partyParts.push(`供应商${intent.supplier}`);
  if (intent.recipient) partyParts.push(`签收人${intent.recipient}`);
  const label = item || partyParts.join(" · ");
  return {
    metric_code: "item_reference", scope, period_start: range.start, period_end: range.end,
    result_state: "value", value_scaled: total, value_unit: "cent",
    state: "未确认",
    display: `${fmt(total)} 元`,
    detail: live.map((r) => ({ item: r.item_name || item, date: r.business_date, reference: fmt(refOf(r)), state: "未确认", business_no: r.business_no, doc_id: r.doc_id, event_id: r.event_id, source: "实时流水" })),
    evidence: live.map((r) => ({ event_id: r.event_id })),
    message: `${scope.project}「${label}」未确认参考额 ${fmt(total)} 元（状态：未确认，命中 ${live.length} 笔；不含已确认结算）`,
  };
}

// m25923：预付款可用额 = 已付出的预付款中尚未被核销/抵扣掉的部分（v_prepay_paid.unapplied_cent）。
// 只统计 kind='pay_only' 且带分类的付款现金行（v_prepay_paid 基于 posted_cash）；
// 若用户点名供应商，则按业务单对手方过滤。金额单位：分。
function prepayAvailable(db, user, projectId, intent, scope, range) {
  if (!projectId) return missing("prepay_available", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("prepay_available", scope, range, "权限不足：无项目汇总权");
  const partySql = intent.supplier ? " AND d.counterparty LIKE ?" : "";
  const df = dateFilter("e", range);
  // m27015 D1：无期间词时才回答「当前可抵扣余额」。v_prepay_paid 只保存当前关联；
  // payment_link 的解除是 DELETE，且没有解除业务生效日，无法可靠重建过去某日期的期末余额。
  // 因此有期间时绝不能把「期间内付款、现在仍未核销」当成该期间期末余额。
  if (range.start || range.end) {
    const params = [projectId, ...df.params];
    if (intent.supplier) params.push(`%${intent.supplier}%`);
    const paidRows = db.prepare(
      "SELECT c.id AS cash_line_id, c.event_id, (-c.amount_cent) AS paid_cent, e.business_date, " +
      "d.business_no, d.counterparty FROM posted_cash c " +
      "JOIN ledger_event e ON e.id=c.event_id JOIN business_doc d ON d.id=e.doc_id " +
      "WHERE c.project_id=? AND e.is_prepay=1 AND c.amount_cent<0" + df.sql + partySql +
      " ORDER BY e.business_date, e.id"
    ).all(...params);
    const periodNewCent = paidRows.reduce((s, r) => s + (r.paid_cent || 0), 0);
    if (intent.supplier) scope.supplier = intent.supplier;
    const asOf = range.end || range.start;
    return {
      metric_code: "prepay_available", scope, period_start: range.start, period_end: range.end,
      result_state: "unverifiable", value_unit: "cent",
      complete: false, coverage: "historical_balance_unverifiable",
      balance_basis: "as_of_unverifiable", as_of: asOf,
      period_new_cent: periodNewCent, period_new_count: paidRows.length,
      period_new_basis: "posted_prepay_payments_in_period_gross",
      detail: paidRows.map((r) => ({
        date: r.business_date, counterparty: r.counterparty,
        paid_cent: r.paid_cent, paid: fmt(r.paid_cent),
        business_no: r.business_no, cash_line_id: r.cash_line_id, event_id: r.event_id,
        source: "期间内已入账预付付款（新增发生额，不是期末可抵扣余额）",
      })),
      evidence: paidRows.map((r) => ({ event_id: r.event_id, cash_line_id: r.cash_line_id })),
      message: `${scope.project}${intent.supplier ? `（供应商${intent.supplier}）` : ""} ${scope.period || "该期间"} ` +
        `截至 ${asOf} 的预付款可抵扣余额无法核实：系统缺少完整的核销/解除业务生效时间，不能用当前剩余或“期间内付款且现在未核销”代替历史期末余额。` +
        `另可核对期间内新增预付付款 ${fmt(periodNewCent)} 元（${paidRows.length} 笔，按原预付付款流水汇总，未扣核销）；该数不是期末可抵扣余额，本答案不提供可用余额`,
    };
  }
  const params = [projectId];
  if (intent.supplier) params.push(`%${intent.supplier}%`);
  const rows = db.prepare(
    "SELECT p.cash_line_id, p.event_id, p.unapplied_cent, e.business_date, e.payee, d.business_no, d.counterparty " +
    "FROM v_prepay_paid p JOIN ledger_event e ON e.id=p.event_id JOIN business_doc d ON d.id=e.doc_id " +
    "WHERE p.project_id=? AND p.unapplied_cent>0" + partySql + " ORDER BY e.business_date, e.id"
  ).all(...params);
  const visible = rows.filter((r) => canSeeDoc(db, user, { id: null }));
  if (visible.length === 0) {
    return missing("prepay_available", scope, range,
      `${scope.project || "该项目"} 当前没有可抵扣的预付款余额（预付款都已核销，或本项目未登记预付款）`);
  }
  const total = visible.reduce((s, r) => s + r.unapplied_cent, 0);
  if (intent.supplier) scope.supplier = intent.supplier;
  return {
    metric_code: "prepay_available", scope, period_start: range.start, period_end: range.end,
    result_state: "value", value_scaled: total, value_unit: "cent",
    complete: true, coverage: "current_unapplied", balance_basis: "current", as_of: null,
    display: `${fmt(total)} 元`,
    detail: visible.map((r) => ({ date: r.business_date, counterparty: r.counterparty, available: fmt(r.unapplied_cent), available_cent: r.unapplied_cent, business_no: r.business_no, cash_line_id: r.cash_line_id, event_id: r.event_id, source: "当前预付款未核销余额" })),
    evidence: visible.map((r) => ({ event_id: r.event_id, cash_line_id: r.cash_line_id })),
    message: `${scope.project}${intent.supplier ? `（供应商${intent.supplier}）` : ""} 当前未核销预付余额 ${fmt(total)} 元（命中 ${visible.length} 笔，已扣除当前有效核销关联）；这是当前可抵扣余额，不是任意历史时点余额`,
  };
}

function itemCost(db, user, projectId, intent, scope, range) {  if (!projectId) return missing("item_cost", scope, range, "请先选择项目");
  const item = intent.item;
  const hasParty = !!(intent.supplier || intent.recipient);
  if (!item && !hasParty) return missing("item_cost", scope, range, "请指定材料品名");
  if (!isFullScope(db, user)) return denied("item_cost", scope, range, "权限不足：无项目汇总权");
  const df = dateFilter("e", range);
  // m13441：品名匹配统一走 liveItemRows（含「查询词包含存储品名」的反向命中 + 规格区分），
  // 否则「三相四线电表」（明细存 item_name=「电表」/spec=「三相四线」）查不到，「电表」却能查到。
  // m14807：仅供应商/签收人筛选、无具体品名时，取该项目全部已过账明细行，再按 party 过滤。
  const rows = item ? liveItemRows(db, projectId, item, range) : liveAllItemRows(db, projectId, range);
  const visible = filterByParty(rows.filter((r) => canSeeDoc(db, user, { id: r.doc_id, recorder: r.recorder })), intent);
  // 历史快照（dimension_key=品名）
  const hist = item ? archiveFacts(db, projectId, "item_cost", item, range) : [];
  const histCent = archiveSum(hist);
  // 历史旧账流水名目兜底：材料成本若未进 item_cost 事实/实时 item_line，但原始流水账里
  // 该名目有支出（如「铸铁地沟盖板20个 2200 元」），按名目聚合支出金额视为该材料历史成本。
  // 仅按供应商/签收人筛选（无品名）时不查历史名目（无法按品名 LIKE）。
  const flow = item ? db.prepare(
    "SELECT af.id, af.source_id, af.dimension_key, af.date_text, af.amount_text, sr.raw_json FROM archive_fact af JOIN source_row sr ON sr.id=af.source_id " +
    "WHERE af.project_id=? AND af.metric='flow_item' AND sr.raw_json LIKE ?" +
    " AND (af.date_text IS NULL OR (af.date_text BETWEEN ? AND ?))"
  ).all(projectId, `%"name":"%${item}%`, range.start ?? "0000-01-01", range.end ?? "9999-12-31") : [];
  const flowRows = flow.map((r) => {
    let raw = {}; try { raw = JSON.parse(r.raw_json || "{}"); } catch {}
    const isIn = (r.dimension_key || "").startsWith("收入");
    const cents = isIn ? units(String(r.amount_text)) : -units(String(r.amount_text));
    return { id: r.id, source_id: r.source_id, date_text: r.date_text, name: raw.name || "", cat: raw.cat || "", cents };
  }).filter((r) => r.cents < 0).map((r) => ({ ...r, abs: Math.abs(r.cents) })); // 只取支出名目（成本视角）
  const flowCent = flowRows.reduce((s, r) => s + r.abs, 0);
  const liveCent = visible.reduce((s, r) => s + (r.line_cost_cent || 0), 0);
  // 先回填 scope.item（即使暂无数据，也要反映「已按该材料继承/解析」这一口径，供追问核对与前端展示）。
  scope.item = item;
  // m14807：展示标签——有品名用品名；仅按供应商/签收人筛选时用「供应商X·签收人Y」。
  const partyParts = [];
  if (intent.supplier) partyParts.push(`供应商${intent.supplier}`);
  if (intent.recipient) partyParts.push(`签收人${intent.recipient}`);
  const label = item || partyParts.join(" · ");
  if (visible.length === 0 && hist.length === 0 && flowRows.length === 0) {
    // m10900 第2步：区分「日期无匹配」与「品名/记录不存在」，两种修复动作不同。
    // 仅 party 筛选无品名时，跳过按品名的 exists/nearDate 判断（无法按品名 LIKE）。
    if (item && existsIgnoringRange(db, projectId, item, null)) return missing("item_cost", scope, range, `「${item}」${DATE_MISS}${nearDateHint(db, projectId, item, range)}`);
    if (item) return missing("item_cost", scope, range, `账上暂无「${item}」的成本记录：品名可能不符，或该材料尚未入账。可换个品名/规格再查，或到流水账核对`);
    return missing("item_cost", scope, range, `账上暂无${partyParts.join("、")}的成本记录：可能筛选词不符，或该供应商/签收人尚未入账。可换个写法再查`);
  }
  // 命中记录但明细未保存成本（历史整包口径/早期入账）：不能当 0 元，明确告知「明细缺成本」。
  const costless = visible.filter((r) => (r.line_cost_cent ?? 0) === 0).length;
  const total = liveCent + histCent + flowCent;
  const evidence = [...visible.map((r) => ({ event_id: r.event_id })), ...archiveEvidence(hist), ...flowRows.map((r) => ({ source_id: r.source_id }))];
  // 来源透明化（m09371 ①）：detail 返回**逐条记录数组**（日期/规格/来源/金额），
  // 前端可点开明细核对每条组成，不再只给汇总数字。命中笔数 = live+hist+flow。
  const detail = [
    ...visible.map((r) => ({ item: r.item_name || item, spec: r.spec || "", date: r.business_date, cost: fmt(r.line_cost_cent || 0), doc_id: r.doc_id, event_id: r.event_id, business_no: r.business_no, source: "实时流水" })),
    ...hist.map((r) => ({ item, spec: "", date: r.date_text, cost: r.amount_text, history: true, source: "历史快照", source_id: r.source_id })),
    ...flowRows.map((r) => ({ item: r.name || item, spec: "", date: r.date_text, cost: fmt(r.abs), history: true, source: "历史旧账名目", source_id: r.source_id })),
  ];
  const hitCount = visible.length + hist.length + flowRows.length;
  const costNote = costless > 0 ? `；其中 ${costless} 笔明细未保存成本（按原话金额入账，建议回记账页补明细）` : "";
  return { metric_code: "item_cost", scope, period_start: range.start, period_end: range.end, result_state: "value", value_scaled: total, value_unit: "cent",
    detail, evidence,
    message: `${scope.project}「${label}」成本合计 ${fmt(total)} 元（命中 ${hitCount} 笔${(hist.length || flowRows.length) ? "，含历史快照" : ""}${costNote}）` };
}

function categoryCost(db, user, projectId, intent, scope, range) {
  if (!projectId) return missing("category_cost", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("category_cost", scope, range, "权限不足：无项目汇总权");
  // m19642 §2C：「材料」是集合口径（小料 + 防水费用 + 防水辅助材料），显式单类别仍是单类别。
  const wantedNames = (intent.categorySet && intent.categorySet.length
    ? intent.categorySet.filter(Boolean)
    : (intent.category ? [intent.category] : []));
  if (!wantedNames.length) return missing("category_cost", scope, range, "请指定费用类别");
  const found = [];
  for (const name of wantedNames) {
    const cat = db.prepare("SELECT id,name FROM category WHERE project_id=? AND (name=? OR code=?)").get(projectId, name, name);
    if (cat) found.push(cat);
  }
  if (found.length === 0) {
    if (intent.categorySet && intent.categorySet.length) {
      // 集合口径在本项目一个类别都对不上：列出实际可选类别让用户挑，绝不静默给 0 或「资料不足」。
      const all = db.prepare("SELECT name FROM category WHERE project_id=? ORDER BY id").all(projectId).map((r) => r.name);
      return { metric_code: "category_cost", scope, period_start: range.start, period_end: range.end,
        result_state: "need_input", value_unit: "none",
        message: `本项目没有「材料」口径下的类别（${intent.categorySet.join("、")}）。可选类别：${all.join("、")}，请指定要查的类别或品名。`,
        detail: all.map((n) => ({ category: n })), evidence: [] };
    }
    return missing("category_cost", scope, range, "无此费用类别");
  }
  const ids = found.map((c) => c.id);
  const ph = ids.map(() => "?").join(",");
  const theLabel = intent.categorySet && intent.categorySet.length ? `材料（${found.map((c) => c.name).join("、")}）` : `「${found[0].name}」`;
  const df = dateFilter("e", range);
  const row = db.prepare(
    "SELECT coalesce(sum(l.amount_cent),0) AS n FROM posted_allocation l JOIN ledger_event e ON e.id=l.event_id WHERE l.project_id=? AND l.basis='cost' AND l.category_id IN (" + ph + ")" + df.sql
  ).get(projectId, ...ids, ...df.params);
  const evidence = db.prepare(
    "SELECT DISTINCT e.id AS event_id, d.business_no AS business_no FROM posted_allocation l JOIN ledger_event e ON e.id=l.event_id JOIN business_doc d ON d.id=e.doc_id WHERE l.project_id=? AND l.basis='cost' AND l.category_id IN (" + ph + ")" + df.sql + " ORDER BY e.business_date, e.id LIMIT 200"
  ).all(projectId, ...ids, ...df.params);
  scope.category = found.map((c) => c.name).join("、");
  if (intent.categorySet && intent.categorySet.length) scope.categorySet = found.map((c) => c.name);
  // 历史快照同口径（dimension_key=类别名）；无数据与经核实为零必须区分：实时+历史都无证据→missing
  const hist = found.flatMap((c) => archiveFacts(db, projectId, "cost", c.name, range));
  const histCent = archiveSum(hist);
  if (evidence.length === 0 && hist.length === 0) {
    // m10900 第2步：类别成本同样要区分「日期无匹配」与「该类目根本没记过账」。
    const anyLive = ids.some((id) => db.prepare(
      "SELECT 1 FROM posted_allocation l WHERE l.project_id=? AND l.basis='cost' AND l.category_id=? LIMIT 1"
    ).get(projectId, id));
    const anyHist = found.some((c) => archiveFacts(db, projectId, "cost", c.name, null).length > 0);
    if ((anyLive || anyHist) && (range.start || range.end)) {
      return missing("category_cost", scope, range, `${theLabel}该类别账上有记录，但指定期间内没有匹配（日期无匹配）。可放宽日期或到流水账核对`);
    }
    return missing("category_cost", scope, range, `当前资料不足，无法统计${scope.project || "该项目"}${theLabel}成本`);
  }
  const total = row.n + histCent;
  return { metric_code: "category_cost", scope, period_start: range.start, period_end: range.end, result_state: "value", value_scaled: total, value_unit: "cent", detail: hist.length ? [{ history_cent: histCent, history_count: hist.length }] : null, evidence: [...evidence, ...archiveEvidence(hist)], message: `${scope.project}${theLabel}成本合计 ${fmt(total)} 元${hist.length ? HIST : ""}` };
}

// 材料采购数量：「铸铁地沟盖板一共买了几个」→ 聚合该材料数量（历史 item_qty 事实 + 实时 item_line.qty_hundredth）。
function itemQty(db, user, projectId, intent, scope, range) {
  if (!projectId) return missing("item_qty", scope, range, "请先选择项目");
  const item = intent.item;
  if (!item) return missing("item_qty", scope, range, "请指定材料品名");
  if (!isFullScope(db, user)) return denied("item_qty", scope, range, "权限不足：无项目汇总权");
  // 实时：item_line 数量百分位求和（同品名，m13441 统一品名匹配口径）
  const allRows = liveItemRows(db, projectId, item, range).filter((r) => r.qty_hundredth != null);
  // m18048 §2：显式问「多少<单位>」时，只要该单位是字典里的已知单位就严格分桶核算；
  // 「米 vs 卷」「个 vs 块」无换算关系，不能混加，也不能互相充数（S2-2/S2-2b/S2-7）。
  // 「几个」（无显式单位、intent.unit=null）仍保留旧口径：不过滤单位，兼容 B6 历史事实
  // （铸铁地沟盖板 20 块问「买了几个」→ 20 个）。
  const wanted = intent.unit && EXPLICIT_QTY_UNITS.has(intent.unit) ? intent.unit : null;
  const liveRows = wanted ? allRows.filter((r) => unitMatches(r.unit, wanted)) : allRows;
  const excludedRows = wanted ? allRows.filter((r) => !unitMatches(r.unit, wanted)) : [];
  const visible = liveRows.filter((r) => canSeeDoc(db, user, { id: r.doc_id, recorder: r.recorder }));
  const visibleExcluded = excludedRows.filter((r) => canSeeDoc(db, user, { id: r.doc_id, recorder: r.recorder }));
  // 历史：metric='item_qty'（dimension_key=品名 或 品名|单位）
  const histAll = archiveFacts(db, projectId, "item_qty", null, range).filter((r) => (r.dimension_key || "").startsWith(item));
  const histUnit = (r) => r.unit || (r.dimension_key.split("|")[1] ?? "");
  const hist = wanted ? histAll.filter((r) => unitMatches(histUnit(r), wanted)) : histAll;
  const histExcluded = wanted ? histAll.filter((r) => !unitMatches(histUnit(r), wanted)) : [];
  if (visible.length === 0 && hist.length === 0) {
    const other = visibleExcluded.length + histExcluded.length;
    return missing("item_qty", scope, range,
      other > 0
        ? `该期间没有可按「${wanted}」核算的${scope.project || "本项目"}「${item}」记录（另有 ${other} 笔其他单位，不能换算成${wanted}）`
        : `当前资料不足，无法统计${scope.project || "该项目"}「${item}」数量`);
  }
  // 历史数量：amount_text 是数量（可能两位小数），用 units 拿百分位再累加；实时数量也是百分位。
  const liveQty = visible.reduce((s, r) => s + (r.qty_hundredth || 0), 0);
  const histQty = hist.reduce((s, r) => s + units(r.amount_text), 0);
  const totalQty = liveQty + histQty; // 百分位
  scope.item = item;
  const detail = [
    ...visible.map((r) => ({ date: r.business_date, unit: r.unit, qty: fmt(r.qty_hundredth), doc_id: r.doc_id, business_no: r.business_no })),
    ...hist.map((r) => ({ date: r.date_text, unit: histUnit(r), qty: r.amount_text, history: true, source_id: r.source_id })),
    // 未计入的其他单位也列出来（带说明），用户能看到「另有 2 卷」而不是被悄悄丢掉。
    ...visibleExcluded.map((r) => ({ date: r.business_date, unit: r.unit, qty: fmt(r.qty_hundredth), doc_id: r.doc_id, business_no: r.business_no, excluded: true, message: `未计入（单位 ${r.unit || "未填"}，与「${wanted}」不可换算）` })),
    ...histExcluded.map((r) => ({ date: r.date_text, unit: histUnit(r), qty: r.amount_text, history: true, source_id: r.source_id, excluded: true, message: `未计入（单位 ${histUnit(r) || "未填"}，与「${wanted}」不可换算）` })),
  ];
  // 数量展示：整数不带小数，非整数保留两位
  const qtyStr = totalQty % 100 === 0 ? String(totalQty / 100) : (totalQty / 100).toFixed(2);
  // 未计入汇总（按单位分组，便于「另有 2 卷未计入」这类说明）。
  const exMap = new Map();
  for (const r of [...visibleExcluded, ...histExcluded]) {
    const u = (r.unit || histUnit(r) || "未填").trim();
    const q = r.qty_hundredth != null ? r.qty_hundredth : units(r.amount_text);
    exMap.set(u, (exMap.get(u) || 0) + q);
  }
  const exStr = [...exMap.entries()].map(([u, q]) => `${q % 100 === 0 ? q / 100 : (q / 100).toFixed(2)} ${u}`).join("、");
  return { metric_code: "item_qty", scope, period_start: range.start, period_end: range.end, result_state: "value", value_scaled: totalQty, value_unit: wanted || "qty",
    display: `${qtyStr} ${wanted || ""}`.trim(), display_unit: wanted || "",
    detail, evidence: [...visible.map((r) => ({ event_id: r.event_id })), ...archiveEvidence(hist)],
    message: `${scope.project}「${item}」合计 ${qtyStr}${wanted ? " " + wanted : ""}${exStr ? `（另有 ${exStr} 未计入：单位不同不换算）` : ""}${hist.length ? HIST : ""}` };
}

// m17015：先澄清再取数（规格 m17015 第二节）。返回 result_state="clarify"，
// 带 question/options/pending；前端把 pending 原样回传，queryAsk 只接受「整句就是选择词」。
function clarifyResult(metricCode, scope, range, question, options, pending, extra = {}) {
  return {
    metric_code: metricCode, scope, period_start: range.start, period_end: range.end,
    result_state: "clarify", value_unit: "none", question, options, pending,
    detail: options.map((o) => ({ option: o.key, title: o.title })),
    evidence: [], message: question, ...extra,
  };
}

// 期间口语（「本月材料成本」）——只用中文期间词，不把日期区间塞进问句。
function periodWord(intent, range) {
  const lb = String(range.label || "");
  if (lb.includes("本月")) return "本月";
  if (lb.includes("上月")) return "上月";
  if (lb.includes("上周")) return "上周";
  if (lb.includes("本周")) return "本周";
  if (lb.includes("今天")) return "今天";
  if (lb.includes("昨天")) return "昨天";
  return "";
}

// 「材料费花了多少」：成本 vs 实际付款，未约定口径时必须先问（B-qry-05）。
function clarifyCostVsPaid(projectId, intent, scope, range) {
  const w = periodWord(intent, range);
  const cat = intent.category || intent.categorySet ? "材料" : "";
  const q = `你要查${w}${cat}成本，还是${w}实际付款？`;
  return clarifyResult("clarify_cost_vs_paid", scope, range, q,
    [{ key: "cost", title: `${w}${cat}成本`, text: "成本" }, { key: "paid", title: `${w}实际付款`, text: "实付" }],
    { kind: "cost_vs_paid", projectId, period: { start: range.start, end: range.end, label: range.label }, category: intent.category || null, categorySet: intent.categorySet || null, options: ["cost", "paid"] });
}

// 「还有多少钱没结算」：四个结算口径必须分开问、分开答（m19642 §2）。
// 待确认（confirmed=0 的参考额）/ 已确认（confirmed 合计）/ 已确认未付（confirmed−关联付款）/
// 未确认参考额（已确认版本上的 reference_cent）。四者不能相加、不能互相顶替。
function clarifySettle(projectId, intent, scope, range) {
  const q = "你要查哪个结算口径：待确认结算、已确认结算、已确认未付款，还是未确认参考额？";
  return clarifyResult("clarify_settle", scope, range, q,
    [{ key: "settlement_pending", title: "待确认结算", text: "待确认结算" },
      { key: "settlement", title: "已确认结算", text: "已确认结算" },
      { key: "settlement_unpaid", title: "已确认未付款", text: "已确认未付" },
      { key: "settlement_reference", title: "未确认参考额", text: "未确认参考额" }],
    { kind: "settle", projectId, period: { start: range.start, end: range.end, label: range.label }, category: intent.category || null,
      options: ["settlement_pending", "settlement", "settlement_unpaid", "settlement_reference"] });
}

// m18048 §2：「铜电线买了多少」（无单位）不能静默报无单位数量或成本金额，先澄清要数量还是金额。
function clarifyQtyVsCost(projectId, intent, scope, range) {
  const item = intent.item || null;
  const q = item ? `「${item}」是要查采购数量，还是采购成本金额？` : "你是要查采购数量，还是采购成本金额？";
  if (item) scope.item = item;
  return clarifyResult("clarify_qty_vs_cost", scope, range, q,
    [{ key: "qty", title: "采购数量", text: "数量" }, { key: "cost", title: "采购成本金额", text: "成本" }],
    { kind: "qty_vs_cost", projectId, period: { start: range.start, end: range.end, label: range.label }, category: intent.category || null,
      item, options: ["qty", "cost"] });
}

// m18048 §2：库存余额（「还剩多少米」）——本系统没有库存/领用/出库链路，采购数量≠结存数量，
// 明确告知无法核实余额，禁止把采购数量当余额返回。
function itemBalance(db, user, projectId, intent, scope, range) {
  const item = intent.item || null;
  if (item) scope.item = item;
  const msg = item
    ? `「${item}」的结存余额无法核实：本系统只记录采购数量，没有库存/领用/出库链路，不能把采购数量当作剩余数量。`
    : "结存余额无法核实：本系统只记录采购数量，没有库存/领用/出库链路，不能把采购数量当作剩余数量。";
  return { metric_code: "item_balance", scope, period_start: range.start, period_end: range.end, result_state: "unverifiable",
    value_unit: "none", detail: [], evidence: [], message: msg };
}

// 实际付款汇总（m17015 B-qry-18）：只认真实付款现金行，按业务日期过滤；
// 不含收入、不含账户间转账（transfer 只是资金搬家，不是支出）。
function outflow(db, user, projectId, intent, scope, range) {
  if (!projectId) return missing("outflow", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("outflow", scope, range, "权限不足：无项目汇总权");
  const df = dateFilter("e", range);
  // m19642 §2C：材料实际付款同样按集合口径（小料/防水费用/防水辅助材料）过滤。
  const payNames = (intent.categorySet && intent.categorySet.length ? intent.categorySet : (intent.category ? [intent.category] : [])).filter(Boolean);
  const catSql = payNames.length ? " AND cat.name IN (" + payNames.map(() => "?").join(",") + ")" : "";
  // m24193 ②/④：往来方（供应商=业务单对手方；收款人/签收人=事件的 payee）在取数层落实；
  // 两者同时给出时为「且」关系；未给出时不过滤（回归保护）。
  const partyParams = [];
  let partySql = "";
  if (intent.supplier) { partySql += " AND d.counterparty LIKE ?"; partyParams.push(`%${intent.supplier}%`); }
  if (intent.recipient) { partySql += " AND e.payee LIKE ?"; partyParams.push(`%${intent.recipient}%`); }
  const params = [projectId, ...df.params, ...payNames, ...partyParams];
  // 付款分类记在 allocation(basis='payment') 的明细行上（cash_line 没有 category_id），
  // 所以按 posted_allocation 汇总；金额为正表示实际付出。
  const rows = db.prepare(
    "SELECT e.id AS event_id, d.id AS doc_id, d.business_no, e.business_date, e.kind, e.payee, d.counterparty, cat.name AS category, l.amount_cent " +
    "FROM posted_allocation l JOIN ledger_event e ON e.id=l.event_id JOIN business_doc d ON d.id=e.doc_id " +
    "JOIN category cat ON cat.project_id=l.project_id AND cat.id=l.category_id " +
    "WHERE l.project_id=? AND l.basis='payment' AND l.amount_cent>0 " +
    "AND e.kind IN('expense','pay_only','advance')" + df.sql + catSql + partySql + " ORDER BY e.business_date, e.id"
  ).all(...params);
  const visible = rows.filter((r) => canSeeDoc(db, user, { id: r.doc_id }));
  if (visible.length === 0) {
    return missing("outflow", scope, range, `${scope.project || "该项目"} ${range.label} 没有实际付款记录（不含收入与账户间转账）`);
  }
  const total = visible.reduce((s, r) => s + r.amount_cent, 0);
  return {
    metric_code: "outflow", scope, period_start: range.start, period_end: range.end,
    result_state: "value", value_scaled: total, value_unit: "cent",
    display: `${fmt(total)} 元`, detail: visible.map((r) => ({ date: r.business_date, value: fmt(r.amount_cent), category: r.category, business_no: r.business_no })),
    evidence: visible.map((r) => ({ event_id: r.event_id })),
    message: `${scope.project} ${range.label} 实际付款合计 ${fmt(total)} 元（命中 ${visible.length} 笔，按付款业务日期，不含收入与账户间转账）`,
  };
}

// 已确认未付的历史快照核对。archive_fact 没有期间类型、覆盖范围或逐笔付款关联，
// 因此只有 source_id、类别、日期、金额都能与 latest_settlement 明确对应时才允许去重；
// 其余记录只作为「待核历史资料」，绝不加入实时未付小计。跨批次同维度/日期/金额也只标记
// 疑似重复，不擅自判定为同一张单。非 ISO 日期在有期间约束时不能被静默排除。
function settlementArchiveForUnpaid(db, projectId, category, range, liveRows) {
  const rows = db.prepare(
    "SELECT a.id, a.source_id, a.dimension_key, a.date_text, a.amount_text, a.unit, a.quality, " +
    "sr.batch_id, sb.file_name FROM archive_fact a " +
    "LEFT JOIN source_row sr ON sr.id=a.source_id LEFT JOIN source_batch sb ON sb.id=sr.batch_id " +
    "WHERE a.project_id=? AND a.metric='settlement' ORDER BY a.id"
  ).all(projectId);
  const bounded = Boolean(range.start || range.end);
  const relevant = [];
  let outsideCount = 0;
  let unknownDateCount = 0;
  for (const r0 of rows) {
    const r = { ...r0, amount_cent: null, date_status: "in_period" };
    if (category && r.dimension_key !== "" && r.dimension_key !== category) continue;
    if (bounded) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(r.date_text || "")) {
        if ((range.start && r.date_text < range.start) || (range.end && r.date_text > range.end)) {
          outsideCount++;
          continue;
        }
      } else {
        // 无法证明它在期间外：保留为覆盖边界不明资料，不能像 archiveFacts 那样静默丢弃。
        r.date_status = "unknown";
        unknownDateCount++;
      }
    }
    try { r.amount_cent = units(r.amount_text); } catch { r.amount_cent = null; }
    const sameSourceLive = liveRows.filter((l) => l.source_id === r.source_id
      && r.dimension_key === l.category
      && r.date_text === l.effective_date
      && r.amount_cent != null && r.amount_cent === (l.confirmed_cent || 0));
    if (sameSourceLive.length === 1) r.status = "matched_live";
    else r.status = "unresolved";
    relevant.push(r);
  }
  const unresolved = relevant.filter((r) => r.status === "unresolved");
  const matched = relevant.filter((r) => r.status === "matched_live");
  const groupsMap = new Map();
  for (const r of unresolved) {
    const key = JSON.stringify([r.dimension_key, r.date_text, r.amount_text, r.unit]);
    if (!groupsMap.has(key)) groupsMap.set(key, []);
    groupsMap.get(key).push(r.id);
  }
  const duplicateGroups = [...groupsMap.values()].filter((ids) => ids.length > 1);
  const totalRows = unresolved.filter((r) => r.dimension_key === "");
  const categoryRows = unresolved.filter((r) => r.dimension_key !== "");
  const coverageOverlap = totalRows.length > 0 && (totalRows.length > 1 || categoryRows.length > 0);
  const observedCent = unresolved.reduce((s, r) => s + (r.amount_cent || 0), 0);
  return { rows: relevant, unresolved, matched, outsideCount, unknownDateCount,
    invalidAmountCount: unresolved.filter((r) => r.amount_cent == null).length,
    duplicateGroups, coverageOverlap, observedCent };
}

// 已确认未付款（m17015 B-qry-15）＝ latest_settlement.confirmed_cent − 明确关联到该结算的付款。
// 没有关联记录时不得用全项目付款冲减；未确认参考额（reference_cent）一律不计入。
function settlementUnpaid(db, user, projectId, intent, scope, range) {
  if (!projectId) return missing("settlement_unpaid", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("settlement_unpaid", scope, range, "权限不足：无项目汇总权");
  const df = dateFilter("v", range, "effective_date");
  const catSql = intent.category ? " AND cat.name=?" : "";
  const params = [projectId, ...df.params, ...(intent.category ? [intent.category] : [])];
  const rows = db.prepare(
    "SELECT s.id AS settlement_id, s.project_id, v.id AS version_id, v.source_id, cat.name AS category, v.confirmed_cent, v.reference_cent, v.effective_date, v.created_at AS version_created_at, " +
    // m18048 §4.2：关联付款必须与被关联结算同项目——跨项目关联（schema 只校验存在）不得冲减本项目欠款。
    "(SELECT coalesce(sum(sp.linked_cent),0) FROM settlement_payment sp JOIN cash_line cl ON cl.id=sp.cash_line_id WHERE sp.settlement_id=s.id AND cl.project_id=s.project_id) AS linked_cent, " +
    "(SELECT count(*) FROM settlement_payment sp JOIN cash_line cl ON cl.id=sp.cash_line_id WHERE sp.settlement_id=s.id AND cl.project_id=s.project_id) AS link_count " +
    "FROM latest_settlement v JOIN settlement s ON s.id=v.settlement_id " +
    "JOIN category cat ON cat.project_id=s.project_id AND cat.id=s.category_id " +
    "WHERE s.project_id=?" + df.sql + catSql + " ORDER BY v.effective_date, s.id"
  ).all(...params);
  const confirmed = rows.reduce((s, r) => s + (r.confirmed_cent || 0), 0);
  // 历史期间不能只检查「当前 latest 仍落在期间内」的结算：期末后新增的 rev2 可能把
  // 一笔 11 月结算改到 12 月，使它从 rows 中消失。必须读取同项目/类别的全部版本，
  // 只要期末后的新版本或其前一版本与查询期间相关，就不能把剩余集合当成期末完整集合。
  const allVersions = range.end ? db.prepare(
    "SELECT s.id AS settlement_id, v.id AS version_id, v.revision, v.effective_date, " +
    "v.created_at AS version_created_at, cat.name AS category " +
    "FROM settlement s JOIN settlement_version v ON v.settlement_id=s.id " +
    "JOIN category cat ON cat.project_id=s.project_id AND cat.id=s.category_id " +
    "WHERE s.project_id=?" + catSql + " ORDER BY s.id, v.revision, v.id"
  ).all(projectId, ...(intent.category ? [intent.category] : [])) : [];
  const versionGroups = new Map();
  for (const v of allVersions) {
    const id = Number(v.settlement_id);
    if (!versionGroups.has(id)) versionGroups.set(id, []);
    versionGroups.get(id).push(v);
  }
  const dateInHistoricalRange = (date) => Boolean(date) &&
    (!range.start || String(date) >= range.start) && String(date) <= range.end;
  const historicalRewriteIds = new Set();
  // 关联/审计检查只覆盖「当前仍在期间」或「期末后修订可能改变期间归属」的结算。
  // 若期末前版本已经合法移出期间，则它不属于该历史期间，不能因更晚的无关解除被毒化。
  const historicalSettlementIds = new Set(rows.map((r) => Number(r.settlement_id)));
  for (const [settlementId, versions] of versionGroups) {
    for (let i = 0; i < versions.length; i++) {
      const v = versions[i];
      const createdDate = v.version_created_at == null ? "" : shanghaiBusinessDate(v.version_created_at);
      if (createdDate && createdDate <= range.end) continue;
      const previous = i > 0 ? versions[i - 1] : null;
      const currentRelevant = dateInHistoricalRange(v.effective_date);
      const previousRelevant = previous ? dateInHistoricalRange(previous.effective_date) : false;
      const unknownDateRelevant = !v.effective_date && (!previous || !previous.effective_date);
      if (currentRelevant || previousRelevant || unknownDateRelevant) {
        historicalRewriteIds.add(settlementId);
        historicalSettlementIds.add(settlementId);
      }
    }
  }
  const hist = settlementArchiveForUnpaid(db, projectId, intent?.category || null, range, rows);
  const archiveUnresolved = hist.unresolved;
  const archiveObservedCent = hist.invalidAmountCount === 0 ? hist.observedCent : null;
  const archiveMeta = {
    archivePendingCount: archiveUnresolved.length,
    archiveObservedCent,
    archiveDuplicateGroups: hist.duplicateGroups.length,
    archiveCoverageUncertain: hist.coverageOverlap || hist.duplicateGroups.length > 0,
    archiveUnknownDateCount: hist.unknownDateCount,
    archiveMatchedCount: hist.matched.length,
  };
  // 有未能证明去重的历史资料时，总待核笔数/金额不可确定：顶层 pending* 置 null，
  // 避免把「实时待核 0」误报成「全部待核 0」；实时与历史观察值分别保留。
  const pendingRows = rows.filter((r) => (r.confirmed_cent || 0) > 0 && (r.link_count || 0) === 0);
  const verifiableRows = rows.filter((r) => (r.link_count || 0) > 0);
  const livePendingCent = pendingRows.reduce((s, r) => s + (r.confirmed_cent || 0), 0);
  const totalPendingCount = archiveUnresolved.length > 0 ? null : pendingRows.length;
  const totalPendingCent = archiveUnresolved.length > 0 ? null : livePendingCent;
  const detail = [
    ...rows.map((r) => ({
      category: r.category, confirmed: fmt(r.confirmed_cent), paid: fmt(r.linked_cent),
      confirmed_cent: r.confirmed_cent, linked_cent: r.linked_cent,
      date: r.effective_date, settlement_id: r.settlement_id, source_id: r.source_id,
      pending: (r.link_count || 0) === 0 && (r.confirmed_cent || 0) > 0,
      message: r.link_count === 0 && (r.confirmed_cent || 0) > 0 ? "未登记关联付款，无法核对该笔已确认未付" : "",
    })),
    ...archiveUnresolved.map((r) => ({
      category: r.dimension_key || "项目总额", confirmed: r.amount_text,
      confirmed_cent: r.amount_cent, date: r.date_text, effective_date: r.date_text,
      history: true, source_id: r.source_id, batch_id: r.batch_id, file_name: r.file_name,
      pending: true, pending_archive: true,
      pending_reason: r.date_status === "unknown"
        ? "历史日期无法解析，不能确认是否属于本期间，且无逐笔付款关联"
        : "历史确认结算快照无法与实时结算逐笔去重，也无逐笔付款关联",
      message: "历史资料待核：未加入可核对未付小计",
    })),
  ];
  const archiveEvidenceRows = [...hist.unresolved, ...hist.matched];
  const archiveWarning = archiveUnresolved.length === 0 ? "" :
    `另有 ${archiveUnresolved.length} 条历史确认结算资料无法与实时记录逐笔去重或核对付款` +
    `${archiveObservedCent == null ? "，金额原文无法全部解析" : `（原始确认额观察合计 ${fmt(archiveObservedCent)} 元，未去重、未计入）`}` +
    `${hist.duplicateGroups.length ? `；发现 ${hist.duplicateGroups.length} 组同类别/日期/金额的跨来源重复快照，观察合计不是去重后的待核金额` : ""}` +
    `${hist.coverageOverlap ? "；项目总额快照与分类快照可能覆盖同一范围，不能相加" : ""}` +
    `${hist.unknownDateCount ? `；其中 ${hist.unknownDateCount} 条日期无法解析或无法判断期间，未被静默排除` : ""}`;
  const answerEvidence = [
    ...rows.map((r) => ({ settlement_version_id: r.version_id })),
    ...archiveEvidenceRows.map((r) => ({ source_id: r.source_id })),
  ];
  // 取出所选实时结算的全部原始关联（包括会被项目过滤排除的脏关联）。现金业务日在 ledger_event，
  // created_at 是补录/关联写入时点；二者不能互相替代，也不能由当前关联表反推历史版本。
  const settlementIds = [...historicalSettlementIds];
  let linkRows = [];
  if (settlementIds.length > 0) {
    const placeholders = settlementIds.map(() => "?").join(",");
    linkRows = db.prepare(
      "SELECT sp.id AS link_id, sp.settlement_id, sp.cash_line_id, sp.linked_cent, sp.created_at, " +
      "c.amount_cent AS cash_amount_cent, c.project_id AS cash_project_id, " +
      "e.project_id AS event_project_id, e.state AS cash_state, e.business_date AS cash_business_date " +
      "FROM settlement_payment sp JOIN cash_line c ON c.id=sp.cash_line_id " +
      "JOIN ledger_event e ON e.id=c.event_id " +
      `WHERE sp.settlement_id IN (${placeholders}) ORDER BY sp.id`
    ).all(...settlementIds);
  }
  const cashIds = [...new Set(linkRows.map((l) => Number(l.cash_line_id)))];
  const cashUsed = new Map();
  if (cashIds.length > 0) {
    const placeholders = cashIds.map(() => "?").join(",");
    const totals = db.prepare(
      `SELECT cash_line_id, COALESCE(SUM(linked_cent),0) AS linked_cent FROM settlement_payment ` +
      `WHERE cash_line_id IN (${placeholders}) GROUP BY cash_line_id`
    ).all(...cashIds);
    for (const r of totals) cashUsed.set(Number(r.cash_line_id), Number(r.linked_cent || 0));
  }
  const currentLinkedCent = linkRows.reduce((sum, l) => sum + Number(l.linked_cent || 0), 0);
  const verifiableConfirmedCent = verifiableRows.reduce((s, r) => s + (r.confirmed_cent || 0), 0);
  const verifiableLinkedCent = verifiableRows.reduce((s, r) => s + (r.linked_cent || 0), 0);
  const observedMeta = {
    confirmedCent: confirmed, confirmed_cent: confirmed,
    currentLinkedCent, observedLinkedCent: currentLinkedCent,
    verifiableConfirmedCent, verifiableLinkedCent,
  };
  const pendingMeta = {
    pendingCount: totalPendingCount, pendingCent: totalPendingCent,
    livePendingCount: pendingRows.length, livePendingCent, ...archiveMeta,
  };
  // 脏数据识别不受期间限制：即使是全部期间，也不能把超额分配、未过账/非流出/跨项目的关联当成有效核销。
  // 现金容量按该 cash_line 在所有结算上的关联总和计算，不能只看当前结算或当前项目。
  const dirtyLink = linkRows.find((l) => {
    const settlementId = Number(l.settlement_id);
    const settlementProjectId = Number(rows.find((r) => Number(r.settlement_id) === settlementId)?.project_id ?? projectId);
    const usedAll = cashUsed.get(Number(l.cash_line_id)) ?? Number(l.linked_cent || 0);
    return l.cash_state !== "posted" || Number(l.cash_amount_cent) >= 0 ||
      Number(l.cash_project_id) !== settlementProjectId || Number(l.event_project_id) !== settlementProjectId ||
      usedAll > -Number(l.cash_amount_cent);
  });
  if (dirtyLink) {
    return {
      metric_code: "settlement_unpaid", scope, period_start: range.start, period_end: range.end,
      result_state: "unverifiable", value_unit: "cent", detail,
      complete: false, coverage: "insufficient_links",
      ...pendingMeta, ...observedMeta, evidence: answerEvidence,
      message: "结算付款关联存在现金未过账、非向外付款、跨项目或同一现金关联合计超过实际流出额等数据不一致，无法给出确定的已确认未付金额；不得报 0 或完整。",
    };
  }
  // 期末之后新增的结算版本可能追溯改写同一 effective_date 的确认额；期末之后删除关联
  // 也不会在 settlement_payment 留下行。当前 latest_settlement + 当前关联无法还原期末快照，
  // 必须降级，不能用「现在完整」冒充「期末完整」。日期统一按中国业务日解释。
  const historicalVersionRewriteCount = historicalRewriteIds.size;
  let historicalUnlinkCount = 0;
  if (range.end && settlementIds.length > 0) {
    const selected = new Set(settlementIds);
    const unlinkAudits = db.prepare(
      "SELECT id, before_json, created_at FROM audit_log " +
      "WHERE project_id=? AND action='unlink_settlement_payment' AND object_type='settlement_payment' ORDER BY id"
    ).all(projectId);
    historicalUnlinkCount = unlinkAudits.filter((row) => {
      const createdDate = row.created_at == null ? "" : shanghaiBusinessDate(row.created_at);
      if (createdDate && createdDate <= range.end) return false;
      // 无法判断审计时间或 before 内容时，不能证明它与所选结算无关，按历史不可重建处理。
      try {
        const before = JSON.parse(row.before_json || "null");
        if (before?.settlementId == null) return true;
        return selected.has(Number(before.settlementId));
      } catch {
        return true;
      }
    }).length;
  }
  if (historicalVersionRewriteCount > 0 || historicalUnlinkCount > 0) {
    return {
      metric_code: "settlement_unpaid", scope, period_start: range.start, period_end: range.end,
      result_state: "unverifiable", value_scaled: null, value_unit: "cent", detail,
      complete: false, coverage: "historical_balance_unverifiable",
      ...pendingMeta, ...observedMeta,
      historicalVersionRewriteCount,
      historicalUnlinkCount,
      evidence: answerEvidence,
      message: "所选结算在期末后发生过版本修订或付款关联解除，当前记录不能证明期末时的确认额与关联状态；" +
        "不能用追溯版本或当前关联重算并报确定的历史未付金额。已确认额和当前关联观察值仅作审计线索保留。",
    };
  }
  // 截至/历史期末（有 range.end）时，只有能由当前记录同时证明「现金业务日不晚于期末」和
  // 「关联写入日不晚于期末」的关联，才允许参与该历史时点的确定余额。created_at 为空不可证明。
  // 这只是对仍存在的关联记录的期末前证据检查；更早期的删除/修订由上方审计与版本时间检查兜底，
  // 但仍不声称恢复了完整的历史关联快照。
  const historicalUnprovable = range.end ? linkRows.filter((l) => {
    const cashDate = l.cash_business_date == null ? "" : String(l.cash_business_date);
    const linkedDate = l.created_at == null ? "" : shanghaiBusinessDate(l.created_at);
    return !(cashDate && cashDate <= range.end && linkedDate && linkedDate <= range.end);
  }) : [];
  if (historicalUnprovable.length > 0) {
    return {
      metric_code: "settlement_unpaid", scope, period_start: range.start, period_end: range.end,
      result_state: "unverifiable", value_scaled: null, value_unit: "cent", detail,
      complete: false, coverage: "historical_balance_unverifiable",
      ...pendingMeta, ...observedMeta,
      historicalUnverifiableCount: historicalUnprovable.length,
      evidence: answerEvidence,
      message: "历史期间的付款关联/补录时点无法完整重建，不能用当前余额或期后付款冲减历史余额；" +
        "所选结算存在无法证明在期末前已生效的付款关联，因此不给出确定的历史未付金额，也不声称 complete=true。" +
        "已确认额和当前关联观察值仅作审计线索保留。",
    };
  }
  if (confirmed === 0) {
    // m24193 ③：历史快照有确认额、但没有逐笔付款关联时，不能报「没有已确认结算」，也不能报 0。
    // 期间外 ISO 快照已排除；非 ISO/覆盖边界不明的记录必须保留为待核，不能静默消失。
    if (archiveUnresolved.length > 0) {
      const amountText = archiveObservedCent == null
        ? "金额原文无法完整解析"
        : `原始确认额观察合计 ${fmt(archiveObservedCent)} 元（未去重，不是未付金额）`;
      return {
        metric_code: "settlement_unpaid", scope, period_start: range.start, period_end: range.end,
        result_state: "unverifiable", value_unit: "cent", detail,
        complete: false, coverage: "insufficient_links",
        pendingCount: null, pendingCent: null,
        livePendingCount: 0, livePendingCent: 0, ...archiveMeta,
        evidence: archiveEvidenceRows.map((r) => ({ source_id: r.source_id })),
        message: `存在历史确认结算快照，${amountText}，但快照没有逐笔付款关联，无法核对「已确认未付」；不用 0 代替，也不拿全项目付款冲减。${archiveWarning}`,
      };
    }
    return missing("settlement_unpaid", scope, range, "该期间没有已确认结算记录");
  }
  if (verifiableRows.length === 0) {
    return {
      metric_code: "settlement_unpaid", scope, period_start: range.start, period_end: range.end,
      result_state: "unverifiable", value_unit: "cent", detail,
      complete: false, coverage: "insufficient_links",
      pendingCount: totalPendingCount, pendingCent: totalPendingCent,
      livePendingCount: pendingRows.length, livePendingCent, ...archiveMeta,
      evidence: answerEvidence, message:
        `已确认结算 ${fmt(confirmed)} 元，但未登记与该结算关联的付款，无法核对「已确认未付」；不能改用全项目付款冲减，未确认参考额也不算欠款。${archiveWarning}`,
    };
  }
  // 逐张数据一致性：单张关联付款超过其确认额即数据不一致，无法给出确定金额。
  const brokenRow = verifiableRows.find((r) => (r.linked_cent || 0) > (r.confirmed_cent || 0));
  if (brokenRow) {
    return {
      metric_code: "settlement_unpaid", scope, period_start: range.start, period_end: range.end,
      result_state: "unverifiable", value_unit: "cent", detail,
      complete: false, coverage: "insufficient_links",
      pendingCount: totalPendingCount, pendingCent: totalPendingCent,
      livePendingCount: pendingRows.length, livePendingCent, ...archiveMeta,
      evidence: answerEvidence,
      message: `「${brokenRow.category}」的关联付款 ${fmt(brokenRow.linked_cent)} 元大于其已确认结算 ${fmt(brokenRow.confirmed_cent)} 元，数据不一致，无法给出已确认未付金额。${archiveWarning}`,
    };
  }
  const rest = verifiableConfirmedCent - verifiableLinkedCent;
  if (pendingRows.length > 0 || archiveUnresolved.length > 0) {
    const pendingList = pendingRows.map((r) => `${r.category}（${fmt(r.confirmed_cent)} 元）`).join("、");
    const livePendingText = pendingRows.length === 0 ? "" :
      `另有 ${pendingRows.length} 笔实时已确认结算待核对、缺付款关联资料（${pendingList}，确认额合计 ${fmt(livePendingCent)} 元）未计入本小计；其 ${fmt(livePendingCent)} 元不能与 ${fmt(rest)} 元相加后冒充全部未付。`;
    return {
      metric_code: "settlement_unpaid", scope, period_start: range.start, period_end: range.end,
      result_state: "value", value_scaled: rest, value_unit: "cent", display: `${fmt(rest)} 元`,
      complete: false, coverage: "verifiable_subtotal",
      pendingCount: totalPendingCount, pendingCent: totalPendingCent,
      livePendingCount: pendingRows.length, livePendingCent, ...archiveMeta,
      verifiableConfirmedCent, verifiableLinkedCent,
      detail, evidence: answerEvidence,
      message: `可核对小计，不是全部未付：可核对单已确认结算 ${fmt(verifiableConfirmedCent)} 元，已登记关联付款 ${fmt(verifiableLinkedCent)} 元，已确认未付 ${fmt(rest)} 元（未确认参考额未计入）。${livePendingText}${archiveWarning}`,
    };
  }
  return {
    metric_code: "settlement_unpaid", scope, period_start: range.start, period_end: range.end,
    result_state: "value", value_scaled: rest, value_unit: "cent", display: `${fmt(rest)} 元`,
    complete: true, coverage: "all_confirmed_linked",
    pendingCount: 0, pendingCent: 0, livePendingCount: 0, livePendingCent: 0, ...archiveMeta,
    verifiableConfirmedCent, verifiableLinkedCent,
    detail, evidence: answerEvidence,
    message: `已确认结算 ${fmt(verifiableConfirmedCent)} 元，已登记关联付款 ${fmt(verifiableLinkedCent)} 元，已确认未付 ${fmt(rest)} 元（未确认参考额未计入）`,
  };
}

// 材料单价：按品名/规格/计价单位匹配；区分进货与结算；多价列出供选择；合单均摊不拆算。
function unitPrice(db, user, projectId, intent, scope, range) {
  if (!projectId) return missing("unit_price", scope, range, "请先选择项目");
  const item = intent.item;
  if (!item) return missing("unit_price", scope, range, "请指定材料品名");
  const unit = intent.unit || null;
  // 明细权限：现场角色仅本人/授权记录。单位不在 SQL 里等值过滤（明细存「平方」问句说「平」会漏），
  // 取回后按等价类 unitMatches 过滤，保证「查询与明细同一口径」。
  // m13441：品名匹配统一走 liveItemRows（含长词反向命中 + 规格区分）。
  const rows = liveItemRows(db, projectId, item, range)
    .filter((r) => unitMatchesAny(r, unit))
    .sort((a, b) => String(a.business_date || "").localeCompare(String(b.business_date || "")));
  const visible = rows.filter((r) => canSeeDoc(db, user, { id: r.doc_id, recorder: r.recorder }));
  // 历史快照单价行：dimension_key=品名 或 品名|单位；带单位约束时只并同单位（等价类）行。
  // 注意 dimension_key 的单位部分才是权威口径（archive_fact.unit 存的是「元/支」这类带金额的描述）。
  const histUnit = (r) => (r.dimension_key || "").split("|")[1] || r.unit;
  const histMatch = (r) => {
    if (!unit) return true;
    const al = unitAliases(unit);
    const byKey = String((r.dimension_key || "").split("|")[1] ?? "").trim();
    if (byKey && al.includes(byKey)) return true;
    if (!byKey) return al.includes(String(r.unit ?? "").trim());
    return false;
  };
  const inRange = (r) => {
    // m19642 线上回归：调用方会传 range=null 表示「只看有没有历史记录」，不能再读 range.start。
    if (!range || (!range.start && !range.end)) return true;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date_text || "")) return false;
    return (!range.start || r.date_text >= range.start) && (!range.end || r.date_text <= range.end);
  };
  const histBuyRows = db.prepare(
    "SELECT id, source_id, metric, date_text, amount_text, unit, dimension_key FROM archive_fact WHERE project_id=? AND metric='unit_price_buy' AND dimension_key LIKE ?"
  ).all(projectId, `${item}%`).filter((r) => histMatch(r) && inRange(r));
  const histSettleRows = db.prepare(
    "SELECT id, source_id, metric, date_text, amount_text, unit, dimension_key FROM archive_fact WHERE project_id=? AND metric='unit_price_settle' AND dimension_key LIKE ?"
  ).all(projectId, `${item}%`).filter((r) => histMatch(r) && inRange(r));
  const histAll = [...histBuyRows, ...histSettleRows];
  if (visible.length === 0 && histAll.length === 0) {
    // m10900 第2步：明确区分三种缺失原因，而不是笼统一句「可能品名/单位不符」。
    if (existsIgnoringRange(db, projectId, item, unit)) return missing("unit_price", scope, range, `「${item}」${DATE_MISS}${nearDateHint(db, projectId, item, range)}`);
    if (unit && existsIgnoringRange(db, projectId, item, null)) return missing("unit_price", scope, range, `「${item}」账上有记录，但都不是按「${unit}」计价（单位不符）。可去掉单位再查，或到流水账核对明细单位`);
    return missing("unit_price", scope, range, `账上暂无「${item}」的单价记录：品名可能不符，或该材料单价未随入账保存。可换个品名再查，或到流水账核对明细`);
  }
  const detail = visible.map((r) => ({
    event_id: r.event_id, date: r.business_date, item: r.item_name, spec: r.spec, unit: r.unit,
    qty: r.qty_hundredth != null ? fmt(r.qty_hundredth) : null,
    priced_qty: r.priced_qty_hundredth != null ? fmt(r.priced_qty_hundredth) : null,
    priced_unit: r.priced_unit, price_unit: r.price_unit,
    buy_unit: r.buy_unit_cent != null ? fmt(r.buy_unit_cent) : null,
    settle_unit: r.settle_unit_cent != null ? fmt(r.settle_unit_cent) : null,
    line_cost: r.line_cost_cent != null ? fmt(r.line_cost_cent) : null,
    line_settle: r.line_settle_cent != null ? fmt(r.line_settle_cent) : null,
    business_no: r.business_no,
    source: r.description,
  }));
  // 同 dimension_key+日期的进货/结算两条历史事实合并为一行，口径并列展示
  const histByKey = new Map();
  for (const h of histAll) {
    const key = `${h.dimension_key}|${h.date_text}`;
    if (!histByKey.has(key)) {
      const [hname, hunit] = (h.dimension_key || "").split("|");
      histByKey.set(key, {
        history: true, date: h.date_text, item: hname || item, unit: hunit || h.unit || unit,
        buy_unit: null, settle_unit: null, source: "历史快照",
      });
    }
    const row = histByKey.get(key);
    if (h.metric === "unit_price_buy") row.buy_unit = h.amount_text; else row.settle_unit = h.amount_text;
  }
  detail.push(...histByKey.values());
  scope.item = item; scope.unit = unit;
  const evidence = [...visible.map((r) => ({ event_id: r.event_id })), ...histAll.map((h) => ({ source_id: h.source_id }))];
  // 「三套结算多少钱」：有 qty + priceSide 时，按单价算参考额（N × 单价）。
  if (intent.qty != null && intent.priceSide === "settle") {
    const qty = Number(intent.qty);
    // 取结算单价：优先实时，其次历史快照；多价时取第一条（提示有 N 条单价供核对）。
    const settleUnit = detail.find((d) => d.settle_unit != null)?.settle_unit;
    if (Number.isFinite(qty) && qty > 0 && settleUnit != null) {
      const ref = Math.round(qty * Number(settleUnit) * 100) / 100;
      return { metric_code: "unit_price", scope, period_start: range.start, period_end: range.end, result_state: "value", value_scaled: Math.round(ref * 100), value_unit: "cent",
        detail, evidence,
        message: `按 ${settleUnit} 元/${unit || "套"}计算，${intent.qty} ${unit || "套"}结算参考额 ${ref.toFixed(2)} 元（明细参考额，非已确认结算）${histAll.length ? HIST : ""}` };
    }
  }
  const single = detail.length === 1;
  const one = detail[0];
  // 展示单位必须与单价口径一致：明细里 buy_unit/settle_unit 是「每个 price_unit 的价格」，
  // 例如「材料接头 10 个，每对 3 元」的 3.00 元是每对，不是每个；职责牌的 43.50 元是每平方米。
  // 用户指定单位时用指定单位，否则用明细记下的单价单位（price_unit → priced_unit → unit）。
  const showUnit = unit || one?.price_unit || one?.priced_unit || one?.unit || "支";
  // m10900 第2步：未指定单位且命中多个单位时，把候选单位列出来（从命中明细取，不猜）。
  const unitCands = [...new Set(detail.map((d) => String(d.price_unit || d.priced_unit || d.unit || "").trim()).filter(Boolean))];
  const unitHint = !unit && unitCands.length > 1 ? `（命中 ${unitCands.length} 种单位：${unitCands.join("、")}，可指定单位再查）` : "";
  // m12643：priceSide=buy（「X进货单价多少」「进价」）→ 主答案只展示进货口径，
  // 与 settle 分支对称。用户要求「问贴纸进货单价，主答案就显示 ¥0.80/张」，
  // 不能像旧 null 分支那样把结算价也并列在主答案里（用户实测：主答案显示结算价 ¥3.00，进货价只在明细）。
  if (intent.priceSide === "buy") {
    const buyDetail = detail.filter((d) => d.buy_unit != null);
    if (buyDetail.length === 0) {
      if (detail.length === 0 && existsIgnoringRange(db, projectId, item, unit)) return missing("unit_price", scope, range, `「${item}」${DATE_MISS}${nearDateHint(db, projectId, item, range)}`);
      return { metric_code: "unit_price", scope, period_start: range.start, period_end: range.end, result_state: "missing", value_unit: "cent_per_unit", detail, evidence,
        message: `「${item}」暂无进货单价记录（有其他口径记录，但进货单价未随入账保存）` };
    }
    const bd = buyDetail[0];
    const bdUnit = unit || bd.price_unit || bd.priced_unit || bd.unit || null;
    const msg = buyDetail.length === 1
      ? `「${item}」进货：${bd.buy_unit} 元/${bdUnit || "单位"}${histAll.length ? HIST : ""}`
      : `「${item}」有 ${buyDetail.length} 条进货单价记录，请按日期/规格选择${histAll.length ? HIST : ""}`;
    return { metric_code: "unit_price", scope, period_start: range.start, period_end: range.end, result_state: "value",
      value_scaled: bd.buy_unit != null ? Math.round(Number(bd.buy_unit) * 100) : null, value_unit: "cent_per_unit",
      detail: buyDetail, evidence, message: msg };
  }
  // P1③：priceSide=settle（「X结算多少钱」）→ 只展示结算口径（结算单价+结算金额+确认状态），
  // 而非进货/结算并列。有已保存结算明细时展示金额与确认状态；无确认结算时给出可区分的提示。
  if (intent.priceSide === "settle") {
    const settleDetail = detail.filter((d) => d.settle_unit != null || d.line_settle != null);
    if (settleDetail.length === 0) {
      // m10900 第2步：区分「日期无匹配」与「账上有成本但没有结算数据」——后者不是日期问题，不能报日期无匹配。
      // 只有「本期一条明细都没有、但放宽期间才有」才是日期无匹配；本期命中了明细却没有结算数据，属结算未确认。
      if (detail.length === 0 && existsIgnoringRange(db, projectId, item, unit)) return missing("unit_price", scope, range, `「${item}」${DATE_MISS}${nearDateHint(db, projectId, item, range)}`);
      return { metric_code: "unit_price", scope, period_start: range.start, period_end: range.end, result_state: "missing", value_unit: "cent_per_unit", detail, evidence,
        message: `「${item}」暂无已确认的结算单价或结算金额（有成本/进货记录，但结算未确认）` };
    }
    const sd = settleDetail[0];
    const sdUnit = unit || sd.price_unit || sd.priced_unit || sd.unit || null;
    // 只有结算单价没有结算金额时，才把「X 元/单位」念出来；只有结算金额（整包口径，如「地磅安装 1600 元/次」）
    // 时直接给金额，不能编造「— 元/个」这种单位。
    const pricePart = sd.settle_unit != null ? `${sd.settle_unit} 元/${sdUnit || "单位"}` : null;
    const msg = settleDetail.length === 1
      ? (pricePart
        ? `「${item}」结算：${pricePart}，结算参考额 ${sd.line_settle ?? "—"} 元（明细参考额，非已确认结算）${histAll.length ? HIST : ""}`
        : `「${item}」结算参考额 ${sd.line_settle ?? "—"} 元（明细参考额，非已确认结算）${histAll.length ? HIST : ""}`)
      : `「${item}」有 ${settleDetail.length} 条结算记录，请按日期/规格选择${histAll.length ? HIST : ""}`;
    // m19642 §3④：问「结算单价」必须回单价；只有整包口径（无单价、仅有结算金额）才回总额。
    // m19642 §3④：问「单价」回单价，问「参考额/金额」回总额；不能拿总额冒充单价。
    const q = String(Object.getOwnPropertyDescriptor(intent || {}, "text")?.value || "");
    const asksUnitPrice = /单价/.test(q) || /每\s*[^\s，,。]{0,4}\s*[0-9]/.test(q);
    const useUnit = asksUnitPrice && sd.settle_unit != null;
    const settlePriceScaled = useUnit ? Math.round(Number(sd.settle_unit) * 100) : (sd.line_settle != null ? Math.round(Number(sd.line_settle) * 100) : null);
    const settleMsg = useUnit ? `「${item}」结算单价 ${sd.settle_unit} 元/${sdUnit || "单位"}${histAll.length ? HIST : ""}` : msg;
    return { metric_code: "unit_price", scope, period_start: range.start, period_end: range.end, result_state: "value", value_scaled: settlePriceScaled, value_unit: useUnit ? "cent_per_unit" : "cent", detail: settleDetail, evidence, message: settleMsg };
  }
  const refNote = single && one.line_settle != null
    ? `；结算参考额 ${one.line_settle} 元（状态：未确认，不是已确认结算）`
    : "";
  const msg = single
    ? `「${item}」按${showUnit}：进货 ${one.buy_unit ?? "—"} 元/${showUnit}，结算 ${one.settle_unit ?? "—"} 元/${showUnit}${refNote}${histAll.length ? HIST : ""}`
    : `「${item}」有 ${detail.length} 条单价记录${unitHint}，请按日期/规格选择${histAll.length ? HIST : ""}`;
  // m19642 §3：未指明进货/结算口径时，若只有单一单价（只有进货价或只有结算价），直接回该单价；
  // 两个口径都有才保持 null + 并列展示（避免拿一个口径冒充另一个）。
  const onlyBuy = single && one.buy_unit != null && one.settle_unit == null;
  const onlySettle = single && one.settle_unit != null && one.buy_unit == null;
  const genericValue = onlyBuy
    ? Math.round(Number(one.buy_unit) * 100)
    : onlySettle
      ? Math.round(Number(one.settle_unit) * 100)
      : null;
  const genericMsg = onlyBuy
    ? `「${item}」进货单价 ${one.buy_unit} 元/${showUnit}${histAll.length ? HIST : ""}`
    : onlySettle
      ? `「${item}」结算单价 ${one.settle_unit} 元/${showUnit}（明细参考额，非已确认结算）${histAll.length ? HIST : ""}`
      : msg;
  return { metric_code: "unit_price", scope, period_start: range.start, period_end: range.end, result_state: "value", value_scaled: genericValue, value_unit: "cent_per_unit", detail, evidence, message: genericMsg };
}

// m18048 §4：独立「待确认结算单」= 尚未确认（confirmed_cent=0）但已有参考额的版本。
// 与「已确认结算」(settlementMetric) / 「未确认参考额」(settlementReference) 是三个不同口径，不得混用。
function settlementPending(db, user, projectId, intent, scope, range) {
  if (!projectId) return missing("settlement_pending", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("settlement_pending", scope, range, "权限不足");
  const df = dateFilter("v", range, "effective_date");
  const rows = db.prepare(
    "SELECT s.id AS settlement_id, c.name AS category, v.id AS version_id, v.confirmed_cent, v.reference_cent, v.effective_date, v.reason " +
    "FROM latest_settlement v JOIN settlement s ON s.id=v.settlement_id JOIN category c ON c.id=s.category_id " +
    "WHERE s.project_id=? AND v.confirmed_cent=0 AND v.reference_cent>0" + df.sql + " ORDER BY c.id"
  ).all(...[projectId, ...df.params]);
  if (rows.length === 0) return missing("settlement_pending", scope, range, "暂无待确认结算单，无法核对该口径");
  const total = rows.reduce((s, r) => s + r.reference_cent, 0);
  return { metric_code: "settlement_pending", scope, period_start: range.start, period_end: range.end, result_state: "value",
    value_scaled: total, value_unit: "cent",
    detail: rows.map((r) => ({ category: r.category, pending: fmt(r.reference_cent), effective_date: r.effective_date, reason: r.reason })),
    evidence: rows.map((r) => ({ settlement_version_id: r.version_id })),
    message: `${scope.project}待确认结算单合计 ${fmt(total)} 元（尚未确认，不是已确认结算）` };
}

// m18048 §4：「未确认参考额」只统计已确认结算版本上的参考额（reference_cent），
// 不含独立待确认单（那是 settlement_pending 口径），也不含已确认金额本身。
function settlementReference(db, user, projectId, intent, scope, range) {
  if (!projectId) return missing("settlement_reference", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("settlement_reference", scope, range, "权限不足");
  const df = dateFilter("v", range, "effective_date");
  const rows = db.prepare(
    "SELECT s.id AS settlement_id, c.name AS category, v.id AS version_id, v.confirmed_cent, v.reference_cent, v.effective_date, v.reason " +
    "FROM latest_settlement v JOIN settlement s ON s.id=v.settlement_id JOIN category c ON c.id=s.category_id " +
    "WHERE s.project_id=? AND v.confirmed_cent>0 AND v.reference_cent>v.confirmed_cent" + df.sql + " ORDER BY c.id"
  ).all(...[projectId, ...df.params]);
  if (rows.length === 0) return missing("settlement_reference", scope, range, "暂无未确认参考额，无法核对该口径");
  // 参考额是独立登记的一口价数字（如 600），不是「参考额−已确认」的差额；已确认金额本身另算。
  const total = rows.reduce((s, r) => s + r.reference_cent, 0);
  return { metric_code: "settlement_reference", scope, period_start: range.start, period_end: range.end, result_state: "value",
    value_scaled: total, value_unit: "cent",
    detail: rows.map((r) => ({ category: r.category, reference: fmt(r.reference_cent), confirmed: fmt(r.confirmed_cent), effective_date: r.effective_date, reason: r.reason })),
    evidence: rows.map((r) => ({ settlement_version_id: r.version_id })),
    message: `${scope.project}未确认参考额合计 ${fmt(total)} 元（登记参考额，不含独立待确认单）` };
}

function settlementMetric(db, user, projectId, intent, scope, range) {
  if (!projectId) return missing("settlement", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("settlement", scope, range, "权限不足");
  const category = intent && intent.category ? intent.category : null;
  let catId = null;
  if (category) {
    const cat = db.prepare("SELECT id,name FROM category WHERE project_id=? AND (name=? OR code=?)").get(projectId, category, category);
    if (!cat) return missing("settlement", scope, range, "无此费用类别");
    catId = cat.id; scope.category = cat.name;
  } else if (intent && intent.item) {
    // m13441：用户问「男工已确认结算」这类 item 维度的已确认结算时，结算本身按类别存，
    // 需要先把品名反查到它落账的费用类别（cost 分摊），再统计该类别的已确认结算。
    const matched = liveItemRows(db, projectId, intent.item, { start: null, end: null });
    if (matched.length === 0) return missing("settlement", scope, range, `暂无「${intent.item}」相关记录，无法判断其已确认结算`);
    const eventIds = [...new Set(matched.map((r) => r.event_id))];
    const placeholders = eventIds.map(() => "?").join(",");
    const catRows = db.prepare(
      `SELECT DISTINCT l.category_id AS id, c.name AS name FROM allocation_line l JOIN allocation g ON g.id=l.group_id JOIN category c ON c.id=l.category_id ` +
      `WHERE g.basis='cost' AND g.event_id IN (${placeholders}) ORDER BY c.id`
    ).all(...eventIds);
    if (catRows.length === 0) return missing("settlement", scope, range, `「${intent.item}」尚未归类，暂无已确认结算`);
    if (catRows.length > 1) return { metric_code: "settlement", scope, period_start: range.start, period_end: range.end, result_state: "need_input",
      message: `「${intent.item}」涉及多个费用类别（${catRows.map((r) => r.name).join("、")}），请在问法中指定类别或品名更具体`,
      detail: catRows.map((r) => ({ category: r.name })) };
    catId = catRows[0].id; scope.category = catRows[0].name;
  }
  const df = dateFilter("v", range, "effective_date");
  const rows = db.prepare(
    "SELECT s.id AS settlement_id, c.name AS category, v.id AS version_id, v.confirmed_cent, v.reference_cent, v.effective_date, v.reason " +
    "FROM latest_settlement v JOIN settlement s ON s.id=v.settlement_id JOIN category c ON c.id=s.category_id WHERE s.project_id=?" +
    (catId ? " AND s.category_id=?" : "") + df.sql + " ORDER BY c.id"
  ).all(...[projectId, ...(catId ? [catId] : []), ...df.params]);
  // 历史快照结算（dimension_key=类别名）：实时未覆盖的类别并入；带类别限定则只取该类别版本
  const hist = archiveFacts(db, projectId, "settlement", category || null, range).filter((r) => !rows.some((x) => x.category === r.dimension_key));
  const label = category ? `「${category}」` : (intent && intent.item ? `「${intent.item}」` : "");
  if (rows.length === 0 && hist.length === 0) return missing("settlement", scope, range, label ? `暂无${label}已确认结算` : "暂无已确认结算");
  const histCent = archiveSum(hist);
  const total = rows.reduce((s, r) => s + r.confirmed_cent, 0) + histCent;
  return { metric_code: "settlement", scope, period_start: range.start, period_end: range.end, result_state: "value", value_scaled: total, value_unit: "cent",
    detail: [...rows.map((r) => ({ category: r.category, confirmed: fmt(r.confirmed_cent), reference: r.reference_cent != null ? fmt(r.reference_cent) : null, effective_date: r.effective_date, reason: r.reason })),
      ...hist.map((r) => ({ category: r.dimension_key, confirmed: r.amount_text, history: true, effective_date: r.date_text, reason: "历史快照" }))],
    evidence: [...rows.map((r) => ({ settlement_version_id: r.version_id })), ...archiveEvidence(hist)],
    message: `${scope.project}${label}已确认结算合计 ${fmt(total)} 元${hist.length ? HIST : ""}` };
}

function invoicePaid(db, user, projectId, scope, range) {
  if (!projectId) return missing("invoice_paid", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("invoice_paid", scope, range, "权限不足");
  // m21307 §14：开票支付必须按期间过滤，否则问「本月已开票支付」会把全期累计倒出来当本月答案。
  // 日期口径取「票面支付日 payment_date」，登记时没填支付日才退回开票日 invoice_date（明细里标注用的是哪个）。
  const all = db.prepare(
    "SELECT i.id AS invoice_id, i.internal_no, v.id AS version_id, v.invoice_date, v.company, v.billed_cent, v.paid_cent, v.payment_date " +
    "FROM latest_invoice v JOIN invoice i ON i.id=v.invoice_id WHERE i.project_id=? ORDER BY i.id"
  ).all(projectId);
  const effDate = (r) => r.payment_date || r.invoice_date || "";
  const iso = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
  const inRange = (r) => (!range.start && !range.end) || (iso(effDate(r)) && (!range.start || effDate(r) >= range.start) && (!range.end || effDate(r) <= range.end));
  const rows = all.filter(inRange);
  // 有支付记录但都不在本期 → 明确说「本期无」，不要静默回落到全期总额。
  if (rows.length === 0 && all.length > 0 && (range.start || range.end)) {
    return missing("invoice_paid", scope, range, `开票台账有记录，但指定期间内没有支付（日期无匹配）。可放宽日期或到台账核对`);
  }
  const hist = archiveFacts(db, projectId, "invoice_paid", null, range);
  if (rows.length === 0 && hist.length === 0) return missing("invoice_paid", scope, range, "暂无开票台账");
  const histCent = archiveSum(hist);
  const total = rows.reduce((s, r) => s + r.paid_cent, 0) + histCent;
  return { metric_code: "invoice_paid", scope, period_start: range.start, period_end: range.end, result_state: "value", value_scaled: total, value_unit: "cent",
    detail: [...rows.map((r) => ({ internal_no: r.internal_no, company: r.company, invoice_date: r.invoice_date, billed: fmt(r.billed_cent), paid: fmt(r.paid_cent), payment_date: r.payment_date })),
      ...hist.map((r) => ({ internal_no: r.dimension_key || "历史台账", company: null, invoice_date: r.date_text, billed: null, paid: r.amount_text, payment_date: null, history: true }))],
    evidence: [...rows.map((r) => ({ invoice_version_id: r.version_id })), ...archiveEvidence(hist)],
    message: `${scope.project}${range.label || "全部期间"}开票台账已登记支付合计 ${fmt(total)} 元${hist.length ? HIST : "（按票面支付日，未填支付日按开票日）"}` };
}

// 供应商实付：须已关联供应商付款流水（supplier_payment）；缺关联→missing。历史快照 supplier_paid 仅在核实后并入。
function supplierPaid(db, user, projectId, scope, range) {
  if (!projectId) return missing("supplier_paid", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("supplier_paid", scope, range, "权限不足");
  const df = dateFilter("e", range);
  const rows = db.prepare(
    "SELECT sp.cash_line_id, sp.supplier_ref, c.amount_cent, e.id AS event_id, e.business_date FROM supplier_payment sp " +
    "JOIN posted_cash c ON c.id=sp.cash_line_id JOIN ledger_event e ON e.id=c.event_id WHERE c.project_id=?" + df.sql
  ).all(projectId, ...df.params);
  const hist = archiveFacts(db, projectId, "supplier_paid", null, range).filter((r) => r.quality === "verified");
  if (rows.length === 0 && hist.length === 0) return missing("supplier_paid", scope, range, "目前缺完整关联，不能确认该实付合计");
  const histCent = archiveSum(hist);
  const total = rows.reduce((s, r) => s + Math.abs(r.amount_cent), 0) + histCent;
  return { metric_code: "supplier_paid", scope, period_start: range.start, period_end: range.end, result_state: "value", value_scaled: total, value_unit: "cent",
    detail: [...rows.map((r) => ({ supplier_ref: r.supplier_ref, paid: fmt(Math.abs(r.amount_cent)), date: r.business_date })),
      ...hist.map((r) => ({ supplier_ref: r.dimension_key || "历史快照", paid: r.amount_text, date: r.date_text, history: true }))],
    evidence: [...rows.map((r) => ({ event_id: r.event_id })), ...archiveEvidence(hist)], message: `${scope.project}已关联供应商实付合计 ${fmt(total)} 元${hist.length ? HIST : ""}` };
}

function managedBalance(db, user, projectId, scope, range) {
  if (!projectId) return missing("managed_balance", scope, range, "请先选择项目");
  const accounts = db.prepare("SELECT a.id,a.name,a.kind FROM cash_account a JOIN project_account pa ON pa.account_id=a.id WHERE pa.project_id=?").all(projectId);
  const visible = accounts.filter((a) => canSeeBalance(db, user, projectId, a.id));
  if (visible.length === 0) return denied("managed_balance", scope, range, "权限不足：无账户余额权");
  // 余额是时点存量，不是区间流量。问“11月余额/截至11月30日”时必须从最早流水
  // 累计到期末，绝不能把12月流水加进去，也不能只汇总11月当月发生额。
  if (range.start && !range.end) {
    return {
      metric_code: "managed_balance", scope, period_start: range.start, period_end: null,
      result_state: "unverifiable", value_scaled: null, value_unit: "cent", complete: false,
      coverage: "historical_balance_unverifiable",
      message: "只给了起始日期、没有期末日期，无法确定账户时点余额；请说明要查哪一天或哪个月末的余额。",
    };
  }
  const cutovers = db.prepare("SELECT account_id,cutoff_date,expected_cent FROM migration_cutover WHERE project_id=?").all(projectId);
  for (const a of visible) {
    const c = cutovers.find((x) => Number(x.account_id) === Number(a.id));
    if (!c?.cutoff_date) continue;
    if (range.end && range.end < c.cutoff_date) {
      return {
        metric_code: "managed_balance", scope, period_start: range.start, period_end: range.end,
        result_state: "unverifiable", value_scaled: null, value_unit: "cent", complete: false,
        coverage: "historical_balance_unverifiable", balance_as_of: range.end,
        message: `账户「${a.name}」在 ${c.cutoff_date} 才切换到实时账本；${range.end} 早于切换日，无法从当前流水重建当时确定余额。请查已核实期初/历史台账。`,
      };
    }
    const opening = db.prepare("SELECT business_date FROM posted_cash WHERE project_id=? AND account_id=? AND kind='opening' LIMIT 1").get(projectId, a.id);
    const openingAvailable = opening && (!range.end || String(opening.business_date || "") <= range.end);
    if (c.expected_cent == null || (!openingAvailable && Number(c.expected_cent) !== 0)) {
      return {
        metric_code: "managed_balance", scope, period_start: range.start, period_end: range.end,
        result_state: "unverifiable", value_scaled: null, value_unit: "cent", complete: false,
        coverage: "historical_balance_unverifiable", ...(range.end ? { balance_as_of: range.end } : {}),
        message: range.end
          ? `账户「${a.name}」的切换日期为 ${c.cutoff_date}，但截至 ${range.end} 核实期初尚未入账（或未核实）；不能把切换后流水误当成该日的完整余额。`
          : `账户「${a.name}」的切换日期为 ${c.cutoff_date}，但核实期初尚未入账（或未核实）；当前实时流水不完整，不能报确定的当前余额（包括不能报 0）。`,
      };
    }
  }
  const detail = visible.map((a) => {
    const r = range.end
      ? db.prepare("SELECT coalesce(sum(amount_cent),0) AS n FROM posted_cash WHERE project_id=? AND account_id=? AND business_date<=?").get(projectId, a.id, range.end)
      : db.prepare("SELECT coalesce(sum(amount_cent),0) AS n FROM posted_cash WHERE project_id=? AND account_id=?").get(projectId, a.id);
    return { account: a.name, kind: a.kind, balance: fmt(r.n), balance_cent: r.n };
  });
  const total = detail.reduce((s, d) => s + d.balance_cent, 0);
  scope.accounts = detail.map((d) => d.account);
  const asOf = range.end ? `截至 ${range.end} ` : "";
  return {
    metric_code: "managed_balance", scope, period_start: range.start, period_end: range.end,
    ...(range.end ? { balance_as_of: range.end, balance_basis: "posted_cash_cumulative_to_end" } : {}),
    result_state: "value", value_scaled: total, value_unit: "cent", detail, evidence: [],
    message: `${asOf}可见账户余额合计 ${fmt(total)} 元${range.end ? "（按已过账流水从最早累计至期末，不含期后流水）" : ""}`,
  };
}

// 「竞标报名费支出多少钱」：按名目关键词聚现金收支（实时 posted 摘要 + 历史旧账 flow_item 摘要）。
// 只读聚合：取消方向约束时收、支分列；方向确定时只累加该方向金额（支出为负值取绝对值）。
function flowKeyword(db, user, projectId, intent, scope, range) {
  if (!projectId) return missing("flow_keyword", scope, range, "请先选择项目");
  const kw = intent.keyword;
  const dir = intent.direction; // in | out | null
  if (!kw) return missing("flow_keyword", scope, range, "请说明要查的名目（如「竞标报名费支出多少」）");
  if (!isFullScope(db, user)) return denied("flow_keyword", scope, range, "权限不足：无项目汇总权");
  const df = dateFilter("c", range);
  // 实时 posted：业务摘要含关键词的现金行；金额符号定方向（收正/支负）
  const liveRows = db.prepare(
    "SELECT c.id, c.amount_cent, c.business_date, c.doc_id, d.recorder, d.description " +
    "FROM posted_cash c JOIN business_doc d ON d.id=c.doc_id " +
    "WHERE c.project_id=? AND d.description LIKE ?" + df.sql
  ).all(projectId, `%${kw}%`, ...df.params);
  const visible = liveRows.filter((r) => (dir === "in" ? r.amount_cent > 0 : dir === "out" ? r.amount_cent < 0 : true))
    .filter((r) => canSeeDoc(db, user, { id: r.doc_id, recorder: r.recorder }));
  // 历史旧账：metric='flow_item' 的摘要落在 source_row.raw_json.name；dimension_key 前缀 收入/支出 分方向
  const hist = db.prepare(
    "SELECT af.id, af.source_id, af.dimension_key, af.date_text, af.amount_text, sr.raw_json FROM archive_fact af JOIN source_row sr ON sr.id=af.source_id " +
    "WHERE af.project_id=? AND af.metric='flow_item' AND (sr.raw_json LIKE ? OR af.dimension_key LIKE ?)" +
    " AND (af.date_text IS NULL OR (af.date_text BETWEEN ? AND ?))"
  ).all(projectId, `%"name":"%${kw}%`, `%${kw}%`, range.start ?? "0000-01-01", range.end ?? "9999-12-31");
  const histRows = hist.map((r) => {
    let raw = {}; try { raw = JSON.parse(r.raw_json || "{}"); } catch {}
    const isIn = (r.dimension_key || "").startsWith("收入");
    const cents = isIn ? units(String(r.amount_text)) : -units(String(r.amount_text));
    return { id: r.id, source_id: r.source_id, dimension_key: r.dimension_key, date_text: r.date_text, amount_text: r.amount_text, raw_json: r.raw_json, isIn, cents, name: raw.name || "", cat: raw.cat || "" };
  }).filter((r) => (dir === "in" ? r.isIn : dir === "out" ? !r.isIn : true));
  if (visible.length === 0 && histRows.length === 0) {
    return missing("flow_keyword", scope, range, `当前资料不足，无法统计${scope.project || "该项目"}「${kw}」${dir === "in" ? "收入" : dir === "out" ? "支出" : "收支"}`);
  }
  scope.keyword = kw; scope.direction = dir;
  const liveTotal = visible.reduce((s, r) => s + Math.abs(r.amount_cent), 0);
  const histTotal = histRows.reduce((s, r) => s + Math.abs(r.cents), 0);
  const total = liveTotal + histTotal;
  const detail = [
    ...visible.map((r) => ({ date: r.business_date, description: r.description, amount: fmt(Math.abs(r.amount_cent)), direction: r.amount_cent > 0 ? "in" : "out", doc_id: r.doc_id })),
    ...histRows.map((r) => ({ date: r.date_text, description: r.name || "（无摘要）", amount: fmt(Math.abs(r.cents)), direction: r.isIn ? "in" : "out", category: r.cat, history: true, source_id: r.source_id })),
  ];
  const dirLabel = dir === "in" ? "收入" : dir === "out" ? "支出" : "收支";
  return { metric_code: "flow_keyword", scope, period_start: range.start, period_end: range.end, result_state: "value", value_scaled: total, value_unit: "cent",
    detail, evidence: [...visible.map((r) => ({ doc_id: r.doc_id })), ...histRows.map((r) => ({ source_id: r.source_id }))],
    message: `${scope.project}「${kw}」${dirLabel}合计 ${fmt(total)} 元（${detail.length} 笔${histRows.length ? HIST : ""}）` };
}

// 「每项成本各多少」：一句摊开该项目八类成本（实时 posted + 历史快照合并），带总额与逐类明细。
// 口径与 category_cost 完全一致（posted cost + archive_fact metric='cost' 按 dimension_key=类别名），只是逐类并列一次返回。
function costBreakdown(db, user, projectId, scope, range) {
  if (!projectId) return missing("cost_breakdown", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("cost_breakdown", scope, range, "权限不足：无项目汇总权");
  const cats = db.prepare("SELECT id,name FROM category WHERE project_id=? AND code<>'unclassified' ORDER BY id").all(projectId);
  const df = dateFilter("e", range);
  let grand = 0;
  let anyEvidence = false;
  const detail = [];
  for (const c of cats) {
    const row = db.prepare(
      "SELECT coalesce(sum(l.amount_cent),0) AS n FROM posted_allocation l JOIN ledger_event e ON e.id=l.event_id WHERE l.project_id=? AND l.basis='cost' AND l.category_id=?" + df.sql
    ).get(projectId, c.id, ...df.params);
    const hist = archiveFacts(db, projectId, "cost", c.name, range);
    const histCent = archiveSum(hist);
    const liveEvidence = db.prepare(
      "SELECT COUNT(DISTINCT e.id) AS n FROM posted_allocation l JOIN ledger_event e ON e.id=l.event_id WHERE l.project_id=? AND l.basis='cost' AND l.category_id=?" + df.sql
    ).get(projectId, c.id, ...df.params).n;
    if (row.n === 0 && liveEvidence === 0 && hist.length === 0 && histCent === 0) continue; // 无此类别数据不列
    anyEvidence = true;
    const total = row.n + histCent;
    grand += total;
    detail.push({ category: c.name, cost: fmt(total), cost_cent: total, live_cent: row.n, history_cent: histCent, history: hist.length > 0 });
  }
  if (!anyEvidence) return missing("cost_breakdown", scope, range, `当前资料不足，无法统计${scope.project || "该项目"}分类成本`);
  return { metric_code: "cost_breakdown", scope, period_start: range.start, period_end: range.end, result_state: "value", value_scaled: grand, value_unit: "cent", detail,
    evidence: [], message: `${scope.project || "项目"}分类成本合计 ${fmt(grand)} 元（共 ${detail.length} 项）` };
}

// 「结算支付了多少钱」三口径并列：已确认结算 / 票上登记支付 / 供应商实付（缺关联给缺数）。不相加。
function settlementPayThree(db, user, projectId, scope, range) {
  if (!projectId) return missing("unresolved", scope, range, "请先选择项目");
  if (!isFullScope(db, user)) return denied("unresolved", scope, range, "权限不足");
  const s = settlementMetric(db, user, projectId, null, { ...scope }, range);
  const i = invoicePaid(db, user, projectId, { ...scope }, range);
  const p = supplierPaid(db, user, projectId, { ...scope }, range);
  const detail = [
    { option: "settlement", title: "已确认结算额", state: s.result_state, value: s.value_scaled != null ? fmt(s.value_scaled) : null, message: s.message },
    { option: "invoice_paid", title: "开票台账已登记支付", state: i.result_state, value: i.value_scaled != null ? fmt(i.value_scaled) : null, message: i.message },
    { option: "supplier_paid", title: "实际付给供应商", state: p.result_state, value: p.value_scaled != null ? fmt(p.value_scaled) : null, message: p.message },
  ];
  const evidence = [...(s.evidence || []), ...(i.evidence || []), ...(p.evidence || [])];
  return { metric_code: "unresolved", scope, period_start: range.start, period_end: range.end, result_state: "ambiguous", value_unit: "cent", detail, evidence,
    message: "三个口径分别列示，不相加，不据其差额推算欠款" };
}

// ══════════════ m21307 §14 共用查账指标定义（唯一真源，页面/语音/评测/文档共用）══════════════
// 每条写明：取数来源、金额/数量单位、使用哪个日期列、依赖的确认状态、允许的筛选条件、
// 业务号来源，以及「请求里明确给出的筛选条件无法应用时怎么办」。
// 铁律（工单 §14）：指定的项目/品名/单位/供应商/签收人/状态无法应用时，必须澄清或返回无法核实，
// 禁止把条件丢掉后报一个总数。stage36 会逐个断言这里登记的 behavior 与实现一致。
export const METRIC_CATALOG = [
  { code: "project_cost", name: "项目成本合计", source: "posted_allocation(basis='cost') + archive_fact(metric='cost',维度空)", unit: "cent", dateColumn: "ledger_event.business_date（成本发生的业务日期）", confirm: "仅 state='posted'", filters: "project, period", bizNo: "allocation→event→business_doc.business_no", unapplicable: "项目不在授权范围→denied；期间无匹配但有历史→missing 并提示可放宽" },
  { code: "category_cost", name: "类别成本", source: "posted_allocation(basis='cost', category_id IN 集合) + archive_fact(metric='cost', dimension_key=类别名)", unit: "cent", dateColumn: "business_date", confirm: "仅 posted", filters: "project, period, category/categorySet（材料集合=小料+防水费用+防水辅助材料）", bizNo: "同 project_cost", unapplicable: "该项目无任何材料类→need_input 列出可选类别让用户选，不静默退化成单类「小料」" },
  { code: "item_cost", name: "品名成本", source: "item_line.line_cost_cent + archive_fact(metric='item_cost')", unit: "cent", dateColumn: "business_date", confirm: "仅 posted", filters: "project, period, item, spec, supplier, recipient", bizNo: "item_line→event→business_no", unapplicable: "品名在原句有但库中查不到→missing（不得回落到项目总额）" },
  { code: "item_qty", name: "采购数量", source: "item_line.qty_hundredth", unit: "百分位数量 + display_unit（件单位原样）", dateColumn: "business_date", confirm: "仅 posted", filters: "project, period, item, **unit（显式单位必须应用）**", bizNo: "item_line→event→business_no", unapplicable: "问句显式单位（几卷/多少卷）在库中无对应记录→missing 并说明不可换算；异单位行进 detail.excluded 列业务号，不参与求和" },
  { code: "unit_price", name: "单价 / 结算参考额", source: "item_line.buy_unit_cent（成本/进货侧）或 settle_unit_cent/line_settle_cent（结算侧）", unit: "cent/单位 或 cent", dateColumn: "business_date", confirm: "priceSide='settle' 只看结算侧；参考额是 line_settle_cent（未确认），不等于已确认结算", filters: "project, period, item, unit, spec, qty, priceSide", bizNo: "同上", unapplicable: "结算侧无数据→missing 且明确写「有成本/进货记录，但结算未确认」，不得用成本单价冒充结算单价" },
  { code: "settlement", name: "已确认结算额", source: "latest_settlement.confirmed_cent + archive_fact(metric='settlement')", unit: "cent", dateColumn: "settlement_version.effective_date", confirm: "只累加 confirmed_cent；reference_cent 永不计入", filters: "project, category, item, period", bizNo: "settlement→category→事件链", unapplicable: "无结算单→missing「暂无已确认结算」；与「待确认」文案不得互串" },
  { code: "settlement_pending", name: "待确认结算（尚未确认的结算单）", source: "latest_settlement WHERE confirmed_cent=0 AND reference_cent>0，取 reference_cent", unit: "cent", dateColumn: "effective_date", confirm: "确认状态=未确认", filters: "project, period", bizNo: "settlement_id/category", unapplicable: "无此类单→missing「暂无待确认结算单」，绝不回落到已确认结算数" },
  { code: "settlement_reference", name: "未确认参考额", source: "latest_settlement WHERE reference_cent>confirmed_cent，取 reference_cent", unit: "cent", dateColumn: "effective_date", confirm: "已确认单上登记的参考额（非应付）", filters: "project, period", bizNo: "settlement_id", unapplicable: "无参考额→missing；与 settlement_pending 是两个不同来源，不得合并" },
  { code: "item_reference", name: "未确认参考额（按品名/工种）", source: "item_line.line_settle_cent 或 settle_unit_cent×计价数量（未确认，非已确认结算）", unit: "cent", dateColumn: "business_date", confirm: "状态=未确认；明确排除已确认结算", filters: "project, period, item, supplier, recipient", bizNo: "item_line→event→business_no", unapplicable: "无参考额→missing 并提示可能已并入已确认结算；不得改用采购成本作答" },
  { code: "prepay_available", name: "预付款可用额", source: "v_prepay_paid.unapplied_cent（已付预付款 − 已核销额）", unit: "cent", dateColumn: "预付款付款事件的 business_date", confirm: "仅 posted 且 unapplied>0，不扣已核销额以外的任何数", filters: "project, supplier（按业务单对手方）", bizNo: "cash_line→event→business_no", unapplicable: "无可用预付→missing「没有可抵扣的预付款余额」，不得用账户余额或项目成本代替" },
  { code: "settlement_unpaid", name: "已确认未付款", source: "latest_settlement.confirmed_cent − Σ payment_link.linked_cent（有效关联付款）", unit: "cent", dateColumn: "effective_date", confirm: "已确认", filters: "project, period", bizNo: "settlement + 关联 cash_line 的事件业务号", unapplicable: "关联数=0→unverifiable（明确未付 vs 尚无法核实必须分开），不得用全项目付款冲减" },
  { code: "outflow", name: "实际支出（现金流出）", source: "posted_allocation(basis='payment', amount_cent>0) 且事件 kind∈(expense,pay_only,advance)", unit: "cent", dateColumn: "付款事件的 business_date（本系统 cash_line 无独立日期列，付款业务日期即该事件 business_date）", confirm: "仅 posted；不含收入、不含账户间转账", filters: "project, period, category/categorySet", bizNo: "cash_line→event→business_no", unapplicable: "期间内有账但无支出→missing 明确「没有实际付款记录（不含收入与账户间转账）」" },
  { code: "invoice_paid", name: "开票台账已登记支付", source: "latest_invoice.paid_cent（票面登记，不产生现金流水）", unit: "cent", dateColumn: "invoice_version.payment_date，未填则退回 invoice_date", confirm: "人工登记的票面数，非现金事实", filters: "project, period", bizNo: "invoice.internal_no + invoice_version_id", unapplicable: "台账有记录但本期无支付→missing「日期无匹配」，不得回落全期累计" },
  { code: "supplier_paid", name: "已关联供应商实付", source: "supplier_payment JOIN posted_cash", unit: "cent", dateColumn: "business_date", confirm: "须已关联（verified 映射）", filters: "project, period", bizNo: "cash_line→event", unapplicable: "缺关联→missing「不能确认该实付合计」" },
  { code: "managed_balance", name: "实际账户余额", source: "posted_cash 按可见账户求和", unit: "cent", dateColumn: "无（余额是即时数，不按期间过滤）", confirm: "posted", filters: "project（+ 账户可见性 canSeeBalance）", bizNo: "account 名", unapplicable: "无账户余额权→denied" },
  { code: "flow_keyword", name: "名目关键词收支", source: "posted_cash JOIN business_doc.description LIKE + archive_fact(metric='flow_item')", unit: "cent", dateColumn: "business_date", confirm: "posted + 单据可见性", filters: "project, period, keyword, direction(in/out/不限)", bizNo: "doc_id", unapplicable: "关键词无命中→missing，不得报项目总额" },
  { code: "cost_breakdown", name: "分类成本一览", source: "posted_allocation(basis='cost') 逐类别 + archive_fact", unit: "cent", dateColumn: "business_date", confirm: "posted", filters: "project, period", bizNo: "category 名", unapplicable: "全无证据→missing" },
  { code: "item_balance", name: "剩余/库存", source: "本系统只有采购计量，无领用/出库/期初链路", unit: "—", dateColumn: "—", confirm: "—", filters: "item, unit", bizNo: "—", unapplicable: "恒 unverifiable：单有采购数量不得推算剩余量；将来有可核实领用记录才允许出数" },
  { code: "draft_status", name: "草稿入账状态", source: "entry_draft(state='editing', owner=本人)", unit: "none", dateColumn: "created_at（llm_run）", confirm: "未入账", filters: "project, keyword/item 定位", bizNo: "draft_id + revision", unapplicable: "品名未命中但有其他草稿→列出候选让用户选，不猜" },
  { code: "unresolved", name: "口径未定（多义）", source: "不落库：clarify_* 与 ambiguous 归入 unresolved 并记录反问", unit: "none", dateColumn: "—", confirm: "—", filters: "—", bizNo: "—", unapplicable: "「结算支付了多少钱」三口径并列不相加；多义时必须反问，禁止默认任一金额" },
];
const CATALOG_CODES = new Set(METRIC_CATALOG.map((m) => m.code));
export const metricDefined = (code) => CATALOG_CODES.has(code);

// 入账状态查询（m09371 ③）：「刚才这条入账了吗」→ 定位本人最近的编辑中草稿，给出状态与入口。
// 定位依据：品名（intent.item 或 keyword）在草稿 fields_json/描述里命中；否则回最近一条 editing 草稿。
function draftStatus(db, user, projectId, intent, scope, range) {
  if (!projectId) return missing("draft_status", scope, range, "请先选择项目");
  // 本人 editing 草稿（按更新倒序）
  const drafts = db.prepare(
    "SELECT id, revision, state, fields_json FROM entry_draft WHERE owner_id=? AND project_id=? AND state='editing' ORDER BY id DESC"
  ).all(user.id, projectId);
  const kw = (intent.keyword || intent.item || "").trim();
  // 有品名关键词 → 在草稿里精确/模糊定位；无关键词 → 取最近一条 editing 草稿。
  let match = null;
  if (kw) {
    for (const d of drafts) {
      let f = {}; try { f = JSON.parse(d.fields_json || "{}"); } catch {}
      const desc = String(f.description || "");
      const items = (f.items || []).map((it) => it.item_name || "").join(" ");
      if (desc.includes(kw) || items.includes(kw)) { match = d; break; }
    }
  } else if (drafts.length) {
    match = drafts[0];
  }
  if (!match) {
    if (drafts.length) {
      // 有草稿但品名未命中 → 列出最近草稿供选择
      const recent = drafts.slice(0, 5).map((d) => {
        let f = {}; try { f = JSON.parse(d.fields_json || "{}"); } catch {}
        return { draft_id: d.id, description: f.description || "（无摘要）", kind: f.kind || "", amount: f.amount || f.cost || "", state: d.state };
      });
      return { metric_code: "draft_status", scope, period_start: range.start, period_end: range.end, result_state: "value", value_unit: "none",
        detail: recent, evidence: [], message: `未找到「${kw || "该笔"}」对应的草稿，最近有 ${drafts.length} 条编辑中草稿，请选择或补充品名` };
    }
    return missing("draft_status", scope, range, `未找到「${kw || "该笔"}」对应的草稿，请补充品名/日期或先记一笔`);
  }
  let f = {}; try { f = JSON.parse(match.fields_json || "{}"); } catch {}
  const detail = [{
    draft_id: match.id, revision: match.revision, state: match.state,
    description: f.description || "（无摘要）", kind: f.kind || "", amount: f.amount || f.cost || "",
    accountName: f.accountName || "", category: f.category || "", businessDate: f.businessDate || f.businessDateHint || "",
  }];
  return { metric_code: "draft_status", scope, period_start: range.start, period_end: range.end, result_state: "value", value_unit: "none",
    detail, evidence: [],
    message: `草稿 #${match.id} 待确认（状态：待补充/确认，未入账）。可在记账页继续编辑并确认入账` };
}

