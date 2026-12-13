import { useState } from 'react';

const fields = { itemKeyword: '品名', businessNo: '业务号', category: '大类', spec: '规格', supplier: '供应商', recipient: '签收人' };
const metrics = { totalCost: '成本', totalSettlement: '结算', costVsSettlement: '成本与结算', costAndCash: '成本和现金流出',
  buyUnit: '进货单价', settleUnit: '结算参考', ownPaid: '本单实付', lineList: '明细', quantity: '数量',
  cashIn: '收入', cashOut: '支出', netCash: '现金净额', prepayBalance: '预付余额', receivableBalance: '应收余额',
  agentPayableBalance: '代付应付余额', reconcileDiff: '对账差异' };
const kinds = { purchase: '采购', reimbursement: '报销', income: '收入', prepay: '预付款', refund: '退款',
  counterparty_out: '往来支出', counterparty_return: '往来退回', agent_repay: '偿还代付款', standalone_payment: '独立付款' };

export default function QueryConfirmBar({ result, busy, onConfirm, role }) {
  const [intent, setIntent] = useState(result.intent);
  const { period, filters } = intent;
  const update = patch => setIntent({ ...intent, filters: { ...filters, ...patch } });
  const emptyFilter = intent.requiresFilter && !period.dateFrom && !Object.entries(filters)
    .some(([key, value]) => String(value || '').trim() && !(key === 'docKind' && value === 'all'));
  const invalid = Boolean(period.dateFrom) !== Boolean(period.dateTo) || period.dateFrom > period.dateTo;
  const style = { minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', display: 'block', width: '100%' };
  const option = (key, label, choices, value, change) => <label key={key}>{label}
    <select style={style} value={value || ''} onChange={e => change(e.target.value)}>
      {Object.entries(choices).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
    </select></label>;
  const labels = { ...fields, itemNames: '品名', categories: '大类', accountNames: '账户', qtyHundredth: '数量' };
  const chips = Object.entries(filters).filter(([key, value]) => value && key !== 'docKind').map(([key, value]) =>
    key === 'zeroSettlement' ? '仅零结算' : (labels[key] || key) + '：' +
      (Array.isArray(value) ? value.join('、') : key === 'qtyHundredth' ? value / 100 : value));
  if (period.dateFrom || period.dateTo) chips.push('期间：' + (period.dateFrom || '待填') + ' 至 ' + (period.dateTo || '待填'));
  if (intent.limit) chips.push('最多 ' + intent.limit + ' 条');
  if (intent.sort.by) chips.push(({ date: '日期', quantity: '数量', amount: '金额' })[intent.sort.by] + (intent.sort.order === 'asc' ? '升序' : '降序'));
  if (intent.groupBy && intent.groupBy !== 'none') chips.push('分组：' + ({ category: '大类', date: '日期', month: '月份', recipient: '签收人', supplier: '供应商', spec: '规格', kind: '单据类型' })[intent.groupBy]);
  return <div>
    <p>{result.question} · {metrics[intent.metric]} · {filters.docKind && kinds[filters.docKind]}</p>
    {(!result.needsInput || intent.requiresFilter) && <>
      <div className="query-chips">{chips.map(chip => <span key={chip}>{chip}</span>)}</div>
      <details open={result.requiresFilter || result.intent.requiresFilter || undefined}>
        <summary>修改更多条件</summary>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2,minmax(0,1fr))', gap: 6 }}>
        {result.intent.filters.qtyHundredth != null && <label>数量<input style={style} type="number" step="0.01"
          defaultValue={result.intent.filters.qtyHundredth / 100} onChange={e => update({ qtyHundredth: e.target.value ? Math.round(e.target.valueAsNumber * 100) : undefined })} /></label>}
        {['itemNames','categories'].map(key => result.intent.filters[key] && <label key={key}>
          {key === 'itemNames' ? '精确品名' : '指定大类'}（顿号分隔）
          <input style={style} defaultValue={result.intent.filters[key].join('、')} onChange={e => {
            const values = e.target.value.split('、').map(v => v.trim()).filter(Boolean);
            update({ [key]: values.length ? values : undefined });
          }} /></label>)}
        {intent.intentType !== 'cashSummary' && Object.entries(fields).map(([key, label]) =>
          <label key={key}>{label}<input style={style} value={filters[key] || ''} maxLength={key === 'businessNo' ? 64 : 100}
            onChange={e => update({ [key]: e.target.value || null })} /></label>)}
        {intent.intentType !== 'cashSummary' && option('kind', '单据类型', { '': '全部', ...(['finance','owner'].includes(role) ? kinds : { purchase: '采购', reimbursement: '报销' }) },
          filters.docKind, value => update({ docKind: value || null }))}
        {['aggregate','rank'].includes(intent.intentType) && option('group', '分组',
          { none: '不分组', category: '大类', date: '日期', month: '月份', recipient: '签收人', supplier: '供应商', spec: '规格', kind: '单据类型' },
          intent.groupBy, groupBy => setIntent({ ...intent, groupBy }))}
        {['items','rank'].includes(intent.intentType) && <>
          {option('sort', '排序', { '': '默认', date: '日期', quantity: '数量', ...(role !== 'manager' && { amount: '金额' }) },
            intent.sort.by, by => setIntent({ ...intent, sort: { by: by || null, order: by ? intent.sort.order || 'desc' : null } }))}
          {intent.sort.by && option('direction', '顺序', { desc: '降序', asc: '升序' }, intent.sort.order,
            order => setIntent({ ...intent, sort: { ...intent.sort, order } }))}
          <label>最多条数<input type="number" min="1" max="100" style={style} value={intent.limit ?? ''}
            onChange={e => setIntent({ ...intent, limit: e.target.value ? Number(e.target.value) : null })} /></label>
        </>}
        {['dateFrom', 'dateTo'].map(key => <label key={key}>{key === 'dateFrom' ? '开始日期' : '结束日期'}
          <input type="date" style={style} value={period[key] || ''} onChange={e => {
            const dates = { ...period, [key]: e.target.value || null };
            setIntent({ ...intent, period: { ...dates, relativePreset: 'none', kind: dates.dateFrom || dates.dateTo ? 'range' : 'all' } });
          }} /></label>)}
      </div>
      {intent.intentType !== 'cashSummary' && ['finance','owner'].includes(role) && <label>
        <input type="checkbox" checked={!!filters.zeroSettlement} onChange={e => update({ zeroSettlement: e.target.checked })} />仅结算金额为零
      </label>}
      </details>
      {invalid && <p>请补齐起止日期，结束日期不能早于开始日期。</p>}
      <button type="button" className="query-confirm" data-reason={busy ? "查询中…" : "请先补齐查询条件"} disabled={busy || invalid || emptyFilter} onClick={() => onConfirm(intent)}>{busy ? '查询中…' : '确认查询'}</button>
    </>}
  </div>;
}
