'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '../../../components/shared';

const messageFor = {
  BAD_INPUT: '请核对模型名、超时和 API Key 格式。',
  INVALID_ENDPOINT: '请输入可公开访问的 HTTPS Base URL。',
  KEY_REQUIRED_ON_ENDPOINT_CHANGE: '更换 Base URL 时请重新输入该供应商的 API Key。',
  MODEL_KEY_REQUIRED: '请先保存可用的 API Key。',
  MODEL_KEY_READ_ONLY: '密钥目录不可写。使用只读环境变量时，输入的 Key 必须与服务器配置一致。',
  MODEL_SECRET_PATH: '密钥目录或文件权限不符合要求。请由部署工程师核验。',
  MODEL_TEST_FAILED: '连通性测试失败。请核对 Base URL、模型和 API Key。',
  MODEL_TEST_TIMEOUT: '连通性测试超时。',
  VERSION: '配置已被其他会话更新，请重新加载后再保存。',
  DENIED: '仅超级管理员可以操作。',
};
const currentFields = (config) => ({
  providerType: config.providerType,
  endpoint: config.endpoint ?? '',
  model: config.model,
  timeoutMs: String(config.timeoutMs),
  enabled: config.enabled,
});

export default function ModelConfigPanel() {
  const [config, setConfig] = useState(null);
  const [form, setForm] = useState(null);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const requestKey = useRef(null);

  const accept = (value) => {
    setConfig(value);
    setForm(currentFields(value));
    setKey('');
    requestKey.current = null;
  };
  const report = (error) => setNotice(messageFor[error.data?.error || error.code] || '操作未完成，请重试。');
  const load = async () => {
    setBusy(true);
    setNotice('');
    try { accept(await api('/api/v2?resource=modelConfig')); setNotice('已更新 · ' + new Date().toLocaleTimeString('zh-CN')); }
    catch (error) { report(error); }
    finally { setBusy(false); }
  };
  useEffect(() => {
    let active = true;
    api('/api/v2?resource=modelConfig').then((value) => {
      if (active) accept(value);
    }).catch((error) => { if (active) report(error); });
    return () => { active = false; };
  }, []);

  const setField = (field, value) => {
    requestKey.current = null;
    setForm((prior) => ({ ...prior, [field]: value }));
  };
  const save = async (event) => {
    event.preventDefault();
    if (busy || !form) return;
    const invalid = Array.from(event.currentTarget.elements).find(el => el.willValidate &&
      (!el.validity.valid || (el.required && !el.value.trim())));
    if (invalid) {
      setNotice(invalid.type === 'url' ? '请填写有效的模型服务地址' : invalid.type === 'number'
        ? '超时须为 1000 至 5000 毫秒的整数' : '请填写模型名称');
      invalid.focus();
      return;
    }
    setBusy(true);
    setNotice('');
    requestKey.current ??= crypto.randomUUID();
    try {
      const value = await api('/api/v2', { method: 'POST', body: { action: 'saveModelConfig', input: {
        ...form, timeoutMs: Number(form.timeoutMs), requestKey: requestKey.current, ...(key ? { apiKey: key } : {}),
      } } });
      accept(value);
      setNotice(value.keyCleanupPending ? '配置已保存，请部署工程师核验旧密钥文件清理。' : '模型配置已保存。');
    } catch (error) {
      report(error);
    } finally { setBusy(false); }
  };
  const test = async () => {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      const value = await api('/api/v2', { method: 'POST', body: { action: 'testModelConfig' } });
      const status = value.httpStatus ? 'HTTP ' + value.httpStatus : '未收到 HTTP 响应';
      setNotice(`${value.ok ? '连接成功' : '连接失败'} · ${status} · ${value.latencyMs} ms · ${value.ok ? 'OK' : value.reason}`);
    } catch (error) {
      report(error);
    } finally { setBusy(false); }
  };

  const dirty = !!(form && config && (JSON.stringify(form) !== JSON.stringify(currentFields(config)) || key));
  return <details className="shark-card" data-testid="v2-model-config">
    <summary>大模型配置</summary>
    {notice && <p role="status">{notice}</p>}
    <button type="button" disabled={busy} onClick={load}>{busy ? '刷新中…' : '重新加载模型配置'}</button>
    {form && <form noValidate onSubmit={save} autoComplete="off">
      <fieldset disabled={busy}>
        <label className="field">供应商协议
          <select value={form.providerType} onChange={(e) => setField('providerType', e.target.value)}>
            <option value="openai_compatible">OpenAI 兼容</option>
          </select>
        </label>
        <label className="field">Base URL
          <input aria-label="Base URL" type="url" maxLength={2048} required value={form.endpoint}
            onChange={(e) => setField('endpoint', e.target.value)} />
        </label>
        <label className="field">模型名称
          <input aria-label="模型名称" maxLength={200} required value={form.model}
            onChange={(e) => setField('model', e.target.value)} />
        </label>
        <label className="field">API Key
          <input aria-label="API Key" type="password" autoComplete="new-password" maxLength={4096}
            placeholder={config.keyMask || '尚未配置'} value={key}
            onChange={(e) => { setKey(e.target.value); requestKey.current = null; }} />
        </label>
        <p>{config.keySource === 'environment' ? '服务器只读环境变量' : config.keySource === 'file' ? '受限密钥文件' : '尚未配置密钥'}</p>
        <label className="field">超时（毫秒）
          <input aria-label="超时（毫秒）" type="number" min={1000} max={5000} step={1} required
            value={form.timeoutMs} onChange={(e) => setField('timeoutMs', e.target.value)} />
        </label>
        <label><input type="checkbox" checked={form.enabled} onChange={(e) => setField('enabled', e.target.checked)} /> 启用模型配置</label>
        <div className="row">
          <button type="submit">保存模型配置</button>
          <button type="button" data-reason="请先配置密钥并保存修改" disabled={!config.hasKey || dirty} onClick={test}>测试连接</button>
        </div>
      </fieldset>
    </form>}
  </details>;
}
