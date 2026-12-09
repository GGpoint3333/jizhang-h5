import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { factQuery, abilityOf, parse } from './v2.mjs';

const Input=z.strictObject({projectId:z.number().int().positive(),conversationId:z.string().uuid(),
  text:z.string().trim().min(1).max(300)});
const today=()=>new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
const followUp=/^(?:那|它|这个|刚才|上面|同一笔|再问)/;
export function queryText(db,user,input) {
  const x=parse(Input,input),role=abilityOf(db,user,x.projectId).role;
  if(!role)throw Object.assign(new Error('DENIED'),{code:'DENIED'});
  const dateFilter=/(?:今天|今日)/.test(x.text)?{dateFrom:today(),dateTo:today()}:{};
  const all=factQuery(db,user,{projectId:x.projectId,metric:'items',item:null});
  const names=[...new Set(all.items.map(r=>r.item))].sort((a,b)=>b.length-a.length);
  const explicit=names.find(name=>x.text.includes(name))||null;
  const previous=db.prepare('SELECT project_id,item FROM v2_query_context WHERE user_id=? AND conversation_id=?')
    .get(user.id,x.conversationId);
  const item=explicit||(!explicit&&followUp.test(x.text)&&previous?.project_id===x.projectId?previous.item:null);
  const metric=/结算(?:单价|价)/.test(x.text)?'settleUnit':/进货(?:单价|价)/.test(x.text)?'buyUnit':
    /(?:现金|现金流|花了多少钱)/.test(x.text)?'costAndCash':/(?:实付|付了多少)/.test(x.text)?'ownPaid':'cost';
  if(['manager'].includes(role)&&metric!=='costAndCash'){
    if(/多少钱|成本|实付|单价|价格|进货价|结算价/.test(x.text))throw Object.assign(new Error('DENIED'),{code:'DENIED'});
  }
  if(role==='manager'&&metric==='costAndCash')throw Object.assign(new Error('DENIED'),{code:'DENIED'});
  // Only the item can be inherited; period, metric, price side and unit are parsed afresh each turn.
  db.prepare(`INSERT INTO v2_query_context(user_id,conversation_id,project_id,item,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(user_id,conversation_id) DO UPDATE SET project_id=excluded.project_id,item=excluded.item,updated_at=CURRENT_TIMESTAMP`)
    .run(user.id,x.conversationId,x.projectId,item);
  if(metric==='costAndCash'){
    if(!['owner','finance'].includes(role))throw Object.assign(new Error('DENIED'),{code:'DENIED'});
    const cost=factQuery(db,user,{projectId:x.projectId,metric:'cost',item:null,...dateFilter});
    const cash=factQuery(db,user,{projectId:x.projectId,metric:'cash',item:null,...dateFilter});
    return {queryId:randomUUID(),projectId:x.projectId,item:null,metric:'costAndCash',
      businessDate:dateFilter.dateFrom??null,costCent:cost.totalCent,cashOutflowCent:cash.totalCent,
      source:'posted_ledger'};
  }
  if(!item)return {queryId:randomUUID(),projectId:x.projectId,item:null,metric,status:'needItem',
    question:'请说出品名或业务号；项目金额请说明成本还是现金。'};
  const filtered=factQuery(db,user,{projectId:x.projectId,metric:'items',item,...dateFilter});
  if(!filtered.items.length)return {queryId:randomUUID(),projectId:x.projectId,item,metric,status:'missing'};
  if(metric==='settleUnit'&&!['finance','owner'].includes(role))throw Object.assign(new Error('DENIED'),{code:'DENIED'});
  if(metric==='buyUnit'&&!['finance','owner','site','employee'].includes(role))throw Object.assign(new Error('DENIED'),{code:'DENIED'});
  return {queryId:randomUUID(),projectId:x.projectId,item,metric,status:'found',
    rows:filtered.items.map(r=>({businessNo:r.businessNo,businessDate:r.businessDate,item:r.item,
      quantity:r.quantity,unit:r.unit,...('costCent'in r?{costCent:r.costCent}:{}),
      ...('buyUnitCent'in r?{buyUnitCent:r.buyUnitCent}:{}),
      ...('settlementReferenceCent'in r?{settlementReferenceCent:r.settlementReferenceCent}:{}),
      paymentAllocation:r.paymentAllocation??null})),documents:filtered.documents,
    ...(metric==='settleUnit'?{note:'结算参考额不等于已确认结算单价；未明确计价单位时不推算单价。'}:{})};
}
