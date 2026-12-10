import { db, json, currentUser, fail } from '@/lib/api.mjs';
import { factQuery } from '@/lib/v2.mjs';
import { assertControl } from '@/lib/v2-control.mjs';

export const runtime='nodejs';
export const dynamic='force-dynamic';
const quote=value=>{
  let text=value==null?'':String(value);
  if(/^[=+@-]/.test(text))text="'"+text;
  return '"'+text.replaceAll('"','""')+'"';
};
export async function GET(req) {
  if(process.env.JIZHANG_V2_ENABLED!=='1')return json({error:'NOT_FOUND'},404);
  const user=currentUser(req);if(!user)return json({error:'UNAUTHORIZED'},401);
  try {
    const url=new URL(req.url),projectId=Number(url.searchParams.get('projectId')),d=db();assertControl(d);
    const result=factQuery(d,user,{projectId,metric:'items',item:null});
    const columns=['businessDate','businessNo','lineIndex','item','quantity','unit','costCent','buyUnitCent',
      'settlementReferenceCent','supplier','recipient','paymentAllocation'];
    // The projection is produced by CASL before CSV serialization. A missing field is omitted from the header.
    const allowed=columns.filter(k=>result.items.some(row=>Object.hasOwn(row,k)));
    const csv='\uFEFF'+[allowed.map(quote).join(','),...result.items.map(row=>allowed.map(k=>quote(row[k])).join(','))].join('\r\n')+'\r\n';
    return new Response(csv,{headers:{'content-type':'text/csv; charset=utf-8',
      'content-disposition':`attachment; filename="project-${projectId}-v2.csv"`,
      'cache-control':'no-store','x-content-type-options':'nosniff'}});
  }catch(e){return fail(e,req,user,'v2:export')}
}
