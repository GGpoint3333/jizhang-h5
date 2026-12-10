import { z } from 'zod';
import { abilityOf, parse } from './v2.mjs';
import { listInvoices, upsertInvoice } from './invoice.mjs';
import { money } from './money.mjs';
import { withJournal } from './v2-store.mjs';

const deny=()=>{throw Object.assign(new Error('DENIED'),{code:'DENIED'})};
const cent=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const input=z.strictObject({projectId:z.number().int().positive(),invoiceId:z.number().int().positive().nullable(),
  internalNo:z.string().trim().min(1).max(100),invoiceDate:z.iso.date(),company:z.string().trim().min(2).max(100),
  invoiceClass:z.string().trim().max(50).nullable(),billedCent:cent,paidCent:cent,paymentDate:z.iso.date().nullable(),
  feeCent:cent,note:z.string().trim().max(500).nullable(),requestKey:z.string().min(8).max(128)});
export function v2Invoices(db,user,projectId) {
  const pid=parse(z.number().int().positive(),Number(projectId));
  if(!['owner','finance'].includes(abilityOf(db,user,pid).role))deny();
  return {projectId:pid,...listInvoices(db,user,pid)};
}
export function v2SaveInvoice(db,user,data) {
  const x=parse(input,data);
  const { role } = abilityOf(db,user,x.projectId);
  if(role!=='finance' && user.role!=='admin')deny();
  return withJournal(db, user, 'saveInvoice', x.requestKey, x, () =>
    upsertInvoice(db,{...user,_v2Authorized:true},{projectId:x.projectId,invoiceId:x.invoiceId,internalNo:x.internalNo,
      invoiceDate:x.invoiceDate,company:x.company,invoiceClass:x.invoiceClass,billed:money(x.billedCent),
      paid:money(x.paidCent),paymentDate:x.paymentDate,fee:money(x.feeCent),note:x.note,requestKey:x.requestKey})
  );
}
