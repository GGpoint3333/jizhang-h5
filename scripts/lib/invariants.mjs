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
      const payable = doc.cost_cent - doc.linked_cent;
      assert.ok(payable >= 0, `Negative payable for event ${doc.event_id}: cost=${doc.cost_cent}, linked=${doc.linked_cent}`);
      const viewRow = db.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id = ?').get(doc.event_id);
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
