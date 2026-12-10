// 开票台账：全手工版本化；票面支付不生成现金流水；关联回款须已入账 income 且不超票面。
import { createHash, randomBytes } from "node:crypto";
import { tx } from "./db.mjs";
import { units, require } from "./money.mjs";
import { requireProject, requireAction, audit } from "./v2-policy.mjs";
const payloadHash = (obj) => createHash("sha256").update(JSON.stringify(obj, Object.keys(obj).sort())).digest("hex");

function err(code) { const e = new Error(code); e.code = code; return e; }

export function listInvoices(db, user, projectId) {
  requireProject(db, user, projectId);
  requireAction(db, user, "summary");
  const rows = db.prepare(
    "SELECT i.id, i.internal_no, v.id AS version_id, v.revision, v.invoice_date, v.company, v.invoice_class, v.billed_cent, v.paid_cent, v.payment_date, v.fee_cent, v.note " +
    "FROM invoice i JOIN latest_invoice v ON v.invoice_id=i.id WHERE i.project_id=? ORDER BY i.id"
  ).all(projectId);
  const matches = db.prepare(
    "SELECT m.invoice_id, m.cash_line_id, m.linked_cent, c.amount_cent, e.business_date FROM invoice_match m JOIN posted_cash c ON c.id=m.cash_line_id JOIN ledger_event e ON e.id=c.event_id WHERE m.invoice_id IN (SELECT id FROM invoice WHERE project_id=?)"
  ).all(projectId);
  return { invoices: rows, matches };
}

// 新建/修订发票（版本只增；降低 paid 须先解除关联，DDL receipt_guard 强制）。
export function upsertInvoice(db, user, { projectId, invoiceId, internalNo, invoiceDate, company, invoiceClass, billed, paid, paymentDate, fee, note, requestKey = null }) {
  requireProject(db, user, projectId);
  requireAction(db, user, "invoice");
  require(internalNo && invoiceDate && company, "BAD_INPUT");
  if (requestKey != null) require(typeof requestKey === "string" && requestKey.trim().length >= 8 && requestKey.length <= 160, "BAD_INPUT");
  const billedCent = units(billed ?? "0");
  const paidCent = units(paid ?? "0");
  const feeCent = units(fee ?? "0");
  const normalized = {
    projectId: Number(projectId), invoiceId: invoiceId == null ? null : Number(invoiceId),
    internalNo, invoiceDate, company, invoiceClass: invoiceClass ?? null,
    billedCent, paidCent, paymentDate: paymentDate ?? null, feeCent, note: note ?? null,
  };
  const hash = requestKey ? payloadHash(normalized) : null;
  return tx(db, () => {
    if (requestKey) {
      const prior = db.prepare("SELECT * FROM invoice_save_request WHERE request_key=?").get(requestKey);
      if (prior) {
        if (prior.actor_id !== user.id || prior.project_id !== Number(projectId) || prior.payload_hash !== hash) throw err("KEY_CONFLICT");
        return { invoiceId: prior.invoice_id, versionId: prior.version_id, revision: prior.revision, replayed: true };
      }
    }
    let inv = invoiceId ? db.prepare("SELECT id FROM invoice WHERE id=? AND project_id=?").get(invoiceId, projectId) : null;
    if (invoiceId && !inv) throw err("NOT_FOUND");
    if (!inv) {
      const ii = db.prepare("INSERT INTO invoice(project_id,internal_no) VALUES(?,?)").run(projectId, internalNo);
      inv = { id: Number(ii.lastInsertRowid) };
    }
    const latest = db.prepare("SELECT coalesce(max(revision),0) AS n FROM invoice_version WHERE invoice_id=?").get(inv.id).n;
    const vi = db.prepare(
      "INSERT INTO invoice_version(invoice_id,revision,invoice_date,company,invoice_class,billed_cent,payment_date,paid_cent,fee_cent,note,actor_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
    ).run(inv.id, latest + 1, invoiceDate, company, invoiceClass ?? null, billedCent, paymentDate ?? null, paidCent, feeCent, note ?? null, user.id);
    if (requestKey) {
      db.prepare("INSERT INTO invoice_save_request(request_key,actor_id,project_id,invoice_id,version_id,revision,payload_hash) VALUES(?,?,?,?,?,?,?)")
        .run(requestKey, user.id, projectId, inv.id, Number(vi.lastInsertRowid), latest + 1, hash);
    }
    audit(db, { requestId: "inv/" + randomBytes(6).toString("hex"), actorId: user.id, projectId, action: "invoice_version", objectType: "invoice_version", objectKey: String(vi.lastInsertRowid), after: { revision: latest + 1, billedCent, paidCent } });
    return { invoiceId: inv.id, versionId: Number(vi.lastInsertRowid), revision: latest + 1, replayed: false };
  });
}

// 关联回款：只能关联本项目已入账 income 现金行；不超回款额与票面 paid（DDL match_cash 强制）。
export function matchReceipt(db, user, { invoiceId, cashLineId, linked }) {
  requireAction(db, user, "invoice");
  const inv = db.prepare("SELECT id,project_id FROM invoice WHERE id=?").get(invoiceId);
  if (!inv) throw err("NOT_FOUND");
  requireProject(db, user, inv.project_id);
  const linkedCent = units(linked);
  require(linkedCent > 0, "AMOUNT");
  return tx(db, () => {
    db.prepare("INSERT INTO invoice_match(invoice_id,cash_line_id,linked_cent,actor_id) VALUES(?,?,?,?)").run(invoiceId, cashLineId, linkedCent, user.id);
    audit(db, { requestId: "match/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: inv.project_id, action: "invoice_match", objectType: "invoice_match", objectKey: `${invoiceId}/${cashLineId}`, after: { linkedCent } });
    return { ok: true };
  });
}

export function unmatchReceipt(db, user, { invoiceId, cashLineId }) {
  requireAction(db, user, "invoice");
  const inv = db.prepare("SELECT id,project_id FROM invoice WHERE id=?").get(invoiceId);
  if (!inv) throw err("NOT_FOUND");
  requireProject(db, user, inv.project_id);
  return tx(db, () => {
    db.prepare("DELETE FROM invoice_match WHERE invoice_id=? AND cash_line_id=?").run(invoiceId, cashLineId);
    audit(db, { requestId: "unmatch/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: inv.project_id, action: "invoice_unmatch", objectType: "invoice_match", objectKey: `${invoiceId}/${cashLineId}` });
    return { ok: true };
  });
}

// 供应商实付关联：须已核实的 outgoing 付款（DDL supplier_cash 强制）。
export function linkSupplier(db, user, { cashLineId, supplierRef, evidenceDocId }) {
  requireAction(db, user, "invoice");
  const line = db.prepare("SELECT project_id FROM cash_line WHERE id=?").get(cashLineId);
  if (!line) throw err("NOT_FOUND");
  requireProject(db, user, line.project_id);
  require(supplierRef && evidenceDocId, "BAD_INPUT");
  return tx(db, () => {
    db.prepare("INSERT INTO supplier_payment(cash_line_id,supplier_ref,evidence_doc_id,verified_by) VALUES(?,?,?,?)").run(cashLineId, supplierRef, evidenceDocId, user.id);
    audit(db, { requestId: "sup/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: line.project_id, action: "supplier_payment", objectType: "supplier_payment", objectKey: String(cashLineId), after: { supplierRef } });
    return { ok: true };
  });
}
