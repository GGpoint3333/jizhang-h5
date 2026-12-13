import { useRef, useState } from 'react';

export function Refresh({ children, run, disabled }) {
  const [loading, setLoading] = useState(false);
  const [stamp, setStamp] = useState('');
  return <div className="refresh-control">
    <button type="button" disabled={loading || disabled} onClick={async () => {
      setLoading(true);
      setStamp('');
      try {
        const ok = await run();
        setStamp(ok === false ? '刷新未完成，请重试' : '已更新 · ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }));
      } catch { setStamp('刷新失败，请重试'); }
      finally { setLoading(false); }
    }}>{loading ? '刷新中…' : children}</button>
    <small role="status">{stamp || (disabled ? '请先选择项目或等待操作完成' : '')}</small>
  </div>;
}

export function Paged({ label, rows, children, size = 20, describe, persist, countLabel }) {
  const [local, setLocal] = useState({ term: '', page: 0 });
  const [{ term, page }, update] = persist || [local, setLocal];
  const filtered = term.trim() ? rows.filter(row => describe(row).toLowerCase().includes(term.trim().toLowerCase())) : rows;
  const pages = Math.max(1, Math.ceil(filtered.length / size));
  const current = Math.min(page, pages - 1);
  return <>
    <label className="field">{label}
      <input type="search" placeholder="输入关键词筛选" value={term} onChange={e => update({ term: e.target.value, page: 0 })} />
    </label>
    <p role="status">{countLabel || label} · 共 {filtered.length} 条</p>
    {pages > 1 && <div className="row">
      {current > 0 && <button type="button" onClick={() => update({ term, page: current - 1 })}>上一页</button>}
      <span>{current + 1} / {pages}</span>
      {current + 1 < pages && <button type="button" onClick={() => update({ term, page: current + 1 })}>下一页</button>}
    </div>}
    {children(filtered.slice(current * size, (current + 1) * size))}
  </>;
}

export function AttachmentPicker({ rows, selected, onPick }) {
  const modal = useRef(null);
  return <>
    <button type="button" aria-label="附件关联业务号" onClick={() => modal.current.showModal()}>
      {rows.find(row => row.docId === selected)?.label || '选择关联单据'}
    </button>
    <dialog ref={modal} aria-label="选择关联单据">
      <button type="button" className="ghost" onClick={() => modal.current.close()}>关闭选择</button>
      <Paged label="搜索附件关联单据" rows={rows} describe={row => row.label + row.businessNo}>
        {list => list.map(row => <button type="button" className="picker-row" key={row.docId} onClick={() => {
          modal.current.close();
          onPick(row.docId);
        }}>{row.label}</button>)}
      </Paged>
    </dialog>
  </>;
}
