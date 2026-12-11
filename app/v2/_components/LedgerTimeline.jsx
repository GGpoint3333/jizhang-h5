import { money } from '../../../lib/money.mjs';

export const metricLabels = {
  items: '全部明细', cost: '累计成本', cash: '现金流出', cashNet: '净现金', ownPaid: '本单实付',
};

export const roleLabels = { owner: '老板', finance: '财务', manager: '项目管理', site: '现场', employee: '员工' };

export function Amount({ cents }) {
  return cents == null
    ? <span className="shark-state-unknown">未知</span>
    : <span className="shark-money">{money(cents)} 元</span>;
}

export default function LedgerTimeline({ facts, documents, maskAmounts }) {
  const dates = new Map();
  const documentsByNumber = new Map(documents.map((doc) => [doc.businessNo, doc]));
  for (const fact of facts) {
    const date = fact.businessDate || '';
    if (!dates.has(date)) dates.set(date, []);
    dates.get(date).push(fact);
  }

  return [...dates.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([date, rows]) => {
    const paid = [...new Set(rows.map((f) => f.businessNo))]
      .map((number) => documentsByNumber.get(number)?.paidCent)
      .filter((value) => value != null);
    const visibleCosts = rows.map((f) => f.costCent).filter((value) => value != null);
    return (
      <div key={date}>
        <header className="shark-day-head">
          <h3>{date || '日期未知'}</h3>
          <span>{rows.length} 行</span>
          {!maskAmounts && visibleCosts.length === rows.length && (
            <span>当日成本 <Amount cents={visibleCosts.reduce((total, value) => total + value, 0)} /></span>
          )}
          {!maskAmounts && paid.length > 0 && (
            <span>已知实付 <Amount cents={paid.reduce((total, value) => total + value, 0)} /></span>
          )}
        </header>
        {rows.map((f) => (
          <article className="shark-line-row" key={`${f.businessNo}/${f.lineIndex ?? 0}`}>
            <span className="shark-cat-icon" aria-hidden="true">{f.item?.[0] || '料'}</span>
            <div className="shark-line-body">
              <b>{f.item}</b>{f.spec && <span className="shark-spec-pill">{f.spec}</span>}
              <p>{f.quantity}{f.unit}{f.supplier && ` · 供应：${f.supplier}`}{f.recipient && ` · 签收：${f.recipient}`}</p>
              <span className="shark-bizno-pill">{f.businessNo}</span>
              {!maskAmounts && 'buyUnitCent' in f && <span className="shark-narrow"> · 进货单价 <Amount cents={f.buyUnitCent} /></span>}
              {!maskAmounts && f.paymentAllocation === 'unallocated' && <span className="shark-state-unalloc">行实付未分摊</span>}
            </div>
            {!maskAmounts && 'costCent' in f && <span className="shark-amount shark-narrow">行成本 <Amount cents={f.costCent} /></span>}
          </article>
        ))}
      </div>
    );
  });
}
