'use client';

import { useEffect, useState } from 'react';
import { api } from '../../../components/shared';

export default function AuditPanel({ projectId }) {
  const [expanded, setExpanded] = useState(false);
  const [result, setResult] = useState(null);

  useEffect(() => {
    if (!expanded) return;
    let current = true;
    setResult(null);
    api(`/api/v2?resource=audit&projectId=${projectId}`)
      .then(({ logs }) => { if (current) setResult({ logs }); })
      .catch(() => { if (current) setResult({ error: '审计记录加载失败，关闭后可重新打开。' }); });
    return () => { current = false; };
  }, [expanded, projectId]);

  return (
    <details className="shark-card shark-audit" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>操作审计</summary>
      {expanded && !result && <p role="status">正在加载审计记录…</p>}
      {expanded && result?.error && <p role="alert" className="shark-banner-error">{result.error}</p>}
      {expanded && result?.logs?.length === 0 && <p className="shark-empty">暂无审计记录。</p>}
      {expanded && result?.logs?.map((log) => (
        <article className="shark-line-row" key={log.id}>
          <div className="shark-line-body">
            <b>{log.action}</b> · {log.outcome}
            {log.selfApproved && <span className="shark-spec-pill">自批</span>}
            <p className="muted">{log.createdAt} · {log.objectType}{log.objectKey && ` #${log.objectKey}`}</p>
          </div>
        </article>
      ))}
    </details>
  );
}
