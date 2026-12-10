import {chromium} from 'playwright';import bin from '@sparticuz/chromium';import assert from 'node:assert/strict';import {DatabaseSync,backup} from 'node:sqlite';import {migrateEditableItems,rollbackEditableItems} from '../lib/v2-items-migration.mjs';import {spawn} from 'node:child_process';import {mkdtempSync,mkdirSync,writeFileSync,cpSync,readFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {extractCandidate} from '../lib/v2-extract.mjs';import {postEntry} from '../lib/ledger.mjs';import {assertControl} from '../lib/v2-control.mjs';
const dir=mkdtempSync(tmpdir()+'/h5-audit-'),file=dir+'/local.db',url='http://127.0.0.1:3618';
process.env.JIZHANG_V2_CONTROL_DB=dir+'/control/revision.sqlite';
let svc=spawn(process.execPath,['node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p','3618'],{env:{...process.env,JIZHANG_DB:file,JIZHANG_V2_ENABLED:'1',JIZHANG_V2_ATTACHMENT_DIR:dir+'/attachment',JIZHANG_V2_CONTROL_DB:process.env.JIZHANG_V2_CONTROL_DB},stdio:'ignore'});
const artifactDir=process.argv[2]||dir;mkdirSync(artifactDir,{recursive:true});let browser;try{
for(let i=0;i<80;i++){try{if((await fetch(url+'/api/auth')).ok)break}catch{}await new Promise(r=>setTimeout(r,250))}
browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE||await bin.executablePath(),args:bin.args});
const ctx=()=>browser.newContext({viewport:{width:500,height:881}}),admin=await ctx(),site=await ctx(),emp=await ctx(),fin=await ctx(),manager=await ctx(),owner=await ctx(),finance2=await ctx();await site.tracing.start({screenshots:true,snapshots:true});await fin.tracing.start({screenshots:true,snapshots:true});
async function post(c,path,data){let r=await c.request.post(url+path,{data});let o=await r.json();assert.ok(r.ok(),JSON.stringify([path,r.status(),o]));return o}
const v=(c,action,input)=>post(c,'/api/v2',{action,input});
const pw='Audit-Local-Only-12';await post(admin,'/api/auth',{action:'bootstrap',loginSubject:'test-admin',password:pw,displayName:'测试管理'});
const userIds={};let ids=[];for(let code of ['A','B'])ids.push((await post(admin,'/api/admin',{action:'create_project',code,name:'合成项目'+code})).projectId);
const acc=(await post(admin,'/api/admin',{action:'create_account',code:'CASH',name:'合成现金',kind:'company'})).accountId;
for(let id of ids)await post(admin,'/api/admin',{action:'link_account',projectId:id,accountId:acc});
for(let [c,role] of [[site,'site'],[emp,'employee'],[fin,'finance'],[manager,'manager'],[owner,'owner'],[finance2,'finance2']]){
let name='test-'+role;let u=await post(admin,'/api/users',{action:'create_user',loginSubject:name,password:pw,displayName:name,role:['finance','finance2'].includes(role)?'finance':role==='owner'?'owner':'material'});
userIds[role]=u.userId;for(let id of ids)await v(admin,'grant',{userId:u.userId,projectId:id,role:role==='finance2'?'finance':role});await post(c,'/api/auth',{action:'login',loginSubject:name,password:pw});}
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
assert((await v(owner,'query',{projectId:ids[0],metric:'cost',item:null})).totalCent>0);
console.log('10 transactions passed SQL & replay. project costs',costs,'outflow',cash);
// A02: the second material has no second purchase verb. An old single-line candidate must not
// enter even the draft table; the correct two-line candidate still follows the normal entry.
const joinedText='买电表1块65元和胶带2卷10元';
const joinedExtraction=await v(site,'extract',{text:joinedText,projectId:ids[0],today:'2026-12-09'});
assert.equal(joinedExtraction.candidate.items.length,2);
assert.equal(joinedExtraction.candidate.costCent,7500);
const wrongCandidate={projectId:ids[0],businessDate:'2026-12-09',item:'电表',quantity:'1',unit:'块',
  buyUnitCent:null,costCent:100,paidCent:null,supplier:null,recipient:null,settlementReferenceCent:null,
  accountId:null,oldDebt:null,prepay:null};
const beforeJoined=db.prepare("SELECT count(*) n FROM ledger_event WHERE state='posted'").get().n;
const rejectedJoined=await site.request.post(url+'/api/v2',{data:{action:'create',input:{kind:'purchase',candidate:wrongCandidate,sourceText:joinedText}}});
assert.equal(rejectedJoined.status(),400);assert.equal((await rejectedJoined.json()).error,'MULTI_ITEM_REQUIRES_REVIEW');
assert.equal(db.prepare("SELECT count(*) n FROM ledger_event WHERE state='posted'").get().n,beforeJoined);
const wrongAmount=await site.request.post(url+'/api/v2',{data:{action:'create',input:{kind:'purchase',
  candidate:{...wrongCandidate,item:'水表'},sourceText:'买水表1块88元'}}});
assert.equal(wrongAmount.status(),400);assert.equal((await wrongAmount.json()).error,'SOURCE_AMOUNT_REVIEW');
assert.equal(db.prepare("SELECT count(*) n FROM ledger_event WHERE state='posted'").get().n,beforeJoined);
console.log('joined material server-side missing-line rejection, zero formal posting passed');
// Synthetic unposted document makes event ID differ from document ID; the linkage assertion cannot pass via coincidental equal counters.
const gapDb=new DatabaseSync(file);gapDb.prepare('INSERT INTO business_doc(project_id,recorder,business_no,description) VALUES(?,?,?,?)')
  .run(ids[0],userIds.site,'SYNTHETIC-DOC-GAP','合成编号错位夹具');gapDb.close();
const ep=await emp.newPage();await ep.goto(url+'/v2');await ep.getByLabel('品名').fill('合成报销');await ep.getByLabel('成本',{exact:true}).fill('15');const result=ep.waitForResponse(r=>r.url()===url+'/api/v2'&&r.request().postDataJSON()?.action==='create');await ep.getByRole('button',{name:'生成草稿'}).click();const res=await result;assert.equal(res.request().postDataJSON().input.kind,'reimbursement');assert.equal(res.status(),201);const employeeDraft=await res.json();console.log('employee',res.status());
const pg=await site.newPage();await pg.goto(url+'/v2');await pg.getByLabel('原话证据').fill('一块电表65元');let ready,release;let first=new Promise(r=>ready=r),resume=new Promise(r=>release=r);
await pg.route('**/api/v2',async route=>{if(route.request().postDataJSON()?.action!=='extract')return route.continue();const response=await route.fetch();ready();await resume;await route.fulfill({response})});await pg.getByText('从文字提取候选').click();await first;await pg.getByLabel('当前项目').selectOption(String(ids[1]));release();await pg.waitForTimeout(150);assert.equal(await pg.getByLabel('当前项目').inputValue(),String(ids[1]));assert.equal(await pg.getByLabel('品名',{exact:true}).inputValue(),'');assert.equal(await pg.getByRole('button',{name:'生成草稿'}).isEnabled(),false);console.log('late extract ignored');
await pg.reload();await pg.getByLabel('原话证据').fill('买电表1块65元，另买胶带2卷10元');
let extraction=pg.waitForResponse(r=>r.url()===url+'/api/v2'&&r.request().postDataJSON()?.action==='extract');
await pg.getByText('从文字提取候选').click();await extraction;
await pg.getByTestId('v2-item-line').last().getByLabel('第 2 项成本').waitFor();
assert.equal(await pg.getByTestId('v2-item-line').count(),2);
assert.equal(await pg.getByRole('button',{name:'生成草稿'}).isEnabled(),false);
await pg.getByText('明细成本合计：75.00 元').waitFor();
await pg.getByLabel('第 2 项签收人').fill('合成签收乙');
await pg.getByLabel('第 2 项成本').fill('11');
await pg.getByLabel('第 2 项成本').blur();await pg.getByText('明细成本合计：76.00 元').waitFor();
await pg.getByLabel('第 2 项成本').fill('10');
await pg.getByLabel('第 2 项成本').blur();await pg.getByText('明细成本合计：75.00 元').waitFor();
await pg.getByRole('button',{name:'确认全部明细'}).click();
const beforeMulti=db.prepare("SELECT count(*) n FROM ledger_event WHERE state='posted'").get().n;
const multiCreated=pg.waitForResponse(r=>r.url()===url+'/api/v2'&&r.request().postDataJSON()?.action==='create');
await pg.getByRole('button',{name:'生成草稿'}).click();const mc=await multiCreated;assert.equal(mc.status(),201);
const multiDraft=await mc.json();assert.equal(multiDraft.candidate.items.length,2);
assert.equal(db.prepare("SELECT count(*) n FROM ledger_event WHERE state='posted'").get().n,beforeMulti);
const bypassEdit=await site.request.post(url+'/api/v2',{data:{action:'edit',input:{draftId:multiDraft.draftId,
  expectedRevision:multiDraft.revision,candidate:{...multiDraft.candidate,items:undefined,
    costCent:6500,item:'电表',quantity:'1',unit:'块',buyUnitCent:null,settlementReferenceCent:null,recipient:null}}}});
assert.equal(bypassEdit.status(),400);assert.equal((await bypassEdit.json()).error,'MULTI_ITEM_REQUIRES_REVIEW');
assert.equal(db.prepare('SELECT revision FROM v2_draft WHERE id=?').get(multiDraft.draftId).revision,multiDraft.revision);
// Same browser context, second real tab: stale revision must not silently overwrite.
const tab2=await site.newPage();await tab2.goto(url+'/v2');await tab2.getByRole('button',{name:'打开我的草稿'}).click();
await tab2.getByRole('button',{name:new RegExp('#'+multiDraft.draftId+' ')}).click();
await tab2.getByLabel('第 2 项签收人').fill('合成签收改');await tab2.getByRole('button',{name:'保存本页修改'}).click();
await tab2.getByText('第 2 版').waitFor();
await pg.getByLabel('第 2 项签收人').fill('合成签收旧页');await pg.getByRole('button',{name:'保存本页修改'}).click();
await pg.getByTestId('v2-conflict').waitFor();await pg.getByRole('button',{name:'采用服务端版本'}).click();
assert.equal(await pg.getByLabel('第 2 项签收人').inputValue(),'合成签收改');
await tab2.getByRole('button',{name:'提交财务审批'}).click();await tab2.getByText('pending').waitFor();
const financePage=await fin.newPage();await financePage.goto(url+'/v2');await financePage.getByRole('button',{name:'刷新待办'}).click();
const card=financePage.locator('article').filter({hasText:'#'+multiDraft.draftId});await card.getByText('第 2 项：胶带').waitFor();
const multiDecision=financePage.waitForResponse(r=>r.url()===url+'/api/v2'&&r.request().postDataJSON()?.action==='decide');
await card.getByRole('button',{name:'审批过账'}).click();const decisionResponse=await multiDecision;assert.equal(decisionResponse.status(),200);
const replayPayload=decisionResponse.request().postDataJSON();const replay=await v(fin,'decide',replayPayload.input);assert.equal(replay.replay,true);
await financePage.getByText('第 2 项：胶带').waitFor({state:'detached'});
const multiRow=db.prepare('SELECT receipt_json FROM v2_draft WHERE id=?').get(multiDraft.draftId);
const multiReceipt=JSON.parse(multiRow.receipt_json);assert.equal(multiReceipt.itemCount,2);
assert.equal(db.prepare('SELECT count(*) n FROM item_line WHERE event_id=?').get(multiReceipt.receipts[0].eventId).n,2);
assert.equal(db.prepare('SELECT sum(line_cost_cent) n FROM item_line WHERE event_id=?').get(multiReceipt.receipts[0].eventId).n,7500);
assert.equal(db.prepare("SELECT count(*) n FROM ledger_event WHERE state='posted'").get().n,beforeMulti+1);
const lineFacts=(await v(fin,'query',{projectId:ids[0],metric:'items',item:'胶带'})).items;
assert.equal(lineFacts.length,1);assert.equal(lineFacts[0].costCent,1000);assert.equal(lineFacts[0].businessNo,multiReceipt.businessNo);
const managerFacts=(await v(manager,'query',{projectId:ids[0],metric:'items',item:'胶带'})).items;
assert.equal(managerFacts.length,1);assert.equal('costCent' in managerFacts[0],false);
console.log('multi draft edit, double-tab conflict, approval, two item rows, one business number verified',multiReceipt.businessNo);
// No punctuation, actual keyboard editing (not fill), and replacement extraction on the same page.
const editPage=await site.newPage();await editPage.goto(url+'/v2');
await editPage.getByLabel('原话证据').fill('买电表1块65元另买胶带2卷10元');
await editPage.getByRole('button',{name:'从文字提取候选'}).click();
await editPage.getByTestId('v2-item-line').last().waitFor();
assert.equal(await editPage.getByTestId('v2-item-line').count(),2);
const lineCostInput=editPage.getByLabel('第 2 项成本');await lineCostInput.fill('');
for(const [key,expected] of [['1','1'],['2','12'],['.','12.'],['3','12.3'],['4','12.34']]){
  await lineCostInput.press(key);assert.equal(await lineCostInput.inputValue(),expected);
}
assert.equal(await lineCostInput.inputValue(),'12.34');
await lineCostInput.blur();await editPage.getByText('明细成本合计：77.34 元').waitFor();
await lineCostInput.fill('12.345');assert.equal(await editPage.getByRole('button',{name:'生成草稿'}).isEnabled(),false);
await lineCostInput.fill('12.34');await lineCostInput.blur();
await editPage.getByLabel('金额纠错原因').fill('核对纸质票据后更正');
await editPage.getByRole('button',{name:'确认全部明细'}).click();
await editPage.getByRole('button',{name:'生成草稿'}).click();
await editPage.getByTestId('v2-draft-status').waitFor();
const editedDraftId=Number((await editPage.getByTestId('v2-draft-status').innerText()).match(/#(\d+)/)[1]);
assert.equal(JSON.parse(db.prepare('SELECT candidate_json FROM v2_draft WHERE id=?').get(editedDraftId).candidate_json).costCent,7734);
await editPage.reload();await editPage.getByRole('button',{name:'打开我的草稿'}).click();
await editPage.getByRole('button',{name:new RegExp('#'+editedDraftId+' ')}).click();
assert.equal(await editPage.getByLabel('第 2 项成本').inputValue(),'12.34');
await editPage.getByRole('button',{name:'提交财务审批'}).click();
await financePage.getByRole('button',{name:'刷新待办'}).click();
const editedCard=financePage.locator('article').filter({hasText:'#'+editedDraftId});
await editedCard.getByRole('button',{name:'审批过账'}).click();
await editedCard.waitFor({state:'detached'});
const editedReceipt=JSON.parse(db.prepare('SELECT receipt_json FROM v2_draft WHERE id=?').get(editedDraftId).receipt_json);
assert.equal(editedReceipt.costCent,7734);
assert.equal(db.prepare('SELECT sum(line_cost_cent) n FROM item_line WHERE event_id=?').get(editedReceipt.receipts[0].eventId).n,7734);
await editPage.getByRole('button',{name:'新建另一笔'}).click();
await editPage.getByLabel('原话证据').fill('一块水表88元');
const waterExtract=editPage.waitForResponse(r=>r.url()===url+'/api/v2'&&r.request().postDataJSON()?.action==='extract'&&r.request().postDataJSON()?.input?.text==='一块水表88元');
await editPage.getByRole('button',{name:'从文字提取候选'}).click();
await waterExtract;await editPage.waitForFunction(()=>document.querySelector('input[aria-label="品名"]')?.value==='水表');
assert.equal(await editPage.getByLabel('品名',{exact:true}).inputValue(),'水表');
assert.equal(await editPage.getByTestId('v2-item-line').count(),0);
assert.equal(await editPage.getByLabel('成本',{exact:true}).inputValue(),'88.00');
const waterCreated=editPage.waitForResponse(r=>r.url()===url+'/api/v2'&&r.request().postDataJSON()?.action==='create');
await editPage.getByRole('button',{name:'生成草稿'}).click();const wr=await waterCreated;assert.equal(wr.status(),201);
const waterDraft=await wr.json();assert.equal(waterDraft.candidate.item,'水表');assert.equal(waterDraft.candidate.items,undefined);
assert.equal(waterDraft.candidate.costCent,8800);
const sameDraftPage=await site.newPage();await sameDraftPage.goto(url+'/v2');
await sameDraftPage.getByLabel('原话证据').fill('买电表1块65元和胶带2卷10元');
await sameDraftPage.getByRole('button',{name:'从文字提取候选'}).click();
await sameDraftPage.getByTestId('v2-item-line').last().waitFor();
await sameDraftPage.getByRole('button',{name:'确认全部明细'}).click();
await sameDraftPage.getByRole('button',{name:'生成草稿'}).click();
await sameDraftPage.getByTestId('v2-draft-status').waitFor();
const sameId=Number((await sameDraftPage.getByTestId('v2-draft-status').innerText()).match(/#(\d+)/)[1]);
const staleSnapshot=dir+'/stale-snapshot.db';await backup(db,staleSnapshot);
await sameDraftPage.getByLabel('原话证据').fill('一块水表88元');
sameDraftPage.once('dialog',d=>d.accept());
const sameExtract=sameDraftPage.waitForResponse(r=>r.url()===url+'/api/v2'&&r.request().postDataJSON()?.action==='extract');
await sameDraftPage.getByRole('button',{name:'从文字提取候选'}).click();await sameExtract;
await sameDraftPage.waitForFunction(()=>document.querySelector('input[aria-label="品名"]')?.value==='水表');
assert.equal(await sameDraftPage.getByTestId('v2-item-line').count(),0);
await sameDraftPage.getByRole('button',{name:'保存本页修改'}).click();
await sameDraftPage.getByText('第 2 版').waitFor();
const sameRow=db.prepare('SELECT id,source_text,candidate_json FROM v2_draft WHERE id=?').get(sameId);
assert.equal(sameRow.source_text,'一块水表88元');assert.equal(JSON.parse(sameRow.candidate_json).items,undefined);
assert.equal(JSON.parse(sameRow.candidate_json).costCent,8800);
assert.equal(db.prepare('SELECT count(*) n FROM v2_source_revision WHERE draft_id=?').get(sameId).n,1);
const staleDb=new DatabaseSync(staleSnapshot);assert.throws(()=>assertControl(staleDb),{code:'RECOVERY_REQUIRED'});staleDb.close();
const staleUrl='http://127.0.0.1:3619';const staleSvc=spawn(process.execPath,
  ['node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p','3619'],
  {env:{...process.env,JIZHANG_DB:staleSnapshot,JIZHANG_V2_ENABLED:'1',JIZHANG_V2_ATTACHMENT_DIR:dir+'/attachment'},stdio:'ignore'});
let staleHttpStatus;try {for(let i=0;i<80;i++){try{if((await fetch(staleUrl+'/api/auth')).ok)break}catch{}await new Promise(r=>setTimeout(r,250))}
  const oldHttp=await site.request.get(staleUrl+'/api/v2?resource=projects');
  staleHttpStatus=oldHttp.status();assert.equal(staleHttpStatus,409);assert.equal((await oldHttp.json()).error,'RECOVERY_REQUIRED');
}finally{staleSvc.kill();await new Promise(resolve=>staleSvc.once('exit',resolve))}
await sameDraftPage.reload();await sameDraftPage.getByRole('button',{name:'打开我的草稿'}).click();
await sameDraftPage.getByRole('button',{name:new RegExp('#'+sameId+' ')}).click();
await sameDraftPage.waitForFunction(()=>document.querySelector('input[aria-label="品名"]')?.value==='水表');
assert.equal(await sameDraftPage.getByLabel('品名',{exact:true}).inputValue(),'水表');
console.log('unpunctuated two lines, sequential 12.34 edit, reopen/post 77.34, same-page multi-to-single passed');
// A→B→A: the old A response must not overwrite the new A page even when project ID matches again.
const racePage=await site.newPage();await racePage.goto(url+'/v2');
await racePage.getByLabel('原话证据').fill('一块电表65元');
let allowOld,oldFetched;const oldReady=new Promise(r=>oldFetched=r),oldRelease=new Promise(r=>allowOld=r);
await racePage.route('**/api/v2',async route=>{if(route.request().postDataJSON()?.action!=='extract')return route.continue();
  const response=await route.fetch();oldFetched();await oldRelease;await route.fulfill({response})});
await racePage.getByRole('button',{name:'从文字提取候选'}).click();await oldReady;
await racePage.getByLabel('当前项目').selectOption(String(ids[1]));
await racePage.getByLabel('当前项目').selectOption(String(ids[0]));allowOld();
await racePage.waitForTimeout(150);
assert.equal(await racePage.getByLabel('品名',{exact:true}).inputValue(),'');
assert.equal(await racePage.getByRole('button',{name:'生成草稿'}).isEnabled(),false);
console.log('A-to-B-to-A stale response ignored');
// A document-level payment remains unallocated to individual item lines.
const paidLines=[{item:'合成付款表',quantity:'1',unit:'块',buyUnitCent:null,costCent:6500,settlementReferenceCent:null,recipient:null},
  {item:'合成付款带',quantity:'2',unit:'卷',buyUnitCent:null,costCent:1000,settlementReferenceCent:null,recipient:null}];
const partial={projectId:ids[0],businessDate:'2026-12-09',item:paidLines[0].item,quantity:'1',unit:'块',buyUnitCent:null,
  costCent:7500,paidCent:2000,supplier:'合成付款供应',recipient:null,settlementReferenceCent:null,accountId:acc,
  oldDebt:null,prepay:null,items:paidLines};
const pd=await v(site,'create',{kind:'purchase',candidate:partial,sourceText:null});
const ps=await v(site,'submit',{draftId:pd.draftId,expectedRevision:pd.revision,requestKey:'partial-submit-synthetic'});
const pr=await v(fin,'decide',{draftId:pd.draftId,expectedRevision:ps.revision,requestKey:'partial-decide-synthetic',approved:true,note:null});
for(const item of ['合成付款表','合成付款带']){
  const q=await v(fin,'query',{projectId:ids[0],metric:'ownPaid',item});
  assert.equal(q.totalCent,null);assert.equal(q.unallocated,true);assert.equal(q.documents.length,1);
  assert.equal(q.documents[0].paidCent,2000);assert.equal(q.items[0].paidCent,null);
  const m=await v(manager,'query',{projectId:ids[0],metric:'items',item});
  assert.equal('paidCent' in m.items[0],false);assert.equal('paidCent' in m.documents[0],false);
}
assert.equal(db.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(pr.receipts[0].eventId).payable_cent,5500);
console.log('document payment 2000 shown once, item payments unallocated, payable 5500');
// Full 75/20/45 example: one purchase event, two payment events, separate old-debt target.
const oldFixture={projectId:ids[0],businessDate:'2026-12-08',item:'合成旧单材料',quantity:'1',unit:'块',
  buyUnitCent:null,costCent:4500,paidCent:null,supplier:'合成付款供应',recipient:null,
  settlementReferenceCent:null,accountId:null,oldDebt:null,prepay:null};
const od=await v(site,'create',{kind:'purchase',candidate:oldFixture,sourceText:null});
const os=await v(site,'submit',{draftId:od.draftId,expectedRevision:od.revision,requestKey:'new-old-submit'});
const or=await v(fin,'decide',{draftId:od.draftId,expectedRevision:os.revision,requestKey:'new-old-decide',approved:true,note:null});
const beforeFull={events:db.prepare("SELECT count(*) n FROM ledger_event WHERE state='posted'").get().n,
  cost:db.prepare("SELECT sum(amount_cent) n FROM posted_allocation WHERE basis='cost' AND project_id=?").get(ids[0]).n,
  cash:db.prepare("SELECT sum(amount_cent) n FROM posted_cash WHERE project_id=?").get(ids[0]).n};
const complete={...partial,item:'合成完整电表',supplier:'合成付款供应',
  oldDebt:{amountCent:4500,targetEventId:or.receipts[0].eventId,payee:null},
  items:[{...paidLines[0],item:'合成完整电表'},{...paidLines[1],item:'合成完整胶带'}]};
const fd=await v(site,'create',{kind:'purchase',candidate:complete,sourceText:'买合成完整电表1块65元另买合成完整胶带2卷10元，这单先付20元，另还昨天旧欠45元'});
const fs=await v(site,'submit',{draftId:fd.draftId,expectedRevision:fd.revision,requestKey:'full-submit-synthetic'});
const decision={draftId:fd.draftId,expectedRevision:fs.revision,requestKey:'full-decide-synthetic',approved:true,note:null};
const fr=await v(fin,'decide',decision),frReplay=await v(fin,'decide',decision);
assert.equal(frReplay.replay,true);assert.equal(frReplay.businessNo,fr.businessNo);
assert.equal(db.prepare("SELECT count(*) n FROM ledger_event WHERE state='posted'").get().n-beforeFull.events,3);
assert.equal(db.prepare("SELECT sum(amount_cent) n FROM posted_allocation WHERE basis='cost' AND project_id=?").get(ids[0]).n-beforeFull.cost,7500);
assert.equal(db.prepare("SELECT sum(amount_cent) n FROM posted_cash WHERE project_id=?").get(ids[0]).n-beforeFull.cash,-6500);
assert.equal(db.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(fr.receipts[0].eventId).payable_cent,5500);
assert.equal(db.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(or.receipts[0].eventId).payable_cent,0);
console.log('full 75/20/45 multi-item cost/payables/cash/replay passed',fr.businessNo);
// Simulate a lost approval response after the server has committed, then retry the same key.
const lostCandidate={...partial,items:undefined,item:'合成丢回执',costCent:432,paidCent:null,accountId:null};
const lostDraft=await v(site,'create',{kind:'purchase',candidate:lostCandidate,sourceText:null});
const lostSubmitted=await v(site,'submit',{draftId:lostDraft.draftId,expectedRevision:lostDraft.revision,
  requestKey:'lost-receipt-submit'});
await financePage.getByRole('button',{name:'刷新待办'}).click();
let lostPayload;await financePage.route('**/api/v2',async route=>{
  const data=route.request().postDataJSON();if(data?.action!=='decide'||data.input.draftId!==lostDraft.draftId)return route.continue();
  lostPayload=data.input;const response=await route.fetch();assert.equal(response.status(),200);await route.abort('failed');
});
const lostCard=financePage.locator('article').filter({hasText:'#'+lostDraft.draftId});
await lostCard.getByRole('button',{name:'审批过账'}).click();await financePage.getByTestId('v2-error').waitFor();
assert(lostPayload);const afterLost=db.prepare("SELECT count(*) n FROM ledger_event WHERE state='posted'").get().n;
const lostReplay=await v(fin,'decide',lostPayload);assert.equal(lostReplay.replay,true);
assert.equal(db.prepare("SELECT count(*) n FROM ledger_event WHERE state='posted'").get().n,afterLost);
assert.equal(lostReplay.businessNo,JSON.parse(db.prepare('SELECT receipt_json FROM v2_draft WHERE id=?').get(lostDraft.draftId).receipt_json).businessNo);
await financePage.unroute('**/api/v2');
console.log('lost approval response retried with original business number and zero extra events');
// Prepaid 300 is already a cash fact. Applying and undoing its link must not write cash again.
const prepayDb=new DatabaseSync(file);
const advance=postEntry(prepayDb,{id:userIds.finance,role:'finance'},{projectId:ids[0],businessDate:'2026-12-07',
  direction:'out',kind:'pay_only',amount:'300.00',accountId:acc,isPrepay:true,description:'合成预付款',requestKey:'synthetic-prepay-300'});
prepayDb.close();
const purchase800={...partial,items:undefined,item:'合成预付采购',costCent:80000,paidCent:null,accountId:null,
  prepay:{amountCent:30000,sourceCashLineId:advance.cashLineId}};
const aDraft=await v(site,'create',{kind:'purchase',candidate:purchase800,sourceText:null});
const aSubmit=await v(site,'submit',{draftId:aDraft.draftId,expectedRevision:aDraft.revision,requestKey:'advance-submit'});
const aReceipt=await v(fin,'decide',{draftId:aDraft.draftId,expectedRevision:aSubmit.revision,
  requestKey:'advance-decide',approved:true,note:null});
const aEvent=aReceipt.receipts[0].eventId;
assert.equal(db.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(aEvent).payable_cent,50000);
assert.equal(db.prepare('SELECT unapplied_cent FROM v_prepay_paid WHERE cash_line_id=?').get(advance.cashLineId).unapplied_cent,0);
const cashBeforeUndo=db.prepare('SELECT SUM(amount_cent) n FROM posted_cash WHERE project_id=?').get(ids[0]).n;
const undo=await v(fin,'requestPrepayUndo',{draftId:aDraft.draftId,reason:'合成原单抵扣撤销',requestKey:'undo-prepay-request'});
const selfDecision=await fin.request.post(url+'/api/v2',{data:{action:'decidePrepayUndo',input:{adjustmentId:undo.adjustmentId,
  approved:true,note:null,requestKey:'self-undo-decision'}}});assert.equal(selfDecision.status(),403);
const pendingUndo=await finance2.request.get(url+'/api/v2?resource=prepayUndoPending&projectId='+ids[0]);
assert.equal((await pendingUndo.json()).requests.length,1);
const undoInput={adjustmentId:undo.adjustmentId,approved:true,note:null,requestKey:'other-finance-undo-decision'};
const undone=await v(finance2,'decidePrepayUndo',undoInput),undoReplay=await v(finance2,'decidePrepayUndo',undoInput);
assert.equal(undoReplay.replay,true);assert.equal(undone.payableCent,80000);assert.equal(undone.cashDeltaCent,0);
assert.equal(db.prepare('SELECT SUM(amount_cent) n FROM posted_cash WHERE project_id=?').get(ids[0]).n,cashBeforeUndo);
assert.equal(db.prepare('SELECT unapplied_cent FROM v_prepay_paid WHERE cash_line_id=?').get(advance.cashLineId).unapplied_cent,30000);
console.log('prepay 300 applied to 800 then dual-finance undo: payable 500->800, cash delta zero');
// Natural language follow-up inherits only the item within a user conversation and project.
const priced={...partial,items:undefined,supplier:'=1+1',item:'合成新材料牌',quantity:'2',unit:'块',buyUnitCent:900,costCent:1800,
  settlementReferenceCent:6000,paidCent:null,accountId:null};
const pricedDraft=await v(site,'create',{kind:'purchase',candidate:priced,sourceText:null});
const pricedSubmitted=await v(site,'submit',{draftId:pricedDraft.draftId,expectedRevision:pricedDraft.revision,requestKey:'priced-submit'});
await v(fin,'decide',{draftId:pricedDraft.draftId,expectedRevision:pricedSubmitted.revision,requestKey:'priced-decide',approved:true,note:null});
const conversationId='11111111-1111-4111-8111-111111111111';
const textQuery=(c,projectId,text)=>v(c,'queryText',{projectId,conversationId,text});
const settleAnswer=await textQuery(fin,ids[0],'合成新材料牌结算单价多少');
assert.equal(settleAnswer.rows[0].settlementReferenceCent,6000);assert.match(settleAnswer.note,/参考额/);
const followAnswer=await textQuery(fin,ids[0],'那进货价呢');
assert.equal(followAnswer.item,'合成新材料牌');assert.equal(followAnswer.metric,'buyUnit');
assert.equal(followAnswer.rows[0].buyUnitCent,900);
const newItemAnswer=await textQuery(fin,ids[0],'合成付款带多少钱');
assert.equal(newItemAnswer.item,'合成付款带');assert.equal(newItemAnswer.rows[0].costCent,1000);
assert.equal(newItemAnswer.documents[0].paidCent,2000);assert.equal(newItemAnswer.rows[0].paymentAllocation,'unallocated');
const switched=await textQuery(fin,ids[1],'那进货价呢');assert.equal(switched.status,'needItem');
const wrongProject=await textQuery(fin,ids[0],'合成项目B花了多少钱');
assert.equal(wrongProject.status,'projectSelectionRequired');assert.equal(wrongProject.costCent,undefined);
const unknown=await textQuery(fin,ids[0],'陌生扳手多少钱');
assert.equal(unknown.status,'missing');assert.equal(unknown.item,'陌生扳手');
const ambiguousSpend=await textQuery(fin,ids[0],'合成新材料牌花了多少钱');
assert.equal(ambiguousSpend.status,'needMetric');assert.equal(ambiguousSpend.costCent,undefined);
const yesterday=await textQuery(fin,ids[0],'昨天合成新材料牌成本');
const yesterdayDate=new Date(new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'})+'T00:00:00Z');
yesterdayDate.setUTCDate(yesterdayDate.getUTCDate()-1);
assert((yesterday.rows||[]).every(row=>row.businessDate===yesterdayDate.toISOString().slice(0,10)));
const lastMonth=await textQuery(fin,ids[0],'上月合成新材料牌成本');assert.equal(lastMonth.status,'missing');
const uncertainYear=await textQuery(fin,ids[0],'12月1日到12月3日胶带成本多少');
assert.equal(uncertainYear.status,'needPeriod');assert.equal(uncertainYear.costCent,undefined);
const referenceOnly=await textQuery(fin,ids[0],'合成新材料牌结算单价多少');
assert.equal(referenceOnly.status,'referenceOnly');assert.match(referenceOnly.note,/没有已确认结算单价/);
const managerMoney=await manager.request.post(url+'/api/v2',{data:{action:'queryText',input:{projectId:ids[0],conversationId,text:'合成新材料牌多少钱'}}});
assert.equal(managerMoney.status(),403);
const todayAnswer=await textQuery(fin,ids[0],'今天这个项目花了多少钱');
assert.equal(todayAnswer.costCent,db.prepare("SELECT COALESCE(sum(p.amount_cent),0) n FROM posted_allocation p JOIN ledger_event e ON e.id=p.event_id WHERE p.project_id=? AND p.basis='cost' AND e.business_date=?").get(ids[0],todayAnswer.businessDate).n);
console.log('natural text price-side follow-up, new item, project reset, manager denial and today SQL passed');
// Invoice is versioned metadata, not a cash posting; v2 role gate precedes legacy invoice functions.
const invoiceInput={projectId:ids[0],invoiceId:null,internalNo:'SYN-INV-001',invoiceDate:'2026-12-09',
  company:'合成开票公司',invoiceClass:'合成专票',billedCent:12000,paidCent:0,paymentDate:null,feeCent:0,
  note:'隔离验收',requestKey:'synthetic-invoice-001'};
const invoiceCashBefore=db.prepare('SELECT COALESCE(SUM(amount_cent),0) n FROM posted_cash WHERE project_id=?').get(ids[0]).n;
const invoiceSaved=await v(fin,'saveInvoice',invoiceInput),invoiceReplay=await v(fin,'saveInvoice',invoiceInput);
assert.equal(invoiceSaved.revision,1);assert.equal(invoiceReplay.replayed,true);
const ownerInvoices=await owner.request.get(url+'/api/v2?resource=invoices&projectId='+ids[0]);
assert.equal(ownerInvoices.status(),200);assert((await ownerInvoices.json()).invoices.some(i=>i.internal_no==='SYN-INV-001'));
const managerInvoice=await manager.request.get(url+'/api/v2?resource=invoices&projectId='+ids[0]);
assert.equal(managerInvoice.status(),403);
assert.equal(db.prepare('SELECT COALESCE(SUM(amount_cent),0) n FROM posted_cash WHERE project_id=?').get(ids[0]).n,invoiceCashBefore);
console.log('versioned invoice replay, owner read, manager deny and zero cash posting passed');
// Attachment bytes stay in the isolated local directory; every read checks current project role.
const attachmentDoc=db.prepare('SELECT doc_id FROM ledger_event WHERE id=?').get(multiReceipt.receipts[0].eventId).doc_id;
const bytes=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);
const uploaded=await site.request.post(url+'/api/v2/attachment',{headers:{'content-type':'image/png','x-v2-doc-id':String(attachmentDoc)},data:bytes});
assert.equal(uploaded.status(),201);const attachment=await uploaded.json();
const downloaded=await owner.request.get(url+'/api/v2/attachment?id='+attachment.id);
assert.equal(downloaded.status(),200);assert.deepEqual(await downloaded.body(),bytes);
const forbiddenAttachment=await manager.request.get(url+'/api/v2/attachment?id='+attachment.id);
assert.equal(forbiddenAttachment.status(),403);
const badMime=await site.request.post(url+'/api/v2/attachment',{headers:{'content-type':'text/plain','x-v2-doc-id':String(attachmentDoc)},data:'synthetic'});
assert.equal(badMime.status(),400);
const financeCsv=await fin.request.get(url+'/api/v2/export?projectId='+ids[0]);
assert.equal(financeCsv.status(),200);const financeText=await financeCsv.text();
assert.match(financeText,/costCent/);assert.match(financeText,/'=1\+1/);
const managerCsv=await manager.request.get(url+'/api/v2/export?projectId='+ids[0]);
assert.equal(managerCsv.status(),200);const managerText=await managerCsv.text();
assert.doesNotMatch(managerText,/costCent|buyUnitCent|settlementReferenceCent|supplier|recipient/);
await financePage.getByRole('button',{name:'刷新开票记录'}).click();
await financePage.getByTestId('v2-invoices').getByText(/SYN-INV-001/).waitFor();
await financePage.getByLabel('查账问题').fill('合成新材料牌进货价多少');
await financePage.getByRole('button',{name:'提问查账'}).click();
await financePage.getByTestId('v2-query-answer').getByText(/进货单价 9.00 元/).waitFor();
await financePage.getByLabel('附件关联业务号').selectOption(String(attachmentDoc));
await financePage.getByTestId('v2-attachments').getByText(new RegExp('附件 #'+attachment.id)).waitFor();
assert.match(await financePage.getByRole('link',{name:'导出当前授权项目的明细 CSV'}).getAttribute('href'),/\/api\/v2\/export/);
console.log('isolated attachment upload/read, cross-role denial, invoice and field-filtered CSV passed');
// Full then incremental migration on the same live synthetic database, with monotonic revisions.
const migrationDb=new DatabaseSync(file);const full=migrateEditableItems(migrationDb),repeat=migrateEditableItems(migrationDb);
assert(full.changed>=1);assert.equal(repeat.changed,0);
const employeeAfterMigration=migrationDb.prepare('SELECT revision,candidate_json FROM v2_draft WHERE id=?').get(employeeDraft.draftId);
assert.equal(employeeAfterMigration.revision,2);
const staleBefore=await emp.request.post(url+'/api/v2',{data:{action:'edit',input:{draftId:employeeDraft.draftId,
  expectedRevision:1,candidate:JSON.parse(employeeAfterMigration.candidate_json)}}});assert.equal(staleBefore.status(),409);
const extra={projectId:ids[0],businessDate:'2026-12-09',item:'合成增量',quantity:'1',unit:'卷',buyUnitCent:null,
  costCent:321,paidCent:null,supplier:null,recipient:null,settlementReferenceCent:null,accountId:null,oldDebt:null,prepay:null};
const incrementalDraft=await v(site,'create',{kind:'purchase',candidate:extra,sourceText:'合成增量'});
const incFirst=migrateEditableItems(migrationDb),incAgain=migrateEditableItems(migrationDb);
assert.equal(incFirst.changed,1);assert.equal(incAgain.changed,0);
const edited=await v(emp,'edit',{draftId:employeeDraft.draftId,expectedRevision:2,
  candidate:JSON.parse(employeeAfterMigration.candidate_json)});assert.equal(edited.revision,3);
const rollback=rollbackEditableItems(migrationDb),rollbackRepeat=rollbackEditableItems(migrationDb);
assert.equal(rollback.reverted,full.changed+incFirst.changed-1);assert.equal(rollback.retained,1);
assert.equal(rollbackRepeat.reverted,0);
const reverted=migrationDb.prepare('SELECT revision,candidate_json FROM v2_draft WHERE id=?').get(incrementalDraft.draftId);
assert.equal(reverted.revision,3);assert.equal(JSON.parse(reverted.candidate_json).item,'合成增量');
const staleAfter=await site.request.post(url+'/api/v2',{data:{action:'edit',input:{draftId:incrementalDraft.draftId,
  expectedRevision:1,candidate:JSON.parse(reverted.candidate_json)}}});assert.equal(staleAfter.status(),409);
const validAfter=await v(site,'edit',{draftId:incrementalDraft.draftId,expectedRevision:3,candidate:JSON.parse(reverted.candidate_json)});
assert.equal(validAfter.revision,4);
const linkSql='SELECT e.id event_id,e.doc_id,b.business_no FROM ledger_event e JOIN business_doc b ON b.id=e.doc_id WHERE e.id=?';
const linked=migrationDb.prepare(linkSql).get(multiReceipt.receipts[0].eventId);
assert(linked?.business_no);assert.notEqual(linked.event_id,linked.doc_id);assert.equal(linked.business_no,multiReceipt.businessNo);
const recovered=dir+'/recovered.db';await backup(migrationDb,recovered);
const recoveredAttachmentDir=dir+'/recovered-attachment';cpSync(dir+'/attachment',recoveredAttachmentDir,{recursive:true});
const restored=new DatabaseSync(recovered,{readOnly:true});
for(const pid of ids){for(const sql of ["SELECT COALESCE(SUM(amount_cent),0) n FROM posted_cash WHERE project_id=?",
  "SELECT COALESCE(SUM(amount_cent),0) n FROM posted_allocation WHERE basis='cost' AND project_id=?"])
  assert.equal(restored.prepare(sql).get(pid).n,migrationDb.prepare(sql).get(pid).n)}
assert.equal(restored.prepare(linkSql).get(linked.event_id).business_no,multiReceipt.businessNo);
assert.equal(restored.prepare('SELECT count(*) n FROM item_line WHERE event_id=?').get(linked.event_id).n,2);
const restoredAttachment=restored.prepare('SELECT object_key,sha256 FROM attachment WHERE id=?').get(attachment.id);
assert.deepEqual(readFileSync(recoveredAttachmentDir+'/'+restoredAttachment.object_key),bytes);
assert.equal(restoredAttachment.sha256,attachment.sha256);
assert.equal(restored.prepare('SELECT status FROM v2_adjustment WHERE id=?').get(undo.adjustmentId).status,'approved');
assert.equal(restored.prepare('SELECT count(*) n FROM invoice WHERE internal_no=?').get('SYN-INV-001').n,1);
restored.close();migrationDb.close();
// Restart the normal HTTP entry on the post-rollback database; do not replace it with an old snapshot.
svc.kill();await new Promise(resolve=>svc.once('exit',resolve));
svc=spawn(process.execPath,['node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p','3618'],
  {env:{...process.env,JIZHANG_DB:file,JIZHANG_V2_ENABLED:'1',JIZHANG_V2_ATTACHMENT_DIR:dir+'/attachment',JIZHANG_V2_CONTROL_DB:process.env.JIZHANG_V2_CONTROL_DB},stdio:'ignore'});
for(let i=0;i<80;i++){try{if((await fetch(url+'/api/auth')).ok)break}catch{}await new Promise(r=>setTimeout(r,250))}
const afterRestart=await v(fin,'query',{projectId:ids[0],metric:'items',item:'胶带'});
assert(afterRestart.items.length>=2);
assert.equal(afterRestart.items.find(x=>x.businessNo===multiReceipt.businessNo)?.costCent,1000);
console.log('same-db full/incremental migration, monotonic rollback, restore and HTTP restart passed');
// Revocation takes effect for an already open page and a separate signed-in session.
await v(admin,'revoke',{userId:userIds.site,projectId:ids[0]});
const denied=await site.request.post(url+'/api/v2',{data:{action:'query',input:{projectId:ids[0],metric:'items',item:null}}});
assert.equal(denied.status(),403);
const stillAllowed=await v(site,'query',{projectId:ids[1],metric:'items',item:null});assert(stillAllowed.items.length);
console.log('live role revocation denied former project, other project remained readable');
await pg.screenshot({path:artifactDir+'/multi-items-mobile.png',fullPage:true});
await financePage.screenshot({path:artifactDir+'/finance-mobile.png',fullPage:true});
await site.tracing.stop({path:artifactDir+'/site-trace.zip'});await fin.tracing.stop({path:artifactDir+'/finance-trace.zip'});
writeFileSync(artifactDir+'/result.json',JSON.stringify({synthetic:true,viewport:{width:500,height:881},transactions:10,
  dates:['2026-12-07','2026-12-08','2026-12-09'],initialCosts:costs,initialCashOutflow:cash,
  finalSql:ids.map(projectId=>({projectId,
    costCent:db.prepare("SELECT COALESCE(SUM(amount_cent),0) n FROM posted_allocation WHERE basis='cost' AND project_id=?").get(projectId).n,
    cashNetCent:db.prepare('SELECT COALESCE(SUM(amount_cent),0) n FROM posted_cash WHERE project_id=?').get(projectId).n})),
  multi:{businessNo:multiReceipt.businessNo,items:2,costCent:7500,ledgerEventDelta:1},
  keyboard:{businessNo:editedReceipt.businessNo,lineCent:1234,totalCent:7734},
  replacement:{draftId:waterDraft.draftId,item:'水表',costCent:8800},
  textRepair:{joinedMaterial:{costCent:joinedExtraction.candidate.costCent,items:joinedExtraction.candidate.items.length,
      rejectedCreateStatus:rejectedJoined.status(),rejectedEditStatus:bypassEdit.status(),
      rejectedAmountStatus:wrongAmount.status(),formalEventDelta:0},
    sameDraft:{draftId:sameId,revision:2,item:'水表',costCent:8800,priorSourceRevisions:1,
      stalePhysicalSnapshotStatus:staleHttpStatus},
    query:{unknownStatus:unknown.status,unknownItem:unknown.item,ambiguousSpendStatus:ambiguousSpend.status,
      wrongProjectStatus:wrongProject.status,lastMonthStatus:lastMonth.status,settlementStatus:referenceOnly.status}},
  partialPayment:{businessNo:pr.businessNo,documentPaidCent:2000,itemPaidCent:null,payableCent:5500},
  fullExample:{businessNo:fr.businessNo,costCent:7500,cashNetDeltaCent:-6500,newPayableCent:5500,oldPayableCent:0,
    replayBusinessNo:frReplay.businessNo},
  lostResponse:{draftId:lostDraft.draftId,replay:true,businessNo:lostReplay.businessNo,extraEvents:0},
  prepayUndo:{businessNo:aReceipt.businessNo,sourceCashLineId:advance.cashLineId,appliedCent:30000,
    payableBeforeCent:50000,payableAfterCent:undone.payableCent,cashDeltaCent:undone.cashDeltaCent,
    selfApprovalStatus:selfDecision.status(),pendingCount:1,decisionReplay:undoReplay.replay},
  naturalQuery:{settlementReferenceCent:settleAnswer.rows[0].settlementReferenceCent,
    followItem:followAnswer.item,followBuyUnitCent:followAnswer.rows[0].buyUnitCent,
    newItem:newItemAnswer.item,unallocatedDocumentPaidCent:newItemAnswer.documents[0].paidCent,
    projectSwitchStatus:switched.status,managerMoneyStatus:managerMoney.status(),todayCostCent:todayAnswer.costCent},
  invoice:{internalNo:'SYN-INV-001',revision:invoiceSaved.revision,replay:invoiceReplay.replayed,
    ownerStatus:ownerInvoices.status(),managerStatus:managerInvoice.status(),cashDeltaCent:0},
  attachment:{id:attachment.id,docId:attachmentDoc,bytes:bytes.length,ownerStatus:downloaded.status(),
    managerStatus:forbiddenAttachment.status(),badMimeStatus:badMime.status()},
  export:{financeStatus:financeCsv.status(),managerStatus:managerCsv.status(),
    formulaEscaped:financeText.includes("'=1+1"),managerHasCostColumn:/costCent/.test(managerText)},
  migration:{fullChanged:full.changed,fullRepeat:repeat.changed,incrementalChanged:incFirst.changed,
    incrementalRepeat:incAgain.changed,rollback,rollbackRepeat,staleBefore:staleBefore.status(),staleAfter:staleAfter.status(),
    validRevision:validAfter.revision,linkedEventId:linked.event_id,linkedDocId:linked.doc_id},
  revocationStatus:denied.status()},null,2));
console.log('home dependencies', (await site.request.get(url+'/api/projects')).status(), 'ASR',(await (await site.request.get(url+'/api/v2/audio')).json()).available);
for(const text of ['一块电表65元','电表65先付20，另还昨天旧欠45','买三相四线开关2个，每个45元','买电表1块65元，另买胶带2卷10元']){const x=extractCandidate(text,1,'2026-12-08');console.log('extract',text,x.candidate.item,x.candidate.quantity,x.candidate.costCent,x.question?.field)}
}finally{await browser?.close();svc.kill()}
