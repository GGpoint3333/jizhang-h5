import {chromium} from 'playwright';import bin from '@sparticuz/chromium';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';import {spawn} from 'node:child_process';import {mkdtempSync} from 'node:fs';import {tmpdir} from 'node:os';import {extractCandidate} from '../lib/v2-extract.mjs';
const dir=mkdtempSync(tmpdir()+'/h5-audit-'),file=dir+'/local.db',url='http://127.0.0.1:3618';
const svc=spawn(process.execPath,['node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p','3618'],{env:{...process.env,JIZHANG_DB:file,JIZHANG_V2_ENABLED:'1'},stdio:'ignore'});
let browser;try{
for(let i=0;i<80;i++){try{if((await fetch(url+'/api/auth')).ok)break}catch{}await new Promise(r=>setTimeout(r,250))}
browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE||await bin.executablePath(),args:bin.args});
const ctx=()=>browser.newContext({viewport:{width:500,height:881}}),admin=await ctx(),site=await ctx(),emp=await ctx(),fin=await ctx(),manager=await ctx();
async function post(c,path,data){let r=await c.request.post(url+path,{data});let o=await r.json();assert.ok(r.ok(),JSON.stringify([path,r.status(),o]));return o}
const v=(c,action,input)=>post(c,'/api/v2',{action,input});
const pw='Audit-Local-Only-12';await post(admin,'/api/auth',{action:'bootstrap',loginSubject:'test-admin',password:pw,displayName:'测试管理'});
let ids=[];for(let code of ['A','B'])ids.push((await post(admin,'/api/admin',{action:'create_project',code,name:'合成项目'+code})).projectId);
const acc=(await post(admin,'/api/admin',{action:'create_account',code:'CASH',name:'合成现金',kind:'company'})).accountId;
for(let id of ids)await post(admin,'/api/admin',{action:'link_account',projectId:id,accountId:acc});
for(let [c,role] of [[site,'site'],[emp,'employee'],[fin,'finance'],[manager,'manager']]){
let name='test-'+role;let u=await post(admin,'/api/users',{action:'create_user',loginSubject:name,password:pw,displayName:name,role:role==='finance'?'finance':'material'});
for(let id of ids)await v(admin,'grant',{userId:u.userId,projectId:id,role});await post(c,'/api/auth',{action:'login',loginSubject:name,password:pw});}
let db=new DatabaseSync(file,{readOnly:true}),old, costs=[0,0],cash=[0,0];
for(let i=0;i<10;i++){
let j=i<2?0:i%2,pid=ids[j],cost=i===0?4500:i===1?6500:5100+37*i,paid=i===0?0:i===1?2000:100*i, extra=i===1?4500:0;
let c={projectId:pid,businessDate:i===0?'2026-12-07':'2026-12-08',item:'合成材料'+i,quantity:'1',unit:'块',buyUnitCent:null,costCent:cost,paidCent:paid,supplier:'合成供应'+i,recipient:'合成签收'+i,settlementReferenceCent:i%2?9000+i:null,accountId:acc,oldDebt:extra?{amountCent:extra,targetEventId:old,payee:null}:null,prepay:null};
let d=await v(site,'create',{kind:'purchase',candidate:c,sourceText:null}),s=await v(site,'submit',{draftId:d.draftId,expectedRevision:d.revision,requestKey:'submit-fixture-'+i});
let decision={draftId:d.draftId,expectedRevision:s.revision,requestKey:'decide-fixture-'+i,approved:true,note:null};let receipt=await v(fin,'decide',decision);await v(fin,'decide',decision);
if(!i)old=receipt.receipts.find(x=>x.role==='cost').eventId;
costs[j]+=cost;cash[j]+=paid+extra;assert.equal(db.prepare("SELECT SUM(amount_cent) n FROM posted_allocation WHERE project_id=? AND basis='cost'").get(pid).n,costs[j]);assert.equal(db.prepare('SELECT COALESCE(SUM(amount_cent),0) n FROM posted_cash WHERE project_id=?').get(pid).n,0-cash[j]);
if(i===1){const q=await v(fin,'query',{projectId:pid,metric:'cash',item:null});assert.equal(q.totalCent,cash[j]);console.log('65/20/45',JSON.stringify({queryCash:q.totalCent,ledgerOutflow:cash[j],oldDue:db.prepare('select payable_cent from v_payable where target_event_id=?').get(old)?.payable_cent??0,newDue:db.prepare('select payable_cent from v_payable where target_event_id=?').get(receipt.receipts[0].eventId)?.payable_cent,events:db.prepare("select count(*) n from ledger_event where state='posted'").get().n}));}}
for(let j=0;j<2;j++){const items=(await v(manager,'query',{projectId:ids[j],metric:'items',item:null})).items;assert(items.length);assert(items.every(x=>x.projectId===ids[j]&&!('costCent'in x)&&!('paidCent'in x)));}
console.log('10 transactions passed SQL & replay. project costs',costs,'outflow',cash);
const ep=await emp.newPage();await ep.goto(url+'/v2');await ep.getByLabel('品名').fill('合成报销');await ep.getByLabel('成本',{exact:true}).fill('15');const result=ep.waitForResponse(r=>r.url()===url+'/api/v2'&&r.request().postDataJSON()?.action==='create');await ep.getByRole('button',{name:'生成草稿'}).click();const res=await result;assert.equal(res.request().postDataJSON().input.kind,'reimbursement');assert.equal(res.status(),201);console.log('employee',res.status());
const pg=await site.newPage();await pg.goto(url+'/v2');await pg.getByLabel('原话证据').fill('一块电表65元');let ready,release;let first=new Promise(r=>ready=r),resume=new Promise(r=>release=r);
await pg.route('**/api/v2',async route=>{if(route.request().postDataJSON()?.action!=='extract')return route.continue();const response=await route.fetch();ready();await resume;await route.fulfill({response})});await pg.getByText('从文字提取候选').click();await first;await pg.getByLabel('当前项目').selectOption(String(ids[1]));release();await pg.waitForTimeout(150);assert.equal(await pg.getByLabel('当前项目').inputValue(),String(ids[1]));assert.equal(await pg.getByLabel('品名').inputValue(),'');assert.equal(await pg.getByRole('button',{name:'生成草稿'}).isEnabled(),false);console.log('late extract ignored');
await pg.reload();await pg.getByLabel('原话证据').fill('买电表1块65元，另买胶带2卷10元');let extraction=pg.waitForResponse(r=>r.url()===url+'/api/v2'&&r.request().postDataJSON()?.action==='extract');await pg.getByText('从文字提取候选').click();await extraction;assert.equal(await pg.getByText('生成草稿').isEnabled(),false);assert.match(await pg.getByTestId('v2-question').innerText(),/多笔采购/);console.log('multi candidate blocked');
console.log('home dependencies', (await site.request.get(url+'/api/projects')).status(), 'ASR',(await (await site.request.get(url+'/api/v2/audio')).json()).available);
for(const text of ['一块电表65元','电表65先付20，另还昨天旧欠45','买三相四线开关2个，每个45元','买电表1块65元，另买胶带2卷10元']){const x=extractCandidate(text,1,'2026-12-08');console.log('extract',text,x.candidate.item,x.candidate.quantity,x.candidate.costCent,x.question?.field)}
}finally{await browser?.close();svc.kill()}
