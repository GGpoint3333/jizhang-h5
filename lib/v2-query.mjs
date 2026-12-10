import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { factQuery, abilityOf, parse, projects } from './v2.mjs';

const Input=z.strictObject({projectId:z.number().int().positive(),conversationId:z.string().uuid(),
  text:z.string().trim().min(1).max(300)});
const today=()=>new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
const followUp=/^(?:那|它|这个|刚才|上面|同一笔|再问)/;
function dateScope(text) {
  const current=today();
  const shift=(n)=>{const d=new Date(current+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10)};
  if(/昨天|昨日/.test(text))return {dateFrom:shift(-1),dateTo:shift(-1)};
  if(/今天|今日/.test(text))return {dateFrom:current,dateTo:current};
  if(/上月|上个月/.test(text)){
    const [year,month]=current.split('-').map(Number),first=new Date(Date.UTC(year,month-2,1)),last=new Date(Date.UTC(year,month-1,0));
    return {dateFrom:first.toISOString().slice(0,10),dateTo:last.toISOString().slice(0,10)};
  }
  return {};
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
  const dateFilter = dateScope(x.text);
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

  const all = factQuery(db, user, { projectId: x.projectId, metric: 'items', item: null });
  const names = [...new Set(all.items.map((r) => r.item))].sort((a, b) => b.length - a.length);
  const explicit = names.find((name) => x.text.includes(name)) || null;
  const bizNos = [...new Set((all.documents || []).map((d) => d.businessNo).filter(Boolean))].sort((a, b) => b.length - a.length);
  const matchedBizNo = bizNos.find((no) => x.text.includes(no)) || null;
  const previous = db.prepare('SELECT project_id,item FROM v2_query_context WHERE user_id=? AND conversation_id=?')
    .get(user.id, x.conversationId);
  const named = requestedItem(x.text);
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
      ...('buyUnitCent' in r ? { buyUnitCent: r.buyUnitCent } : {}),
      ...('settlementReferenceCent' in r ? { settlementReferenceCent: r.settlementReferenceCent } : {}),
      paymentAllocation: r.paymentAllocation ?? null,
    })),
    documents: filtered.documents,
    ...(metric === 'settleUnit' ? { note: '没有已确认结算单价，不能回答每单位价格。以下仅为结算参考额，不作单价。' } : {}),
  };
}
