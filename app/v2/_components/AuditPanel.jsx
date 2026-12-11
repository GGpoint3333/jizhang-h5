'use client';

import { useEffect, useState } from 'react';
import { api } from '../../../components/shared';

const actions = {
  v2_adjustment_decision: '审批调整单', v2_adjustment_request: '发起调整单',
  v2_approve: '审批过账', v2_return: '退回草稿', v2_draft_edit: '修改草稿',
  v2_create_account: '创建资金账户', v2_create_project: '创建项目',
  v2_grant: '授予权限', v2_revoke: '收回权限', v2_link_account: '绑定资金账户',
  v2_reset_password: '重置密码', create_user: '创建用户',
  registerPayment: '登记收付款', requestAndApprove: '发起并审批调整单',
  reverse: '红字冲销', 'v2:query': '查账', 'v2:queryText': '文字查账',
};
const outcomeNames = { ok: '成功', success: '成功', denied: '拒绝', conflict: '冲突', error: '失败' };
const shanghaiTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
});

function displayTime(value) {
  const timestamp = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(' ', 'T') + 'Z' : value);
  return Number.isNaN(timestamp.getTime()) ? '时间未知' : shanghaiTime.format(timestamp);
}

export default function AuditPanel({ projectId }) {
  const [expanded, setExpanded] = useState(false);
  const [result, setResult] = useState(null);
  const [visible, setVisible] = useState(30);

  useEffect(() => {
    if (!expanded) return;
    let current = true;
    setResult(null);
    setVisible(30);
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
      {expanded && result?.logs?.slice(0, visible).map((log) => (
        <article className="shark-line-row" key={log.id}>
          <div className="shark-line-body">
            <b>{log.objectType === 'v2_adjustment' && log.afterJson?.kind === 'reversal'
              ? (log.action === 'v2_adjustment_decision' ? '审批红字冲销' : '申请红字冲销')
              : actions[log.action] || (log.action.includes('cross_project') ? '跨项目访问' : '业务操作')}</b> · {outcomeNames[log.outcome] || '已记录'}
            {log.selfApproved && <span className="shark-spec-pill">自批</span>}
            <p className="muted">{displayTime(log.createdAt)}（北京时间）{log.objectKey && ` · #${log.objectKey}`}</p>
          </div>
        </article>
      ))}
      {expanded && result?.logs?.length > visible && (
        <button type="button" className="ghost" onClick={() => setVisible((n) => n + 30)}>加载更多</button>
      )}
    </details>
  );
}
