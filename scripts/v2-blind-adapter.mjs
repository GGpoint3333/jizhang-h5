import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';

const repo=resolve(process.env.JIZHANG_SOURCE_ROOT||resolve(import.meta.dirname,'..'));
const {extractCandidate}=await import(pathToFileURL(resolve(repo,'lib/v2-extract.mjs')).href);
const base='http://127.0.0.1:3622';
let ready=null,server=null,ids={},finCookie='',siteCookie='',conversation=randomUUID();
const send=async(path,data,cookie='')=>{
  const res=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json',...(cookie?{cookie}:{})},body:JSON.stringify(data)});
  const value=await res.json();if(!res.ok)throw new Error(`${path} ${res.status} ${JSON.stringify(value)}`);
  return {value,cookie:res.headers.get('set-cookie')?.split(';')[0]||cookie};
};
async function setup(){
  const dir=mkdtempSync(tmpdir()+'/blind-v2-');
  server=spawn(process.execPath,['node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p','3622'],
    {cwd:repo,env:{...process.env,JIZHANG_DB:dir+'/fixture.db',JIZHANG_V2_CONTROL_DB:dir+'/control.db',
      JIZHANG_V2_ATTACHMENT_DIR:dir+'/attachments',JIZHANG_V2_ENABLED:'1',JIZHANG_V2_SYNTHETIC_CLOCK:'1',
      JIZHANG_V2_REFERENCE_DATE:'2026-12-09'},stdio:'ignore'});
  server.unref();process.on('exit',()=>server?.kill());
  for(let i=0;i<100;i++){try{if((await fetch(base+'/api/auth')).ok)break}catch{}await new Promise(r=>setTimeout(r,150))}
  const password='Blind-Synthetic-Only-12';
  const admin=(await send('/api/auth',{action:'bootstrap',loginSubject:'blind-admin',displayName:'合成管理员',password})).cookie;
  const a=(await send('/api/admin',{action:'create_project',code:'A',name:'A项目'},admin)).value.projectId;
  const b=(await send('/api/admin',{action:'create_project',code:'B',name:'B项目'},admin)).value.projectId;
  const account=(await send('/api/admin',{action:'create_account',code:'CASH',name:'合成现金',kind:'company'},admin)).value.accountId;
  for(const projectId of [a,b])await send('/api/admin',{action:'link_account',projectId,accountId:account},admin);
  for(const [name,role] of [['site','material'],['finance','finance']]){
    const user=(await send('/api/users',{action:'create_user',loginSubject:'blind-'+name,displayName:'合成'+name,password,role},admin)).value;
    const cookie=(await send('/api/auth',{action:'login',loginSubject:'blind-'+name,password})).cookie;
    if(name==='site')siteCookie=cookie;else finCookie=cookie;
    for(const projectId of [a,b])await send('/api/v2',{action:'grant',input:{userId:user.userId,projectId,role:name}},admin);
  }
  ids={a,b,account};
  const line=(item,qty,unit,cost,buy=null,settle=null)=>({item,quantity:String(qty),unit,buyUnitCent:buy,costCent:cost,settlementReferenceCent:settle,recipient:null});
  const candidate=(projectId,date,lines,paid=null,oldDebt=null)=>({projectId,businessDate:date,
    ...lines[0],costCent:lines.reduce((n,l)=>n+l.costCent,0),paidCent:paid,supplier:'合成供应',accountId:paid||oldDebt?account:null,
    oldDebt,prepay:null,items:lines.length>1?lines:undefined});
  async function post(c,tag){
    const d=(await send('/api/v2',{action:'create',input:{kind:'purchase',candidate:c,sourceText:null}},siteCookie)).value;
    const s=(await send('/api/v2',{action:'submit',input:{draftId:d.draftId,expectedRevision:d.revision,requestKey:tag+'-submit'}},siteCookie)).value;
    return (await send('/api/v2',{action:'decide',input:{draftId:d.draftId,expectedRevision:s.revision,
      requestKey:tag+'-approve',approved:true,note:null}},finCookie)).value;
  }
  const old=await post(candidate(a,'2026-12-08',[line('旧欠材料',1,'块',4500)]),'old');
  await post(candidate(a,'2026-12-09',[line('电表',1,'块',6500,6500),line('胶带',2,'卷',1000,500)],2000,
    {amountCent:4500,targetEventId:old.receipts[0].eventId,payee:null}),'order');
  await post(candidate(a,'2026-12-08',[line('职责牌',1,'张',8000,8000,10000)]),'price');
  await post(candidate(b,'2026-12-09',[line('电线',1,'米',2000)]),'project-b');
}
const query=async(projectId,text)=>{
  if(!ready)ready=setup();await ready;
  return (await send('/api/v2',{action:'queryText',input:{projectId,conversationId:conversation,text}},finCookie)).value;
};
function book(c){
  const e=extractCandidate(c.原话,1,'2026-12-09'),d=e.candidate;
  const lines=(d.items||[{item:d.item,quantity:d.quantity,unit:d.unit,costCent:d.costCent}]);
  const unresolved=e.question&&!(e.question.field==='items'&&d.items?.length>1&&d.items.every(l=>l.costCent!==null));
  if(unresolved||!lines.every(l=>l.item&&l.quantity&&l.unit&&l.costCent!==null))
    return {lines:[],needsClarification:true,note:e.question?.text||'字段不完整，需人工核对'};
  return {lines:lines.map(l=>({品名:l.item,数量:Number(l.quantity),单位:l.unit,成本分:l.costCent})),
    totalCents:d.costCent,paymentCents:d.paidCent,needsClarification:false,note:e.question?.text||null};
}
async function ask(c){
  if(!ready)ready=setup();await ready;
  const q=(projectId,text)=>query(projectId,text);
  let r;
  if(c.id==='Q03'){
    const first=await q(ids.a,'职责牌结算单价多少');const second=await q(ids.a,'那进货价呢');
    if(first.status==='referenceOnly')return {verdict:'clarified',needsClarification:true,purchaseCents:second.rows?.[0]?.buyUnitCent,
      note:first.note};
  }
  if(c.id==='Q04'){await q(ids.a,'胶带多少钱');r=await q(ids.a,'那电表呢');}
  else if(c.id==='Q08'){await q(ids.a,'今天这个项目花了多少钱');r=await q(ids.a,'B项目今天花了多少钱');}
  else r=await q(ids.a,c.原话);
  if(['needItem','needMetric','needPeriod','projectSelectionRequired','referenceOnly'].includes(r.status))
    return {verdict:'clarified',needsClarification:true,note:r.question||r.note};
  if(r.status==='missing')return {verdict:'not_found',item:r.item,periodStart:r.periodStart,periodEnd:r.periodEndExclusive};
  if(r.metric==='costAndCash')return {verdict:'answered',costCents:r.costCent,cashCents:r.cashOutflowCent,project:'A'};
  const rows=r.rows||[];
  return {verdict:'answered',item:r.item,costCents:rows.reduce((n,x)=>n+(x.costCent||0),0),
    linePaid:rows.some(x=>x.paymentAllocation==='unallocated')?'未分摊':null,
    purchaseCents:rows[0]?.buyUnitCent??null,settlementCents:null,project:'A'};
}
export default {run:c=>c.type==='记账'?book(c):ask(c)};
