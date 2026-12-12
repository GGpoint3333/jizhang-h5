import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { factQuery, abilityOf, parse, projects } from './v2.mjs';

const Input=z.strictObject({projectId:z.number().int().positive(),conversationId:z.string().uuid(),
  text:z.string().trim().min(1).max(300)});
const today=()=>new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
const followUp=/^(?:那|它|这个|刚才|上面|同一笔|再问)/;
const explicitDate = /(?<![\d/.])(?:(?<year>\d{4})(?<separator>[-/.])(?<month>\d{1,2})\k<separator>(?<day>\d{1,2})|(?:(?<chineseYear>\d{4})年)?(?<chineseMonth>\d{1,2})月(?<chineseDay>\d{1,2})[日号]?|(?<slashMonth>\d{1,2})\/(?<slashDay>\d{1,2}))(?![\d/]|\.\d)/g;
const relativeDate = /本年度|本年|今年|上个月|这个月|上月|本月|昨天|昨日|今天|今日/g;
const dateHint = /\d+\s*[年月日号]|(?<!\d)\d{4}\s*(?:[-/]|\.\s*\d)|(?<!\d)\d{1,2}\s*[／/]\s*\d{1,2}(?!\d)|本年度|上年度|去年度|本年|上年|今年|去年|前年|明年|昨天|昨日|今天|今日|上月|上个月|本月|这个月|前天|大前天|明天|后天|上周|本周|这周|下周|上个星期|这星期|上星期|下月|下个月|季度|近\s*(?:[\d一二两三四五六七八九十]+\s*)?[天日周月年]|半年内|年内|最近|过去|期间|之间|以来|之前|以前|之后|以后|日期|时段/;
const chineseDateHint = /[零〇一二两三四五六七八九十\d]+\s*月\s*[零〇一二两三四五六七八九十\d]+\s*[日号]/;
const durationHint = /[零〇一二两三四五六七八九十百\d]+\s*(?:个\s*)?(?:天|日|周|星期|月|年)\s*(?:之|以)?内/;
const hasDateHint = (text) => dateHint.test(text) || chineseDateHint.test(text) || durationHint.test(text);
const rangeSeparator = /^(?:至|到|[-~～—–－])$/;
const unsupportedBoundary = /截至|截止|起至今|以来|(?:之前|之后|以前|以后|起|前|后|至|到|[-~～—–－])$/;
const openDateSuffix = /^[\s，,、：:]*(?:为止|开始|之前|之后|以前|以后|以来|前|后|起|至|到|[-~～—–－])/;
const openDateStart = /(?:从|自)\s*$/;

function dateScope(text, current = today()) {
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
  const [year, month, day] = current.split('-').map(Number);
  const iso = (date) => date.toISOString().slice(0, 10);
  if (/上月|上个月/.test(match[0])) {
    return { filter: { dateFrom: iso(new Date(Date.UTC(year, month - 2, 1))), dateTo: iso(new Date(Date.UTC(year, month - 1, 0))) }, query };
  }
  if (/本年度|本年|今年/.test(match[0])) return { filter: { dateFrom: `${year}-01-01`, dateTo: current }, query };
  if (/本月|这个月/.test(match[0])) return { filter: { dateFrom: `${current.slice(0, 7)}-01`, dateTo: current }, query };
  const date = /昨天|昨日/.test(match[0]) ? iso(new Date(Date.UTC(year, month - 1, day - 1))) : current;
  return { filter: { dateFrom: date, dateTo: date }, query };
}
function requestedItem(text) {
  const plain=text.replace(/(?:今天|今日|昨天|昨日|上月|上个月|这个项目|当前项目|那|它|这个|刚才|上面|同一笔|再问)/g,'');
  const match=/(?:查|问)?([\p{Script=Han}A-Za-z0-9]{2,40}?)(?:的)?(?:成本|进货(?:单价|价)|结算(?:单价|价)|实付|付了多少|多少钱)/u.exec(plain);
  return match?.[1]?.replace(/^(?:查|问)/,'').replace(/花了$/,'')||null;
}
function periodInfo(dateFilter) {
  if (dateFilter.dateFrom || dateFilter.dateTo) {
    const from = dateFilter.dateFrom || '';
    const to = dateFilter.dateTo || '';
    return {
      periodFrom: dateFilter.dateFrom ?? null,
      periodTo: dateFilter.dateTo ?? null,
      periodLabel: from && to ? `${from} 至 ${to}` : (from || to),
    };
  }
  return { periodFrom: null, periodTo: null, periodLabel: '全项目累计' };
}

export function queryText(db, user, input) {
  const x = parse(Input, input);
  const role = abilityOf(db, user, x.projectId).role;
  const scope = dateScope(x.text);
  const dateFilter = scope?.filter ?? {};
  const period = periodInfo(dateFilter);

  const metric = /结算(?:单价|价)/.test(x.text) ? 'settleUnit' : /进货(?:单价|价)/.test(x.text) ? 'buyUnit' :
    /(?:现金|现金流|花了多少钱)/.test(x.text) ? 'costAndCash' : /(?:实付|付了多少)/.test(x.text) ? 'ownPaid' : 'cost';

  // Q-D12: 管理角色显式问金额或指标 -> 403（在按品名查询之前判断，防止存在性探测）
  if (role === 'manager' && (metric === 'costAndCash' || /多少钱|成本|实付|单价|价格|进货价|结算价/.test(x.text))) {
    throw Object.assign(new Error('DENIED'), { code: 'DENIED', projectId: x.projectId });
  }

  // M16 ③ & ADV-3: 无权限时立即返回一致的 "未查到" 形状，绝不扫描未授权项目表泄露名称
  if (!role) {
    const namedNoAuth = requestedItem(x.text);
    return {
      queryId: randomUUID(),
      projectId: x.projectId,
      item: namedNoAuth,
      metric,
      ...period,
      status: 'missing',
    };
  }

  const authorizedProjects = projects(db, user)
    .slice()
    .sort((a, b) => b.name.length - a.name.length);
  const namedProject = authorizedProjects.find((p) => p.name && x.text.includes(p.name));
  if (namedProject && namedProject.id !== x.projectId) {
    return {
      queryId: randomUUID(),
      projectId: x.projectId,
      ...period,
      status: 'projectSelectionRequired',
      question: `原话指定「${namedProject.name}」，请先切换到该项目后重问。`,
    };
  }

  if (!scope) {
    return {
      queryId: randomUUID(), projectId: x.projectId, status: 'needDateClarification',
      question: '日期范围不明确或格式无效，请提供明确的起止日期，例如 2026-12-01 至 2026-12-03。',
    };
  }

  const all = factQuery(db, user, { projectId: x.projectId, metric: 'items', item: null });
  const names = [...new Set(all.items.map((r) => r.item))].sort((a, b) => b.length - a.length);
  const explicit = names.find((name) => scope.query.includes(name)) || null;
  const bizNos = [...new Set((all.documents || []).map((d) => d.businessNo).filter(Boolean))].sort((a, b) => b.length - a.length);
  const matchedBizNo = bizNos.find((no) => scope.query.includes(no)) || null;
  const previous = db.prepare('SELECT project_id,item FROM v2_query_context WHERE user_id=? AND conversation_id=?')
    .get(user.id, x.conversationId);
  const named = requestedItem(scope.query);
  const item = matchedBizNo || named || explicit || (!named && followUp.test(x.text) && previous?.project_id === x.projectId ? previous.item : null);

  if (metric === 'costAndCash' && item && !/(?:项目|总额)/.test(x.text)) {
    return {
      queryId: randomUUID(),
      projectId: x.projectId,
      item,
      metric,
      ...period,
      status: 'needMetric',
      question: `「${item}」要查成本还是整单付款？整单付款未按物料分摊。`,
    };
  }

  // Only the item within the active (user, conversation, project) is inherited; switching project/item/user resets context
  db.prepare(`INSERT INTO v2_query_context(user_id,conversation_id,project_id,item,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(user_id,conversation_id) DO UPDATE SET project_id=excluded.project_id,item=excluded.item,updated_at=CURRENT_TIMESTAMP`)
    .run(user.id, x.conversationId, x.projectId, item);

  if (metric === 'costAndCash') {
    if (!['owner', 'finance'].includes(role)) throw Object.assign(new Error('DENIED'), { code: 'DENIED' });
    const cost = factQuery(db, user, { projectId: x.projectId, metric: 'cost', item: null, ...dateFilter });
    const cash = factQuery(db, user, { projectId: x.projectId, metric: 'cash', item: null, ...dateFilter });
    return {
      queryId: randomUUID(),
      projectId: x.projectId,
      item: null,
      metric: 'costAndCash',
      ...period,
      businessDate: dateFilter.dateFrom ?? null,
      costCent: cost.totalCent,
      cashOutflowCent: cash.totalCent,
      source: 'posted_ledger',
    };
  }

  if (!item) {
    return {
      queryId: randomUUID(),
      projectId: x.projectId,
      item: null,
      metric,
      ...period,
      status: 'needItem',
      question: '请说出品名或业务号；项目金额请说明成本还是现金。',
    };
  }

  if (metric === 'settleUnit' && !['finance', 'owner'].includes(role)) {
    return { queryId: randomUUID(), projectId: x.projectId, item, metric, ...period, status: 'missing' };
  }
  if (metric === 'buyUnit' && !['finance', 'owner', 'site', 'employee'].includes(role)) {
    return { queryId: randomUUID(), projectId: x.projectId, item, metric, ...period, status: 'missing' };
  }

  const filtered = factQuery(db, user, {
    projectId: x.projectId,
    metric: 'items',
    item: matchedBizNo ? null : item,
    ...(matchedBizNo ? { businessNo: matchedBizNo } : {}),
    ...dateFilter,
  });
  if (!filtered.items.length) {
    return { queryId: randomUUID(), projectId: x.projectId, item, metric, ...period, status: 'missing' };
  }

  return {
    queryId: randomUUID(),
    projectId: x.projectId,
    item,
    metric,
    ...period,
    status: metric === 'settleUnit' ? 'referenceOnly' : 'found',
    ...(metric === 'ownPaid' ? { totalCent: null, unallocated: true } : {}),
    rows: filtered.items.map((r) => ({
      businessNo: r.businessNo,
      businessDate: r.businessDate,
      item: r.item,
      spec: r.spec ?? null,
      quantity: r.quantity,
      unit: r.unit,
      ...('costCent' in r ? { costCent: r.costCent } : {}),
      ...('buyUnitCent' in r ? { buyUnitCent: r.buyUnitCent, buyUnitMilli: r.buyUnitMilli } : {}),
      ...('settlementReferenceCent' in r ? { settlementReferenceCent: r.settlementReferenceCent } : {}),
      paymentAllocation: r.paymentAllocation ?? null,
    })),
    documents: filtered.documents,
    ...(metric === 'settleUnit' ? { note: '没有已确认结算单价，不能回答每单位价格。以下仅为结算参考额，不作单价。' } : {}),
  };
}
