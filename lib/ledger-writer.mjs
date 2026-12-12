import { postEntry, reverseEvent } from './ledger.mjs';
import { linkPayment, unlinkPayment } from './payment.mjs';
import { lineCostMilli, money, units } from './money.mjs';

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };

function addCounterpartyLot(db, actor, { projectId, lotNo, lotKind, counterparty, dueDate, repayTo, eventId, amountCent }) {
  return Number(db.prepare(`INSERT INTO v2_counterparty_lot
    (project_id,lot_no,lot_kind,direction,counterparty,due_date,repay_to,source_event_id,principal_cent,created_by)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(projectId, lotNo, lotKind, lotKind === 'agent_payable' ? 'payable' : 'receivable',
    counterparty, dueDate ?? null, repayTo ?? null, eventId, amountCent, actor.id).lastInsertRowid);
}

/**
 * M09 正式写账器：全系统唯一允许 import ledger.mjs / payment.mjs 的模块（K07/K08）。
 * 只能在 M17 once() 的 BEGIN IMMEDIATE 事务内调用。
 */
export const LedgerWriter = {
  post(db, user, cmd) {
    if (!cmd || typeof cmd !== 'object' || !cmd.type) fail('BAD_INPUT');
    // Marks actor context as M13-authorized for this transaction so legacy ledger.mjs/payment.mjs
    // helpers enforce project/account scope via v2-policy without blocking owner/admin approvers.
    const actor = { ...user, _v2Authorized: true };

    switch (cmd.type) {
      case 'PostPurchase': {
        const {
          draftId,
          projectId,
          kind,
          candidate: c,
          lines,
          oldDebtTarget,
        } = cmd;
        const base = `v2/${draftId}`;
        if (c.oldDebt && oldDebtTarget) {
          if (
            oldDebtTarget.project_id !== projectId ||
            oldDebtTarget.payable_cent < c.oldDebt.amountCent ||
            (c.oldDebt.payee && c.oldDebt.payee !== oldDebtTarget.counterparty && c.oldDebt.payee !== oldDebtTarget.payee)
          ) {
            fail('NEED_TARGET');
          }
        }
        const common = {
          projectId,
          businessDate: c.businessDate,
          direction: 'out',
          accountId: c.accountId,
          counterparty: c.supplier ?? undefined,
          category: kind === 'reimbursement' ? '其他杂费' : '小料',
        };
        const categorized = Boolean(db.prepare('SELECT 1 FROM schema_migration WHERE version=32').get());
        const main = postEntry(db, actor, {
          ...common,
          kind: 'cost_only',
          amount: money(c.costCent),
          cost: money(c.costCent),
          description: kind === 'reimbursement' ? '员工报销' : 'v2采购',
          categorizedLines: categorized,
          items: lines.map((line) => ({
            item_name: line.item,
            spec: line.spec ?? undefined,
            qty: line.quantity,
            unit: line.unit,
            buy_unit: line.buyUnitCent === null ? undefined : money(line.buyUnitCent),
            buy_amount: money(line.costCent),
            settle_amount: line.settleUnitMilli != null ? money(lineCostMilli(units(line.quantity), line.settleUnitMilli))
              : line.settlementReferenceCent == null ? undefined : money(line.settlementReferenceCent),
            categoryName: line.categoryName ?? common.category,
            buyUnitMilli: line.buyUnitMilli ?? null,
            settleUnitMilli: line.settleUnitMilli ?? null,
            workPart: line.workPart || null,
            shiftNote: line.shiftNote || null,
            isZeroMemo: line.isZeroMemo === true,
            recipient: line.recipient ?? undefined,
          })),
          requestKey: `${base}/cost`,
        });
        const receipts = [{ role: 'cost', eventId: main.eventId, businessNo: main.businessNo, amountCent: c.costCent }];

        const hasSettleCol = db.prepare("PRAGMA table_info(v2_doc_meta)").all().some((col) => col.name === 'settlement_reference_cent');
        if (hasSettleCol) {
          db.prepare(
            `INSERT INTO v2_doc_meta(event_id, draft_id, paid_state, declared_paid_cent, settlement_reference_cent) VALUES(?,?,?,?,?)`
          ).run(
            main.eventId,
            draftId,
            c.paidCent === null ? 'unstated' : 'known',
            c.paidCent === null ? null : c.paidCent,
            c.settlementReferenceCent ?? null
          );
        } else {
          db.prepare(
            `INSERT INTO v2_doc_meta(event_id, draft_id, paid_state, declared_paid_cent) VALUES(?,?,?,?)`
          ).run(
            main.eventId,
            draftId,
            c.paidCent === null ? 'unstated' : 'known',
            c.paidCent === null ? null : c.paidCent
          );
        }

        if (c.agentPayer) {
          const lotId = addCounterpartyLot(db, actor, { projectId, lotNo: `${main.businessNo}-A`, lotKind: 'agent_payable',
            counterparty: c.agentPayer, eventId: main.eventId, amountCent: c.costCent });
          receipts.push({ role: 'agent', lotId, amountCent: c.costCent });
        }

        if (c.paidCent !== null && c.paidCent > 0) {
          const payment = postEntry(db, actor, {
            ...common,
            kind: 'pay_only',
            amount: money(c.paidCent),
            description: 'v2本次实付',
            requestKey: `${base}/paid`,
          });
          linkPayment(db, actor, { cashLineId: payment.cashLineId, targetEventId: main.eventId, linkedCent: money(c.paidCent) });
          receipts.push({ role: 'paid', eventId: payment.eventId, businessNo: payment.businessNo, amountCent: c.paidCent });
        }

        if (c.oldDebt) {
          const oldParty = c.oldDebt.payee ?? oldDebtTarget?.counterparty ?? undefined;
          const oldPayee = c.oldDebt.payee ?? oldDebtTarget?.payee ?? undefined;
          const payment = postEntry(db, actor, {
            ...common,
            counterparty: oldParty,
            kind: 'pay_only',
            amount: money(c.oldDebt.amountCent),
            payee: oldPayee,
            description: 'v2旧欠付款',
            requestKey: `${base}/old`,
          });
          const oldLink = linkPayment(db, actor, { cashLineId: payment.cashLineId, targetEventId: c.oldDebt.targetEventId, linkedCent: money(c.oldDebt.amountCent) });
          receipts.push({ role: 'oldDebt', eventId: payment.eventId, businessNo: payment.businessNo, linkId: oldLink.linkId, amountCent: c.oldDebt.amountCent });
        }

        if (c.prepay) {
          const link = linkPayment(db, actor, {
            cashLineId: c.prepay.sourceCashLineId,
            targetEventId: main.eventId,
            linkedCent: money(c.prepay.amountCent),
          });
          receipts.push({ role: 'prepay', businessNo: null, linkId: link.linkId, amountCent: c.prepay.amountCent });
        }

        return {
          eventIds: receipts.map((r) => r.eventId).filter(Boolean),
          businessNo: main.businessNo,
          receipts,
        };
      }

      case 'PostCounterpartyOut':
      case 'PostCounterpartyReturn':
      case 'PostAgentRepay': {
        const original = cmd.type === 'PostCounterpartyOut';
        const incoming = cmd.type === 'PostCounterpartyReturn';
        const fundedBond = original && Boolean(cmd.agentPayer);
        const lot = original ? null : db.prepare(`SELECT * FROM v2_counterparty_balance
          WHERE id=? AND project_id=? AND direction=?`).get(cmd.lotId, cmd.projectId, incoming ? 'receivable' : 'payable');
        if (!original && !lot) fail('NEED_TARGET');
        if (lot && cmd.amountCent > lot.outstanding_cent) fail('COUNTERPARTY_OVERAPPLY');
        const res = postEntry(db, actor, { projectId: cmd.projectId, businessDate: cmd.businessDate,
          kind: fundedBond ? 'cost_only' : incoming ? 'income' : 'pay_only', fundedBond,
          direction: incoming ? 'in' : 'out', amount: money(fundedBond ? 0 : cmd.amountCent),
          accountId: cmd.accountId, counterparty: original ? cmd.counterparty : lot.counterparty,
          payee: cmd.payee ?? (lot ? lot.repay_to : undefined),
          description: cmd.description, requestKey: cmd.requestKey });
        const lotId = original ? addCounterpartyLot(db, actor, { ...cmd,
          lotNo: `${res.businessNo}-R`, eventId: res.eventId }) : lot.id;
        let agentLotId = null;
        if (fundedBond) {
          agentLotId = addCounterpartyLot(db, actor, { ...cmd, lotKind: 'agent_payable',
            counterparty: cmd.agentPayer, dueDate: null, repayTo: null, lotNo: `${res.businessNo}-A`, eventId: res.eventId });
        }
        if (!original) {
          db.prepare(`INSERT INTO v2_counterparty_settle(project_id,lot_id,settle_event_id,amount_cent,created_by)
            VALUES(?,?,?,?,?)`).run(cmd.projectId, lotId, res.eventId, cmd.amountCent, actor.id);
        }
        return { eventIds: [res.eventId], cashLineIds: res.cashLineId ? [res.cashLineId] : [],
          businessNo: res.businessNo, lotId, agentLotId, amountCent: cmd.amountCent };
      }

      case 'PostExcelBatch': {
        const { batchId, projectId, rows } = cmd;
        return rows.map(({ rowNo, normalized: n }) => {
          const post = postEntry(db, actor, {
            projectId, businessDate: n.businessDate, kind: 'cost_only', direction: 'out', categorizedLines: true,
            amount: money(n.costCent), cost: money(n.costCent), description: '历史台账导入', counterparty: n.supplier,
            requestKey: `v2/import/${batchId}/${rowNo}`,
            items: [{ item_name: n.item, spec: n.spec, qty: money(n.qtyHundredth), unit: n.unit,
              buy_amount: money(n.costCent), buyUnitMilli: n.buyUnitMilli, settleUnitMilli: null,
              settle_amount: n.settlementReferenceCent == null ? null : money(n.settlementReferenceCent),
              recipient: n.recipient, categoryName: n.categoryName, workPart: n.workPart,
              shiftNote: n.shiftNote, isZeroMemo: n.isZeroCostMemo }],
          });
          return { rowNo, eventId: post.eventId, businessNo: post.businessNo };
        });
      }

      case 'PostPrepay':
      case 'PostPayment': {
        const res = postEntry(db, actor, {
          projectId: cmd.projectId,
          businessDate: cmd.businessDate,
          direction: cmd.direction || 'out',
          kind: cmd.kind || 'pay_only',
          amount: money(cmd.amountCent),
          accountId: cmd.accountId,
          counterparty: cmd.counterparty ?? undefined,
          payee: cmd.payee ?? undefined,
          isPrepay: cmd.isPrepay ? 1 : 0,
          description: cmd.description || 'v2付款登记',
          requestKey: cmd.requestKey,
        });
        if (cmd.targetEventId) {
          linkPayment(db, actor, {
            cashLineId: res.cashLineId,
            targetEventId: cmd.targetEventId,
            linkedCent: money(cmd.amountCent),
          });
        }
        return {
          eventIds: [res.eventId],
          businessNo: res.businessNo,
          cashLineIds: res.cashLineId ? [res.cashLineId] : [],
          ...res,
        };
      }

      case 'PostRefund': {
        if (!cmd.sourceCashLineId) fail('BAD_INPUT');
        const vp = db.prepare('SELECT project_id, unapplied_cent FROM v_prepay_paid WHERE cash_line_id=?').get(Number(cmd.sourceCashLineId));
        if (!vp || Number(vp.project_id) !== Number(cmd.projectId)) fail('NEED_TARGET');
        if (Number(vp.unapplied_cent) < Number(cmd.amountCent)) fail('PAYMENT_OVERAPPLY');
        const res = postEntry(db, actor, {
          projectId: cmd.projectId,
          businessDate: cmd.businessDate,
          direction: 'in',
          kind: 'income',
          amount: money(cmd.amountCent),
          accountId: cmd.accountId,
          counterparty: cmd.counterparty ?? undefined,
          payee: cmd.payee ?? undefined,
          description: cmd.description || 'v2退款登记',
          requestKey: cmd.requestKey,
        });
        db.prepare(
          `INSERT INTO v2_prepay_refund(project_id, adjustment_id, source_cash_line_id, refund_event_id, amount_cent)
           VALUES(?, ?, ?, ?, ?)`
        ).run(cmd.projectId, cmd.adjustmentId, Number(cmd.sourceCashLineId), res.eventId, cmd.amountCent);
        return {
          eventIds: [res.eventId],
          businessNo: res.businessNo,
          cashLineIds: res.cashLineId ? [res.cashLineId] : [],
          sourceCashLineId: Number(cmd.sourceCashLineId),
          ...res,
        };
      }

      case 'Reverse': {
        const hasActiveRefund = db.prepare(
          `SELECT 1 FROM cash_line c
           JOIN v2_prepay_refund pr ON pr.source_cash_line_id = c.id
           WHERE c.event_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM ledger_event r WHERE r.reverses = pr.refund_event_id AND r.state = 'posted'
             )`
        ).get(Number(cmd.targetEventId));
        if (hasActiveRefund) fail('REFUND_EXISTS');
        // Q-D18 & Q-D29: 已关联付款或抵扣的原单可直接冲销，同一事务内留痕解除关联（不删行），原付款转为可用预付
        const activeLinks = db.prepare(
          `SELECT id FROM payment_link
           WHERE revoked_at IS NULL
             AND (
               target_event_id = ?
               OR cash_line_id IN (SELECT id FROM cash_line WHERE event_id = ?)
             )
           ORDER BY id`
        ).all(Number(cmd.targetEventId), Number(cmd.targetEventId));
        const revokedLinkIds = [];
        for (const l of activeLinks) {
          unlinkPayment(db, actor, { linkId: l.id, adjustmentId: cmd.adjustmentId ?? null });
          revokedLinkIds.push(l.id);
        }
        const rev = reverseEvent(db, actor, {
          targetEvent: cmd.targetEventId,
          requestKey: cmd.requestKey,
          reason: cmd.reason,
        });
        return {
          eventIds: [rev.eventId],
          revokedLinkIds,
          ...rev,
        };
      }

      case 'Unlink': {
        return unlinkPayment(db, actor, { linkId: cmd.linkId, adjustmentId: cmd.adjustmentId ?? null });
      }

      default:
        fail('BAD_ACTION');
    }
  },
};
