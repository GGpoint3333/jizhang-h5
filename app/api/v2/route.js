import { db, json, body, currentUser, fail } from '@/lib/api.mjs';
import { Input, parse, projects, grantRole, revokeRole, createDraft, readDraft, editDraft, reextractDraft,
  submitDraft, decideDraft, pending, factQuery, openOldDocs, myDrafts,
  requestPrepayUndo, pendingPrepayUndo, decidePrepayUndo } from '@/lib/v2.mjs';
import { extractCandidate } from '@/lib/v2-extract.mjs';
import { shadowCompare } from '@/lib/v2-shadow.mjs';
import { queryText } from '@/lib/v2-query.mjs';
import { v2Invoices, v2SaveInvoice } from '@/lib/v2-invoice.mjs';
import { assertControl, protectedV2Write } from '@/lib/v2-control.mjs';

export const runtime='nodejs';
export const dynamic='force-dynamic';
const enabled=()=>process.env.JIZHANG_V2_ENABLED==='1';
export async function GET(req) {
  if (!enabled()) return json({error:'NOT_FOUND'},404);
  const user=currentUser(req);
  if (!user) return json({error:'UNAUTHORIZED'},401);
  const d=db(), url=new URL(req.url);
  try {
    assertControl(d);
    if (url.searchParams.get('resource')==='projects') return json({projects:projects(d,user)});
    if (url.searchParams.get('resource')==='draft') return json(readDraft(d,user,{draftId:Number(url.searchParams.get('id'))}));
    if (url.searchParams.get('resource')==='myDrafts') return json({drafts:myDrafts(d,user,Number(url.searchParams.get('projectId')))});
    if (url.searchParams.get('resource')==='pending') return json({drafts:pending(d,user,{projectId:Number(url.searchParams.get('projectId'))})});
    if (url.searchParams.get('resource')==='prepayUndoPending') return json({requests:pendingPrepayUndo(d,user,Number(url.searchParams.get('projectId')))});
    if (url.searchParams.get('resource')==='invoices') return json(v2Invoices(d,user,Number(url.searchParams.get('projectId'))));
    return json({error:'BAD_ACTION'},400);
  } catch(e) { return fail(e,req,user,'v2:get'); }
}
export async function POST(req) {
  if (!enabled()) return json({error:'NOT_FOUND'},404);
  const user=currentUser(req);
  if (!user) return json({error:'UNAUTHORIZED'},401);
  const d=db(), b=await body(req);
  try {
    assertControl(d);
    const write=fn=>protectedV2Write(d,fn);
    switch(b.action) {
      case 'grant': return json(write(()=>grantRole(d,user,b.input)));
      case 'revoke': return json(write(()=>revokeRole(d,user,b.input)));
      case 'create': return json(write(()=>createDraft(d,user,b.input)),201);
      case 'edit': return json(write(()=>editDraft(d,user,b.input)));
      case 'reextract': return json(write(()=>reextractDraft(d,user,b.input)));
      case 'submit': return json(write(()=>submitDraft(d,user,b.input)));
      case 'decide': return json(write(()=>decideDraft(d,user,b.input)));
      case 'query': return json(factQuery(d,user,b.input));
      case 'queryText': return json(queryText(d,user,b.input));
      case 'openOldDocs': return json(openOldDocs(d,user,b.input));
      case 'requestPrepayUndo': return json(write(()=>requestPrepayUndo(d,user,b.input)),201);
      case 'decidePrepayUndo': return json(write(()=>decidePrepayUndo(d,user,b.input)));
      case 'saveInvoice': return json(write(()=>v2SaveInvoice(d,user,b.input)));
      case 'extract': {
        const input=parse(Input.extract,b.input);
        if (!projects(d,user).some(p=>p.id===input.projectId&&['site','employee'].includes(p.role))) return json({error:'DENIED'},403);
        return json(extractCandidate(input.text,input.projectId,input.today));
      }
      case 'shadow': {
        const input=parse(Input.extract,b.input);
        if (!projects(d,user).some(p=>p.id===input.projectId&&['site','employee'].includes(p.role))) return json({error:'DENIED'},403);
        return json(shadowCompare(d,input));
      }
      default: return json({error:'BAD_ACTION'},400);
    }
  } catch(e) { return fail(e,req,user,`v2:${b.action||'unknown'}`); }
}
