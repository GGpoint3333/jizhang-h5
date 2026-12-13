'use client';

import { useEffect, useRef, useState } from 'react';
import { errorMessage } from './errorMessages';
import { api } from '../../../components/shared';

const url = '/api/v2';
const projectRoles = { owner: '老板', finance: '财务', manager: '管理', site: '现场', employee: '员工' };
const accountKinds = { company: '公司账户', personal_managed: '个人代管' };
const globalRoles = { owner: '老板', finance: '财务', material: '管理', field: '现场/员工' };
const empty = { users: [], accounts: [], grants: [] };

function Field({ label, children }) {
  return <label className="field"><span>{label}</span>{children}</label>;
}

function Options({ entries }) {
  return Object.entries(entries).map(([id, name]) => <option key={id} value={id}>{name}</option>);
}

const messages = {
  createProject: '项目已创建', createAccount: '资金账户已创建', linkAccount: '资金账户已绑定',
  createUser: '用户已创建', resetPassword: '密码已重置', grant: '项目授权已保存', revoke: '项目授权已收回',
};

import ModelConfigPanel from './ModelConfigPanel';

export default function AdminPanel({ userId, projects, projectId, refreshProjects }) {
  const [data, setData] = useState(empty);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [invalidForm, setInvalidForm] = useState(null);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const revokeDialog = useRef(null);
  const [revokeTarget, setRevokeTarget] = useState(null);

  useEffect(() => {
    if (revokeTarget && !revokeDialog.current.open) revokeDialog.current.showModal();
  }, [revokeTarget]);

  useEffect(() => {
    let active = true;
    api(url + '?resource=users')
      .then((result) => { if (active) { setData(result); setReady(true); } })
      .catch((err) => { if (active) setError(errorMessage(err)); });
    return () => { active = false; };
  }, []);

  async function submit(event, action, readInput) {
    event.preventDefault();
    if (lock.current) return;
    const form = event.currentTarget;
    setInvalidForm(null);
    const invalid = Array.from(form.elements).find(el => el.willValidate &&
      (!el.validity.valid || (el.required && !el.value.trim())));
    if (invalid) {
      setInvalidForm(form.dataset.action);
      const label = invalid.labels?.[0]?.innerText.split('\n')[0] || '必填项';
      setNotice('');
      setError('请填写或选择有效的' + label + (invalid.validity.tooShort ? '，至少 ' + invalid.minLength + ' 个字符' : ''));
      invalid.focus();
      return;
    }
    const input = readInput(new FormData(form));
    const password = form.elements.namedItem('password');
    if (password) password.value = '';

    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await api(url, { method: 'POST', body: { action, input } });
      if (action === 'resetPassword' && input.userId === userId) {
        window.location.assign('/');
        return;
      }
      setNotice(messages[action]);
      form.reset();
      const reload = ['createProject', 'linkAccount', 'grant', 'revoke'].includes(action)
        ? refreshProjects(result.projectId)
        : Promise.resolve();
      const sync = await Promise.allSettled([
        reload,
        api(url + '?resource=users').then((fresh) => { setData(fresh); setReady(true); }),
      ]);
      if (sync.some((entry) => entry.status === 'rejected')) {
        setError('操作已成功，列表刷新失败，请重新打开管理页查看。');
      }
    } catch (err) {
      setError(err.code === 'KEY_CONFLICT' ? '该编码或登录名已占用，或操作与先前请求冲突。' : errorMessage(err));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const text = (fields, name) => fields.get(name).trim();
  const id = (fields, name) => Number(fields.get(name));
  const projectOptions = projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>);
  const userOptions = data.users.filter((user) => user.active).map((user) => (
    <option key={user.id} value={user.id}>{user.displayName}（{user.loginSubject}）</option>
  ));

  return (
    <section data-testid="screen-admin" aria-label="基础管理">
      <ModelConfigPanel />
      <h2>基础管理</h2>
      {notice && <p role="status" className="shark-notice">{notice}</p>}
      {error && !invalidForm && <p className="error" role="alert">{error}</p>}
      <section className="panel">
        <h3>项目管理</h3>
        <form noValidate data-action="createProject" onSubmit={(e) => submit(e, 'createProject', (f) => ({ code: text(f, 'code'), name: text(f, 'name') }))}>
          <Field label="项目编码"><input name="code" required maxLength={32} /></Field>
          <Field label="项目名称"><input name="name" required maxLength={100} /></Field>
          <button disabled={busy}>创建项目</button>
        {error && invalidForm === 'createProject' && <p role="alert" className="error">{error}</p>}
        </form>
      </section>
      <section className="panel">
        <h3>资金账户与绑定</h3>
        <form noValidate data-action="createAccount" onSubmit={(e) => submit(e, 'createAccount', (f) => ({
          code: text(f, 'code'), name: text(f, 'name'), kind: f.get('kind'),
        }))}>
          <Field label="资金账户编码"><input name="code" required maxLength={32} /></Field>
          <Field label="资金账户名称"><input name="name" required maxLength={100} /></Field>
          <Field label="资金账户类型"><select name="kind"><Options entries={accountKinds} /></select></Field>
          <button disabled={busy}>创建资金账户</button>
        {error && invalidForm === 'createAccount' && <p role="alert" className="error">{error}</p>}
        </form>
        <form noValidate data-action="linkAccount" onSubmit={(e) => submit(e, 'linkAccount', (f) => ({ projectId: id(f, 'projectId'), accountId: id(f, 'accountId') }))}>
          <Field label="绑定项目"><select key={projectId} name="projectId" required defaultValue={projectId || ''}>
            <option value="">请选择项目</option>{projectOptions}
          </select></Field>
          <Field label="绑定账户"><select name="accountId" required defaultValue="">
            <option value="">请选择账户</option>
            {data.accounts.map((account) => <option key={account.id} value={account.id}>{account.name}（{account.code}）</option>)}
          </select></Field>
          <button data-reason="请先创建项目和资金账户" disabled={busy || !projects.length || !data.accounts.length}>绑定资金账户</button>
        {error && invalidForm === 'linkAccount' && <p role="alert" className="error">{error}</p>}
        </form>
      </section>
      <section className="panel">
        <h3>用户管理</h3>
        {!ready && !error && <p role="status">正在加载用户…</p>}
        <ul>{data.users.map((user) => (
          <li key={user.id}>{user.displayName}（{user.loginSubject}） · {globalRoles[user.globalRole] || '超管'}{user.active ? '' : ' · 已停用'}</li>
        ))}</ul>
        <form noValidate data-action="createUser" onSubmit={(e) => submit(e, 'createUser', (f) => ({
          loginSubject: text(f, 'loginSubject'), displayName: text(f, 'displayName'),
          role: f.get('role'), password: f.get('password'),
        }))}>
          <Field label="用户登录名"><input name="loginSubject" autoComplete="off" required minLength={2} maxLength={64} /></Field>
          <Field label="用户显示名"><input name="displayName" required maxLength={64} /></Field>
          <Field label="用户基础角色"><select name="role" defaultValue="field"><Options entries={globalRoles} /></select></Field>
          <Field label="初始密码"><input name="password" type="password" autoComplete="new-password" required minLength={8} maxLength={128} /></Field>
          <button disabled={busy}>创建用户</button>
        {error && invalidForm === 'createUser' && <p role="alert" className="error">{error}</p>}
        </form>
        <form noValidate data-action="resetPassword" onSubmit={(e) => submit(e, 'resetPassword', (f) => ({ userId: id(f, 'userId'), password: f.get('password') }))}>
          <Field label="重置密码用户"><select name="userId" defaultValue="" required>
            <option value="">请选择用户</option>{userOptions}
          </select></Field>
          <Field label="新密码"><input name="password" type="password" autoComplete="new-password" required minLength={8} maxLength={128} /></Field>
          <button data-reason="请确认已创建用户及所需项目" disabled={busy || !userOptions.length}>重置密码</button>
        {error && invalidForm === 'resetPassword' && <p role="alert" className="error">{error}</p>}
        </form>
      </section>
      <section className="panel">
        <h3>项目角色授权</h3>
        <form noValidate data-action="grant" onSubmit={(e) => submit(e, 'grant', (f) => ({ userId: id(f, 'userId'), projectId: id(f, 'projectId'), role: f.get('role') }))}>
          <Field label="授权用户"><select name="userId" defaultValue="" required>
            <option value="">请选择用户</option>{userOptions}
          </select></Field>
          <Field label="授权项目"><select key={projectId} name="projectId" defaultValue={projectId || ''} required>
            <option value="">请选择项目</option>{projectOptions}
          </select></Field>
          <Field label="项目角色"><select name="role" defaultValue="site"><Options entries={projectRoles} /></select></Field>
          <button data-reason="请确认已创建用户及所需项目" disabled={busy || !userOptions.length || !projects.length}>保存项目授权</button>
        {error && invalidForm === 'grant' && <p role="alert" className="error">{error}</p>}
        </form>
        {data.grants.map((grant) => {
          const projectName = projects.find((project) => project.id === grant.projectId)?.name || `项目 #${grant.projectId}`;
          const userName = data.users.find((user) => user.id === grant.userId)?.displayName || `用户 #${grant.userId}`;
          const roleName = projectRoles[grant.role];
          return (
            <div className="row" data-testid="v2-grant" key={grant.projectId + '/' + grant.userId}>
              <span>{projectName} · {userName} · {roleName}</span>
              <button type="button" disabled={busy} onClick={() => setRevokeTarget({ ...grant, projectName, userName, roleName })}>
                收回授权
              </button>
            </div>
          );
        })}
        <dialog ref={revokeDialog} aria-labelledby="revoke-title" onClose={() => setRevokeTarget(null)}>
          <h4 id="revoke-title">收回项目授权</h4>
          {revokeTarget && <form noValidate onSubmit={(event) => {
            const target = revokeTarget;
            revokeDialog.current.close();
            submit(event, 'revoke', () => ({ userId: target.userId, projectId: target.projectId }));
          }}>
            <p>确认收回 {revokeTarget.userName} 在 {revokeTarget.projectName} 的 {revokeTarget.roleName} 权限？</p>
            <div className="row">
              <button type="button" autoFocus onClick={() => revokeDialog.current.close()}>取消</button>
              <button type="submit" className="danger" disabled={busy}>确认收回授权</button>
            </div>
          </form>}
        </dialog>
      </section>
    </section>
  );
}
