'use client';
import {useEffect,useState,useRef} from 'react';
import {purchaseQuantity} from '../../lib/v2-quantity.mjs';
import {useSession,api,TopBar} from '../../components/shared';

function localToday() {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth()+1).padStart(2,'0'), String(now.getDate()).padStart(2,'0')].join('-');
}
const blank=(projectId=0)=>({projectId,businessDate:localToday(),item:'',quantity:'1',unit:'个',
  buyUnitCent:null,costCent:0,paidCent:null,supplier:null,recipient:null,settlementReferenceCent:null,accountId:null,oldDebt:null,prepay:null});
const yuan=(cent)=>cent==null?'':(cent/100).toFixed(2);
const toCent=(value)=>{const s=String(value).trim();return /^\d+(?:\.\d{1,2})?$/.test(s)?Math.round(Number(s)*100):null};
export default function V2Page() {
  const {user,loaded}=useSession();
  const [projects,setProjects]=useState([]),[projectId,setProjectId]=useState(0),[candidate,setCandidate]=useState(blank());
  const [draft,setDraft]=useState(null),[pending,setPending]=useState([]),[facts,setFacts]=useState([]),[documents,setDocuments]=useState([]);
  const [prepayUndoPending,setPrepayUndoPending]=useState([]),[undoReason,setUndoReason]=useState('');
  const [queryInput,setQueryInput]=useState(''),[queryAnswers,setQueryAnswers]=useState([]),conversationRef=useRef(null),querySeq=useRef(0);
  const [invoices,setInvoices]=useState([]),[invoiceForm,setInvoiceForm]=useState({internalNo:'',company:'',invoiceDate:localToday(),billed:''});
  const [attachmentDocId,setAttachmentDocId]=useState(0),[attachmentFile,setAttachmentFile]=useState(null),[attachments,setAttachments]=useState([]);
  const [moneyInput,setMoneyInput]=useState({cost:'',paid:'',unit:'',settle:'',old:'',prepay:''});
  const [lineTexts,setLineTexts]=useState({});
  const [sourceText,setSourceText]=useState(''),[kind,setKind]=useState('purchase'),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [question,setQuestion]=useState(null);
  const recorderRef=useRef(null),streamRef=useRef(null),scopeRef=useRef({projectId:0,userId:null}),extractSeq=useRef(0);
  const [mic,setMic]=useState('idle'),[asrAvailable,setAsrAvailable]=useState(false);
  const [oldDocs,setOldDocs]=useState([]),[openDrafts,setOpenDrafts]=useState([]),[conflict,setConflict]=useState(null);
  const project=projects.find((x)=>x.id===projectId),role=project?.role;
  scopeRef.current={projectId,userId:user?.id};
  const dirty=!!draft&&(JSON.stringify(candidate)!==JSON.stringify(draft.candidate)||sourceText!==(draft.sourceText||''));
  const quantityError=!purchaseQuantity.safeParse(candidate.quantity).success
    ? '请填写大于零的数量，最多两位小数。' : !candidate.unit?.trim() ? '请填写数量单位。' : '';
  const lineError=candidate.items?.some(line=>!line.item?.trim()||!purchaseQuantity.safeParse(line.quantity).success||!line.unit?.trim()||!line.costCent||
    (line.buyUnitCent!==null&&Math.round(Number(line.quantity)*line.buyUnitCent)!==line.costCent));
  const invalidMoney=['paid',...(candidate.items?[]:['cost','unit','settle'])].some((key)=>moneyInput[key]!==''&&toCent(moneyInput[key])===null)||
    Object.values(lineTexts).some(raw=>raw!==''&&toCent(raw)===null);
  const call=async(action,input)=>{setBusy(true);setError('');try{return await api('/api/v2',{method:'POST',body:{action,input}})}catch(e){setError(e.message||String(e));throw e}finally{setBusy(false)}};
  useEffect(()=>{if(!loaded||!user)return;api('/api/v2?resource=projects').then((r)=>{setProjects(r.projects||[]);
    if(r.projects?.length){setProjectId(r.projects[0].id);setCandidate(blank(r.projects[0].id));setKind(r.projects[0].role==='employee'?'reimbursement':'purchase');}}).catch((e)=>setError(e.message||String(e)))},[loaded,user?.id]);
  useEffect(()=>{if(!loaded||!user)return;api('/api/v2/audio').then(r=>setAsrAvailable(!!r.available)).catch(()=>setAsrAvailable(false))},[loaded,user?.id]);
  useEffect(()=>()=>{recorderRef.current?.state==='recording'&&recorderRef.current.stop();streamRef.current?.getTracks().forEach(t=>t.stop())},[]);
  const record=async()=>{
    if(mic==='recording'){recorderRef.current?.stop();return}
    if(!asrAvailable||!navigator.mediaDevices?.getUserMedia||typeof MediaRecorder==='undefined'){
      setError('麦克风或本机转写不可用，请继续打字或手填。');return;
    }
    try {
      setMic('requesting');const stream=await navigator.mediaDevices.getUserMedia({audio:true});streamRef.current=stream;
      const type=MediaRecorder.isTypeSupported('audio/webm')?'audio/webm':'';
      const recorder=new MediaRecorder(stream,type?{mimeType:type}:undefined),chunks=[];recorderRef.current=recorder;
      const capturedProject=projectId,capturedUser=user.id;
      recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data)};
      recorder.onstop=async()=>{
        stream.getTracks().forEach(t=>t.stop());streamRef.current=null;setMic('transcribing');
        try {
          const blob=new Blob(chunks,{type:recorder.mimeType||'audio/webm'});
          const r=await api('/api/v2/audio',{method:'POST',raw:true,body:blob,headers:{'content-type':blob.type,'x-v2-project-id':String(capturedProject)}});
          if(scopeRef.current.projectId===capturedProject&&scopeRef.current.userId===capturedUser)setSourceText(prev=>[prev,r.text].filter(Boolean).join('，'));
        }catch(e){if(scopeRef.current.projectId===capturedProject&&scopeRef.current.userId===capturedUser)
          setError('转写失败：'+e.message+'。已有文字仍可修改或手填。')}finally{setMic('idle')}
      };
      recorder.start();setMic('recording');
    }catch(e){streamRef.current?.getTracks().forEach(t=>t.stop());setMic('idle');setError('麦克风不可用：'+e.message+'。请继续文字输入。')}
  };
  const refresh=async(pid=projectId)=>{
    if(!pid)return;
    const q=await call('query',{projectId:pid,metric:'items',item:null});setFacts(q.items||[]);setDocuments(q.documents||[]);
    if(projects.find((p)=>p.id===pid)?.role==='finance') {
      const r=await api(`/api/v2?resource=pending&projectId=${pid}`);setPending(r.drafts||[]);
      const u=await api(`/api/v2?resource=prepayUndoPending&projectId=${pid}`);setPrepayUndoPending(u.requests||[]);
    }
    if(['finance','owner'].includes(projects.find(p=>p.id===pid)?.role)){
      const inv=await api(`/api/v2?resource=invoices&projectId=${pid}`);setInvoices(inv.invoices||[]);
    }
  };
  const set=(k,v)=>setCandidate((c)=>({...c,[k]:v}));
  const withLines=(c,items)=>({...c,items,item:items[0].item,quantity:items[0].quantity,unit:items[0].unit,
    buyUnitCent:items[0].buyUnitCent,settlementReferenceCent:items[0].settlementReferenceCent,recipient:items[0].recipient,
    costCent:items.reduce((s,line)=>s+(line.costCent||0),0)});
  const changeLine=(index,key,value)=>setCandidate(c=>withLines(c,c.items.map((line,i)=>i===index?{...line,[key]:value}:line)));
  const editLineMoney=(i,key,raw)=>{
    const textKey=`${i}:${key}`;setLineTexts(prev=>({...prev,[textKey]:raw}));
  };
  const lineMoney=(i,key,value)=>lineTexts[`${i}:${key}`]??yuan(value);
  const settleLineMoney=(i,key)=>{const raw=lineTexts[`${i}:${key}`];if(raw===undefined)return;
    const parsed=raw===''?null:toCent(raw);
    if(parsed!==null||raw===''){
      changeLine(i,key,parsed??(key==='costCent'?0:null));
      setLineTexts(prev=>{const next={...prev};delete next[`${i}:${key}`];return next});
    }
  };
  const addLine=()=>setCandidate(c=>withLines(c,[...(c.items||[{item:c.item,quantity:c.quantity,unit:c.unit,buyUnitCent:c.buyUnitCent,
    costCent:c.costCent,settlementReferenceCent:c.settlementReferenceCent,recipient:c.recipient}]),
    {item:'',quantity:'1',unit:'个',buyUnitCent:null,costCent:0,settlementReferenceCent:null,recipient:null}]));
  const removeLine=index=>{const line=candidate.items[index];const reason=sourceText?window.prompt(`删除「${line.item}」的原因（将随草稿保存）`):null;
    if(sourceText&&(!reason||reason.trim().length<2))return;
    setLineTexts({});setCandidate(c=>{const items=c.items.filter((_,i)=>i!==index);
      const next=withLines(c,items);return {...next,items:items.length>1?items:undefined,
        omittedItems:sourceText?[...(c.omittedItems||[]),{item:line.item,reason:reason.trim()}]:c.omittedItems};});};
  const create=async()=>{if(candidate.projectId!==projectId||['items','projectId','unattributed'].includes(question?.field)||lineError)return;
    try{const r=await call('create',{kind,candidate,sourceText:sourceText||null});setDraft(r)}catch{}};
  const save=async()=>{if(!draft)return;try{const changedSource=sourceText!==(draft.sourceText||'');
    const r=await call(changedSource?'reextract':'edit',{draftId:draft.draftId,expectedRevision:draft.revision,candidate,
      ...(changedSource?{sourceText}:{})});setDraft(r);setConflict(null)}catch(e){
    if(e.status===409)try{const remote=await api(`/api/v2?resource=draft&id=${draft.draftId}`);setConflict({local:candidate,localSource:sourceText,remote});setError('版本已变化，请比较本页输入与服务端版本后选择。')}catch{}
    else setError(e.status?'保存失败：'+e.message:'网络失败：本页输入已保留，请恢复网络后重试。');
  }};
  const chooseRemote=()=>{if(!conflict)return;setDraft(conflict.remote);setCandidate(conflict.remote.candidate);setSourceText(conflict.remote.sourceText||'');setLineTexts({});setConflict(null)};
  const chooseLocal=()=>{if(!conflict)return;setDraft(conflict.remote);setCandidate(conflict.local);setSourceText(conflict.localSource);setConflict(null)};
  const reload=async()=>{if(!draft)return;try{const r=await api(`/api/v2?resource=draft&id=${draft.draftId}`);setDraft(r);setCandidate(r.candidate);
    setLineTexts({});setSourceText(r.sourceText||'');
    setMoneyInput({cost:yuan(r.candidate.costCent),paid:yuan(r.candidate.paidCent),unit:yuan(r.candidate.buyUnitCent),
      settle:yuan(r.candidate.settlementReferenceCent),old:yuan(r.candidate.oldDebt?.amountCent),prepay:yuan(r.candidate.prepay?.amountCent)})}catch(e){setError(e.message||String(e))}};
  const changeMoney=(key,field,raw,nullable=true)=>{
    setMoneyInput((old)=>({...old,[key]:raw}));
    const parsed=raw===''&&nullable?null:toCent(raw);
    if(parsed!==null||raw==='')set(field,parsed??(nullable?null:0));
  };
  const extract=async()=>{if(!sourceText.trim())return;
    if(dirty&&!window.confirm('本页有未保存的手工修改。重新提取会替换本页候选，已保存的草稿仍可从“打开我的草稿”找回。继续吗？'))return;
    const seq=++extractSeq.current, pid=projectId,uid=user.id,original=sourceText;
    try{const r=await call('extract',{text:original,projectId:pid,today:localToday()});
    if(seq!==extractSeq.current||scopeRef.current.projectId!==pid||scopeRef.current.userId!==uid)return;
    setCandidate({...blank(pid),...r.candidate,projectId:pid,costCent:r.candidate.costCent??0});setQuestion(r.question);setLineTexts({});
    if(draft&&!['editing','returned'].includes(draft.status))setDraft(null);
    setMoneyInput({cost:yuan(r.candidate.costCent),paid:yuan(r.candidate.paidCent),unit:yuan(r.candidate.buyUnitCent),
      settle:yuan(r.candidate.settlementReferenceCent),old:yuan(r.candidate.oldDebt?.amountCent),prepay:yuan(r.candidate.prepay?.amountCent)});
  }catch{}};
  const findOld=async()=>{try{const r=await call('openOldDocs',{projectId,payee:candidate.oldDebt?.payee||null,amountCent:candidate.oldDebt?.amountCent||null});setOldDocs(r.docs||[])}catch{}};
  const listMine=async()=>{try{const r=await api(`/api/v2?resource=myDrafts&projectId=${projectId}`);setOpenDrafts(r.drafts||[])}catch(e){setError(e.message)}};
  const openMine=async(id)=>{try{const r=await api(`/api/v2?resource=draft&id=${id}`);setDraft(r);setCandidate(r.candidate);
    setLineTexts({});setSourceText(r.sourceText||'');
    setMoneyInput({cost:yuan(r.candidate.costCent),paid:yuan(r.candidate.paidCent),unit:yuan(r.candidate.buyUnitCent),settle:yuan(r.candidate.settlementReferenceCent),old:yuan(r.candidate.oldDebt?.amountCent),prepay:yuan(r.candidate.prepay?.amountCent)});
    setOpenDrafts([]);setConflict(null)}catch(e){setError(e.message)}};
  const submit=async()=>{if(!draft)return;try{const r=await call('submit',{draftId:draft.draftId,expectedRevision:draft.revision,requestKey:`submit-${draft.draftId}-${draft.revision}`});setDraft((d)=>({...d,...r}));await refresh()}catch{}};
  const decide=async(p,approved)=>{try{const r=await call('decide',{draftId:p.draftId,expectedRevision:p.revision,requestKey:`decide-${p.draftId}-${p.revision}-${approved}`,
    approved,note:approved?null:'退回补正'});setDraft(r);await refresh()}catch{}};
  const requestUndo=async(d)=>{try{await call('requestPrepayUndo',{draftId:d.draftId,reason:undoReason.trim(),requestKey:`undo-request-${d.draftId}-${d.prepayLinkId}`});
    setUndoReason('');await refresh()}catch{}};
  const decideUndo=async(r,approved)=>{try{await call('decidePrepayUndo',{adjustmentId:r.adjustmentId,approved,
    note:approved?null:'不同意解除抵扣',requestKey:`undo-decision-${r.adjustmentId}-${approved}`});await refresh()}catch{}};
  const ask=async()=>{if(!queryInput.trim()||!projectId)return;
    conversationRef.current??=crypto.randomUUID();const text=queryInput,pid=projectId,uid=user.id,seq=++querySeq.current;
    try{const result=await call('queryText',{projectId,conversationId:conversationRef.current,text});
      if(seq!==querySeq.current||scopeRef.current.projectId!==pid||scopeRef.current.userId!==uid)return;
      setQueryAnswers(a=>[...a,{text,result}]);setQueryInput('')}catch{}};
  const saveInvoice=async()=>{const billedCent=toCent(invoiceForm.billed);
    if(billedCent===null||!invoiceForm.internalNo.trim()||!invoiceForm.company.trim())return;
    try{await call('saveInvoice',{projectId,invoiceId:null,internalNo:invoiceForm.internalNo.trim(),invoiceDate:invoiceForm.invoiceDate,
      company:invoiceForm.company.trim(),invoiceClass:null,billedCent,paidCent:0,paymentDate:null,feeCent:0,note:null,
      requestKey:crypto.randomUUID()});await refresh()}catch{}};
  const uploadAttachment=async()=>{if(!attachmentDocId||!attachmentFile)return;
    try{await api('/api/v2/attachment',{method:'POST',raw:true,body:attachmentFile,
      headers:{'content-type':attachmentFile.type,'x-v2-doc-id':String(attachmentDocId)}});
      const r=await api(`/api/v2/attachment?docId=${attachmentDocId}`);setAttachments(r.attachments||[]);setAttachmentFile(null)}
    catch(e){setError(e.message||String(e))}};
  if(!loaded)return <p>正在加载账号…</p>;
  if(!user)return <p>请先登录，再打开 v2。</p>;
  const control={width:'100%',minHeight:42,fontSize:16,marginBottom:8};
  return <main style={{maxWidth:520,margin:'auto',padding:12}} data-testid="v2-page">
    <TopBar title="工程记账 v2 · 隔离试点" />
    <h2>当前项目</h2>
    <select aria-label="当前项目" data-testid="v2-project" style={control} value={projectId} onChange={(e)=>{const id=Number(e.target.value);extractSeq.current++;querySeq.current++;conversationRef.current=null;setQueryAnswers([]);scopeRef.current.projectId=id;setProjectId(id);setKind(projects.find(p=>p.id===id)?.role==='employee'?'reimbursement':'purchase');setCandidate(blank(id));setSourceText('');setLineTexts({});setMoneyInput({cost:'',paid:'',unit:'',settle:'',old:'',prepay:''});setQuestion(null);setDraft(null);setFacts([]);setDocuments([]);setInvoices([]);setAttachments([]);setPending([]);setPrepayUndoPending([]);setOldDocs([]);setOpenDrafts([])}}>
      {projects.map((p)=><option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
    <p>登录：{user.displayName||user.name} · 当前角色：{role||'未授权'}；草稿与正式账按项目隔离。</p>
    {error&&<p role="alert" data-testid="v2-error" style={{color:'darkred'}}>{error} <button onClick={reload}>重新载入草稿</button></p>}
    {['site','employee'].includes(role)&&<section data-testid="v2-draft">
      <h2>手填草稿</h2>
      <button onClick={listMine}>打开我的草稿</button>{openDrafts.map(d=><button key={d.draftId} onClick={()=>openMine(d.draftId)}>#{d.draftId} {d.item} · {d.status}</button>)}
      {role==='employee'&&<select aria-label="业务类型" value={kind} onChange={(e)=>setKind(e.target.value)}><option value="reimbursement">本人报销</option></select>}
      <textarea aria-label="原话证据" placeholder="可填原话或转写文本，保留供本人核对" value={sourceText}
        readOnly={!!draft&&!['editing','returned'].includes(draft.status)} onChange={(e)=>setSourceText(e.target.value)} style={control}/>
      {sourceText&&<label>与原文明示金额不同时的纠错原因（仅确需改价时填写）
        <input aria-label="金额纠错原因" style={control} value={candidate.sourceCorrectionReason||''}
          onChange={e=>set('sourceCorrectionReason',e.target.value||undefined)} /></label>}
      {draft&&['editing','returned'].includes(draft.status)&&<p>修改原话并重新提取后保存，会生成新版本；旧原话仍保留在修订记录。</p>}
      {draft&&<button type="button" onClick={()=>{extractSeq.current++;setDraft(null);setCandidate(blank(projectId));setSourceText('');setQuestion(null);setLineTexts({});setMoneyInput({cost:'',paid:'',unit:'',settle:'',old:'',prepay:''})}}>新建另一笔</button>}
      <button type="button" onClick={record} disabled={mic==='requesting'||mic==='transcribing'}>{mic==='recording'?'停止录音并转写':mic==='transcribing'?'正在本机转写…':'录音一段（本机转写）'}</button>
      {!asrAvailable&&<p role="status">本机转写未配置，可直接打字、使用键盘语音输入或手填。</p>}
      <button disabled={busy||!sourceText.trim()} onClick={extract}>从文字提取候选</button>
      {question&&question.field!=='quantity'&&<p role="status" data-testid="v2-question">请核对：{question.text}</p>}
      {question?.field==='items'&&(candidate.items?.length||1)+(candidate.omittedItems?.length||0)>=2&&<button type="button" onClick={()=>{if(!lineError)setQuestion(null)}} disabled={!!lineError||invalidMoney}>确认全部明细</button>}
      <input aria-label="业务日期" type="date" style={control} value={candidate.businessDate} onChange={(e)=>set('businessDate',e.target.value)}/>
      {candidate.items?<section data-testid="v2-items"><h3>采购明细（{candidate.items.length} 项）</h3>{candidate.items.map((line,i)=><div key={i} data-testid="v2-item-line" style={{border:'1px solid #ccc',padding:8,marginBottom:8}}>
        <b>第 {i+1} 项</b><input aria-label={`第 ${i+1} 项品名`} style={control} value={line.item} onChange={e=>changeLine(i,'item',e.target.value)}/>
        <input aria-label={`第 ${i+1} 项数量`} style={control} value={line.quantity} onChange={e=>changeLine(i,'quantity',e.target.value)}/>
        <input aria-label={`第 ${i+1} 项单位`} style={control} value={line.unit} onChange={e=>changeLine(i,'unit',e.target.value)}/>
        <input aria-label={`第 ${i+1} 项成本`} inputMode="decimal" style={control} value={lineMoney(i,'costCent',line.costCent)} onChange={e=>editLineMoney(i,'costCent',e.target.value)} onBlur={()=>settleLineMoney(i,'costCent')}/>
        <input aria-label={`第 ${i+1} 项进货单价`} inputMode="decimal" style={control} value={lineMoney(i,'buyUnitCent',line.buyUnitCent)} onChange={e=>editLineMoney(i,'buyUnitCent',e.target.value)} onBlur={()=>settleLineMoney(i,'buyUnitCent')}/>
        <input aria-label={`第 ${i+1} 项结算参考`} inputMode="decimal" style={control} value={lineMoney(i,'settlementReferenceCent',line.settlementReferenceCent)} onChange={e=>editLineMoney(i,'settlementReferenceCent',e.target.value)} onBlur={()=>settleLineMoney(i,'settlementReferenceCent')}/>
        <input aria-label={`第 ${i+1} 项签收人`} style={control} value={line.recipient||''} onChange={e=>changeLine(i,'recipient',e.target.value||null)}/>
        {candidate.items.length>1&&<button type="button" onClick={()=>removeLine(i)}>删除第 {i+1} 项</button>}</div>)}<p>明细成本合计：{yuan(candidate.costCent)} 元</p></section>:<>
      <input aria-label="品名" placeholder="品名" style={control} value={candidate.item??''} onChange={(e)=>set('item',e.target.value)}/>
      <div style={{display:'flex',gap:8}}><input aria-label="数量" placeholder="数量" style={control} value={candidate.quantity??''} onChange={(e)=>set('quantity',e.target.value)}/>
      <input aria-label="单位" placeholder="单位" style={control} value={candidate.unit??''} onChange={(e)=>set('unit',e.target.value)}/></div>
      </>}
      <button type="button" onClick={addLine}>增加明细</button>
      <input aria-label="供应商" placeholder="供应商（未知留空）" style={control} value={candidate.supplier||''} onChange={(e)=>set('supplier',e.target.value||null)}/>
      {!candidate.items&&<><input aria-label="签收人" placeholder="签收人（未知留空）" style={control} value={candidate.recipient||''} onChange={(e)=>set('recipient',e.target.value||null)}/>
      <label>成本（元）<input aria-label="成本" inputMode="decimal" style={control} value={moneyInput.cost} onChange={(e)=>changeMoney('cost','costCent',e.target.value,false)}/></label>
      <label>进货单价（元，可留空）<input aria-label="进货单价" inputMode="decimal" style={control} value={moneyInput.unit} onChange={(e)=>changeMoney('unit','buyUnitCent',e.target.value)}/></label>
      <label>结算参考（元，未知留空）<input aria-label="结算参考" inputMode="decimal" style={control} value={moneyInput.settle} onChange={(e)=>changeMoney('settle','settlementReferenceCent',e.target.value)}/></label></>}
      <label>本次实付（元，未知留空）<input aria-label="本次实付" inputMode="decimal" style={control} value={moneyInput.paid} onChange={(e)=>changeMoney('paid','paidCent',e.target.value)}/></label>
      {(candidate.paidCent>0||candidate.oldDebt)&&<select aria-label="付款账户" style={control} value={candidate.accountId||''} onChange={(e)=>set('accountId',Number(e.target.value)||null)}><option value="">选择付款账户</option>{project?.accounts.map((a)=><option key={a.id} value={a.id}>{a.name}</option>)}</select>}
      <label><input type="checkbox" checked={!!candidate.oldDebt} onChange={(e)=>set('oldDebt',e.target.checked?{amountCent:0,targetEventId:null,payee:null}:null)}/>另还旧欠</label>
      {candidate.oldDebt&&<div data-testid="v2-old-debt">
        <input aria-label="另还旧欠金额" placeholder="旧欠付款金额" inputMode="decimal" style={control} value={yuan(candidate.oldDebt.amountCent)} onChange={(e)=>set('oldDebt',{...candidate.oldDebt,amountCent:toCent(e.target.value)||0})}/>
        <button onClick={findOld}>查找可核销原单</button>
        <select aria-label="选择旧欠原单" style={control} value={candidate.oldDebt.targetEventId||''} onChange={e=>set('oldDebt',{...candidate.oldDebt,targetEventId:Number(e.target.value)||null})}>
          <option value="">请选择业务号、日期及对方</option>{oldDocs.map(d=><option key={d.eventId} value={d.eventId}>{d.businessNo} · {d.businessDate} · {d.counterparty||d.payee||'未知'}{d.payableCent==null?'':` · 余 ${yuan(d.payableCent)} 元`}</option>)}
        </select>
        {!candidate.oldDebt.targetEventId&&<p role="status">这笔旧欠抵哪张原单？请按业务号选择。</p>}
      </div>}
      <label><input type="checkbox" checked={!!candidate.prepay} onChange={(e)=>set('prepay',e.target.checked?{amountCent:0,sourceCashLineId:null}:null)}/>抵扣已有预付款</label>
      {candidate.prepay&&<div data-testid="v2-prepay">
        <input aria-label="预付抵扣金额" placeholder="抵扣金额" inputMode="decimal" style={control} value={yuan(candidate.prepay.amountCent)} onChange={(e)=>set('prepay',{...candidate.prepay,amountCent:toCent(e.target.value)||0})}/>
        <input aria-label="预付款现金行编号" placeholder="从授权付款记录选择编号" inputMode="numeric" style={control} value={candidate.prepay.sourceCashLineId||''} onChange={(e)=>set('prepay',{...candidate.prepay,sourceCashLineId:Number(e.target.value)||null})}/>
        {!candidate.prepay.sourceCashLineId&&<p role="status">抵扣哪笔已付预付款？请先核对付款编号。</p>}
      </div>}
      {draft&&<p data-testid="v2-draft-status">草稿 #{draft.draftId} · 第 {draft.revision} 版 · {draft.status}{dirty?' · 有未保存修改':''}</p>}
      {conflict&&<div data-testid="v2-conflict"><p>本页：{conflict.local.item} / {conflict.local.recipient||'未知'}；服务端：{conflict.remote.candidate.item} / {conflict.remote.candidate.recipient||'未知'}</p>
        <button onClick={chooseLocal}>保留本页输入并用新版本保存</button><button onClick={chooseRemote}>采用服务端版本</button></div>}
      {quantityError&&<p role="status">{quantityError}</p>}
      {(invalidMoney||lineError)&&<p role="alert">明细或金额无效，请逐项核对后保存。</p>}
      {!draft?<button disabled={busy||!!quantityError||invalidMoney||!!lineError||!candidate.costCent||!projectId||candidate.projectId!==projectId||['items','projectId','unattributed'].includes(question?.field)} onClick={create} style={control}>生成草稿</button>:<>
        <button disabled={busy||!!quantityError||invalidMoney||!!lineError||draft.status==='pending'||draft.status==='approved'} onClick={save} style={control}>保存本页修改</button>
        <button disabled={busy||!!quantityError||invalidMoney||!!lineError||dirty||draft.status==='pending'||draft.status==='approved'} onClick={submit} style={control}>提交财务审批</button>
        <button disabled={busy} onClick={reload}>重新加载当前草稿</button></>}
    </section>}
    {role==='finance'&&<section data-testid="v2-pending"><h2>待审草稿</h2><button onClick={()=>refresh()} disabled={busy}>刷新待办</button>
      {pending.map((p)=><article key={p.draftId} style={{border:'1px solid #ccc',padding:12,marginTop:8}}>
        <b>#{p.draftId} {p.candidate.item}</b><p>项目 {project.name} · 成本 {yuan(p.candidate.costCent)} 元 · 本单实付 {yuan(p.candidate.paidCent)||'未知'} 元 · 另还旧欠 {yuan(p.candidate.oldDebt?.amountCent)||'0.00'} 元 · 预计本单剩余应付 {yuan(Math.max(0,p.candidate.costCent-(p.candidate.paidCent||0)-(p.candidate.prepay?.amountCent||0)))} 元</p><p>旧欠原单业务号：{oldDocs.find(d=>d.eventId===p.candidate.oldDebt?.targetEventId)?.businessNo||p.candidate.oldDebt?.targetEventId||'无'}</p>
        {(p.candidate.items||[{item:p.candidate.item,costCent:p.candidate.costCent}]).map((line,i)=><p key={i}>第 {i+1} 项：{line.item} · {yuan(line.costCent)} 元</p>)}
        <button onClick={()=>decide(p,true)} disabled={busy}>审批过账</button> <button onClick={()=>decide(p,false)} disabled={busy}>退回</button>
      </article>)}
      <h3>预付抵扣撤销待审</h3>{prepayUndoPending.map(r=><article key={r.adjustmentId}>
        <p>业务号 {r.businessNo} · 草稿 #{r.draftId} · 原因：{r.reason}</p>
        <button onClick={()=>decideUndo(r,true)} disabled={busy}>批准解除抵扣</button>
        <button onClick={()=>decideUndo(r,false)} disabled={busy}>拒绝解除抵扣</button>
      </article>)}
    </section>}
    {projectId>0&&<section data-testid="v2-query"><h2>正式业务查回</h2><button onClick={()=>refresh()} disabled={busy}>查询当前项目</button>
      <input aria-label="查账问题" style={control} value={queryInput} onChange={e=>setQueryInput(e.target.value)} placeholder="如：电表成本？那进货价呢？"/>
      <button onClick={ask} disabled={busy||!queryInput.trim()}>提问查账</button>
      {queryAnswers.map(({text,result},i)=><article key={i} data-testid="v2-query-answer"><p>问：{text}</p>
        {result.metric==='costAndCash'?<p>新增成本 {yuan(result.costCent)} 元 · 现金流出 {yuan(result.cashOutflowCent)} 元</p>:
          ['needItem','needMetric','needPeriod','projectSelectionRequired'].includes(result.status)?<p>{result.question}</p>:result.status==='missing'?<p>未查到 {result.item||''}</p>:
          <><p>品名 {result.item} · 指标 {result.metric==='buyUnit'?'进货单价':result.metric==='settleUnit'?'结算参考':'行成本'}</p>
            {result.rows?.map((r,j)=><p key={j}>{r.businessNo} · {r.item} {r.quantity}{r.unit}
              {result.metric==='buyUnit'&&<span> · 进货单价 {r.buyUnitCent==null?'未知':yuan(r.buyUnitCent)+' 元'}</span>}
              {result.metric==='settleUnit'&&<span> · 参考额 {r.settlementReferenceCent==null?'未知':yuan(r.settlementReferenceCent)+' 元'}</span>}
              {result.metric==='cost'&&'costCent'in r&&<span> · 行成本 {yuan(r.costCent)} 元</span>}
              {r.paymentAllocation==='unallocated'&&<span> · 行实付未分摊</span>}</p>)}
            {result.documents?.filter(d=>d.paidCent!=null).map(d=><p key={d.draftId}>整单 {d.businessNo} 本单实付 {yuan(d.paidCent)} 元</p>)}
            {result.note&&<p>{result.note}</p>}</>}
      </article>)}
      {facts.map((f)=><article key={`${f.id}/${f.lineIndex??0}`}><b>{f.item}</b> · {f.quantity}{f.unit} · {f.businessNo}
        {'costCent' in f&&<span> · 行成本 {yuan(f.costCent)} 元</span>}{f.paymentAllocation==='unallocated'&&<span> · 行实付未分摊</span>}</article>)}
      {documents.filter(d=>d.paidCent!=null).map(d=><p key={d.draftId}>整单 {d.businessNo} · 本单实付 {yuan(d.paidCent)} 元（未按行分摊）</p>)}
      {role==='finance'&&documents.some(d=>d.prepayLinkId)&&<div><label>解除预付抵扣原因<input aria-label="解除预付抵扣原因" style={control} value={undoReason} onChange={e=>setUndoReason(e.target.value)}/></label>
        {documents.filter(d=>d.prepayLinkId).map(d=><button key={d.draftId} disabled={busy||undoReason.trim().length<2} onClick={()=>requestUndo(d)}>申请解除 {d.businessNo} 的预付抵扣</button>)}</div>}
    </section>}
    {['finance','owner'].includes(role)&&<section data-testid="v2-invoices"><h2>开票台账</h2><button onClick={()=>refresh()}>刷新开票记录</button>
      {invoices.map(i=><p key={i.id}>{i.internal_no} · {i.invoice_date} · 票面 {yuan(i.billed_cent)} 元 · 记录已付 {yuan(i.paid_cent)} 元（不自动生成现金）</p>)}
      {role==='finance'&&<><input aria-label="发票内部号" style={control} value={invoiceForm.internalNo} onChange={e=>setInvoiceForm(f=>({...f,internalNo:e.target.value}))}/>
        <input aria-label="开票公司" style={control} value={invoiceForm.company} onChange={e=>setInvoiceForm(f=>({...f,company:e.target.value}))}/>
        <input aria-label="开票日期" type="date" style={control} value={invoiceForm.invoiceDate} onChange={e=>setInvoiceForm(f=>({...f,invoiceDate:e.target.value}))}/>
        <input aria-label="票面金额" inputMode="decimal" style={control} value={invoiceForm.billed} onChange={e=>setInvoiceForm(f=>({...f,billed:e.target.value}))}/>
        <button onClick={saveInvoice} disabled={busy||toCent(invoiceForm.billed)===null}>保存开票记录</button></>}
    </section>}
    {projectId>0&&documents.some(d=>d.docId)&&<section data-testid="v2-attachments"><h2>业务附件</h2>
      <select aria-label="附件关联业务号" style={control} value={attachmentDocId} onChange={async e=>{const id=Number(e.target.value);setAttachmentDocId(id);
        if(id)try{const r=await api(`/api/v2/attachment?docId=${id}`);setAttachments(r.attachments||[])}catch(err){setError(err.message)}}}>
        <option value="0">选择已批准业务</option>{documents.filter(d=>d.docId).map(d=><option key={d.docId} value={d.docId}>{d.businessNo}</option>)}
      </select>
      {attachments.map(a=><p key={a.id}><a href={`/api/v2/attachment?id=${a.id}`}>附件 #{a.id} · {a.mediaType}</a></p>)}
      {role!=='owner'&&<><input aria-label="选择业务附件" type="file" accept=".pdf,.png,.jpg,.jpeg" onChange={e=>setAttachmentFile(e.target.files?.[0]||null)}/>
        <button disabled={!attachmentDocId||!attachmentFile} onClick={uploadAttachment}>上传附件到本机隔离存储</button></>}
    </section>}
    {projectId>0&&<p><a href={`/api/v2/export?projectId=${projectId}`}>导出当前授权项目的明细 CSV</a></p>}
  </main>;
}
