import { createHash, randomBytes } from 'node:crypto';
import { AbilityBuilder, createMongoAbility, subject } from '@casl/ability';
import { permittedFieldsOf } from '@casl/ability/extra';
import { purchaseQuantity } from './v2-quantity.mjs';
import { z } from 'zod';
import { tx } from './db.mjs';
import { postEntry } from './ledger.mjs';
import { linkPayment, unlinkPayment } from './payment.mjs';
import { audit } from './perm.mjs';
import { money, units, lineCost } from './money.mjs';
import { purchaseSegments, sourceMaterialEvidence, sourceUnattributed } from './v2-extract.mjs';

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const cent = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positive = cent.refine((n) => n > 0);
const id = z.number().int().positive();
const date = z.iso.date();
export const CandidateLine = z.strictObject({
  item:z.string().trim().min(2).max(100),quantity:purchaseQuantity,unit:z.string().trim().min(1).max(12),
  buyUnitCent:positive.nullable(),costCent:positive,settlementReferenceCent:cent.nullable(),
  recipient:z.string().trim().max(100).nullable(),
});
export const Candidate = z.strictObject({
  projectId: id, businessDate: date,
  item: z.string().trim().min(2).max(100), quantity: purchaseQuantity,
  unit: z.string().trim().min(1).max(12), buyUnitCent: positive.nullable(), costCent: positive, paidCent: cent.nullable(),
  supplier: z.string().trim().max(100).nullable(), recipient: z.string().trim().max(100).nullable(),
  settlementReferenceCent: cent.nullable(), accountId: id.nullable(),
  oldDebt: z.strictObject({ amountCent: positive, targetEventId: id.nullable(), payee: z.string().trim().max(100).nullable() }).nullable(),
  prepay: z.strictObject({ amountCent: positive, sourceCashLineId: id.nullable() }).nullable(),
  items:z.array(CandidateLine).min(1).max(50).optional(),
  omittedItems:z.array(z.strictObject({item:z.string().min(2).max(100),reason:z.string().min(2).max(200)})).max(50).optional(),
  sourceCorrectionReason:z.string().trim().min(2).max(200).optional(),
}).superRefine((c,ctx)=>{
  if (!c.items) return;
  const first=c.items[0];
  if (c.item!==first.item||c.quantity!==first.quantity||c.unit!==first.unit||c.buyUnitCent!==first.buyUnitCent||
      c.settlementReferenceCent!==first.settlementReferenceCent||c.recipient!==first.recipient||
      c.items.reduce((n,line)=>n+line.costCent,0)!==c.costCent)
    ctx.addIssue({code:'custom',message:'ITEM_TOTAL_MISMATCH'});
});
const linesOf=c=>c.items??[{item:c.item,quantity:c.quantity,unit:c.unit,buyUnitCent:c.buyUnitCent,
  costCent:c.costCent,settlementReferenceCent:c.settlementReferenceCent,recipient:c.recipient}];
const make = z.strictObject({ kind: z.enum(['purchase','reimbursement']), candidate: Candidate, sourceText: z.string().max(4000).nullable() });
const update = z.strictObject({ draftId: id, expectedRevision: id, candidate: Candidate });
const reextract = update.extend({sourceText:z.string().trim().min(1).max(4000)}).strict();
const draftRef = z.strictObject({ draftId: id, expectedRevision: id, requestKey: z.string().min(8).max(128) });
const decision = draftRef.extend({ approved: z.boolean(), note: z.string().trim().max(500).nullable() }).strict();
const query = z.strictObject({ projectId: id, metric: z.enum(['items','cost','cash','cashNet','ownPaid']), item: z.string().max(100).nullable(),
  dateFrom:date.optional(),dateTo:date.optional() });
const grant = z.strictObject({ userId: id, projectId: id, role: z.enum(['owner','finance','manager','site','employee']) });
const extract=z.strictObject({text:z.string().min(1).max(4000),projectId:id,today:date});
const oldDocs=z.strictObject({projectId:id,payee:z.string().trim().max(100).nullable(),amountCent:positive.nullable()});
const undoRequest=z.strictObject({draftId:id,reason:z.string().trim().min(2).max(500),requestKey:z.string().min(8).max(128)});
const undoDecision=z.strictObject({adjustmentId:id,approved:z.boolean(),note:z.string().trim().max(500).nullable(),requestKey:z.string().min(8).max(128)});
const FactDto=z.strictObject({id,lineIndex:z.number().int().nonnegative().optional(),projectId:id,businessDate:date,item:z.string(),quantity:z.string(),unit:z.string(),
  status:z.literal('approved'),businessNo:z.string(),costCent:cent.optional(),paidCent:cent.nullable().optional(),
  paymentAllocation:z.literal('unallocated').nullable().optional(),
  buyUnitCent:cent.nullable().optional(),settlementReferenceCent:cent.nullable().optional(),supplier:z.string().nullable().optional(),recipient:z.string().nullable().optional()});
export const Input = { make, update, reextract, draftRef, decision, query, grant, extract, oldDocs, undoRequest, undoDecision };
export function parse(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) fail('BAD_INPUT');
  return result.data;
}
const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function roleOf(db, user, projectId) {
  const role = db.prepare(`SELECT v.role FROM v2_project_role v JOIN app_user u ON u.id=v.user_id
    JOIN project p ON p.id=v.project_id WHERE v.project_id=? AND v.user_id=? AND u.active=1 AND p.archived=0`).get(projectId, user.id);
  return role?.role || null;
}
export function abilityOf(db, user, projectId) {
  const role = roleOf(db, user, projectId);
  const { can, build } = new AbilityBuilder(createMongoAbility);
  const common = ['id','lineIndex','projectId','businessDate','item','quantity','unit','status','businessNo'];
  if (role === 'owner' || role === 'finance') can('read','Fact', [...common,'costCent','paidCent','paymentAllocation','buyUnitCent','settlementReferenceCent','supplier','recipient']);
  if (role === 'manager') can('read','Fact', common);
  if (role === 'site' || role === 'employee') can('read','Fact', [...common,'costCent','paidCent','paymentAllocation','buyUnitCent'], { ownerId: user.id });
  if (role === 'site' || role === 'employee') { can('create','Draft'); can('edit','Draft',{ownerId:user.id}); can('submit','Draft',{ownerId:user.id}); }
  if (role === 'finance' && user.role === 'finance') can('approve','Draft');
  return { role, ability: build() };
}
function requireRole(db, user, projectId, action, type, data = {}) {
  const { role, ability } = abilityOf(db, user, projectId);
  if (!role || !ability.can(action, subject(type, data))) fail('DENIED');
  return ability;
}
function ownDraft(db, user, draftId, action) {
  const row = db.prepare('SELECT * FROM v2_draft WHERE id=?').get(draftId);
  if (!row) fail('NOT_FOUND');
  requireRole(db, user, row.project_id, action, 'Draft', {ownerId:row.owner_id});
  return row;
}
function once(db, user, action, key, payload, work) {
  const hash = sha(payload);
  return tx(db, () => {
    const prior = db.prepare('SELECT * FROM v2_request WHERE actor_id=? AND action=? AND request_key=?').get(user.id,action,key);
    if (prior) { if (prior.payload_hash !== hash) fail('KEY_CONFLICT'); return {...JSON.parse(prior.response_json),replay:true}; }
    const response = work();
    db.prepare('INSERT INTO v2_request(actor_id,action,request_key,payload_hash,response_json) VALUES(?,?,?,?,?)')
      .run(user.id,action,key,hash,JSON.stringify(response));
    return response;
  });
}
export function grantRole(db, user, data) {
  const x = parse(grant,data);
  if (user.role !== 'admin' || x.userId === user.id) fail('DENIED');
  const target = db.prepare('SELECT id,global_role,active FROM app_user WHERE id=?').get(x.userId);
  if (!target?.active || target.global_role === 'admin') fail('DENIED');
  if (x.role === 'finance' && target.global_role !== 'finance') fail('BAD_ROLE');
  if (x.role === 'owner' && target.global_role !== 'owner') fail('BAD_ROLE');
  if (['site','employee','manager'].includes(x.role) && !['material','field','admin'].includes(target.global_role)) fail('BAD_ROLE');
  if (!db.prepare('SELECT 1 FROM project WHERE id=? AND archived=0').get(x.projectId)) fail('NOT_FOUND');
  return tx(db, () => {
    db.prepare(`INSERT INTO v2_project_role(user_id,project_id,role,granted_by) VALUES(?,?,?,?)
      ON CONFLICT(user_id,project_id) DO UPDATE SET role=excluded.role,granted_by=excluded.granted_by`).run(x.userId,x.projectId,x.role,user.id);
    audit(db,{requestId:'v2/grant/'+randomBytes(8).toString('hex'),actorId:user.id,projectId:x.projectId,action:'v2_grant',objectType:'v2_project_role',objectKey:String(x.userId),after:{role:x.role}});
    return {ok:true};
  });
}
export function revokeRole(db,user,{userId,projectId}) {
  if (user.role !== 'admin' || Number(userId) === user.id) fail('DENIED');
  return tx(db, () => {
    db.prepare('DELETE FROM v2_project_role WHERE user_id=? AND project_id=?').run(userId,projectId);
    audit(db,{requestId:'v2/revoke/'+randomBytes(8).toString('hex'),actorId:user.id,projectId,action:'v2_revoke',objectType:'v2_project_role',objectKey:String(userId)});
    return {ok:true};
  });
}
export function projects(db,user) {
  return db.prepare(`SELECT p.id,p.name,v.role FROM project p JOIN v2_project_role v ON v.project_id=p.id
    WHERE v.user_id=? AND p.archived=0 ORDER BY p.id`).all(user.id).map((p)=>({
      ...p,accounts:['site','employee','finance'].includes(p.role)
        ? db.prepare(`SELECT a.id,a.name FROM project_account pa JOIN cash_account a ON a.id=pa.account_id WHERE pa.project_id=?`).all(p.id)
        : [],
    }));
}
export function openOldDocs(db,user,input) {
  const x=parse(oldDocs,input), {role}=abilityOf(db,user,x.projectId);
  if (!['site','employee','finance','owner'].includes(role)) fail('DENIED');
  const rows=db.prepare(`SELECT d.event_id,d.business_no,d.business_date,d.counterparty,d.payee,
    d.cost_cent-d.linked_cent AS payable_cent FROM v_open_doc d
    WHERE d.project_id=? AND d.cost_cent>d.linked_cent ORDER BY d.business_date DESC,d.event_id DESC LIMIT 100`).all(x.projectId);
  return {projectId:x.projectId,docs:rows.filter(r=>(!x.amountCent||r.payable_cent>=x.amountCent)&&
    (!x.payee||r.payee===x.payee||r.counterparty===x.payee)).map(r=>({
      eventId:r.event_id,businessNo:r.business_no,businessDate:r.business_date,
      counterparty:r.counterparty,payee:r.payee,
      ...(['owner','finance'].includes(role)?{payableCent:r.payable_cent}:{})
    }))};
}
export function createDraft(db,user,input) {
  const x = parse(make,input), c = x.candidate;
  validateSourceLines(c,x.sourceText);
  if ((x.kind === 'reimbursement' ? 'employee':'site') !== roleOf(db,user,c.projectId)) fail('DENIED');
  requireRole(db,user,c.projectId,'create','Draft');
  return tx(db, () => {
    const r = db.prepare(`INSERT INTO v2_draft(owner_id,project_id,kind,candidate_json,source_text)
      VALUES(?,?,?,?,?)`).run(user.id,c.projectId,x.kind,JSON.stringify(c),x.sourceText);
    return {draftId:Number(r.lastInsertRowid),revision:1,status:'editing',candidate:c,sourceText:x.sourceText};
  });
}
export function readDraft(db,user,{draftId}) {
  const r = ownDraft(db,user,Number(draftId),'edit');
  return {draftId:r.id,revision:r.revision,status:r.status,candidate:JSON.parse(r.candidate_json),
    sourceText:r.source_text,receipt:r.receipt_json?JSON.parse(r.receipt_json):null};
}
export function myDrafts(db,user,projectId) {
  const pid=parse(id,projectId);
  const {role}=abilityOf(db,user,pid);
  if(!['site','employee'].includes(role)) fail('DENIED');
  return db.prepare(`SELECT id,revision,status,candidate_json FROM v2_draft WHERE project_id=? AND owner_id=?
    ORDER BY id DESC LIMIT 30`).all(pid,user.id).map(r=>({draftId:r.id,revision:r.revision,status:r.status,item:JSON.parse(r.candidate_json).item}));
}
export function editDraft(db,user,input) {
  const x = parse(update,input), r = ownDraft(db,user,x.draftId,'edit');
  if (r.status !== 'editing' && r.status !== 'returned') fail('ALREADY_DECIDED');
  if (r.revision !== x.expectedRevision) fail('VERSION');
  if (x.candidate.projectId !== r.project_id) fail('PROJECT_MISMATCH');
  validateSourceLines(x.candidate,r.source_text);
  return tx(db, () => {
    const changed=db.prepare(`UPDATE v2_draft SET candidate_json=?, revision=revision+1,status='editing'
      WHERE id=? AND revision=? AND status IN ('editing','returned')`).run(JSON.stringify(x.candidate),r.id,r.revision);
    if (!changed.changes) fail('VERSION');
    return {draftId:r.id,revision:r.revision+1,status:'editing',candidate:x.candidate,sourceText:r.source_text};
  });
}
export function reextractDraft(db,user,input) {
  const x=parse(reextract,input),r=ownDraft(db,user,x.draftId,'edit');
  if(!['editing','returned'].includes(r.status))fail('ALREADY_DECIDED');
  if(r.revision!==x.expectedRevision)fail('VERSION');
  if(x.candidate.projectId!==r.project_id)fail('PROJECT_MISMATCH');
  validateSourceLines(x.candidate,x.sourceText);
  return tx(db,()=>{
    db.prepare(`INSERT INTO v2_source_revision(draft_id,revision,source_text,candidate_json,replaced_by)
      VALUES(?,?,?,?,?)`).run(r.id,r.revision,r.source_text,r.candidate_json,user.id);
    const changed=db.prepare(`UPDATE v2_draft SET candidate_json=?,source_text=?,revision=revision+1,status='editing'
      WHERE id=? AND revision=? AND status IN ('editing','returned')`)
      .run(JSON.stringify(x.candidate),x.sourceText,r.id,r.revision);
    if(!changed.changes)fail('VERSION');
    return {draftId:r.id,revision:r.revision+1,status:'editing',candidate:x.candidate,sourceText:x.sourceText};
  });
}
function validateApproval(c) {
  for(const line of linesOf(c)) if(line.buyUnitCent!==null && lineCost(units(line.quantity),line.buyUnitCent)!==line.costCent) fail('LINE_SUM');
  if (c.paidCent !== null && c.paidCent > 0 && !c.accountId) fail('NEED_ACCOUNT');
  if (c.oldDebt && (!c.oldDebt.targetEventId || !c.accountId)) fail('NEED_TARGET');
  if (c.prepay && !c.prepay.sourceCashLineId) fail('NEED_TARGET');
  if (c.prepay && c.prepay.amountCent > c.costCent - (c.paidCent ?? 0)) fail('COST_CONFLICT');
}
function validateSourceLines(c,sourceText) {
  const found=purchaseSegments(sourceText);
  const lines=linesOf(c),omitted=c.omittedItems||[];
  const unassigned=sourceUnattributed(sourceText);
  if(unassigned&&!omitted.some(o=>o.item===unassigned))fail('MULTI_ITEM_REQUIRES_REVIEW');
  const independent=sourceMaterialEvidence(sourceText);
  for(const material of independent) {
    const matching=lines.filter(line=>line.item===material.item&&line.quantity===material.quantity&&line.unit===material.unit);
    const covered=matching.length>0
      ||omitted.some(line=>line.item===material.item);
    if(!covered) fail('MULTI_ITEM_REQUIRES_REVIEW');
  }
  for(const material of independent){
    const matching=lines.filter(line=>line.item===material.item&&line.quantity===material.quantity&&line.unit===material.unit);
    if(material.statedCostCent!==null&&matching.length&&
      !matching.some(line=>line.costCent===material.statedCostCent)&&!c.sourceCorrectionReason)
      fail('SOURCE_AMOUNT_REVIEW');
  }
  if(!found.multiple)return;
  if(lines.length+omitted.length<found.lines.length) fail('MULTI_ITEM_REQUIRES_REVIEW');
  for(const fragment of found.lines) {
    const named=fragment.line?.item;
    if(named && !lines.some(line=>line.item===named) && !omitted.some(o=>o.item===named)) fail('MULTI_ITEM_REQUIRES_REVIEW');
  }
}
export function submitDraft(db,user,input) {
  const x=parse(draftRef,input);
  return once(db,user,'submit',x.requestKey,x,() => {
    const r=ownDraft(db,user,x.draftId,'submit');
    if (r.revision!==x.expectedRevision) fail('VERSION');
    if (r.status!=='editing' && r.status!=='returned') fail('ALREADY_DECIDED');
    const c=parse(Candidate,JSON.parse(r.candidate_json)); validateSourceLines(c,r.source_text); validateApproval(c);
    db.prepare(`UPDATE v2_draft SET status='pending',revision=revision+1,submitted_at=CURRENT_TIMESTAMP
      WHERE id=? AND revision=?`).run(r.id,r.revision);
    return {draftId:r.id,revision:r.revision+1,status:'pending'};
  });
}
function postedReceipt(db,r,actor) {
  const c=parse(Candidate,JSON.parse(r.candidate_json));validateSourceLines(c,r.source_text);
  const projectId=r.project_id, base=`v2/${r.id}`;
  if(c.oldDebt) {
    const target=db.prepare(`SELECT d.project_id,d.counterparty,e.payee,v.payable_cent
      FROM v_payable v JOIN ledger_event e ON e.id=v.target_event_id JOIN business_doc d ON d.id=e.doc_id
      WHERE v.target_event_id=? AND e.state='posted'`).get(c.oldDebt.targetEventId);
    if(!target||target.project_id!==projectId||target.payable_cent<c.oldDebt.amountCent||
      (c.oldDebt.payee&&c.oldDebt.payee!==target.counterparty&&c.oldDebt.payee!==target.payee)) fail('NEED_TARGET');
  }
  const common={projectId,businessDate:c.businessDate,direction:'out',accountId:c.accountId,
    counterparty:c.supplier??undefined,category:r.kind==='reimbursement'?'其他杂费':'小料'};
  const main=postEntry(db,actor,{...common,kind:'cost_only',amount:money(c.costCent),cost:money(c.costCent),
    description:r.kind==='reimbursement'?'员工报销':'v2采购',items:linesOf(c).map(line=>({item_name:line.item,qty:line.quantity,unit:line.unit,
      buy_unit:line.buyUnitCent===null?undefined:money(line.buyUnitCent),buy_amount:money(line.costCent),
      settle_amount:line.settlementReferenceCent===null?undefined:money(line.settlementReferenceCent),recipient:line.recipient??undefined})),requestKey:`${base}/cost`});
  const receipts=[{role:'cost',eventId:main.eventId,businessNo:main.businessNo,amountCent:c.costCent}];
  if (c.paidCent) {
    const payment=postEntry(db,actor,{...common,kind:'pay_only',amount:money(c.paidCent),description:'v2本次实付',requestKey:`${base}/paid`});
    linkPayment(db,actor,{cashLineId:payment.cashLineId,targetEventId:main.eventId,linkedCent:money(c.paidCent)});
    receipts.push({role:'paid',eventId:payment.eventId,businessNo:payment.businessNo,amountCent:c.paidCent});
  }
  if (c.oldDebt) {
    const payment=postEntry(db,actor,{...common,kind:'pay_only',amount:money(c.oldDebt.amountCent),payee:c.oldDebt.payee??undefined,
      description:'v2旧欠付款',requestKey:`${base}/old`});
    linkPayment(db,actor,{cashLineId:payment.cashLineId,targetEventId:c.oldDebt.targetEventId,linkedCent:money(c.oldDebt.amountCent)});
    receipts.push({role:'oldDebt',eventId:payment.eventId,businessNo:payment.businessNo,amountCent:c.oldDebt.amountCent});
  }
  if (c.prepay) {
    const link=linkPayment(db,actor,{cashLineId:c.prepay.sourceCashLineId,targetEventId:main.eventId,linkedCent:money(c.prepay.amountCent)});
    receipts.push({role:'prepay',businessNo:null,linkId:link.linkId,amountCent:c.prepay.amountCent});
  }
  return {draftId:r.id,projectId,receipts,businessNo:main.businessNo,costCent:c.costCent,itemCount:linesOf(c).length,
    paidCent:c.paidCent??0,oldDebtCent:c.oldDebt?.amountCent??0,prepayCent:c.prepay?.amountCent??0};
}
export function decideDraft(db,user,input) {
  const x=parse(decision,input);
  return once(db,user,'decide',x.requestKey,x,() => {
    const r=db.prepare('SELECT * FROM v2_draft WHERE id=?').get(x.draftId);
    if (!r) fail('NOT_FOUND');
    requireRole(db,user,r.project_id,'approve','Draft');
    if (r.owner_id===user.id) fail('DENIED');
    if (r.revision!==x.expectedRevision) fail('VERSION');
    if (r.status!=='pending') fail('ALREADY_DECIDED');
    if (!x.approved) {
      if (!x.note) fail('BAD_INPUT');
      db.prepare(`UPDATE v2_draft SET status='returned',revision=revision+1,reviewer_id=? WHERE id=?`).run(user.id,r.id);
      audit(db,{requestId:'v2/return/'+r.id,actorId:user.id,projectId:r.project_id,action:'v2_return',objectType:'v2_draft',objectKey:String(r.id),reason:x.note});
      return {draftId:r.id,revision:r.revision+1,status:'returned'};
    }
    const receipt=postedReceipt(db,r,user);
    db.prepare(`UPDATE v2_draft SET status='approved',revision=revision+1,reviewer_id=?,receipt_json=? WHERE id=? AND revision=?`)
      .run(user.id,JSON.stringify(receipt),r.id,r.revision);
    audit(db,{requestId:'v2/approve/'+r.id,actorId:user.id,projectId:r.project_id,action:'v2_approve',objectType:'v2_draft',objectKey:String(r.id),after:{businessNo:receipt.businessNo}});
    return {status:'approved',revision:r.revision+1,...receipt};
  });
}
export function pending(db,user,{projectId}) {
  requireRole(db,user,Number(projectId),'approve','Draft');
  return db.prepare(`SELECT id,revision,kind,candidate_json,owner_id FROM v2_draft WHERE project_id=? AND status='pending'
    AND owner_id<>? ORDER BY id`).all(projectId,user.id).map((r)=>({draftId:r.id,revision:r.revision,kind:r.kind,candidate:JSON.parse(r.candidate_json),ownerId:r.owner_id}));
}
export function requestPrepayUndo(db,user,input) {
  const x=parse(undoRequest,input),row=db.prepare("SELECT * FROM v2_draft WHERE id=? AND status='approved'").get(x.draftId);
  if(!row)fail('NOT_FOUND');
  requireRole(db,user,row.project_id,'approve','Draft');
  const receipt=JSON.parse(row.receipt_json),linkId=receipt.receipts.find(r=>r.role==='prepay')?.linkId;
  if(!linkId||!db.prepare('SELECT 1 FROM payment_link WHERE id=? AND project_id=? AND target_event_id=?').get(linkId,row.project_id,receipt.receipts[0].eventId))fail('NOT_FOUND');
  return once(db,user,'requestPrepayUndo',x.requestKey,x,()=>{
    if(db.prepare('SELECT 1 FROM v2_adjustment WHERE link_id=?').get(linkId))fail('ALREADY_DECIDED');
    const info=db.prepare('INSERT INTO v2_adjustment(project_id,draft_id,link_id,requested_by,reason) VALUES(?,?,?,?,?)')
      .run(row.project_id,row.id,linkId,user.id,x.reason);
    audit(db,{requestId:'v2/undo-request/'+info.lastInsertRowid,actorId:user.id,projectId:row.project_id,
      action:'v2_prepay_undo_request',objectType:'v2_adjustment',objectKey:String(info.lastInsertRowid),reason:x.reason});
    return {adjustmentId:Number(info.lastInsertRowid),draftId:row.id,status:'pending',businessNo:receipt.businessNo};
  });
}
export function pendingPrepayUndo(db,user,projectId) {
  const pid=parse(id,Number(projectId));requireRole(db,user,pid,'approve','Draft');
  return db.prepare(`SELECT a.id adjustmentId,a.draft_id draftId,a.reason,a.requested_by requestedBy,
    json_extract(d.receipt_json,'$.businessNo') businessNo FROM v2_adjustment a JOIN v2_draft d ON d.id=a.draft_id
    WHERE a.project_id=? AND a.status='pending' AND a.requested_by<>? ORDER BY a.id`).all(pid,user.id);
}
export function decidePrepayUndo(db,user,input) {
  const x=parse(undoDecision,input),row=db.prepare('SELECT * FROM v2_adjustment WHERE id=?').get(x.adjustmentId);
  if(!row)fail('NOT_FOUND');
  requireRole(db,user,row.project_id,'approve','Draft');
  if(row.requested_by===user.id)fail('DENIED');
  return once(db,user,'decidePrepayUndo',x.requestKey,x,()=>{
    const current=db.prepare('SELECT status FROM v2_adjustment WHERE id=?').get(row.id);
    if(current.status!=='pending')fail('ALREADY_DECIDED');
    if(!x.approved&&!x.note)fail('BAD_INPUT');
    if(x.approved)unlinkPayment(db,user,{linkId:row.link_id});
    db.prepare('UPDATE v2_adjustment SET status=?,reviewed_by=? WHERE id=?').run(x.approved?'approved':'rejected',user.id,row.id);
    const receipt=JSON.parse(db.prepare('SELECT receipt_json FROM v2_draft WHERE id=?').get(row.draft_id).receipt_json);
    const payable=db.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(receipt.receipts[0].eventId);
    audit(db,{requestId:'v2/undo-decision/'+row.id,actorId:user.id,projectId:row.project_id,
      action:'v2_prepay_undo_decision',objectType:'v2_adjustment',objectKey:String(row.id),after:{approved:x.approved,businessNo:receipt.businessNo}});
    return {adjustmentId:row.id,draftId:row.draft_id,status:x.approved?'approved':'rejected',businessNo:receipt.businessNo,
      payableCent:payable?.payable_cent??null,cashDeltaCent:0};
  });
}
export function factQuery(db,user,input) {
  const x=parse(query,input),{role,ability}=abilityOf(db,user,x.projectId);
  if (!role) fail('DENIED');
  if (role==='manager' && x.metric!=='items') fail('DENIED');
  if (['site','employee'].includes(role) && x.metric!=='items') fail('DENIED');
  const rows=db.prepare(`SELECT v.id,v.project_id,v.owner_id,v.status,v.candidate_json,v.receipt_json
    FROM v2_draft v WHERE v.project_id=? AND v.status='approved' ORDER BY v.id`).all(x.projectId);
  const selected=[];
  for (const row of rows) {
    const c=JSON.parse(row.candidate_json),receipt=JSON.parse(row.receipt_json);
    if(x.dateFrom&&c.businessDate<x.dateFrom)continue;
    if(x.dateTo&&c.businessDate>x.dateTo)continue;
    for(const [lineIndex,line] of linesOf(c).entries()) {
    if (x.item && !line.item.includes(x.item)) continue;
    const data={id:row.id,lineIndex,projectId:row.project_id,ownerId:row.owner_id,businessDate:c.businessDate,item:line.item,
      quantity:line.quantity,unit:line.unit,status:row.status,businessNo:receipt.businessNo,costCent:line.costCent,
      paidCent:null,paymentAllocation:receipt.paidCent>0?'unallocated':null,buyUnitCent:line.buyUnitCent,
      settlementReferenceCent:line.settlementReferenceCent,supplier:c.supplier,recipient:line.recipient};
    if (!ability.can('read',subject('Fact',data))) continue;
    const allowed=permittedFieldsOf(ability,'read',subject('Fact',data),{fieldsFrom:(rule)=>rule.fields||[]});
    const view=Object.fromEntries(allowed.filter((k)=>data[k]!==undefined&&k!=='ownerId').map((k)=>[k,data[k]]));
    const dto=FactDto.safeParse(view);
    if(!dto.success) fail('INTERNAL');
    selected.push(dto.data);
    }
  }
  const documents=[...new Set(selected.map(r=>r.id))].map(draftId=>{
    const receipt=JSON.parse(rows.find(row=>row.id===draftId).receipt_json);
    const docId=db.prepare('SELECT doc_id FROM ledger_event WHERE id=?').get(receipt.receipts[0].eventId)?.doc_id??null;
    const prepayLinkId=receipt.receipts.find(r=>r.role==='prepay')?.linkId??null;
    const prepayActive=prepayLinkId?!!db.prepare('SELECT 1 FROM payment_link WHERE id=?').get(prepayLinkId):false;
    return {draftId,businessNo:receipt.businessNo,
      ...(['owner','finance','site','employee'].includes(role)?{docId}:{}),
      ...(['owner','finance','site','employee'].includes(role)?{paidCent:receipt.paidCent,oldDebtCent:receipt.oldDebtCent,
        prepayCent:prepayActive?receipt.prepayCent:0}:{} ),
      ...(role==='finance'&&prepayActive?{prepayLinkId}:{} )};
  });
  if (x.metric==='items') return {projectId:x.projectId,items:selected,documents};
  let totalCent=x.metric==='cost' ? selected.reduce((s,r)=>s+(r.costCent||0),0) :
    [...new Set(selected.map(r=>r.id))].reduce((s,draftId)=>{
      const receipt=JSON.parse(rows.find(row=>row.id===draftId).receipt_json);
      return s+(receipt.paidCent||0)+(x.metric==='ownPaid'?0:(receipt.oldDebtCent||0));
    },0);
  if(!x.item&&['cost','cash','cashNet'].includes(x.metric)){
    const base=x.metric==='cost'?'posted_allocation':'posted_cash';
    const clauses=['p.project_id=?'],args=[x.projectId];
    if(x.metric==='cost')clauses.push("p.basis='cost'");
    if(x.metric==='cash')clauses.push('p.amount_cent<0');
    if(x.dateFrom){clauses.push('e.business_date>=?');args.push(x.dateFrom)}
    if(x.dateTo){clauses.push('e.business_date<=?');args.push(x.dateTo)}
    totalCent=db.prepare(`SELECT COALESCE(SUM(p.amount_cent),0) n FROM ${base} p JOIN ledger_event e ON e.id=p.event_id WHERE ${clauses.join(' AND ')}`).get(...args).n;
    if(x.metric==='cash')totalCent=-totalCent;
  }
  return {projectId:x.projectId,metric:x.metric,totalCent:x.item&&x.metric!=='cost'?null:
    totalCent,items:selected,documents,
    ...(x.item&&x.metric!=='cost'?{unallocated:true}:{} )};
}
