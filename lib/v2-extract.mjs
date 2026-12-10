import { parseUtterance, normalizeFormalYuan } from './parse.mjs';
import { units } from './money.mjs';

const value=(x)=>x==null||x===''?null:String(x);
const cent=(x)=>{try{return x==null||x===''?null:units(String(x))}catch{return null}};
const purchaseAction=/(?:另|再|又)?(?:采购|购买|买了|买|购)/g;
const joinedMaterial=/(?:和|及|与)(?=[^\d，,。；;]{2,30}\d+(?:\.\d+)?(?:个|块|卷|米|张|套|台|根|箱))/g;
const implicitMaterial=/(?:另(?!买|购)|[，,、。；;](?!\s*(?:另|再|又|买|购)))(?=[^\d，,。；;]{2,30}\d+(?:\.\d+)?(?:个|块|卷|米|张|套|台|根|箱))/g;
const linePattern=/^\s*(.+?)(\d+(?:\.\d{1,2})?)(个|块|卷|米|张|套|台|根|箱)\s*(?:(?:共|合计|总价|计)\s*)?(\d+(?:\.\d{1,2})?)?\s*(?:元)?/;
// Segment by purchase actions rather than punctuation; payment and old-debt clauses remain document-level.
export function purchaseSegments(text) {
  const normalized=normalizeFormalYuan(String(text||''));
  const actions=[...normalized.matchAll(purchaseAction),...normalized.matchAll(joinedMaterial),...normalized.matchAll(implicitMaterial)]
    .sort((a,b)=>a.index-b.index).filter((a,i,all)=>!i||a.index!==all[i-1].index);
  if(actions.length<2)return {multiple:false,lines:[]};
  const lines=actions.map((action,index)=>{
    const end=index+1<actions.length?actions[index+1].index:normalized.length;
    const fragment=normalized.slice(action.index+action[0].length,end).replace(/^[，,、。；;\s]+/,'');
    const match=linePattern.exec(fragment);
    const cost=match?.[4]?cent(match[4]):null;
    return {fragment,start:action.index,end,matched:!!match&&!!cost,line:match?{
      item:match[1].trim(),quantity:match[2],unit:match[3],buyUnitCent:null,
      costCent:cost,settlementReferenceCent:null,recipient:null}:null};
  });
  return {multiple:true,lines};
}
// Independent quantity/unit scan: a second material cannot disappear merely because it has no
// repeated purchase verb. This is intentionally separate from purchaseSegments' action boundaries.
export function sourceMaterialEvidence(text) {
  const normalized=normalizeFormalYuan(String(text||''));
  const matches=[...normalized.matchAll(/(\d+(?:\.\d{1,2})?)(个|块|卷|米|张|套|台|根|箱)/g)];
  return matches.map((m,i)=>{
    const from=i?matches[i-1].index+matches[i-1][0].length:0;
    const prefix=normalized.slice(from,m.index).replace(/^.*?(?:买|购|采购|购买|另买|和|及|与)/,'')
      .replace(/^.*?(?:元|，|,|。|；|;|、)/,'').trim();
    const tail=normalized.slice(m.index+m[0].length);
    const stated=/^\s*(?:共|合计|总价|计)?\s*(\d+(?:\.\d{1,2})?)元/.exec(tail);
    return {start:m.index,end:m.index+m[0].length,item:prefix.replace(/^(?:另|再|又|和|及|与)/,'').trim(),
      quantity:m[1],unit:m[2],statedCostCent:stated?cent(stated[1]):null};
  }).filter(x=>x.item.length>=2 && !/^(?:先付|已付|另还|付了)/.test(x.item));
}
export function sourceUnattributed(text) {
  const match=/(?:顺便说一下|顺便说|另外提醒|明天开会)[^，。；;]*/.exec(String(text||''));
  return match?.[0]||null;
}
// 文字与转写共用入口。仅产出候选；返回一个优先级最高的可操作问题，绝不写正式账。
export function extractCandidate(text,projectId,today) {
  const raw=String(text||'');
  const normalized=normalizeFormalYuan(raw);
  // Multiple purchases must never become a silently truncated single-line draft.
  const segmented=purchaseSegments(normalized),multiple=segmented.multiple;
  const independent=sourceMaterialEvidence(normalized);
  const unattributed=sourceUnattributed(normalized);
  const multiLines=multiple&&segmented.lines.every(s=>s.line)?segmented.lines.map(s=>s.line):null;
  const f=parseUtterance(normalized,today);
  const item=f.items?.[0]||{};
  const mark=(role,n)=>{
    if(n==null)return null;
    const s=String(n),at=raw.indexOf(s);
    return {role,start:at<0?null:at,end:at<0?null:at+s.length,quote:at<0?null:raw.slice(at,at+s.length)};
  };
  const ambiguousBare=/([\u4e00-\u9fa5A-Za-z]{2,})\s*(\d+(?:\.\d{1,2})?)\s*(?:先付|已付|付了|付)\s*(\d+(?:\.\d{1,2})?)/.exec(normalized);
  // 仅匹配整句起始的「一块电表65元」这种明确数量、品名与总价；其它口语仍交给原解析及澄清。
  const upfront=/^\s*([一二两三四五六七八九十]|\d+(?:\.\d{1,2})?)\s*(个|块|米|张|套|台|根|箱)\s*([\u4e00-\u9fa5A-Za-z0-9]{2,40}?)\s*(\d+(?:\.\d{1,2})?)元\s*$/.exec(normalized);
  const digit={'一':'1','二':'2','两':'2','三':'3','四':'4','五':'5','六':'6','七':'7','八':'8','九':'9','十':'10'};
  const only=independent.length===1?independent[0]:null;
  const explicitSettle=/(?:约定|参考|一口价|结算)(?:一口价)?(?:结算)?\s*(\d+(?:\.\d{1,2})?)元/.exec(normalized);
  const cost=cent(f.cost),paid=cent(f.amount),qty=upfront?(digit[upfront[1]]||upfront[1]):only?.quantity??value(item.qty),
    name=upfront?upfront[3]:only?.item??(ambiguousBare?ambiguousBare[1]:value(item.item_name));
  const project=f.projectUnknown||f.projectAmbiguous||f.projectName||f.projectId;
  let question=null;
  if(project&&(!f.projectId||Number(f.projectId)!==Number(projectId))) question={field:'projectId',text:'原话指定了哪个实际入账项目？请选择已授权项目。'};
  else if(multiple||independent.length>1) question={field:'items',text:segmented.lines.some(s=>!s.matched)||independent.length>segmented.lines.length?'有采购明细缺少明确金额或数量；请逐项补齐并核对。':'请逐项核对多笔采购的品名、数量、单位和金额，确认全部明细后才能生成草稿。'};
  else if(unattributed) question={field:'unattributed',text:`原话里的「${unattributed}」不是账务明细。请删去这段非账务文字并重新提取，或注明忽略原因。`};
  else if(ambiguousBare&&(!cost||cost===paid)) question={field:'costCent',text:`${ambiguousBare[2]} 元是本笔采购的总成本吗？请核对后填写成本。`};
  else if(f.costConflict) question={field:'costCent',text:`总成本与数量乘单价不一致，请核对 ${f.costConflict.stated} 与 ${f.costConflict.computed} 元。`};
  else if(!name) question={field:'item',text:'这笔采购的品名是什么？'};
  else if(!qty||!(upfront?.[2]||only?.unit||item.unit)) question={field:'quantity',text:'采购数量和单位是多少？'};
  else if(!cost&&!upfront) question={field:'costCent',text:'本笔采购的总成本是多少？'};
  else if(f.extraPayments?.some(e=>e.repayOld&&!e.linkTargetEventId)) question={field:'oldDebt.targetEventId',text:'另还的旧欠抵哪张原单？请在草稿中选择业务号。'};
  return {sourceText:raw,normalizedText:normalized,question,
    candidate:{projectId:Number(projectId)||null,businessDate:value(f.businessDate||f.businessDateHint),
      item:multiLines?.[0].item??name,quantity:multiLines?.[0].quantity??qty,unit:multiLines?.[0].unit??value(upfront?.[2]||only?.unit||item.unit),buyUnitCent:multiLines?null:cent(item.buy_unit),
      costCent:multiLines?multiLines.reduce((s,line)=>s+(line.costCent||0),0):multiple?null:ambiguousBare?null:upfront?cent(upfront[4]):only?.statedCostCent??cost,
      paidCent:paid,supplier:value(f.supplier),recipient:multiLines?null:value(f.recipient),settlementReferenceCent:multiLines?null:explicitSettle?cent(explicitSettle[1]):cent(f.refSettle),
      accountId:null,oldDebt:f.extraPayments?.find(e=>e.repayOld)?{
        amountCent:cent(f.extraPayments.find(e=>e.repayOld).amount),targetEventId:null,
        payee:value(f.extraPayments.find(e=>e.repayOld).payee)}:null,prepay:f.prepayApply?.amount?{
        amountCent:cent(f.prepayApply.amount),sourceCashLineId:null}:null,...(multiLines?{items:multiLines}:{})},
    evidence:{item:mark('item',name),cost:mark('cost',f.cost),paid:mark('paid',f.amount),unattributed} };
}
