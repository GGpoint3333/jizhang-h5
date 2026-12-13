import { adjustmentLabels } from '../../../lib/v2-labels.mjs';
import { money, money4 } from '../../../lib/money.mjs';

export const metricLabels = {
  items: '全部明细', cost: '累计成本', cash: '现金流出', cashNet: '净现金', ownPaid: '本单实付',
};

export const roleLabels = { owner: '老板', finance: '财务', manager: '项目管理', site: '现场', employee: '员工' };

export function Amount({ cents }) {
  return cents == null
    ? <span className="shark-state-unknown">未知</span>
    : <span className="shark-money">{money(cents)} 元</span>;
}

export default function LedgerTimeline({ facts, documents, cashRecords = [], maskAmounts, sortByAmount, onOpen }) {
  const rowsByNumber = (f) => f.businessNo;
  const showRow = (f) => {
    const isCash = Boolean(f.kind);
    const name = f.kind === 'purchase' ? f.item + ' · 本单实付' : isCash ? (adjustmentLabels[f.kind] || '资金调整') : f.item;
    return (
      <article className="shark-line-row" key={`${f.businessNo}/${f.lineIndex ?? 0}`}>
        <span className="shark-cat-icon" aria-hidden="true">{name?.[0] || '料'}</span>
        <div className="shark-line-body">
          <button className="v2-detail-link" type="button" onClick={() => onOpen(f.businessNo)}>{name}</button>
          {f.spec && <span className="shark-spec-pill">{f.spec}</span>}
          <p>{isCash ? f.businessDate : `${f.quantity}${f.unit}`}{f.supplier && ` · 供应：${f.supplier}`}{f.recipient && ` · 签收：${f.recipient}`}</p>
          <span className="shark-bizno-pill">{f.businessNo}</span>
          {!maskAmounts && ('buyUnitMilli' in f || 'buyUnitCent' in f) && <span className="shark-narrow"> · 进货单价 {f.buyUnitMilli != null ? money4(f.buyUnitMilli) + ' 元' : <Amount cents={f.buyUnitCent} />}</span>}
          {!maskAmounts && f.paymentAllocation === 'unallocated' && <span className="shark-state-unalloc">行实付未分摊</span>}
        </div>
        {!maskAmounts && 'costCent' in f && <span className="shark-amount shark-narrow">行成本 <Amount cents={f.costCent} /></span>}
        {!maskAmounts && isCash && 'amountCent' in f && <span className="shark-amount shark-narrow"><Amount cents={f.amountCent} /></span>}
      </article>
    );
  };
  const combined = [...facts, ...cashRecords];
  if (sortByAmount && !maskAmounts) {
    return combined.sort((a, b) => (b.costCent ?? b.amountCent ?? -1) - (a.costCent ?? a.amountCent ?? -1)
      || b.businessDate.localeCompare(a.businessDate)).map(showRow);
  }
  const dates = new Map();
  const documentsByNumber = new Map(documents.map((doc) => [doc.businessNo, doc]));
  for (const fact of combined) {
    const date = fact.businessDate || '';
    if (!dates.has(date)) dates.set(date, []);
    dates.get(date).push(fact);
  }

  return [...dates.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([date, rows]) => {
    const paid = [...new Set(rows.map(rowsByNumber))]
      .map((number) => documentsByNumber.get(number)?.paidCent)
      .filter((value) => value != null);
    const itemRows = rows.filter((row) => !row.kind);
    const visibleCosts = itemRows.map((f) => f.costCent).filter((value) => value != null);
    return (
      <div key={date}>
        <header className="shark-day-head">
          <h3>{date || '日期未知'}</h3>
          <span>{rows.length} 行</span>
          {!maskAmounts && visibleCosts.length > 0 && visibleCosts.length === itemRows.length && (
            <span>所列成本 <Amount cents={visibleCosts.reduce((total, value) => total + value, 0)} /></span>
          )}
          {!maskAmounts && paid.length > 0 && (
            <span>已知实付 <Amount cents={paid.reduce((total, value) => total + value, 0)} /></span>
          )}
        </header>
        {rows.map(showRow)}
      </div>
    );
  });
}
