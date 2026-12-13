import { useState } from 'react';
import { adjustmentLabels } from '../../../lib/v2-labels.mjs';
import { money, money4 } from '../../../lib/money.mjs';
import { Amount } from './LedgerTimeline';

export const ledgerKinds = { purchase: '采购', reimbursement: '报销', income: '项目收款', refund: '预付退款', prepay: '预付登记', standalone_payment: '独立付款', counterparty_out: '往来支出', counterparty_return: '往来退回', agent_repay: '偿还代付款' };

export function LedgerFilters({ values = {}, canSort, categories = [], onApply }) {
  const apply = (event) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    onApply({
      keyword: fields.get('keyword').trim(),
      categoryName: fields.get('categoryName'),
      spec: fields.get('spec').trim(),
      dateFrom: fields.get('dateFrom'),
      dateTo: fields.get('dateTo'),
      kind: fields.get('kind'),
      sortByAmount: fields.get('sortByAmount') === 'amount',
    });
  };
  return (
    <details className="shark-card v2-ledger-filters">
      <summary>筛选与排序</summary>
      <form onSubmit={apply}>
        <label className="field"><span>关键词</span><input name="keyword" defaultValue={values.keyword || ''} placeholder="品名、业务号、说明、往来方" maxLength={100} /></label>
        <div className="shark-grid">
          <label className="field"><span>记账大类</span><select name="categoryName" defaultValue={values.categoryName || ''}>
            <option value="">全部</option>
            {categories.map((name) => <option key={name} value={name}>{name}</option>)}
          </select></label>
          <label className="field"><span>规格</span><input name="spec" defaultValue={values.spec || ''} maxLength={100} /></label>
          <label className="field"><span>起始日期</span><input name="dateFrom" defaultValue={values.dateFrom || ''} type="date" /></label>
          <label className="field"><span>结束日期</span><input name="dateTo" defaultValue={values.dateTo || ''} type="date" /></label>
          <label className="field"><span>业务类型筛选</span><select name="kind" defaultValue={values.kind || ''}>
            <option value="">全部</option>
            {Object.entries(ledgerKinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
          <label className="field"><span>排序方式</span><select name="sortByAmount">
            <option value="date">日期倒序</option>
            {canSort && <option value="amount">金额降序</option>}
          </select></label>
        </div>
        <div className="row">
          <button type="submit">应用筛选</button>
          <button type="reset" className="ghost" onClick={() => onApply({})}>清除筛选</button>
        </div>
      </form>
    </details>
  );
}

export function LedgerDetail({ detail, busy, onClose, onReverse, maskAmounts }) {
  const [reasonError, setReasonError] = useState('');
  return (
    <section id="v2-ledger-detail" aria-label="单据详情" className="shark-card v2-ledger-detail" data-testid="v2-ledger-detail">
      <div className="shark-card-head"><h3>单据详情</h3><button type="button" className="ghost" onClick={onClose}>关闭详情</button></div>
      <p>业务号 {detail.businessNo} · {detail.businessDate} · {ledgerKinds[detail.kind] || adjustmentLabels[detail.kind] || '业务单据'}</p>
      {detail.supplier && <p>供应商/往来方：{detail.supplier}</p>}
      {detail.items.map((row) => (
        <p key={row.lineIndex}>{row.item}{row.spec && ` · ${row.spec}`} · {row.quantity}{row.unit}
          {(row.categoryName || row.historySplit) && ` · ${row.categoryName ?? '历史整单分摊'}`}
          {row.workPart && ` · 部位：${row.workPart}`}
          {row.shiftNote && ` · 班次/备注：${row.shiftNote}`}
          {!maskAmounts && row.buyUnitMilli != null && ` · 进货单价 ${money4(row.buyUnitMilli)} 元`}
          {!maskAmounts && row.settleUnitMilli != null && ` · 结算单价 ${money4(row.settleUnitMilli)} 元`}
          {!maskAmounts && row.isZeroMemo && ' · 已确认零成本结算/备忘'}
          {row.recipient && ` · 签收人：${row.recipient}`}
          {!maskAmounts && 'costCent' in row && <> · 行成本 <Amount cents={row.costCent} /></>}
        </p>
      ))}
      {!maskAmounts && 'amountCent' in detail && <p>现金变动 <Amount cents={detail.amountCent} /></p>}
      {!maskAmounts && detail.contractTotalCent != null && <p>本笔预付 {money(-detail.amountCent)} 元 · 参考合同总额 {money(detail.contractTotalCent)} 元 · 本笔静态差额 {money(detail.contractGapCent)} 元。若同合同分多笔付款，请核对同往来方累计预付。</p>}
      {!maskAmounts && detail.itemSummary && <p>品项摘要：{detail.itemSummary}</p>}
      {!maskAmounts && 'paidCent' in detail && <p>本单实付 <Amount cents={detail.paidCent} /></p>}
      {!maskAmounts && detail.note && <p>备注：{detail.note}</p>}
      <p>附件</p>
      {detail.attachments?.length > 0
        ? <ul>{detail.attachments.map((a) => <li key={a.id}><a href={`/api/v2/attachment?id=${a.id}`}>附件 #{a.id} · {a.mediaType}</a></li>)}</ul>
        : <p className="muted">{detail.attachments ? '暂无附件' : '附件暂未载入'}</p>}
      {!maskAmounts && detail.targetEventId && (
        <form noValidate onSubmit={(event) => {
          event.preventDefault();
          const input = event.currentTarget.elements.namedItem('reason');
          const reason = input.value.trim();
          if (reason.length < 2) {
            setReasonError(reason ? '红字冲销原因至少填写两字' : '请填写红字冲销原因');
            input.focus();
          } else {
            setReasonError('');
            onReverse(detail, reason);
          }
        }}>
          <label className="field"><span>冲销原因（至少两字）</span><input name="reason" maxLength={500} aria-required="true" aria-invalid={!!reasonError} aria-describedby={reasonError ? 'reversal-error' : undefined} onInput={() => setReasonError('')} /></label>
          <button className="danger" disabled={busy}>红字冲销作废</button>
          {reasonError && <p id="reversal-error" role="alert">{reasonError}</p>}
        </form>
      )}
    </section>
  );
}
