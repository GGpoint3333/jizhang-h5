import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { db, json, currentUser, fail } from '@/lib/api.mjs';
import { abilityOf } from '@/lib/v2.mjs';
import { audit } from '@/lib/perm.mjs';
import { tx } from '@/lib/db.mjs';
import { assertControl, protectedV2Write } from '@/lib/v2-control.mjs';

export const runtime='nodejs';
export const dynamic='force-dynamic';
const denied=()=>{throw Object.assign(new Error('DENIED'),{code:'DENIED'})};
const limit=5*1024*1024;
function location() {
  const root=process.env.JIZHANG_V2_ATTACHMENT_DIR;
  if(!root||!isAbsolute(root))throw Object.assign(new Error('ATTACHMENT_CONFIG'),{code:'ATTACHMENT_CONFIG'});
  return root;
}
function scope(d,user,docId,write=false) {
  const row=d.prepare(`SELECT v.id draft_id,v.owner_id,v.project_id FROM v2_draft v
    JOIN ledger_event e ON e.id=CAST(json_extract(v.receipt_json,'$.receipts[0].eventId') AS INTEGER)
    WHERE e.doc_id=? AND v.status='approved'`).get(docId);
  if(!row)denied();
  const role=abilityOf(d,user,row.project_id).role;
  if(!role||role==='manager'||(write&&role==='owner')||
    (['site','employee'].includes(role)&&row.owner_id!==user.id))denied();
  return row;
}
export async function POST(req) {
  if(process.env.JIZHANG_V2_ENABLED!=='1')return json({error:'NOT_FOUND'},404);
  const user=currentUser(req);if(!user)return json({error:'UNAUTHORIZED'},401);
  let dest;
  try {
    const origin=req.headers.get('origin');if(origin&&new URL(origin).host!==new URL(req.url).host)denied();
    const d=db(),docId=Number(req.headers.get('x-v2-doc-id'));assertControl(d);
    if(!Number.isSafeInteger(docId)||docId<=0)denied();
    const row=scope(d,user,docId,true),mediaType=(req.headers.get('content-type')||'').split(';')[0].toLowerCase();
    if(!['application/pdf','image/png','image/jpeg'].includes(mediaType))throw Object.assign(new Error('BAD_INPUT'),{code:'BAD_INPUT'});
    if(Number(req.headers.get('content-length')||0)>limit)throw Object.assign(new Error('BAD_INPUT'),{code:'BAD_INPUT'});
    const bytes=Buffer.from(await req.arrayBuffer());
    if(!bytes.length||bytes.length>limit)throw Object.assign(new Error('BAD_INPUT'),{code:'BAD_INPUT'});
    const key=randomBytes(24).toString('hex')+'.bin',root=location();await mkdir(root,{recursive:true});
    dest=join(root,key);await writeFile(dest,bytes,{flag:'wx'});
    const digest=createHash('sha256').update(bytes).digest('hex');
    const result=protectedV2Write(d,()=>tx(d,()=>{
      const info=d.prepare('INSERT INTO attachment(doc_id,object_key,sha256,uploader,media_type) VALUES(?,?,?,?,?)')
        .run(docId,key,digest,user.id,mediaType);
      audit(d,{requestId:'v2/attachment/'+info.lastInsertRowid,actorId:user.id,projectId:row.project_id,
        action:'v2_attachment',objectType:'attachment',objectKey:String(info.lastInsertRowid),after:{docId,sha256:digest}});
      return {id:Number(info.lastInsertRowid),docId,sha256:digest,mediaType};
    }));return json(result,201);
  }catch(e){if(dest)await unlink(dest).catch(()=>{});return fail(e,req,user,'v2:attachment-upload')}
}
export async function GET(req) {
  if(process.env.JIZHANG_V2_ENABLED!=='1')return json({error:'NOT_FOUND'},404);
  const user=currentUser(req);if(!user)return json({error:'UNAUTHORIZED'},401);
  try {
    const d=db(),url=new URL(req.url),id=Number(url.searchParams.get('id'));assertControl(d);
    if(Number.isSafeInteger(id)&&id>0){
      const row=d.prepare('SELECT id,doc_id,object_key,sha256,media_type FROM attachment WHERE id=?').get(id);
      if(!row)denied();scope(d,user,row.doc_id);
      if(!/^[a-f0-9]{48}\.bin$/.test(row.object_key))denied();
      const bytes=await readFile(join(location(),row.object_key));
      if(createHash('sha256').update(bytes).digest('hex')!==row.sha256)throw Object.assign(new Error('CORRUPT_ATTACHMENT'),{code:'CORRUPT_ATTACHMENT'});
      return new Response(bytes,{headers:{'content-type':row.media_type,'content-disposition':`attachment; filename="evidence-${row.id}"`,
        'cache-control':'no-store','x-content-type-options':'nosniff'}});
    }
    const docId=Number(url.searchParams.get('docId'));
    if(!Number.isSafeInteger(docId)||docId<=0)denied();scope(d,user,docId);
    return json({docId,attachments:d.prepare('SELECT id,sha256,media_type mediaType FROM attachment WHERE doc_id=? ORDER BY id').all(docId)});
  }catch(e){return fail(e,req,user,'v2:attachment-read')}
}
