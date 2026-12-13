'use client';

import { useRef, useState } from 'react';
import { api } from '../../../components/shared';
import { units, units4 } from '../../../lib/money.mjs';

const labels = {
  businessDate: '日期', categoryName: '记账大类', item: '品名', spec: '规格', unit: '单位', quantity: '数量',
  buyUnit: '进货单价', cost: '成本', settlementReference: '结算参考总额', supplier: '供应商',
  recipient: '签收人', workPart: '作业部位', shiftNote: '班次/备注',
};
const messages = {
  IMPORT_FILE_LIMIT: '文件或数据超限。请将工作簿拆分至每批不超过 10 MB、5,000 行。',
  IMPORT_INVALID_FILE: '无法读取该 .xlsx 文件。',
  IMPORT_LAYOUT: '请使用一张有数据的工作表，并检查首行表头。',
  IMPORT_VALIDATION_FAILED: '请修正错误并逐条确认警告后再入账。',
  IMPORT_BATCH_LOCKED: '该批次已结束。',
  IMPORT_BATCH_EXPIRED: '批次已过期，请重新上传。',
  DUPLICATE_IMPORT_FILE: '本项目已将此文件入账。',
};
const stateLabels = { ok: '可入账', warning: '待核对', error: '有错误', preview: '预览', committed: '已入账', expired: '已过期', rolled_back: '已作废' };

function editedPatch(form) {
  const fields = new FormData(form);
  const data = {};
  for (const [key, raw] of fields) {
    const text = String(raw).trim();
    if (key === 'isZeroCostMemo') data[key] = true;
    else if (key === 'buyUnit') data.buyUnitMilli = text ? units4(text) : null;
    else if (key === 'cost') data.costCent = text ? units(text) : null;
    else if (key === 'settlementReference') data.settlementReferenceCent = text ? units(text) : null;
    else if (key !== 'confirmed') data[key] = text || null;
  }
  return { patch: { isZeroCostMemo: false, ...data }, userConfirmed: fields.has('confirmed') };
}

export default function ExcelImportPanel({ projectId, categories, onCommitted }) {
  const [batch, setBatch] = useState(null);
  const [row, setRow] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [visible, setVisible] = useState(40);
  const pendingAction = useRef(null);

  const report = (error) => {
    const code = error.data?.error || error.code;
    setMessage(messages[code] || (['PRECISION', 'OVERFLOW'].includes(code) ? '金额格式或小数位数有误。' : '操作未完成，请核对输入或重试。'));
  };
  const load = async (batchId) => {
    const next = await api(`/api/v2?resource=importBatch&projectId=${projectId}&batchId=${batchId}`);
    setBatch(next);
  };
  const upload = async (event) => {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    data.set('projectId', String(projectId));
    setBusy(true);
    setMessage('');
    try {
      const resp = await fetch('/api/v2/import', { method: 'POST', body: data });
      const json = await resp.json();
      if (!resp.ok) throw Object.assign(new Error(json.error), { code: json.error });
      setBatch(json);
      setRow(null);
      setVisible(40);
      pendingAction.current = null;
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  };
  const edit = async (event) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      await api('/api/v2', { method: 'POST', body: { action: 'editImportRow',
        input: { projectId, batchId: batch.batchId, rowNo: row.rowNo, ...editedPatch(event.currentTarget) } } });
      await load(batch.batchId);
      setRow(null);
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  };
  const finish = async (action) => {
    if (busy) return;
    if (action === 'commitImport' && !window.confirm('确认把该批次全部记入项目成本？')) return;
    const previous = pendingAction.current;
    const requestKey = previous?.action === action && previous.batchId === batch.batchId ? previous.requestKey : crypto.randomUUID();
    pendingAction.current = { action, batchId: batch.batchId, requestKey };
    setBusy(true);
    setMessage('');
    try {
      const result = await api('/api/v2', { method: 'POST', body: { action,
        input: { projectId, batchId: batch.batchId, requestKey } } });
      setBatch((before) => ({ ...before, ...result }));
      setRow(null);
      pendingAction.current = null;
      if (action === 'commitImport') {
        setMessage(`已入账 ${result.receipts.length} 行。`);
        onCommitted?.();
      }
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  };
  const blocked = !batch?.rows || batch.rows.some((r) => r.checkStatus === 'error' ||
    r.issues.some((i) => ['IMP-05', 'IMP-07'].includes(i.code)) || (r.checkStatus === 'warning' && !r.userConfirmed));

  return <details className="shark-card" data-testid="v2-excel-import">
    <summary>Excel 历史成本导入</summary>
    <p>上传 .xlsx。第一行至少含日期、记账大类、品名、单位、数量、成本。单表上限 10 MB、5,000 行。</p>
    <form onSubmit={upload} className="row">
      <input aria-label="历史成本工作簿" name="file" type="file" accept=".xlsx" required disabled={busy} />
      <button type="submit" disabled={busy}>预检文件</button>
    </form>
    {message && <p role="status">{message}</p>}
    {batch && <>
      <p>{batch.fileName} · {stateLabels[batch.status]} · {batch.totalRows} 行 · {batch.errorCount} 错误 · {batch.warningCount} 警告</p>
      {batch.rows?.slice(0, visible).map((r) => <article key={r.rowNo}>
        <p>第 {r.rowNo} 行 · {r.normalized.item ?? '品名待填'} · {stateLabels[r.checkStatus]}{r.userConfirmed && ' · 已确认'}</p>
        {r.issues.length > 0 && <ul>{r.issues.map((issue, i) => <li key={i}>{issue.code} {labels[issue.field] || ''} {issue.message}</li>)}</ul>}
        {batch.status === 'preview' && <button type="button" disabled={busy} onClick={() => setRow(r)}>修正第 {r.rowNo} 行</button>}
      </article>)}
      {batch.rows?.length > visible && <button type="button" onClick={() => setVisible((n) => n + 40)}>显示后续行</button>}
      {row && batch.status === 'preview' && <form key={row.rowNo} onSubmit={edit}>
        <h3>修正第 {row.rowNo} 行</h3>
        {Object.entries(labels).map(([key, label]) => <label key={key} className="field"><span>{label}</span>
          {key === 'categoryName'
            ? <select name={key} defaultValue={row.normalized.categoryName ?? ''}><option value="">请选择</option>
              {categories.map((name) => <option key={name}>{name}</option>)}</select>
            : <input name={key} inputMode={['quantity', 'cost', 'buyUnit', 'settlementReference'].includes(key) ? 'decimal' : undefined}
              defaultValue={typeof row.input[key] === 'object' ? '' : row.input[key] ?? ''} />}
        </label>)}
        <label><input type="checkbox" name="isZeroCostMemo" defaultChecked={row.normalized.isZeroCostMemo} /> 确认零成本结算或备忘行</label>
        <label><input type="checkbox" name="confirmed" defaultChecked={row.userConfirmed} /> 已核对本行警告</label>
        <button type="submit" disabled={busy}>保存本行</button>
        <button type="button" disabled={busy} onClick={() => setRow(null)}>取消编辑</button>
      </form>}
      {batch.status === 'preview' && <div className="row">
        <button type="button" data-reason="请先修正错误并确认警告" disabled={busy || blocked || !!row} onClick={() => finish('commitImport')}>整批入账</button>
        <button type="button" disabled={busy} onClick={() => finish('rollbackImport')}>作废预览</button>
      </div>}
    </>}
  </details>;
}
