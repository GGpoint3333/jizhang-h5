import { factQuery } from './v2.mjs';
import { lineCostMilli, units } from './money.mjs';

const live = (alias) => `${alias}.state='posted' AND ${alias}.reverses IS NULL AND NOT EXISTS
  (SELECT 1 FROM ledger_event rev WHERE rev.reverses=${alias}.id AND rev.state='posted')`;
const bad = () => { throw Object.assign(new Error('BAD_INPUT'), { code: 'BAD_INPUT' }); };
const sum = (rows, key) => rows.some(r => r[key] == null) ? null : rows.reduce((n, r) => n + r[key], 0);
const match = (value, keyword) => !keyword || keyword.toLowerCase().split(/\s+/u)
  .every(part => value?.toLowerCase().includes(part));
const unfiltered = f => !Object.entries(f).some(([k,v]) => v && !(k === 'docKind' && v === 'all'));

function itemMatches(row, keyword, exact = false) {
  if (!keyword) return true;
  const compact = value => (value || '').toLowerCase().replace(/\s+/gu, '');
  const item = compact(row.item);
  const term = compact(keyword);
  if (item === term) return true;
  const sizes = /^(.+?)(\d+(?:型?[／/]\d+)*)型?$/u.exec(term);
  if (sizes && item.startsWith(sizes[1])) {
    const spec = compact(row.spec);
    return sizes[2].split(/型?[／/]/u).some(size => (item === sizes[1] && (spec === size || spec === size + '型'))
      || item === sizes[1] + size || item === sizes[1] + size + '型');
  }
  const compound = /^([a-z]+)([\p{Script=Han}]{2,})$/u.exec(term);
  if (compound) return item.includes(compound[1]) && item.includes(compound[2]);
  return exact ? item === term : item.includes(term) || match(row.item, keyword);
}

function matches(r, f, exact = false) {
  return (!f.itemNames || f.itemNames.some(name => itemMatches(r, name, true))) && (!f.categories || f.categories.includes(r.categoryName))
    && (!f.qtyHundredth || (r.qtyHundredth ?? (r.quantity ? units(r.quantity) : null)) === f.qtyHundredth)
    && (!f.category || r.categoryName === f.category) && (!f.businessNo || f.businessNo === r.businessNo)
    && (!f.recipient || r.recipient === f.recipient) && (!f.zeroSettlement || r.settlementReferenceCent === 0)
    && itemMatches(r, f.itemKeyword, exact) && match(r.spec, f.spec) && match(r.supplier, f.supplier);
}

function costs({ db, intent }) {
  const { projectId, period, filters: f } = intent;
  const kind = f.docKind === 'all' ? null : f.docKind;
  return db.prepare(`SELECT d.business_no businessNo,e.business_date businessDate,
    coalesce(v.kind,'purchase') kind,c.name categoryName,i.item_name item,i.spec,i.unit,
    i.qty_hundredth qtyHundredth,i.buy_unit_milli buyUnitMilli,i.buy_unit_cent buyUnitCent,
    i.settle_unit_milli settleUnitMilli,a.amount_cent costCent,i.line_settle_cent settlementReferenceCent,
    i.recipient,d.counterparty supplier,i.work_part workPart,i.shift_note shiftNote,i.is_zero_memo isZeroMemo,
    m.paid_state paidState
    FROM v_v2_cost_by_category a JOIN ledger_event e ON e.id=a.event_id
    JOIN business_doc d ON d.id=e.doc_id LEFT JOIN item_line i ON i.id=a.item_line_id
    LEFT JOIN category c ON c.id=a.category_id LEFT JOIN v2_doc_meta m ON m.event_id=e.id
    LEFT JOIN v2_draft v ON v.id=m.draft_id
    WHERE a.project_id=? AND e.kind IN ('expense','cost_only') AND ${live('e')}
    AND e.business_date BETWEEN ? AND ? AND (? IS NULL OR coalesce(v.kind,'purchase')=?)
    AND NOT EXISTS(SELECT 1 FROM v2_counterparty_lot l WHERE l.source_event_id=e.id AND l.direction='receivable')
    ORDER BY e.business_date DESC,e.id DESC,i.id`)
    .all(projectId, period.dateFrom || '0000-01-01', period.dateTo || '9999-12-31', kind, kind)
    .filter(r => matches(r, f));
}

function totals(rows) {
  const costCent = sum(rows, 'costCent');
  const settlementCent = sum(rows, 'settlementReferenceCent');
  const unit = rows[0]?.unit;
  const sameUnit = unit && rows.every(r => r.unit === unit);
  return { costCent, settlementCent, diffCent: settlementCent == null ? null : settlementCent - costCent,
    ...(sameUnit ? { unit, quantityHundredth: sum(rows, 'qtyHundredth') } : {}) };
}

function groups(rows, by) {
  const buckets = new Map();
  for (const row of rows) {
    const key = by === 'date' ? row.businessDate : by === 'month' ? row.businessDate.slice(0, 7) : row[by === 'category' ? 'categoryName' : by];
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }
  return [...buckets].map(([key, items]) => ({ key, label: key || '未填写', count: items.length, ...totals(items) }));
}

function order(rows, intent) {
  const { sort, basis, limit } = intent;
  const field = sort.by === 'date' ? 'businessDate' : sort.by === 'quantity' ? 'qtyHundredth'
    : basis === 'settlement' ? 'settlementReferenceCent' : 'costCent';
  if (sort.by === 'quantity' && new Set(rows.map(r => r.unit)).size > 1) bad();
  if (sort.by) rows.sort((a,b) => a[field] == null ? Number(b[field] != null) : b[field] == null ? -1
    : (sort.order === 'asc' ? 1 : -1) * (a[field] > b[field] ? 1 : a[field] < b[field] ? -1 : 0));
  return rows.slice(0, limit || rows.length);
}

export function queryAggregate(ctx) {
  const { groupBy, metric, filters } = ctx.intent;
  if (['prepayBalance', 'receivableBalance', 'agentPayableBalance'].includes(metric)) return queryCashSummary(ctx);
  const rows = costs(ctx);
  const summary = totals(rows);
  const result = { recordCount: rows.length, summary, groups: groupBy === 'none' ? [] : groups(rows, groupBy), rows };
  if (['costAndCash', 'cashIn', 'cashOut', 'netCash'].includes(metric)) {
    if (!unfiltered(filters) || groupBy !== 'none') bad();
    const { periodFlow, recordCount } = queryCashSummary(ctx);
    const { cashInflowCent, cashOutflowCent, periodNetCashCent } = periodFlow;
    Object.assign(summary, { cashInCent: cashInflowCent, cashOutCent: cashOutflowCent, periodNetCashCent });
    Object.assign(result, { costCent: summary.costCent, cashOutflowCent, source: 'posted_ledger' });
    if (!rows.length || metric !== 'costAndCash') result.recordCount = recordCount;
  }
  return result;
}

export function queryRank(ctx) {
  const { groupBy, basis, sort, limit } = ctx.intent;
  const rows = costs(ctx);
  const list = groupBy === 'none' ? rows.map(r => ({ key: r.businessNo, label: [r.item || r.businessNo, r.spec].filter(Boolean).join(' '),
    count: 1, businessDate: r.businessDate, ...totals([r]) })) : groups(rows, groupBy);
  const field = sort.by === 'quantity' ? 'quantityHundredth' : sort.by === 'date' ? 'businessDate'
    : basis === 'settlement' ? 'settlementCent' : 'costCent';
  if (basis === 'cash' || (sort.by === 'date' && groupBy !== 'none')
    || (sort.by === 'quantity' && (new Set(rows.map(r => r.unit)).size > 1 || rows.some(r => !r.unit)))) bad();
  const ranked = list.filter(r => r[field] != null).sort((a,b) =>
    (sort.order === 'asc' ? 1 : -1) * (a[field] > b[field] ? 1 : a[field] < b[field] ? -1 : 0));
  return { recordCount: ranked.length, rows: ranked.slice(0, limit || ranked.length)
    .map((r,i) => ({ ...r, rank: i+1, valueCent: basis === 'settlement' ? r.settlementCent : r.costCent })) };
}

// 多规格重复品名只在全部词共享同一核心时合并，保留规格限制。
function sharedItemKeyword(keyword) {
  const parts = keyword?.trim().split(/[\s／/、，,]+/u);
  if (!parts || parts.length < 2) return null;
  const first = /^(.{2,}?)(\d+)型?$/u.exec(parts[0]);
  if (!first) return null;
  const tokens = parts.map(part => /^(?:\d+)型?$/u.test(part)
    ? [part, first[1], part.replace(/型$/u, '')] : /^(.{2,}?)(\d+)型?$/u.exec(part));
  if (!tokens[0] || !tokens.every(token => token?.[1] === tokens[0][1])) return null;
  return tokens[0][1] + tokens.map(token => token[2]).join('/');
}

export function queryItems({ db, user, intent, full }) {
  const { projectId, period, filters: f } = intent;
  const kind = f.docKind && f.docKind !== 'all' ? f.docKind : null;
  const facts = factQuery(db, user, { projectId, metric: 'items', item: null, browse: full,
    ...(kind && { kind }), ...(period.dateFrom && { dateFrom: period.dateFrom, dateTo: period.dateTo }),
    ...(f.category && { categoryName: f.category }), ...(f.businessNo && { businessNo: f.businessNo }) });
  const keyword = f.itemKeyword || (f.itemNames?.length === 1 ? f.itemNames[0] : null);
  const compound = sharedItemKeyword(keyword?.replace(/\s*([／/、，,])\s*/gu, '$1'));
  const exact = intent.metric !== 'lineList';
  let selected = facts.items.filter(r => matches(r, f, exact));
  if (!selected.length) {
    const itemKeyword = compound;
    if (itemKeyword) {
      const fallback = { ...f, itemKeyword, itemNames: f.itemKeyword ? f.itemNames : undefined };
      selected = facts.items.filter(r => matches(r, fallback, true));
    }
  }
  const items = selected.map(r => ({ ...r, qtyHundredth: units(r.quantity),
      ...('costCent' in r && { lineCostCent: r.costCent }),
      ...('settlementReferenceCent' in r && { lineSettleCent: r.settlementReferenceCent }) }));
  if (full && !f.category && !f.spec && !f.recipient && !f.zeroSettlement && (kind || f.businessNo || intent.metric === 'lineList')) {
    for (const r of facts.cashRecords) {
      const label = { prepay: '预付款', counterparty_out: '往来支出', counterparty_return: '往来退回', agent_repay: '偿还代付款' }[r.kind];
      const item = r.itemSummary || label || r.kind;
      if (matches({ ...r, item: [item,label].join(' ') }, f)) items.push({ ...r, item });
    }
  }
  if (full && (!kind || kind === 'counterparty_out') && !f.category && !f.spec && !f.recipient && !f.zeroSettlement
    && (kind || f.businessNo || intent.metric === 'lineList')) {
    const bonds = db.prepare(`SELECT d.business_no businessNo,e.business_date businessDate,
      l.counterparty supplier,l.principal_cent principalCent,'counterparty_out' kind,a.reason item
      FROM v2_counterparty_lot l JOIN ledger_event e ON e.id=l.source_event_id
      JOIN business_doc d ON d.id=e.doc_id JOIN v2_adjustment a ON a.project_id=l.project_id
        AND a.status='approved' AND a.kind='counterparty_out' AND json_extract(a.receipt_json,'$.eventIds[0]')=e.id
      WHERE l.project_id=? AND l.direction='receivable' AND e.kind='cost_only' AND ${live('e')}
        AND e.business_date BETWEEN ? AND ?`).all(projectId,period.dateFrom || '0000-01-01',period.dateTo || '9999-12-31');
    items.push(...bonds.filter(r => matches(r, f)));
  }
  if (full && !f.category && !f.categories && !f.spec && !f.recipient && !f.zeroSettlement && !f.itemNames
    && (!kind || kind === 'counterparty_out') && /押金|保证金|借款|代付/.test(f.itemKeyword || '')) {
    const lots = db.prepare(`SELECT d.business_no businessNo,e.business_date businessDate,
      l.lot_kind lotKind,l.counterparty supplier,l.principal_cent principalCent,l.outstanding_cent outstandingCent,
      l.due_date dueDate,l.repay_to repayTo FROM v2_counterparty_balance l
      JOIN ledger_event e ON e.id=l.source_event_id JOIN business_doc d ON d.id=e.doc_id
      WHERE l.project_id=? AND e.business_date BETWEEN ? AND ? AND ${live('e')}`)
      .all(projectId,period.dateFrom || '0000-01-01',period.dateTo || '9999-12-31');
    const labels = { deposit_out:'押金', bond_out:'保证金', loan_out:'借款', agent_payable:'供应商代付' };
    for (const lot of lots) {
      const item = labels[lot.lotKind];
      if (!matches({ ...lot, item }, f)) continue;
      const found = items.find(r => r.businessNo === lot.businessNo && r.costCent == null);
      if (found) Object.assign(found,lot);
      else items.push({ ...lot,item,kind:'counterparty_out' });
    }
  }
  items.sort((a,b) => b.businessDate.localeCompare(a.businessDate));
  const rows = order(items, intent);
  const docs = new Set(rows.map(r => r.businessNo));
  const subtotal = {};
  if (full && rows.length && rows.every(r => 'costCent' in r)) subtotal.itemTotals = totals(rows);
  if (full && rows.length && rows.every(r => 'amountCent' in r)) subtotal.cashChangeCent = sum(rows, 'amountCent');
  const coverage = {};
  const pair = compound && /^(.+?)(\d+(?:\/\d+)+)$/u.exec(compound);
  if (pair && selected.length) {
    const requested = [...new Set(pair[2].split('/'))];
    const found = requested.filter(size => selected.some(r => itemMatches(r, pair[1] + size, true)));
    const missing = requested.filter(size => !found.includes(size));
    if (found.length && missing.length) coverage.sizeCoverage = { found, missing };
  }
  return { recordCount: items.length, rows, ...coverage, ...subtotal, documents: facts.documents.filter(d => docs.has(d.businessNo)) };
}

export function queryReconcile(ctx) {
  const rows = costs(ctx);
  const issues = [];
  for (const r of rows) {
    for (const [issueType, price, statedCent] of [['cost', r.buyUnitMilli ?? (r.buyUnitCent == null ? null : r.buyUnitCent * 100), r.costCent],
      ['settlement', r.settleUnitMilli, r.settlementReferenceCent]]) {
      if (price == null || r.qtyHundredth == null) continue;
      const computedCent = lineCostMilli(r.qtyHundredth, price);
      if (computedCent !== statedCent) issues.push({ issueType, businessNo: r.businessNo, businessDate: r.businessDate,
        item: r.item, statedCent, computedCent, diffCent: statedCent == null ? null : statedCent - computedCent,
        detail: statedCent == null ? '金额未填写' : '数量乘单价与记录金额不符' });
    }
  }
  return { recordCount: rows.length, checkedCount: rows.length, issueCount: issues.length, issues };
}

export function projectAccounts(db, projectId) {
  return db.prepare(`SELECT a.id,a.name FROM project_account pa JOIN cash_account a ON a.id=pa.account_id
    WHERE pa.project_id=? ORDER BY a.id`).all(projectId);
}

export function resolveAccounts(db, projectId, names) {
  const available = projectAccounts(db, projectId);
  const ids = new Set();
  for (const name of names) {
    const exact = available.filter(a => a.name === name);
    const matches = exact.length ? exact : available.filter(a => a.name.includes(name));
    if (matches.length !== 1) {
      const reason = matches.length ? '匹配多个' : '未找到';
      return { status: 'empty', message: `当前项目${reason}『${name}』账户，当前可用账户：${available.map(a => a.name).join('、') || '无'}` };
    }
    ids.add(matches[0].id);
  }
  return { ids, coversProject: ids.size === available.length && ids.size > 1 };
}

export function queryCashSummary({ db, intent, cutoff }) {
  const { projectId, period, filters } = intent;
  const { accountNames, ...rest } = filters;
  const selected = accountNames && resolveAccounts(db, projectId, accountNames);
  if (selected?.status) return selected;
  const { supplier, itemKeyword, docKind, ...other } = rest;
  const lotKind = { 押金:'deposit_out',借款:'loan_out',保证金:'bond_out',代付:'agent_payable',供应商代付:'agent_payable' };
  const keyword = itemKeyword?.replace(/(?:余额|往来|款项)$/u,'');
  const prepay = intent.metric === 'prepayBalance' || docKind === 'prepay' || /^预付/u.test(keyword || '');
  if (!unfiltered(other) || (selected && !unfiltered(rest)) || (docKind && !['all','prepay','counterparty_out'].includes(docKind))) bad();
  const from = period.dateFrom || '0000-01-01';
  const accounts = db.prepare(`SELECT c.account_id accountId,a.name accountName,a.kind,
    SUM(c.amount_cent) balanceCent, SUM(c.business_date>=?) flowCount,
    SUM(c.business_date>=? AND c.amount_cent>0) inflowCount,
    SUM(CASE WHEN c.business_date>=? AND c.amount_cent>0 THEN c.amount_cent ELSE 0 END) cashInflowCent,
    SUM(CASE WHEN c.business_date>=? AND c.amount_cent<0 THEN -c.amount_cent ELSE 0 END) cashOutflowCent
    FROM posted_cash c JOIN ledger_event e ON e.id=c.event_id JOIN cash_account a ON a.id=c.account_id
    WHERE c.project_id=? AND c.business_date<=? AND ${live('e')} GROUP BY c.account_id`)
    .all(from, from, from, from, projectId, cutoff)
    .filter(a => !selected || selected.ids.has(a.accountId));
  const cashInflowCent = sum(accounts, 'cashInflowCent');
  const cashOutflowCent = sum(accounts, 'cashOutflowCent');
  const periodFlow = { cashInflowCent, cashOutflowCent, periodNetCashCent: cashInflowCent - cashOutflowCent };
  // Project-wide receivables and prepayments cannot be attributed to a selected account.
  if (selected && !selected.coversProject) return { recordCount: sum(accounts, 'flowCount') || accounts.length, asOfDate: cutoff, periodFlow,
    closingBalances: { totalCashBalanceCent: sum(accounts, 'balanceCent'), accounts, accountNames } };
  const lots = db.prepare(`SELECT e.business_date businessDate,l.lot_kind lotKind,l.direction,l.counterparty,l.due_date dueDate,l.repay_to repayTo,
    l.principal_cent - COALESCE((SELECT SUM(s.amount_cent) FROM v2_counterparty_settle s
      JOIN ledger_event t ON t.id=s.settle_event_id WHERE s.lot_id=l.id AND t.business_date<=? AND ${live('t')}),0) outstandingCent
    FROM v2_counterparty_lot l JOIN ledger_event e ON e.id=l.source_event_id
    WHERE l.project_id=? AND e.business_date<=? AND ${live('e')}`).all(cutoff, projectId, cutoff).filter(l => l.outstandingCent > 0);
  if (!prepay && (supplier || keyword || docKind === 'counterparty_out')) {
    const matched = lots.filter(l => (!supplier || match(l.counterparty,supplier))
      && (!keyword || (Object.hasOwn(lotKind,keyword) ? l.lotKind === lotKind[keyword] : match(l.counterparty,keyword)))
      && (intent.metric !== 'agentPayableBalance' || l.direction === 'payable')
      && (intent.metric !== 'receivableBalance' || l.direction === 'receivable'));
    return { recordCount: matched.length, asOfDate: cutoff, matchedLots: matched,
      receivableTotalCent: sum(matched.filter(l=>l.direction==='receivable'),'outstandingCent'),
      agentPayableOutstandingCent: sum(matched.filter(l=>l.direction==='payable'),'outstandingCent') };
  }
  const prepayments = db.prepare(`SELECT c.id, -c.amount_cent
    - COALESCE((SELECT SUM(p.linked_cent) FROM payment_link p JOIN ledger_event t ON t.id=p.target_event_id
      WHERE p.cash_line_id=c.id AND p.revoked_at IS NULL AND t.business_date<=? AND ${live('t')}),0)
    - COALESCE((SELECT SUM(r.amount_cent) FROM v2_prepay_refund r JOIN ledger_event t ON t.id=r.refund_event_id
      WHERE r.source_cash_line_id=c.id AND t.business_date<=? AND ${live('t')}),0) unappliedCent
    ,d.counterparty supplier,a.item_summary itemSummary,a.reason
    FROM posted_cash c JOIN ledger_event e ON e.id=c.event_id JOIN business_doc d ON d.id=e.doc_id
    LEFT JOIN v2_adjustment a ON a.project_id=e.project_id AND a.kind='prepay' AND a.status='approved'
      AND json_extract(a.receipt_json,'$.eventIds[0]')=e.id
    WHERE c.project_id=? AND c.business_date<=? AND ${live('e')} AND (e.is_prepay=1 OR EXISTS
      (SELECT 1 FROM payment_link p WHERE p.cash_line_id=c.id AND p.revoked_at IS NOT NULL))`)
    .all(cutoff, cutoff, projectId, cutoff);
  if (prepay && (supplier || keyword || docKind)) {
    const records = prepayments.filter(r => match(r.supplier,supplier) && match([r.itemSummary,r.reason,'预付款'].join(' '),keyword));
    return { recordCount:records.length, asOfDate:cutoff, prepayUnappliedCent:sum(records,'unappliedCent') };
  }
  const prepayUnappliedCent = sum(prepayments,'unappliedCent');
  const byKind = kind => sum(lots.filter(l => l.lotKind === kind), 'outstandingCent');
  return { recordCount: sum(accounts, 'flowCount') || lots.length || accounts.length, asOfDate: cutoff, periodFlow,
    closingBalances: { totalCashBalanceCent: sum(accounts, 'balanceCent'), accounts, prepayUnappliedCent,
      receivableTotalCent: sum(lots.filter(l => l.direction === 'receivable'), 'outstandingCent'),
      receivableOutstandingCent: { depositCent: byKind('deposit_out'), bondCent: byKind('bond_out'), loanOutCent: byKind('loan_out') },
      agentPayableOutstandingCent: byKind('agent_payable'), lots } };
}
