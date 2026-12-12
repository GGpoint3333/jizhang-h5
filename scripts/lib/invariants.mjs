import assert from 'node:assert/strict';

/**
 * PRD §7.3 账本恒等式 SQL 断言（只读数据库，不 import 写账模块）。
 * 1. 每个项目：Σ posted_allocation(basis='cost') = 所有已过账成本相关事件的 allocation.total_cent 之和。
 * 2. 每张原单：应付余额 = 确认成本 − Σ 有效 payment_link.linked_cent >= 0。
 * 3. 每个项目：现金净变动 = Σ posted_cash.amount_cent；抵扣/撤销抵扣不产生 cash_line。
 * 4. 冲销事件与被冲事件之和为 0（现金、分摊、专户）。
 * 5. 审批/提交/退回/重放快照差额断言。
 */
export function assertLedgerInvariants(db) {
  const cols = db.prepare("PRAGMA table_info(payment_link)").all().map((c) => c.name);
  const activeLinkWhere = cols.includes('revoked_at') ? 'l.revoked_at IS NULL' : '1=1';

  const hasCounterparty = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='v2_counterparty_balance'").get();
  if (hasCounterparty) {
    const invalid = db.prepare(`SELECT id FROM v2_counterparty_balance WHERE outstanding_cent < 0
       OR status <> CASE WHEN outstanding_cent = 0 THEN 'settled' ELSE 'open' END`).all();
    assert.deepEqual(invalid, [], 'Counterparty outstanding balance or status mismatch');
  }

  // 1. 每个项目：Σ posted_allocation(basis='cost') = 所有已过账事件 allocation(basis='cost').total_cent 之和
  // 且每个 allocation 的 allocation_line 之和等于 allocation.total_cent
  const allocMismatches = db.prepare(`
    SELECT a.id, a.project_id, a.basis, a.total_cent,
      COALESCE((SELECT SUM(l.amount_cent) FROM allocation_line l WHERE l.group_id = a.id), 0) AS line_sum
    FROM allocation a
    JOIN ledger_event e ON e.id = a.event_id
    WHERE e.state = 'posted'
      AND a.total_cent <> COALESCE((SELECT SUM(l.amount_cent) FROM allocation_line l WHERE l.group_id = a.id), 0)
  `).all();
  assert.equal(allocMismatches.length, 0, `Allocation line sum mismatch: ${JSON.stringify(allocMismatches)}`);

  const projectCostSums = db.prepare(`
    SELECT p.id AS project_id,
      COALESCE((SELECT SUM(pa.amount_cent) FROM posted_allocation pa WHERE pa.project_id = p.id AND pa.basis = 'cost'), 0) AS posted_alloc_sum,
      COALESCE((SELECT SUM(a.total_cent) FROM allocation a JOIN ledger_event e ON e.id = a.event_id WHERE a.project_id = p.id AND a.basis = 'cost' AND e.state = 'posted'), 0) AS alloc_total_sum
    FROM project p
  `).all();
  for (const row of projectCostSums) {
    assert.equal(
      row.posted_alloc_sum,
      row.alloc_total_sum,
      `Project ${row.project_id} cost allocation mismatch: posted_allocation=${row.posted_alloc_sum}, allocation=${row.alloc_total_sum}`
    );
  }

  // 2. 每张原单：应付余额 = 确认成本 − Σ 有效 payment_link.linked_cent >= 0
  // 排除已冲销的原单（如果有冲销事件）或核对未被冲销的成本事件
  const docPayables = db.prepare(`
    SELECT e.id AS event_id, e.project_id,
      COALESCE((SELECT SUM(a.total_cent) FROM allocation a WHERE a.event_id = e.id AND a.basis = 'cost'), 0) AS cost_cent,
      COALESCE((SELECT SUM(l.linked_cent) FROM payment_link l WHERE l.target_event_id = e.id AND ${activeLinkWhere}), 0) AS linked_cent,
      EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses = e.id AND r.state = 'posted') AS is_reversed
    FROM ledger_event e
    WHERE e.state = 'posted'
      AND e.kind IN ('expense', 'cost_only')
      AND EXISTS(SELECT 1 FROM allocation a WHERE a.event_id = e.id AND a.basis = 'cost')
  `).all();
  for (const doc of docPayables) {
    if (doc.is_reversed) {
      assert.equal(doc.linked_cent, 0, `Reversed event ${doc.event_id} still has active payment_link`);
    } else {
      const agent = hasCounterparty ? db.prepare(`SELECT COALESCE(SUM(principal_cent),0) AS n
        FROM v2_counterparty_lot WHERE source_event_id=? AND lot_kind='agent_payable'`).get(doc.event_id).n : 0;
      const viewRow = db.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id = ?').get(doc.event_id);
      const payable = doc.cost_cent - doc.linked_cent - (viewRow ? agent : 0);
      assert.ok(payable >= 0, `Negative payable for event ${doc.event_id}: cost=${doc.cost_cent}, linked=${doc.linked_cent}`);
      if (viewRow) {
        assert.equal(viewRow.payable_cent, payable, `v_payable mismatch for event ${doc.event_id}`);
      }
    }
  }

  // 3. 每个项目：现金净变动 = Σ posted_cash.amount_cent（与原始 cash_line 对齐）
  const cashChecks = db.prepare(`
    SELECT p.id AS project_id,
      COALESCE((SELECT SUM(pc.amount_cent) FROM posted_cash pc WHERE pc.project_id = p.id), 0) AS view_cash,
      COALESCE((SELECT SUM(c.amount_cent) FROM cash_line c JOIN ledger_event e ON e.id = c.event_id WHERE c.project_id = p.id AND e.state = 'posted'), 0) AS raw_cash
    FROM project p
  `).all();
  for (const row of cashChecks) {
    assert.equal(row.view_cash, row.raw_cash, `Project ${row.project_id} cash mismatch`);
  }

  // 4. 冲销事件与被冲事件之和为 0
  const reversals = db.prepare(`
    SELECT r.id AS rev_id, r.reverses AS orig_id
    FROM ledger_event r
    WHERE r.kind = 'reverse' AND r.state = 'posted'
  `).all();
  for (const rev of reversals) {
    const cashSum = db.prepare(`
      SELECT COALESCE(SUM(amount_cent), 0) AS s
      FROM cash_line WHERE event_id IN (?, ?)
    `).get(rev.orig_id, rev.rev_id).s;
    assert.equal(cashSum, 0, `Reversal ${rev.rev_id} cash sum != 0`);

    const allocSum = db.prepare(`
      SELECT COALESCE(SUM(total_cent), 0) AS s
      FROM allocation WHERE event_id IN (?, ?)
    `).get(rev.orig_id, rev.rev_id).s;
    assert.equal(allocSum, 0, `Reversal ${rev.rev_id} allocation sum != 0`);

    const lotSum = db.prepare(`
      SELECT COALESCE(SUM(amount_cent), 0) AS s
      FROM lot_line WHERE event_id IN (?, ?)
    `).get(rev.orig_id, rev.rev_id).s;
    assert.equal(lotSum, 0, `Reversal ${rev.rev_id} lot sum != 0`);
  }

  // 6. 预付池守恒与付款链接往来方一致性（NEW-1）
  const hasPrepayRefund = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='v2_prepay_refund'").get());
  const hasPrepayView = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='v_prepay_paid'").get());
  if (cols.includes('revoked_at') && hasPrepayView) {
    const prepayPools = db.prepare(`
      SELECT c.id AS cash_line_id, (-c.amount_cent) AS paid_cent
      FROM posted_cash c
      JOIN ledger_event e ON e.id = c.event_id
      WHERE c.amount_cent < 0
        AND NOT EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses = c.event_id AND r.state = 'posted')
        AND (e.is_prepay = 1 OR EXISTS(SELECT 1 FROM payment_link rl WHERE rl.cash_line_id = c.id AND rl.revoked_at IS NOT NULL))
    `).all();
    for (const pool of prepayPools) {
      const linked = db.prepare(`SELECT COALESCE(SUM(l.linked_cent),0) s FROM payment_link l WHERE l.cash_line_id=? AND ${activeLinkWhere}`).get(pool.cash_line_id).s;
      const refunded = hasPrepayRefund ? db.prepare(`
        SELECT COALESCE(SUM(pr.amount_cent),0) s FROM v2_prepay_refund pr
        WHERE pr.source_cash_line_id=? AND NOT EXISTS(SELECT 1 FROM ledger_event r WHERE r.reverses = pr.refund_event_id AND r.state = 'posted')
      `).get(pool.cash_line_id).s : 0;
      const expectedUnapplied = pool.paid_cent - linked - refunded;
      assert.ok(expectedUnapplied >= 0, `Prepay cash_line ${pool.cash_line_id} overapplied: paid=${pool.paid_cent}, linked=${linked}, refunded=${refunded}`);
      const viewPool = db.prepare('SELECT unapplied_cent FROM v_prepay_paid WHERE cash_line_id=?').get(pool.cash_line_id);
      assert.ok(viewPool, `Missing v_prepay_paid row for cash_line ${pool.cash_line_id}`);
      assert.equal(viewPool.unapplied_cent, expectedUnapplied, `v_prepay_paid mismatch for cash_line ${pool.cash_line_id}`);
    }

    if (hasPrepayRefund) {
      const activeRefunds = db.prepare(`
        SELECT pr.id AS refund_id, pr.project_id, pr.source_cash_line_id, pr.refund_event_id, pr.amount_cent,
               c.event_id AS source_event_id, c.amount_cent AS src_amount_cent, c.project_id AS src_project_id
        FROM v2_prepay_refund pr
        JOIN cash_line c ON c.id = pr.source_cash_line_id
        WHERE NOT EXISTS(SELECT 1 FROM ledger_event rr WHERE rr.reverses = pr.refund_event_id AND rr.state = 'posted')
      `).all();
      for (const rf of activeRefunds) {
        assert.equal(Number(rf.src_project_id), Number(rf.project_id), `v2_prepay_refund ${rf.refund_id} project mismatch`);
        assert.ok(Number(rf.src_amount_cent) < 0, `v2_prepay_refund ${rf.refund_id} source cash_line not outgoing`);
        const srcReversed = db.prepare("SELECT 1 FROM ledger_event r WHERE r.reverses = ? AND r.state = 'posted'").get(rf.source_event_id);
        assert.equal(Boolean(srcReversed), false, `v2_prepay_refund ${rf.refund_id}: source prepay event ${rf.source_event_id} reversed while refund ${rf.refund_event_id} is active`);
        const poolLinked = db.prepare(`SELECT COALESCE(SUM(l.linked_cent),0) s FROM payment_link l WHERE l.cash_line_id=? AND ${activeLinkWhere}`).get(rf.source_cash_line_id).s;
        const poolRefunded = db.prepare(`
          SELECT COALESCE(SUM(pr.amount_cent),0) s FROM v2_prepay_refund pr
          WHERE pr.source_cash_line_id=? AND NOT EXISTS(SELECT 1 FROM ledger_event rr WHERE rr.reverses = pr.refund_event_id AND rr.state = 'posted')
        `).get(rf.source_cash_line_id).s;
        assert.ok(poolLinked + poolRefunded <= -Number(rf.src_amount_cent), `v2_prepay_refund ${rf.refund_id} exceeds source cash_line balance`);
      }
    }

    const activeLinkParties = db.prepare(`
      SELECT l.id AS link_id,
        COALESCE(NULLIF(TRIM(sd.counterparty),''), NULLIF(TRIM(se.payee),'')) AS src_party,
        COALESCE(NULLIF(TRIM(td.counterparty),''), NULLIF(TRIM(te.payee),'')) AS dst_party
      FROM payment_link l
      JOIN cash_line sc ON sc.id = l.cash_line_id
      JOIN ledger_event se ON se.id = sc.event_id
      JOIN business_doc sd ON sd.id = se.doc_id
      JOIN ledger_event te ON te.id = l.target_event_id
      JOIN business_doc td ON td.id = te.doc_id
      WHERE ${activeLinkWhere}
    `).all();
    for (const lp of activeLinkParties) {
      const sp = (lp.src_party || '').trim();
      const dp = (lp.dst_party || '').trim();
      if (sp && dp) {
        assert.equal(sp, dp, `payment_link ${lp.link_id} counterparty mismatch: src="${sp}" dst="${dp}"`);
      }
    }
  }

  return {
    projectsChecked: projectCostSums.length,
    docsChecked: docPayables.length,
    reversalsChecked: reversals.length,
  };
}

export function captureLedgerSnapshot(db) {
  const cols = db.prepare("PRAGMA table_info(payment_link)").all().map((c) => c.name);
  const activeLinkWhere = cols.includes('revoked_at') ? 'WHERE revoked_at IS NULL' : '';
  return {
    postedEvents: db.prepare("SELECT COUNT(*) AS n FROM ledger_event WHERE state='posted'").get().n,
    totalCostCent: db.prepare("SELECT COALESCE(SUM(amount_cent), 0) AS s FROM posted_allocation WHERE basis='cost'").get().s,
    totalCashCent: db.prepare("SELECT COALESCE(SUM(amount_cent), 0) AS s FROM posted_cash").get().s,
    activeLinkedCent: db.prepare(`SELECT COALESCE(SUM(linked_cent), 0) AS s FROM payment_link ${activeLinkWhere}`).get().s,
    byProject: db.prepare(`
      SELECT p.id AS project_id,
        COALESCE((SELECT SUM(pa.amount_cent) FROM posted_allocation pa WHERE pa.project_id = p.id AND pa.basis = 'cost'), 0) AS cost_cent,
        COALESCE((SELECT SUM(pc.amount_cent) FROM posted_cash pc WHERE pc.project_id = p.id), 0) AS cash_cent
      FROM project p ORDER BY p.id
    `).all(),
  };
}

export function diffLedgerSnapshot(before, after) {
  return {
    eventDelta: after.postedEvents - before.postedEvents,
    costDelta: after.totalCostCent - before.totalCostCent,
    cashDelta: after.totalCashCent - before.totalCashCent,
    linkedDelta: after.activeLinkedCent - before.activeLinkedCent,
  };
}

export function assertZeroLedgerDelta(before, after, label = 'non-posting action') {
  const diff = diffLedgerSnapshot(before, after);
  assert.equal(diff.eventDelta, 0, `${label}: posted event count changed by ${diff.eventDelta}`);
  assert.equal(diff.costDelta, 0, `${label}: cost changed by ${diff.costDelta}`);
  assert.equal(diff.cashDelta, 0, `${label}: cash changed by ${diff.cashDelta}`);
  assert.equal(diff.linkedDelta, 0, `${label}: active payment links changed by ${diff.linkedDelta}`);
  return diff;
}

export async function recordAcceptanceSqlDiff(id, beforeOrDiff, after = null) {
  const file = process.env.ACCEPTANCE_SQL_FILE;
  if (!file) return;
  const { readFileSync, writeFileSync } = await import('node:fs');
  const diff = after ? diffLedgerSnapshot(beforeOrDiff, after) : beforeOrDiff;
  let data = {};
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {}
  data[id] = diff;
  writeFileSync(file, JSON.stringify(data, null, 2));
}
