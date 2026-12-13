import { money, money4 } from '../../../lib/money.mjs';
import QueryConfirmBar from './QueryConfirmBar';

const amount = value => value == null ? '未知' : money(value) + ' 元';
function Totals({ data }) {
  return <>成本 {amount(data.costCent)} · 结算 {amount(data.settlementCent)} · 差额 {amount(data.diffCent)}
    {data.quantityHundredth != null && <> · 数量 {data.quantityHundredth / 100}{data.unit}</>}</>;
}

function Cash({ result }) {
  const { periodFlow: f, closingBalances: b } = result;
  return <>
    <p>期间收入 {amount(f.cashInflowCent)} · 支出 {amount(f.cashOutflowCent)} · 净额 {amount(f.periodNetCashCent)}</p>
    <p>截至 {result.asOfDate} 现金余额 {amount(b.totalCashBalanceCent)}{!b.accountNames && <> · 未核销预付 {amount(b.prepayUnappliedCent)}
      · 应收往来 {amount(b.receivableTotalCent)}（押金、保证金、借款，不含预付） · 代付应付 {amount(b.agentPayableOutstandingCent)}</>}</p>
    {b.accounts.map(a => <p key={a.accountId}>{a.accountName} 收入 {a.inflowCount} 笔 {amount(a.cashInflowCent)} · 支出 {amount(a.cashOutflowCent)} · 余额 {amount(a.balanceCent)}</p>)}
    {b.lots?.map((l,i) => <p key={i}>{l.counterparty} {l.direction === 'payable' ? '应付' : '应收'} {amount(l.outstandingCent)}
      {l.dueDate && ' · 到期 ' + l.dueDate}{l.repayTo && ' · 归还给 ' + l.repayTo}</p>)}
  </>;
}

export default function QueryTemplateCard(props) {
  const { text, result: r, role } = props;
  const financial = role !== 'manager';
  const editable = r.intent && ['ok','empty'].includes(r.status);
  return <article data-testid="v2-query-answer" style={{ minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere',
    whiteSpace: 'normal', borderTop: '1px solid #e2e8f0', paddingTop: 6, marginTop: 6 }}>
    <p>问：{text} {r.periodLabel && '（统计期间：' + r.periodLabel + '）'}</p>
    {r.parseSource && <small>{r.parseSource === 'l1_llm' ? 'AI 解析' : '基础规则'}{r.fallbackReason && ' · ' + r.fallbackReason}</small>}
    {editable && <details>
      <summary>修改条件 · {Object.entries(r.intent.filters).filter(([,v]) => v).map(([k,v]) => k === 'qtyHundredth' ? '数量 ' + v / 100 : k === 'zeroSettlement' ? '零结算' : Array.isArray(v) ? v.join('、') : v).join(' · ') || '全项目'}</summary>
      <QueryConfirmBar key={r.queryId} {...props} />
    </details>}
    {r.status === 'confirmRequired' ? <QueryConfirmBar {...props} /> : r.status !== 'ok' ?
      <p>{r.question || r.message || '当前条件下未查到相关记录'}</p> : <>
        {r.sizeCoverage && <p role="status">仅查到 {r.sizeCoverage.found.join('、')} 型记录，{r.sizeCoverage.missing.join('、')} 型无记录</p>}
        {financial && r.itemTotals && <p>所列 {r.rows.length} 条 · <Totals data={r.itemTotals} /></p>}
        {financial && r.cashChangeCent != null && <p>所列 {r.rows.length} 条 · 现金净变动 {amount(r.cashChangeCent)}</p>}
        {financial && r.matchedLots && <>
          <p>截至 {r.asOfDate} · 应收 {amount(r.receivableTotalCent)}（不含预付） · 代付应付 {amount(r.agentPayableOutstandingCent)}</p>
          {r.matchedLots.map((l,i) => <p key={i}>{l.counterparty} · {amount(l.outstandingCent)} {l.dueDate} {l.repayTo}</p>)}
        </>}
        {financial && r.prepayUnappliedCent != null && <p>截至 {r.asOfDate} · 未核销预付 {amount(r.prepayUnappliedCent)}</p>}
        {financial && r.periodFlow && <Cash result={r} />}
        {financial && r.summary && <p>共 {r.recordCount} 条 · <Totals data={r.summary} />
          {r.summary.cashOutCent != null && <> · 现金流入 {amount(r.summary.cashInCent)} · 现金流出 {amount(r.summary.cashOutCent)}</>}</p>}
        {financial && r.groups?.map(g => <p key={g.key}>{g.label} · {g.count} 条 · <Totals data={g} /></p>)}
        {financial && r.issues && <p>已核对 {r.checkedCount} 条 · 差异 {r.issueCount} 条</p>}
        {financial && r.issues?.map((x,i) => <p key={i}>{x.businessNo} {x.item} {x.detail} · 记录 {amount(x.statedCent)} · 复算 {amount(x.computedCent)}</p>)}
        {r.rows?.map((x,i) => x.rank ? <p key={i}>{x.rank}. {x.label} · {x.count} 条 · <Totals data={x} /></p> :
          <p key={i}>{x.businessDate} {x.businessNo} · {x.item} {x.spec} {x.quantity ?? (x.qtyHundredth != null ? x.qtyHundredth / 100 : '')}{x.unit}
            {' '}{x.recipient} {x.supplier} {x.workPart} {x.shiftNote}
            {financial && <>
              {'costCent' in x && <> · 行成本 {amount(x.costCent)}</>}
              {'settlementReferenceCent' in x && <> · 参考额 {amount(x.settlementReferenceCent)}</>}
              {(r.metric === 'buyUnit' || x.buyUnitMilli != null) && 'buyUnitCent' in x && <> · 进货单价 {x.buyUnitMilli == null ? amount(x.buyUnitCent) : money4(x.buyUnitMilli) + ' 元'}</>}
              {r.metric === 'settleUnit' && x.settleUnitMilli != null && <> · 结算单价 {money4(x.settleUnitMilli)} 元</>}
              {x.paymentAllocation === 'unallocated' && ' · 行实付未分摊'}
              {x.principalCent != null && <> · 往来本金 {amount(x.principalCent)}</>}
              {x.outstandingCent != null && <> · 未核销 {amount(x.outstandingCent)}</>}
              {x.kind === 'prepay' ? <> · 合同参考 {amount(x.contractTotalCent)} · 本笔预付 {amount(-x.amountCent)} · 本笔静态参考差额 {amount(x.contractGapCent)}</>
                : x.amountCent != null && <> · 现金变动 {amount(x.amountCent)}</>}
            </>}
          </p>)}
        {financial && r.documents?.filter(d => 'paidCent' in d || d.settlementReferenceCent != null).map(d =>
          <p key={d.businessNo}>整单 {d.businessNo} 本单实付 {amount(d.paidCent)}
            {d.settlementReferenceCent != null && <> · 整单结算参考 {amount(d.settlementReferenceCent)}</>}</p>)}
      </>}
  </article>;
}
