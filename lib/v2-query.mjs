import { resolveAccounts } from './v2-query-tools.mjs';
import { routeQuery } from './v2-query-router.mjs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { factQuery, abilityOf, parse, projects } from './v2.mjs';

import { QueryIntentSchema, readQueryIntent } from './v2-llm-query.mjs';
import { verifyL0Coverage } from './v2-l0-guard.mjs';

const Input=z.strictObject({projectId:z.number().int().positive(),conversationId:z.string().uuid(),
  text:z.string().trim().min(1).max(500)});
const today=()=>new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
const followUp = /^(?:那|它|这个(?!项目)|刚才|上面|同一笔|再问|还有呢)/u;
const explicitDate = /(?<![\d/.])(?:(?<year>\d{4})(?<separator>[-/.])(?<month>\d{1,2})\k<separator>(?<day>\d{1,2})|(?:(?<chineseYear>\d{4})年)?(?<chineseMonth>\d{1,2})月(?<chineseDay>\d{1,2})[日号]?|(?<slashMonth>\d{1,2})\/(?<slashDay>\d{1,2}))(?![\d/]|\.\d)/g;
const relativeDate = /本周|这周|上周|前天|本年度|本年|今年|上个月|这个月|上月|本月|昨天|昨日|今天|今日/g;
const dateHint = /\d+\s*[年月日号]|(?<!\d)\d{4}\s*(?:[-/]|\.\s*\d)|(?<!\d)\d{1,2}\s*[／/]\s*\d{1,2}(?!\d)|本年度|上年度|去年度|本年|上年|今年|去年|前年|明年|昨天|昨日|今天|今日|上月|上个月|本月|这个月|前天|大前天|明天|后天|上周|本周|这周|下周|上个星期|这星期|上星期|下月|下个月|季度|近\s*(?:[\d一二两三四五六七八九十]+\s*)?[天日周月年]|半年内|年内|最近|过去|期间|之间|以来|之前|以前|之后|以后|日期|时段/;
const chineseDateHint = /[零〇一二两三四五六七八九十\d]+\s*月\s*[零〇一二两三四五六七八九十\d]+\s*[日号]/;
const durationHint = /[零〇一二两三四五六七八九十百\d]+\s*(?:个\s*)?(?:天|日|周|星期|月|年)\s*(?:之|以)?内/;
const hasDateHint = (text) => dateHint.test(text) || chineseDateHint.test(text) || durationHint.test(text);
const rangeSeparator = /^(?:至|到|[-~～—–－])$/;
const unsupportedBoundary = /截至|截止|起至今|以来|(?:之前|之后|以前|以后|起|前|后|至|到|[-~～—–－])$/;
const openDateSuffix = /^[\s，,、：:]*(?:为止|开始|之前|之后|以前|以后|以来|前|后|起|至|到|[-~～—–－])/;
const openDateStart = /(?:从|自)\s*$/;

function dateScope(text, current = today()) {
  // Accept an explicit calendar month or full year, never infer a missing year from data.
  const calendar = /(?<!\d)(\d{4})年(?:(\d{1,2})月份?(?![\d零〇一二两三四五六七八九十])|全年)/u.exec(text);
  if (calendar) {
    const [token, year, month] = calendar;
    const start = year + '-' + (month || '1').padStart(2, '0') + '-01';
    const before = text.slice(0, calendar.index).trimEnd();
    const after = text.slice(calendar.index + token.length).trimStart();
    const query = (before + ' ' + after).trim();
    if (!z.iso.date().safeParse(start).success || year === '0000' || hasDateHint(query)
      || unsupportedBoundary.test(before) || openDateStart.test(before) || openDateSuffix.test(after)
      || /^(?:末|初|底|中旬|上旬|下旬|上半|下半)/u.test(after)) return null;
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + (month ? 1 : 12), 0);
    return { query, filter: { dateFrom: start, dateTo: end.toISOString().slice(0, 10) } };
  }
  const dates = [...text.matchAll(explicitDate)];
  const relatives = [...text.matchAll(relativeDate)];
  const toIso = (m) => {
    const g = m.groups;
    const year = g.year ?? g.chineseYear ?? current.slice(0, 4);
    const month = g.month ?? g.chineseMonth ?? g.slashMonth;
    const day = g.day ?? g.chineseDay ?? g.slashDay;
    const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    return Number(year) > 0 && z.iso.date().safeParse(iso).success ? iso : null;
  };
  if (dates.length) {
    if (dates.length > 2 || relatives.length) return null;
    const first = dates[0];
    const last = dates.at(-1);
    const end = last.index + last[0].length;
    const before = text.slice(0, first.index).trimEnd();
    const after = text.slice(end).trimStart();
    if (dates.length === 2 && !rangeSeparator.test(text.slice(first.index + first[0].length, last.index).trim())) return null;
    const query = `${before.replace(/(?:日期|时段)\s*[:：]?$/, '')} ${after.replace(/^(?:期间|之间)\s*/, '')}`.trim();
    if (hasDateHint(query) || unsupportedBoundary.test(before) || openDateSuffix.test(after)
        || (dates.length === 1 && openDateStart.test(before))) return null;
    const dateFrom = toIso(first);
    const dateTo = toIso(last);
    if (!dateFrom || !dateTo || dateFrom > dateTo) return null;
    return { filter: { dateFrom, dateTo }, query };
  }

  if (!relatives.length) return hasDateHint(text) ? null : { filter: {}, query: text };
  if (relatives.length !== 1) return null;
  const match = relatives[0];
  const before = text.slice(0, match.index).trimEnd();
  const after = text.slice(match.index + match[0].length).trimStart();
  if (hasDateHint(`${before} ${after}`) || unsupportedBoundary.test(before)
      || openDateStart.test(before) || openDateSuffix.test(after)) return null;
  const query = `${before} ${after}`.trim();
  const relativePreset = presets[match[0]];
  return { filter: resolvePeriod({ relativePreset }, current), query, relativePreset };
}

const presets = {
  本周: 'this_week', 这周: 'this_week', 上周: 'last_week', 前天: 'day_before_yesterday',
  昨天: 'yesterday', 昨日: 'yesterday', 今天: 'today', 今日: 'today',
  本年度: 'this_year', 本年: 'this_year', 今年: 'this_year', 上个月: 'last_month',
  这个月: 'this_month', 上月: 'last_month', 本月: 'this_month',
};

export function resolvePeriod(period, current = today()) {
  const preset = period.relativePreset;
  if (preset === 'none') return period;
  const [year, month, day] = current.split('-').map(Number);
  const iso = (date) => date.toISOString().slice(0, 10);
  const offset = (days) => iso(new Date(Date.UTC(year, month - 1, day + days)));
  const monday = -((new Date(current).getUTCDay() + 6) % 7);
  const range = (dateFrom, dateTo) => ({ kind: 'range', relativePreset: preset, dateFrom, dateTo });
  switch (preset) {
    case 'this_week': return range(offset(monday), current);
    case 'last_week': return range(offset(monday - 7), offset(monday - 1));
    case 'last_month': return range(iso(new Date(Date.UTC(year, month - 2, 1))), offset(-day));
    case 'this_year': return range(year + '-01-01', current);
    case 'this_month': return range(current.slice(0, 7) + '-01', current);
    default: {
      const date = offset({ today: 0, yesterday: -1, day_before_yesterday: -2 }[preset]);
      return range(date, date);
    }
  }
}

export function formatPeriodLabel(period) {
  return period.kind === 'all' ? '全项目累计' : period.dateFrom + ' 至 ' + period.dateTo;
}

const moneyWords = /钱|金额|花了|花费|费用|成本|付款|付了|付过|支付|实付|价|应收|结算|现金|余额|差额|尾款|代付|借款|预付|押金|保证金|收款|备用金|利润|贵|便宜|应付|欠款|收入|支出|流入|流出|款项|总额|元|¥|￥/u;
const denied = (projectId) => Object.assign(new Error('DENIED'), { code: 'DENIED', projectId });
const missing = (projectId) => ({ queryId: randomUUID(), projectId, status: 'missing', message: '当前条件下未查到相关记录' });
const confirmation = Input.omit({ text: true }).extend({ intent: QueryIntentSchema });
const metricNames = { totalCost: 'cost', settleUnit: 'settleUnit', buyUnit: 'buyUnit', ownPaid: 'ownPaid' };

function checkIntent(role, intent) {
  if (role === 'manager' && (!['quantity', 'lineList'].includes(intent.metric) || intent.basis !== 'cost'
    || intent.filters.zeroSettlement || intent.sort.by === 'amount' || intent.intentType !== 'items')) throw denied(intent.projectId);
}

function localIntent(x, scope, names, numbers, previous) {
  const text = scope.query;
  const businessNo = numbers.find((value) => text.includes(value)) || null;
  const exact = names.find((name) => text.includes(name));
  const compact = text.replace(/\s+/gu, '');
  const keyword = exact || names.find((name) => compact.includes(name.replace(/\s+/gu, '')));
  const projectTotals = /^(?:这个项目|当前项目|项目)?\s*(?:从)?\s*花了多少钱[？?]?$/u.test(text);
  const follow = followUp.test(text) && previous && !businessNo && !keyword && !projectTotals;
  const itemKeyword = businessNo ? null : keyword || (follow ? previous.filters.itemKeyword : null);
  const metric = projectTotals ? 'costAndCash' : /结算(?:单价|价)/u.test(text) ? 'settleUnit'
    : /进货(?:单价|价)/u.test(text) ? 'buyUnit' : /数量|几个|多少(?:个|件|平方|米|吨)/u.test(text) ? 'quantity'
    : /实付|付了多少/u.test(text) ? 'ownPaid' : /成本/u.test(text) ? 'totalCost'
    : follow ? previous.metric : 'lineList';
  const period = scope.filter.dateFrom ? { kind: 'range', relativePreset: scope.relativePreset || 'none',
    dateFrom: scope.filter.dateFrom, dateTo: scope.filter.dateTo }
    : follow ? previous.period : { kind: 'all', relativePreset: 'none', dateFrom: null, dateTo: null };
  return {
    projectId: x.projectId, intentType: projectTotals ? 'aggregate' : 'items', metric,
    basis: projectTotals ? 'both' : metric === 'settleUnit' ? 'settlement' : metric === 'ownPaid' ? 'cash' : 'cost',
    period, groupBy: 'none', limit: null, sort: { by: null, order: null },
    filters: follow ? previous.filters : { itemKeyword, businessNo, spec: null, supplier: null, recipient: null, category: null, docKind: null },
  };
}

export function asOfDate(period, current = today()) {
  return period.dateTo && period.dateTo < current ? period.dateTo : current;
}

function envelope(intent, source) {
  return { queryId: randomUUID(), projectId: intent.projectId, intent, parseSource: source,
    ...(intent.intentType === 'cashSummary' ? { asOfDate: asOfDate(intent.period) } : {}),
    item: intent.filters.businessNo || intent.filters.itemKeyword, metric: metricNames[intent.metric] || intent.metric,
    periodFrom: intent.period.dateFrom, periodTo: intent.period.dateTo, periodLabel: formatPeriodLabel(intent.period) };
}

const categoryAliases = new Map([
  ['项目部小料', '小料'], ['其他人工', '人工'], ['其他机械', '机械'], ['防水', '防水费用'],
]);
function categoryName(raw) {
  const name = raw?.replace(/类$/u, '');
  return categoryAliases.get(name) || name || raw;
}
function normalizeCategory(filters, text) {
  filters.category = categoryName(filters.category);
  if (filters.categories) filters.categories = [...new Set(filters.categories.map(categoryName))];
  const subject = text.replace(/^(?:请)?(?:查|看|问)?(?:一下)?/u, '').trim();
  const hit = /^(项目部小料|小料|其他人工|其他机械|机械|人工|防水费用|防水|广告|工具)类?(?=的|一共|总计|总成本|成本|多少|花了|合计|结算|明细|[？?]|$)/u.exec(subject);
  if (!hit || filters.categories || filters.itemNames) return;
  const name = categoryName(hit[1]);
  if (categoryName(filters.itemKeyword) === name) filters.itemKeyword = null;
  if (!filters.itemKeyword && !filters.category) filters.category = name;
}
function hasScope({ filters, period }) {
  return period.kind === 'range' || Object.entries(filters).some(([key,value]) => value && !(key === 'docKind' && value === 'all'));
}
const clarifyFilter = '未能识别筛选大类或品名，请点选条件';
function needsFilter(text, intent) {
  if (hasScope(intent)) return false;
  if (intent.intentType === 'cashSummary' && /借款|应收|应付|押金|保证金|代付|预付|备用金|取现/u.test(text)) return false;
  const subject = text.replace(/^(?:请)?(?:查|看|问)?(?:一下)?/u, '').replace(/\s+/gu, '');
  if (intent.intentType === 'rank' && /^(?:成本|结算).*最.*大类/u.test(subject)) return false;
  const overall = subject.replace(/^(?:全项目|全部|整个项目|这个项目|当前项目|项目|本项目|全工地)(?:的)?/u, '');
  if (overall !== subject && !overall.replace(/截至目前|真实|总?成本|总?结算|差额|汇总|合计|总计|一共|金额|多少钱?|[、和与的及是？?]/gu, '')) return false;
  return !/^(?:一共|合计|总计)?(?:总成本|成本|花了多少钱|余额|总余额|现金余额|账户余额|备用金余额|预付(?:款)?余额|明细|总支出|总收入|结算|总计)(?:一共|是|有|为|多少|钱|元|[？?。])*$/u.test(overall);
}

export function queryConfirm(db, user, input) {
  const x = parse(confirmation, input);
  if (x.intent.projectId !== x.projectId) throw denied(x.projectId);
  const { role } = abilityOf(db, user, x.projectId);
  if (!role) return missing(x.projectId);
  checkIntent(role, x.intent);
  const intent = { ...x.intent, period: resolvePeriod(x.intent.period) };
  if (intent.requiresFilter && !hasScope(intent)) return { ...missing(x.projectId), message: clarifyFilter };
  const result = envelope(intent, 'confirmed');
  const data = routeQuery(db, user, intent, asOfDate(intent.period));
  if (data.status === 'missing') return missing(x.projectId);
  Object.assign(result, data);
  if (data.status === 'empty') return result;
  db.prepare(`INSERT INTO v2_query_context(user_id,conversation_id,project_id,item,intent_json,confirmed_at)
    VALUES(?,?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(user_id,conversation_id) DO UPDATE SET
    project_id=excluded.project_id,item=excluded.item,intent_json=excluded.intent_json,confirmed_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP`)
    .run(user.id, x.conversationId, x.projectId, result.item, JSON.stringify(intent));
  return { ...result, status: 'ok' };
}

// Preserve account qualifiers even when the provider omits them or never responds.
function accountScope(text, accounts) {
  if (!/余额|还剩|存款|备用金|流入|流出|收支|收入|支出|多少钱/u.test(text)) return null;
  const compact = text.replace(/[\s「」『』“”]/gu, '');
  const generic = /^(?:当前|本|这个|项目|项目的|所有|各|全部|每个|各个|两个|所有的|总|各个项目的)*$/u;
  const prefix = compact.match(/^(.*?)账[户号]/u)?.[1];
  const clean = str => str.replace(/^(?:请|帮我|给我|我想|查一下|查询|查查|查|看一下|看看|看|现在|当前|这个项目|本项目|项目|的|还有|在|一下|，|,)+/u, '')
    .replace(/(?:的|两个|这两个|各个|分别|当前|现在)$/u, '');
  if (prefix != null) {
    const exact = accounts.find(a => prefix.endsWith(a.name));
    const name = clean(prefix);
    if (exact && name === exact.name) return [exact.name];
    if (!generic.test(name)) return name.split(/和|与|及|、|，|,/u).map(clean).filter(Boolean);
    const suffix = compact.match(/账[户号][：:]?(.+?)(?:的)?余额/u)?.[1];
    if (suffix && !/^(?:的|当前|总|可用|分别|还有|现在|上)$/u.test(suffix)) return [suffix];
  }
  const account = compact.match(/^(.+?(?:基本户|专户|银行卡|储蓄卡|信用卡|钱包|存折|银行|对公户|结算户))(?:的)?(?:余额|还有|还剩|收支|流入|流出)/u);
  if (account) return [clean(account[1])];
  const named = [...new Set([...accounts.map(a => a.name),'微信','支付宝','中行','工行','建行','农行'])]
    .filter(n => compact.includes(n)).sort((a,b) => b.length - a.length);
  return named.filter(n => !named.some(other => other !== n && other.includes(n)));
}

export async function queryText(db, user, input, modelOptions) {
  const x = parse(Input, input);
  const { projectId, text, conversationId } = x;
  const { role } = abilityOf(db, user, projectId);
  if (!role) return missing(projectId);
  if (role === 'manager' && moneyWords.test(text)) throw denied(projectId);
  const allowed = projects(db, user).sort((a, b) => b.name.length - a.name.length);
  const named = allowed.find((p) => text.includes(p.name));
  if (named && named.id !== projectId) {
    db.prepare('DELETE FROM v2_query_context WHERE user_id=? AND conversation_id=?').run(user.id, conversationId);
    return { ...missing(projectId), status: 'projectSelectionRequired',
      question: '原话指定「' + named.name + '」，请先切换到该项目后重问。' };
  }
  const scope = dateScope(text.replace(/(\d)\s+(?=[年月日号])/gu, '$1').replace(/([年月])\s+(?=\d)/gu, '$1'));
  const history = db.prepare('SELECT project_id,intent_json,confirmed_at FROM v2_query_context WHERE user_id=? AND conversation_id=?')
    .get(user.id, conversationId);
  const previous = history?.project_id === projectId && history.confirmed_at && followUp.test(text)
    ? QueryIntentSchema.safeParse(JSON.parse(history.intent_json)).data : null;
  if (history && !previous) db.prepare('DELETE FROM v2_query_context WHERE user_id=? AND conversation_id=?').run(user.id, conversationId);
  if (!scope) return { ...missing(projectId), status: 'needDateClarification', parseSource: 'l0_rule', decision: 'CONFIRM_REQUIRED',
    question: '日期范围不明确或格式无效，请提供明确的起止日期。' };
  const names = accountScope(scope.query, allowed.find(p => p.id === projectId)?.accounts || []);
  if (names?.length) {
    if (!['owner','finance'].includes(role)) return missing(projectId);
    const selection = resolveAccounts(db, projectId, names);
    if (selection.status) return { ...missing(projectId), ...selection, parseSource:'l0_rule' };
  }
  const facts = factQuery(db, user, { projectId, metric: 'items', item: null });
  const longestFirst = (values) => [...new Set(values.filter(Boolean))].sort((a, b) => b.length - a.length);
  const itemNames = longestFirst(facts.items.map((row) => row.item));
  const businessNos = longestFirst(facts.items.map((row) => row.businessNo));
  let intent = localIntent(x, scope, itemNames, businessNos, previous);
  const dateText = scope.filter.dateFrom && text.endsWith(scope.query) ? text.slice(0, text.length - scope.query.length).trim() : '';
  if (verifyL0Coverage(text, { parseSource: 'l0_rule', intent, itemNames, businessNos, dateText })) {
    const answer = queryConfirm(db, user, { projectId, conversationId, intent });
    return { ...answer, decision: 'AUTO_EXECUTE', parseSource: 'l0_rule' };
  }
  if (previous && (intent.filters.itemKeyword !== previous.filters.itemKeyword || intent.filters.businessNo !== previous.filters.businessNo)) {
    db.prepare('DELETE FROM v2_query_context WHERE user_id=? AND conversation_id=?').run(user.id, conversationId);
  }
  const response = await readQueryIntent(db, user, x, today(), allowed.find((p) => p.id === projectId)?.categories || [], modelOptions);
  let model = response?.fallbackReason ? null : response;
  const current = abilityOf(db, user, projectId).role;
  if (!current || current !== role) return missing(projectId);
  // 只识别完整的签收明细句式，金额词已在入口拒绝。绝不采用模型的金额排序或结算条件。
  if (role === 'manager') {
    const signed = /^(?:请)?(?:查一下)?([\p{L}\d-]{1,40})签收了哪些([^、，,？?\s]{1,20}?)[、，,]?(?:各)?(?:多少(?:个|件|平方|米|吨)|数量)?[？?]?$/u.exec(scope.query.replace(/\s+/gu, ''));
    const category = signed && categoryName(signed[2]);
    if (signed && allowed.find(p => p.id === projectId)?.categories?.includes(category)) {
      const filters = { ...intent.filters, recipient: signed[1], category, itemKeyword: null, businessNo: null };
      intent = { ...intent, filters, metric: 'quantity', basis: 'cost', intentType: 'items' };
      // 模型语义匹配时也仅保留签收人和大类，避免拼接品名或附加金额排序。
      model = model?.intentType === 'items' && ['lineList', 'quantity'].includes(model.metric)
        && model.filters.recipient === signed[1] && model.filters.category === category ? intent : null;
    }
  }
  if (model) {
    checkIntent(role, model);
    const sameSubject = previous && (!model.filters.itemKeyword || model.filters.itemKeyword === previous.filters.itemKeyword)
      && (!model.filters.businessNo || model.filters.businessNo === previous.filters.businessNo)
      && model.intentType === previous.intentType && model.basis === previous.basis;
    const filters = { ...model.filters };
    if (/结算(?:金额|额)?(?:为|是|等于)\s*(?:0|零)(?![.\d])/u.test(text)) filters.zeroSettlement = true;
    if (sameSubject) {
      for (const key of Object.keys(filters)) filters[key] ??= previous.filters[key];
    }
    if (!filters.businessNo && !filters.itemKeyword && !filters.itemNames && intent.filters.itemKeyword && model.intentType === 'items') {
      filters.itemKeyword = intent.filters.itemKeyword;
    }
    intent = { ...model, filters, period: scope.filter.dateFrom ? intent.period
      : sameSubject && model.period.kind === 'all' ? resolvePeriod(previous.period) : resolvePeriod(model.period) };
  }
  normalizeCategory(intent.filters, scope.query);
  // 模型只返回核心名时，也要保留原句中明确指定的两种规格。
  const core = intent.filters.itemKeyword;
  if (intent.intentType === 'items' && core && !intent.filters.spec && !intent.filters.itemNames) {
    const compact = scope.query.replace(/\s+/gu, '');
    const index = compact.indexOf(core);
    const pair = index < 0 ? null : /^(\d+)型?(?:和|、|[／/])(\d+)型?(?![\d.])/u.exec(compact.slice(index + core.length));
    if (pair && core.length + pair[1].length + pair[2].length < 100) {
      intent.filters.itemKeyword = core + pair[1] + '/' + pair[2];
    }
  }
  const financial = ['owner','finance'].includes(role);
  const lot = /押金|保证金|借款|代付|预付/u.exec(text)?.[0];
  const balance = /余额|应收|应付|未核销|还欠|还剩/u.test(text);
  let rule = false;
  if (names?.length || intent.filters.accountNames?.length) {
    if (!financial) return missing(projectId);
    const accountNames = names?.length ? names : intent.filters.accountNames;
    const selection = resolveAccounts(db,projectId,accountNames);
    if (selection.status) return { ...missing(projectId), ...selection, parseSource:'l0_rule' };
    rule = intent.intentType !== 'cashSummary';
    intent = { ...intent, intentType:'cashSummary', basis:'cash', metric:rule ? 'netCash' : intent.metric,
      filters:{ ...intent.filters, accountNames,
        itemKeyword: accountNames.includes(intent.filters.itemKeyword) ? null : intent.filters.itemKeyword } };
  } else if (financial && lot && (!model || ['cashSummary','items'].includes(intent.intentType))) {
    if (balance && (!model || intent.intentType === 'cashSummary')) {
      const metric = lot === '预付' ? 'prepayBalance' : lot === '代付' ? 'agentPayableBalance' : 'receivableBalance';
      rule = !model;
      intent = { ...intent, intentType:'cashSummary', basis:'cash', metric: model ? intent.metric : metric,
        filters: model ? intent.filters : { ...intent.filters, itemKeyword: lot } };
    } else if (!model || intent.intentType === 'items') {
      const docKind = lot === '预付' ? 'prepay' : 'counterparty_out';
      const filters = { ...intent.filters };
      if (!model || (filters.docKind == null && !filters.category && !filters.itemNames && !filters.itemKeyword && !/尾款/u.test(text))) {
        filters.docKind = docKind;
        filters.itemKeyword ||= lot;
      }
      if (!model) rule = true;
      intent = { ...intent, filters, metric: model ? intent.metric : 'lineList' };
    }
  }
  checkIntent(role, intent);
  if (!model && intent.filters.category && intent.metric === 'totalCost') intent.intentType = 'aggregate';
  if (needsFilter(scope.query, intent)) intent.requiresFilter = true;
  const answer = envelope(intent, model && !rule ? 'l1_llm' : 'l0_rule');
  if (response?.fallbackReason) answer.fallbackReason = response.fallbackReason;
  const scoped = !!(intent.filters.category || intent.filters.categories || intent.intentType === 'cashSummary' || intent.filters.docKind || intent.filters.accountNames);
  if (!scoped && !model && !answer.item && intent.metric !== 'costAndCash' && /(?:成本|多少钱)$/u.test(text) && !/[,，、？?]/u.test(text)) {
    return { ...missing(projectId), parseSource: answer.parseSource, fallbackReason: answer.fallbackReason };
  }
  if (intent.requiresFilter) return { ...answer, status: 'confirmRequired', decision: 'CONFIRM_REQUIRED',
    needsInput: true, question: clarifyFilter };
  const ambiguous = !scoped && ((!model && !answer.item && intent.metric !== 'costAndCash')
    || (model && !answer.item && !intent.filters.category && !intent.filters.itemNames && !intent.filters.recipient && itemNames.some((name) => text.replace(/\s+/gu, '').includes(name.replace(/\s+/gu, '')))));
  return { ...answer, status: 'confirmRequired', decision: 'CONFIRM_REQUIRED', needsInput: ambiguous,
    question: ambiguous ? '请明确要查询的品名或业务号。' : answer.item && /花了多少钱/u.test(text)
      ? '整单付款未按物料分摊，请核对查询口径。' : '请核对查询条件。' };
}
