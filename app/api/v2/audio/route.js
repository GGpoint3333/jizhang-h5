import {db,json,currentUser,fail} from '@/lib/api.mjs';
import {projects} from '@/lib/v2.mjs';
import {localAsrUrl,transcribeV2} from '@/lib/v2-asr.mjs';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export async function POST(req) {
  if(process.env.JIZHANG_V2_ENABLED!=='1')return json({error:'NOT_FOUND'},404);
  const user=currentUser(req);if(!user)return json({error:'UNAUTHORIZED'},401);
  try {
    const origin=req.headers.get('origin');if(origin&&new URL(origin).host!==new URL(req.url).host)return json({error:'DENIED'},403);
    const projectId=Number(req.headers.get('x-v2-project-id'));
    if(!Number.isSafeInteger(projectId)||!projects(db(),user).some(p=>p.id===projectId&&['site','employee'].includes(p.role)))return json({error:'DENIED'},403);
    if(Number(req.headers.get('content-length')||0)>8*1024*1024)return json({error:'BAD_INPUT'},400);
    const audio=Buffer.from(await req.arrayBuffer());
    return json(await transcribeV2(audio,req.headers.get('content-type')||''));
  }catch(e){return fail(e,req,user,'v2:audio')}
}
export async function GET(req){
  if(process.env.JIZHANG_V2_ENABLED!=='1')return json({error:'NOT_FOUND'},404);
  const user=currentUser(req);if(!user)return json({error:'UNAUTHORIZED'},401);
  try{return json({available:!!localAsrUrl(),provider:'local-funasr'})}catch(e){return fail(e,req,user,'v2:audio-status')}
}
