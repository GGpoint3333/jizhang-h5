// m21307 §4/§12：付款核销——现金事实与「这笔钱抵了哪张原单」的关联分离。
// cash_line 是现金发生的唯一事实（被 schema lock_cash_line 冻结）；payment_link 只是关联，
// 解除关联只恢复「可分配余额」（v_payable / v_prepay_paid 由关联即时算出），绝不改动现金。
// 只有实际退款/冲销（reverseEvent 反冲 cash_line）才改变现金。语义蓝本取自 ERPNext
// payment_entry_reference.allocated_amount（GPL-3.0，只借口径不搬代码）。
import { randomBytes } from "node:crypto";
import { tx } from "./db.mjs";
import { units, require } from "./money.mjs";
import { requireProject, requireAction, audit } from "./v2-policy.mjs";

function err(code) { const e = new Error(code); e.code = code; return e; }

// 一次付款可分配给多张单（多次 linkPayment），一张单可分次支付（多条 link 指向同一 target）。
// 超额、跨项目、非付款现金行、目标无成本 → 由 DDL trigger 兜底；这里先给出干净错误码。
export function linkPayment(db, user, { cashLineId, targetEventId, linkedCent }) {
  requireAction(db, user, "invoice");
  const cent = units(linkedCent);
  require(cent > 0, "BAD_INPUT");
  // 用现金行自己的 project_id（trigger 也以 posted_cash.project_id 为准），避免与事件项目列不一致。
  const cash = db.prepare(
    "SELECT c.id, c.project_id, c.amount_cent, e.state FROM cash_line c JOIN ledger_event e ON e.id=c.event_id WHERE c.id=?"
  ).get(Number(cashLineId));
  if (!cash) throw err("NOT_FOUND");
  requireProject(db, user, cash.project_id);
  const target = db.prepare(
    "SELECT e.id, e.project_id, e.state FROM ledger_event e WHERE e.id=? AND e.state='posted' AND EXISTS(SELECT 1 FROM posted_allocation a WHERE a.event_id=e.id AND a.basis='cost')"
  ).get(Number(targetEventId));
  if (!target) throw err("TARGET_NOT_COST");
  // §12 核销前事务内校验：同项目、原单待核销额、付款可分配余额（扣减有效退款）与往来方一致（trigger 二次兜底）。
  if (Number(target.project_id) !== Number(cash.project_id)) throw err("CROSS_PROJECT");
  return tx(db, () => {
    const paid = -Number(cash.amount_cent); // 付款现金行 amount_cent<0
    const used = Number(db.prepare(
      "SELECT COALESCE(SUM(linked_cent),0) s FROM payment_link WHERE cash_line_id=? AND revoked_at IS NULL"
    ).get(cash.id).s);
    const hasRefundTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='v2_prepay_refund'").get();
    const refunded = hasRefundTable ? Number(db.prepare(
      `SELECT COALESCE(SUM(pr.amount_cent),0) s FROM v2_prepay_refund pr
       WHERE pr.source_cash_line_id=?
         AND NOT EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses=pr.refund_event_id AND r.state='posted')`
    ).get(cash.id).s) : 0;
    if (used + refunded + cent > paid) throw err("PAYMENT_OVERAPPLY");
    const srcPartyRow = db.prepare(
      `SELECT COALESCE(NULLIF(TRIM(d.counterparty),''), NULLIF(TRIM(e.payee),'')) AS party
       FROM cash_line c JOIN ledger_event e ON e.id=c.event_id JOIN business_doc d ON d.id=e.doc_id
       WHERE c.id=?`
    ).get(cash.id);
    const dstPartyRow = db.prepare(
      `SELECT COALESCE(NULLIF(TRIM(d.counterparty),''), NULLIF(TRIM(e.payee),'')) AS party
       FROM ledger_event e JOIN business_doc d ON d.id=e.doc_id
       WHERE e.id=?`
    ).get(target.id);
    const srcParty = (srcPartyRow?.party || "").trim();
    const dstParty = (dstPartyRow?.party || "").trim();
    if ((srcParty || dstParty) && srcParty !== dstParty) throw err("COUNTERPARTY_MISMATCH");
    const payable = db.prepare("SELECT payable_cent FROM v_payable WHERE target_event_id=?").get(target.id);
    if (!payable || cent > Number(payable.payable_cent)) throw err("TARGET_OVERAPPLY");
    const info = db.prepare(
      "INSERT INTO payment_link(project_id,cash_line_id,target_event_id,linked_cent,actor_id,created_at) VALUES(?,?,?,?,?,?)"
    ).run(cash.project_id, cash.id, target.id, cent, user.id, new Date().toISOString());
    audit(db, {
      requestId: "paylink/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: cash.project_id,
      action: "link_payment", objectType: "payment_link", objectKey: String(info.lastInsertRowid),
      after: { cashLineId: cash.id, targetEventId: target.id, linkedCent: cent },
    });
    return { ok: true, linkId: Number(info.lastInsertRowid), payableCent: Number(payable.payable_cent) - cent };
  });
}

// 解除错误关联（Q-D18）：只增不删，标记 revoked_at/revoked_by/revoke_adjustment_id；现金流水不受影响。
export function unlinkPayment(db, user, { linkId, adjustmentId = null }) {
  requireAction(db, user, "invoice");
  const row = db.prepare(
    "SELECT l.id, l.project_id, l.cash_line_id, l.target_event_id, l.linked_cent, l.revoked_at FROM payment_link l WHERE l.id=?"
  ).get(Number(linkId));
  if (!row) throw err("NOT_FOUND");
  requireProject(db, user, row.project_id);
  if (row.revoked_at) throw err("ALREADY_DECIDED");
  return tx(db, () => {
    db.prepare(
      "UPDATE payment_link SET revoked_at=?, revoked_by=?, revoke_adjustment_id=? WHERE id=? AND revoked_at IS NULL"
    ).run(new Date().toISOString(), user.id, adjustmentId == null ? null : Number(adjustmentId), row.id);
    audit(db, {
      requestId: "payunlink/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: row.project_id,
      action: "unlink_payment", objectType: "payment_link", objectKey: String(row.id),
      before: { cashLineId: row.cash_line_id, targetEventId: row.target_event_id, linkedCent: row.linked_cent },
      after: { revokedBy: user.id, adjustmentId: adjustmentId == null ? null : Number(adjustmentId) },
    });
    return { ok: true };
  });
}

// m21307 §24-C：抵扣款来源候选——本项目**已入账且还有未分配余额**的付款现金行（预付/多付）。
// 命中 0 → 没有可抵扣的预付（NO_PREPAY）；命中 ≥2 且用户没指定 → 必须选（AMBIGUOUS_PREPAY），绝不猜。
export function findPrepaySources(db, { projectId, cent, beforeDate = null, excludeEventId = null }) {
  const rows = db.prepare(
    "SELECT p.cash_line_id, p.event_id, p.amount_cent, p.unapplied_cent, e.business_date, d.business_no " +
    "FROM v_prepay_paid p JOIN ledger_event e ON e.id=p.event_id JOIN business_doc d ON d.id=e.doc_id " +
    "WHERE p.project_id=? AND p.unapplied_cent>=? ORDER BY e.business_date"
  ).all(projectId, cent);
  return rows.filter((r) => {
    if (excludeEventId != null && Number(r.event_id) === Number(excludeEventId)) return false;
    if (beforeDate && !(String(r.business_date || "") <= String(beforeDate))) return false;
    return true;
  });
}

// m21307 §12：核销前先找「可能的旧单」——付款句里没有指名原单时，用项目+供应商+日期+待核销额筛。
// 命中 0 → NOT_FOUND；命中 1 → 可自动核销；命中 ≥2 → 必须让用户选（绝不猜，猜错=核错旧单红线）。
// beforeDate：还旧欠只会核**更早**的单，当日及以后发生的成本不在候选内（刚确认的本笔也不能被自己核销）。
export function findWriteOffTargets(db, { projectId, cent, supplier = null, beforeDate = null, excludeEventId = null }) {
  const rows = db.prepare("SELECT * FROM v_payable WHERE project_id=? AND payable_cent>=? ORDER BY business_date DESC").all(projectId, cent);
  return rows.filter((r) => {
    if (excludeEventId != null && Number(r.target_event_id) === Number(excludeEventId)) return false;
    if (beforeDate && !(String(r.business_date || "") < String(beforeDate))) return false;
    if (supplier) {
      const cp = String(r.counterparty || "");
      if (!cp || !(cp.includes(supplier) || supplier.includes(cp))) return false;
    }
    return true;
  });
}

// 只读：某张原单的核销状态（成本 / 已核销 / 待核销），供草稿、页面与查账指标共用。
export function payableOf(db, user, { targetEventId }) {
  const t = db.prepare("SELECT project_id FROM ledger_event WHERE id=?").get(Number(targetEventId));
  if (!t) throw err("NOT_FOUND");
  requireProject(db, user, t.project_id);
  return db.prepare("SELECT * FROM v_payable WHERE target_event_id=?").get(Number(targetEventId)) || null;
}

// m21307 §14：结算↔付款关联此前只有裸 INSERT（迁移 014 有表无 API）。这里补服务端唯一写入口：
// 同项目、现金行是向外付款、累计关联不得超过该结算的已确认额（超了会把「已确认未付」算成负数）。
export function linkSettlementPayment(db, user, { settlementId, cashLineId, linkedCent }) {
  requireAction(db, user, "invoice");
  const cent = units(linkedCent);
  require(cent > 0, "BAD_INPUT");
  // m27015 终审：现金状态/方向、项目、结算确认额和同一现金跨结算容量都必须在写事务内读取并校验。
  // BEGIN IMMEDIATE 同时串行化「汇总已关联额 → INSERT」，避免并发请求各自通过余额检查。
  return tx(db, () => {
    // 以 cash_line.project_id 为准；event 项目仅用于确认状态。
    const cash = db.prepare(
      "SELECT c.id, c.project_id, c.amount_cent, e.project_id AS event_project_id, e.state " +
      "FROM cash_line c JOIN ledger_event e ON e.id=c.event_id WHERE c.id=?"
    ).get(Number(cashLineId));
    if (!cash) throw err("NOT_FOUND");
    requireProject(db, user, cash.project_id);
    if (cash.state !== "posted" || Number(cash.amount_cent) >= 0 ||
      Number(cash.event_project_id) !== Number(cash.project_id)) throw err("SETTLEMENT_OVERAPPLY");
    const st = db.prepare(
      "SELECT s.id, s.project_id, v.confirmed_cent FROM settlement s JOIN latest_settlement v ON v.settlement_id=s.id WHERE s.id=?"
    ).get(Number(settlementId));
    if (!st) throw err("NOT_FOUND");
    if (Number(st.project_id) !== Number(cash.project_id)) throw err("CROSS_PROJECT");
    const used = Number(db.prepare(
      "SELECT COALESCE(SUM(linked_cent),0) s FROM settlement_payment WHERE settlement_id=?"
    ).get(st.id).s || 0);
    if (used + cent > Number(st.confirmed_cent)) throw err("SETTLEMENT_OVERAPPLY");
    // 同一笔现金可分摊到多张结算，但全部分配合计不得超过其实际流出额。
    // 当前 API 只有 INSERT；这里刻意包含同 settlement+cash 的既有行，重复关联会在容量检查或 UNIQUE 处拒绝。
    const usedAll = Number(db.prepare(
      "SELECT COALESCE(SUM(linked_cent),0) s FROM settlement_payment WHERE cash_line_id=?"
    ).get(cash.id).s || 0);
    if (usedAll + cent > -Number(cash.amount_cent)) throw err("SETTLEMENT_OVERAPPLY");
    const info = db.prepare(
      "INSERT INTO settlement_payment(settlement_id,cash_line_id,linked_cent,actor_id,created_at) VALUES(?,?,?,?,?)"
    ).run(st.id, cash.id, cent, user.id, new Date().toISOString());
    audit(db, {
      requestId: "settlelink/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: cash.project_id,
      action: "link_settlement_payment", objectType: "settlement_payment", objectKey: String(info.lastInsertRowid),
      after: { settlementId: st.id, cashLineId: cash.id, linkedCent: cent },
    });
    return { ok: true, linkId: Number(info.lastInsertRowid), confirmedCent: Number(st.confirmed_cent), linkedTotal: used + cent };
  });
}

// m24193 ⑥：解除结算↔付款关联。只删关联行；现金流水、明细、结算版本一行都不动
// （红线：解除核销不得改变实际现金流水；余额一律由 posted_cash 现算，关联表不参与）。
export function unlinkSettlementPayment(db, user, { linkId }) {
  requireAction(db, user, "invoice");
  const row = db.prepare(
    "SELECT sp.id, sp.settlement_id, sp.cash_line_id, sp.linked_cent, s.project_id FROM settlement_payment sp JOIN settlement s ON s.id=sp.settlement_id WHERE sp.id=?"
  ).get(Number(linkId));
  if (!row) throw err("NOT_FOUND");
  requireProject(db, user, row.project_id);
  return tx(db, () => {
    db.prepare("DELETE FROM settlement_payment WHERE id=?").run(row.id);
    audit(db, {
      requestId: "settleunlink/" + randomBytes(6).toString("hex"), actorId: user.id, projectId: row.project_id,
      action: "unlink_settlement_payment", objectType: "settlement_payment", objectKey: String(row.id),
      before: { settlementId: row.settlement_id, cashLineId: row.cash_line_id, linkedCent: row.linked_cent },
    });
    return { ok: true, removed: 1 };
  });
}

// 只读：某项目可关联到结算的付款候选（同项目、已入账、向外付款），带该结算已关联额。
export function listSettlementPaymentCandidates(db, user, { projectId, settlementId = null } = {}) {
  requireAction(db, user, "summary");
  requireProject(db, user, projectId);
  const rows = db.prepare(
    "SELECT c.id AS cash_line_id, c.amount_cent, e.business_date, d.business_no, e.payee, d.counterparty " +
    "FROM cash_line c JOIN ledger_event e ON e.id=c.event_id JOIN business_doc d ON d.id=e.doc_id " +
    "WHERE e.project_id=? AND e.state='posted' AND c.amount_cent<0 ORDER BY e.business_date DESC, c.id DESC LIMIT 100"
  ).all(Number(projectId));
  const links = settlementId == null ? [] : db.prepare(
    "SELECT sp.id AS link_id, sp.cash_line_id, sp.linked_cent FROM settlement_payment sp WHERE sp.settlement_id=?"
  ).all(Number(settlementId));
  return { cashLines: rows, links };
}

// 只读：某笔付款还剩多少可分配（预付/付款抵多张单时用）。
export function paymentRemainder(db, user, { cashLineId }) {
  const c = db.prepare(
    "SELECT c.amount_cent, e.project_id FROM cash_line c JOIN ledger_event e ON e.id=c.event_id WHERE c.id=?"
  ).get(Number(cashLineId));
  if (!c) throw err("NOT_FOUND");
  requireProject(db, user, c.project_id);
  const used = Number(db.prepare(
    "SELECT COALESCE(SUM(linked_cent),0) s FROM payment_link WHERE cash_line_id=? AND revoked_at IS NULL"
  ).get(Number(cashLineId)).s || 0);
  return { paidCent: -Number(c.amount_cent), appliedCent: used, remainderCent: -Number(c.amount_cent) - used };
}

// m24193 ⑥：页面选旧单必须看到「往来方、日期、余额、业务号」，不能只给内部 ID。
export function listOpenDocs(db, user, { projectId, payee, businessDate, supplier, limit = 20 } = {}) {
  const pid = Number(projectId);
  if (!pid) throw err("BAD_INPUT");
  requireProject(db, user, pid);
  let sql = "SELECT event_id, business_no, business_date, counterparty, payee, cost_cent, linked_cent FROM v_open_doc WHERE project_id=?";
  const args = [pid];
  const who = payee || supplier;
  if (who) { sql += " AND (payee LIKE ? OR counterparty LIKE ?)"; args.push(`%${who}%`, `%${who}%`); }
  if (businessDate) { sql += " AND business_date=?"; args.push(businessDate); }
  sql += " ORDER BY business_date DESC, event_id DESC LIMIT ?";
  args.push(Number(limit) || 20);
  const rows = db.prepare(sql).all(...args).map((r) => ({
    eventId: r.event_id, businessNo: r.business_no, businessDate: r.business_date,
    counterparty: r.counterparty, payee: r.payee,
    payableCent: (r.cost_cent || 0) - (r.linked_cent || 0),
  })).filter((r) => r.payableCent > 0);
  return { ok: true, docs: rows };
}

// 可抵扣的预付款（未用完的外付现金行）。
export function listPrepaySources(db, user, { projectId, limit = 20 } = {}) {
  const pid = Number(projectId);
  if (!pid) throw err("BAD_INPUT");
  requireProject(db, user, pid);
  const rows = db.prepare(
    "SELECT p.cash_line_id, p.event_id, d.business_no, e.business_date, p.unapplied_cent " +
    "FROM v_prepay_paid p JOIN ledger_event e ON e.id=p.event_id JOIN business_doc d ON d.id=e.doc_id " +
    "WHERE p.project_id=? AND p.unapplied_cent>0 ORDER BY e.business_date DESC LIMIT ?"
  ).all(pid, Number(limit) || 20).map((r) => ({
    cashLineId: r.cash_line_id, eventId: r.event_id, businessNo: r.business_no,
    businessDate: r.business_date, unappliedCent: r.unapplied_cent,
  }));
  return { ok: true, sources: rows };
}
