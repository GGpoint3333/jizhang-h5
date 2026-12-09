"use client";
// 系统管理（仅主管理）：建项目/账户/挂账户、建号、项目成员与账户授权。
import { useEffect, useState } from "react";
import { api, useSession, TopBar, Err, fmtCent } from "../../components/shared";

const ROLES = [["owner", "老板（只读）"], ["material", "材料员"], ["field", "施工员"], ["finance", "财务"]];
const TEST_SOURCE_LABEL = { model: "外部模型应答", mock: "本地规则（未启用外部模型）", fallback: "外部模型失败" };

export default function AdminPage() {
  const { user, loaded } = useSession();
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [projForm, setProjForm] = useState({ code: "", name: "" });
  const [acctForm, setAcctForm] = useState({ code: "", name: "", kind: "personal_managed" });
  const [linkForm, setLinkForm] = useState({ projectId: "", accountId: "" });
  const [userForm, setUserForm] = useState({ loginSubject: "", password: "", displayName: "", role: "material" });
  const [memForm, setMemForm] = useState({ userId: "", projectId: "" });
  const [grantForm, setGrantForm] = useState({ userId: "", projectId: "", accountId: "", canPost: true, canBalance: false });
  const [lotForm, setLotForm] = useState({ projectId: "", kind: "deposit", counterparty: "", lotNo: "" });
  const [modelForm, setModelForm] = useState({ enabled: false, endpoint: "", apiKeyRef: "", modelVersion: "mock-v1", promptVersion: "p1", presetId: "custom", thinkingOff: false });
  const [keySet, setKeySet] = useState(false);
  const [keyClear, setKeyClear] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [aliasForm, setAliasForm] = useState({ name: "", kind: "person" });

  const load = () => api("/api/admin").then((d) => {
    setData(d);
    if (d.modelConfig) {
      setKeySet(!!d.modelConfig.hasKey);
      if (!d.modelConfig.hasKey) setKeyClear(false);
      setModelForm({
        enabled: !!d.modelConfig.enabled,
        endpoint: d.modelConfig.endpoint || "",
        apiKeyRef: "", // 密钥只回掩码，绝不回填；留空＝保持库中原值不变
        modelVersion: d.modelConfig.model_version || "mock-v1",
        promptVersion: d.modelConfig.prompt_version || "p1",
        presetId: d.modelConfig.preset_id || "custom",
        thinkingOff: !!d.modelConfig.thinking_off,
      });
    }
  }).catch(setErr);

  // 选预设即自动填好网关地址/模型 id/密钥环境变量名；自定义则清空让手填。
  // 库里已配置密钥时不覆盖（避免把真实密钥换成尚未注入的环境变量名，导致回退）。
  const choosePreset = (id) => {
    const p = (data?.presets || []).find((x) => x.id === id);
    if (!p) return;
    setModelForm((f) => ({
      ...f,
      presetId: id,
      enabled: id === "custom" ? f.enabled : true,
      endpoint: id === "custom" ? "" : p.endpoint,
      apiKeyRef: keySet ? "" : (id === "custom" ? "" : p.apiKeyRef),
      modelVersion: id === "custom" ? "" : p.model,
      thinkingOff: id === "custom" ? false : !!p.thinkingOff,
    }));
  };
  useEffect(() => { if (loaded && user?.role === "admin") load(); }, [loaded, user]);
  if (!loaded) return <div className="wrap">加载中…</div>;
  if (!user) return <div className="wrap"><TopBar title="系统管理" /><p>请先登录。</p></div>;
  if (user.role !== "admin") return <div className="wrap"><TopBar title="系统管理" /><div className="readonly-note">仅主管理可进入。</div></div>;

  const post = async (path, body, okMsg) => {
    setBusy(true); setErr(null); setMsg(null);
    try { await api(path, { method: "POST", body }); setMsg(okMsg); await load(); }
    catch (e) { setErr(e); }
    setBusy(false);
  };
  // 测试连接：用当前表单值（未保存也可测）试调一次脱敏样例；结果不写配置。
  const testModel = async () => {
    setBusy(true); setErr(null); setTestResult(null);
    try {
      const r = await api("/api/admin", { method: "POST", body: { action: "test_model_config", input: {
        enabled: modelForm.enabled,
        endpoint: modelForm.endpoint.trim() || null,
        apiKeyRef: modelForm.apiKeyRef.trim() || undefined,
        modelVersion: modelForm.modelVersion.trim() || "mock-v1",
        promptVersion: modelForm.promptVersion.trim() || "p1",
        thinkingOff: modelForm.thinkingOff,
      } } });
      setTestResult(r);
    }
    catch (e) { setErr(e); }
    setBusy(false);
  };

  return (
    <div className="wrap">
      <TopBar title="系统管理" />
      <Err e={err} />
      {msg && <div className="panel" data-testid="admin-msg">{msg}</div>}

      <div className="panel">
        <h3>项目（{data?.projects?.length ?? 0}）</h3>
        {(data?.projects || []).map((p) => <p key={p.id} className="hint">#{p.id} {p.name}（{p.code}）</p>)}
        <div className="row">
          <input placeholder="编码 如 WF" value={projForm.code} onChange={(e) => setProjForm((f) => ({ ...f, code: e.target.value }))} />
          <input placeholder="名称 如 示例甲地项目" value={projForm.name} onChange={(e) => setProjForm((f) => ({ ...f, name: e.target.value }))} />
          <button disabled={busy || !projForm.code || !projForm.name} data-testid="admin-create-project" onClick={() => post("/api/admin", { action: "create_project", ...projForm }, "项目已建（含八类费用类别）")}>建项目</button>
        </div>
      </div>

      <div className="panel">
        <h3>账户（{data?.accounts?.length ?? 0}）</h3>
        {(data?.accounts || []).map((a) => <p key={a.id} className="hint">#{a.id} {a.name}（{a.kind === "company" ? "公司" : "个人经管"}）</p>)}
        <div className="row">
          <input placeholder="编码" value={acctForm.code} onChange={(e) => setAcctForm((f) => ({ ...f, code: e.target.value }))} />
          <input placeholder="名称（代号即可）" value={acctForm.name} onChange={(e) => setAcctForm((f) => ({ ...f, name: e.target.value }))} />
          <select value={acctForm.kind} onChange={(e) => setAcctForm((f) => ({ ...f, kind: e.target.value }))}>
            <option value="personal_managed">个人经管</option><option value="company">公司</option>
          </select>
          <button disabled={busy || !acctForm.code || !acctForm.name} onClick={() => post("/api/admin", { action: "create_account", ...acctForm }, "账户已建")}>建账户</button>
        </div>
        <div className="row">
          <select value={linkForm.projectId} onChange={(e) => setLinkForm((f) => ({ ...f, projectId: e.target.value }))}>
            <option value="">选项目</option>{(data?.projects || []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <select value={linkForm.accountId} onChange={(e) => setLinkForm((f) => ({ ...f, accountId: e.target.value }))}>
            <option value="">选账户</option>{(data?.accounts || []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <button disabled={busy || !linkForm.projectId || !linkForm.accountId} onClick={() => post("/api/admin", { action: "link_account", projectId: Number(linkForm.projectId), accountId: Number(linkForm.accountId) }, "账户已挂到项目")}>挂账户</button>
        </div>
      </div>

      <div className="panel">
        <h3>用户（{data?.users?.length ?? 0}）</h3>
        {(data?.users || []).map((u) => <p key={u.id} className="hint">#{u.id} {u.display_name} · {u.global_role} · {u.active ? "启用" : "停用"}</p>)}
        <div className="row">
          <input placeholder="登录账号" value={userForm.loginSubject} onChange={(e) => setUserForm((f) => ({ ...f, loginSubject: e.target.value }))} />
          <input placeholder="显示名（代号）" value={userForm.displayName} onChange={(e) => setUserForm((f) => ({ ...f, displayName: e.target.value }))} />
        </div>
        <div className="row">
          <input type="password" placeholder="口令≥8位" value={userForm.password} onChange={(e) => setUserForm((f) => ({ ...f, password: e.target.value }))} />
          <select value={userForm.role} onChange={(e) => setUserForm((f) => ({ ...f, role: e.target.value }))}>
            {ROLES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <button disabled={busy || !userForm.loginSubject || !userForm.displayName || userForm.password.length < 8} data-testid="admin-create-user" onClick={() => post("/api/users", { action: "create_user", ...userForm }, "用户已建")}>建号</button>
        </div>
      </div>

      <div className="panel">
        <h3>项目成员授权</h3>
        <div className="row">
          <select value={memForm.userId} onChange={(e) => setMemForm((f) => ({ ...f, userId: e.target.value }))}>
            <option value="">选用户</option>{(data?.users || []).filter((u) => u.active && u.global_role !== "admin").map((u) => <option key={u.id} value={u.id}>{u.display_name}（{u.global_role}）</option>)}
          </select>
          <select value={memForm.projectId} onChange={(e) => setMemForm((f) => ({ ...f, projectId: e.target.value }))}>
            <option value="">选项目</option>{(data?.projects || []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <button disabled={busy || !memForm.userId || !memForm.projectId} onClick={() => post("/api/users", { action: "grant_membership", userId: Number(memForm.userId), projectId: Number(memForm.projectId) }, "项目成员已授权")}>授权成员</button>
        </div>
        <h3>账户授权（现场角色）</h3>
        <div className="row">
          <select value={grantForm.userId} onChange={(e) => setGrantForm((f) => ({ ...f, userId: e.target.value }))}>
            <option value="">选用户</option>{(data?.users || []).filter((u) => u.active && (u.global_role === "material" || u.global_role === "field")).map((u) => <option key={u.id} value={u.id}>{u.display_name}</option>)}
          </select>
          <select value={grantForm.projectId} onChange={(e) => setGrantForm((f) => ({ ...f, projectId: e.target.value }))}>
            <option value="">选项目</option>{(data?.projects || []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <select value={grantForm.accountId} onChange={(e) => setGrantForm((f) => ({ ...f, accountId: e.target.value }))}>
            <option value="">选账户</option>{(data?.accounts || []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </div>
        <div className="row">
          <label className="row" style={{ margin: 0 }}><input type="checkbox" style={{ width: "auto" }} checked={grantForm.canPost} onChange={(e) => setGrantForm((f) => ({ ...f, canPost: e.target.checked }))} />可记账</label>
          <label className="row" style={{ margin: 0 }}><input type="checkbox" style={{ width: "auto" }} checked={grantForm.canBalance} onChange={(e) => setGrantForm((f) => ({ ...f, canBalance: e.target.checked }))} />可看余额</label>
          <button disabled={busy || !grantForm.userId || !grantForm.projectId || !grantForm.accountId} onClick={() => post("/api/users", { action: "grant_account", userId: Number(grantForm.userId), projectId: Number(grantForm.projectId), accountId: Number(grantForm.accountId), canPost: grantForm.canPost, canBalance: grantForm.canBalance }, "账户授权已生效")}>授权账户</button>
        </div>
      </div>

      <div className="panel">
        <h3>保证金 / 借款专户（{data?.lots?.length ?? 0}）</h3>
        <p className="hint">专户只跟踪往来不计成本；正数=未回收，超收会被拒。付出/收回在「账户」页对每个专户直接操作，或记账一句话说「交保证金 N 元」再补专户。</p>
        {(data?.lots || []).map((l) => <p key={l.id} className="hint">#{l.id} {l.kind === "deposit" ? "保证金" : "借款"} · {l.counterparty} · {l.lot_no} · 未回收 {fmtCent(l.outstanding_cent)}（项目 #{l.project_id}）</p>)}
        <div className="row">
          <select value={lotForm.projectId} onChange={(e) => setLotForm((f) => ({ ...f, projectId: e.target.value }))}>
            <option value="">选项目</option>{(data?.projects || []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <select value={lotForm.kind} onChange={(e) => setLotForm((f) => ({ ...f, kind: e.target.value }))}>
            <option value="deposit">保证金</option><option value="loan_out">借款</option>
          </select>
        </div>
        <div className="row">
          <input placeholder="对方（如 项目部/经管人A）" value={lotForm.counterparty} onChange={(e) => setLotForm((f) => ({ ...f, counterparty: e.target.value }))} />
          <input placeholder="单号（如 投标保证金）" value={lotForm.lotNo} onChange={(e) => setLotForm((f) => ({ ...f, lotNo: e.target.value }))} />
          <button disabled={busy || !lotForm.projectId || !lotForm.counterparty || !lotForm.lotNo} data-testid="admin-create-lot"
            onClick={() => post("/api/admin", { action: "create_lot", projectId: Number(lotForm.projectId), kind: lotForm.kind, counterparty: lotForm.counterparty, lotNo: lotForm.lotNo }, "专户已建")}>建专户</button>
        </div>
      </div>

      <div className="panel">
        <h3>大模型解析配置</h3>
        <p className="hint">选择常用模型一键配好，或选“自定义”填任意 OpenAI 兼容网关。默认不启用时走本地规则解析（mock）。出站载荷先本地脱敏；密钥只填环境变量名，不存明文，需由运维在服务器环境变量注入。</p>
        <div className="row">
          <select value={modelForm.presetId} onChange={(e) => choosePreset(e.target.value)} data-testid="model-preset">
            {(data?.presets || [{ id: "custom", name: "自定义（自建/兼容网关）" }]).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
        {(data?.presets || []).find((p) => p.id === modelForm.presetId)?.note && <p className="hint">{(data.presets.find((p) => p.id === modelForm.presetId)).note}</p>}
        <div className="row">
          <label className="row" style={{ margin: 0 }}><input type="checkbox" style={{ width: "auto" }} checked={modelForm.enabled} onChange={(e) => setModelForm((f) => ({ ...f, enabled: e.target.checked }))} data-testid="model-enabled" />启用外部网关</label>
          <label className="row" style={{ margin: 0 }}><input type="checkbox" style={{ width: "auto" }} checked={modelForm.thinkingOff} onChange={(e) => setModelForm((f) => ({ ...f, thinkingOff: e.target.checked }))} data-testid="model-thinking-off" />关闭思考（DeepSeek 建议开启）</label>
        </div>
        <div className="row">
          <input placeholder="网关地址 https://…" value={modelForm.endpoint} onChange={(e) => setModelForm((f) => ({ ...f, endpoint: e.target.value }))} data-testid="model-endpoint" />
        </div>
        <div className="row">
          <input placeholder={keySet ? "密钥已配置，留空保持不变" : "密钥：环境变量名 如 DEEPSEEK_API_KEY，或直接粘贴密钥值"} value={modelForm.apiKeyRef} onChange={(e) => setModelForm((f) => ({ ...f, apiKeyRef: e.target.value }))} data-testid="model-key-ref" />
          {keySet && <label className="row" style={{ margin: 0 }}><input type="checkbox" style={{ width: "auto" }} checked={keyClear} onChange={(e) => setKeyClear(e.target.checked)} data-testid="model-key-clear" />清除已存密钥</label>}
        </div>
        {keySet && <p className="hint" data-testid="model-key-status">密钥已配置{data?.modelConfig?.api_key_ref ? `（${data.modelConfig.api_key_ref}）` : ""}；页面只显示掩码，不会回传原文。</p>}
        <div className="row">
          <input placeholder="模型 id" value={modelForm.modelVersion} onChange={(e) => setModelForm((f) => ({ ...f, modelVersion: e.target.value }))} data-testid="model-version" />
          <input placeholder="提示版本" value={modelForm.promptVersion} onChange={(e) => setModelForm((f) => ({ ...f, promptVersion: e.target.value }))} />
        </div>
        <div className="row">
          <button disabled={busy || (modelForm.enabled && !modelForm.endpoint.trim())} data-testid="model-save"
            onClick={() => post("/api/admin", {
              action: "set_model_config",
              input: {
                enabled: modelForm.enabled,
                endpoint: modelForm.endpoint.trim() || null,
                apiKeyRef: modelForm.apiKeyRef.trim() || undefined,
                clearKey: keyClear,
                modelVersion: modelForm.modelVersion.trim() || "mock-v1",
                promptVersion: modelForm.promptVersion.trim() || "p1",
                presetId: modelForm.presetId,
                thinkingOff: modelForm.thinkingOff,
              },
            }, "模型配置已保存")}>保存模型配置</button>
          {/* 测试连接与保存配置分离：只发一次脱敏样例，不写任何库 */}
          <button disabled={busy} data-testid="model-test" onClick={testModel}>测试连接</button>
        </div>
        {testResult && (
          <p className="hint" data-testid="model-test-result">
            {testResult.ok ? "连通正常" : "未能连通"} · 来源 {TEST_SOURCE_LABEL[testResult.source] || testResult.source}
            {testResult.reason && testResult.reason !== "ok" ? ` · 原因 ${testResult.reason}` : ""}
            {testResult.model ? ` · 模型 ${testResult.model}` : ""}
            {testResult.latencyMs != null ? ` · 耗时 ${testResult.latencyMs}ms` : ""}
            （测试不保存配置）
          </p>
        )}
        {data?.modelConfig && <p className="hint">当前：{data.modelConfig.enabled ? "外部网关" : "本地 mock"} · {data.modelConfig.model_version} · 更新于 {data.modelConfig.updated_at}</p>}
      </div>

      <div className="panel">
        <h3>出站脱敏别名（{data?.aliases?.length ?? 0}）</h3>
        <p className="hint">登记真实姓名/称呼/自然人账户名，出站前替换为【人员N】代号；映射只留本地，不随请求外发。</p>
        {(data?.aliases || []).map((a) => <p key={a.id} className="hint">#{a.id} {a.name}（{a.kind === "account" ? "账户" : a.kind === "counterparty" ? "往来单位" : "人员"}）</p>)}
        <div className="row">
          <input placeholder="真实姓名/称呼" value={aliasForm.name} onChange={(e) => setAliasForm((f) => ({ ...f, name: e.target.value }))} data-testid="alias-name" />
          <select value={aliasForm.kind} onChange={(e) => setAliasForm((f) => ({ ...f, kind: e.target.value }))}>
            <option value="person">人员</option><option value="account">自然人账户</option><option value="counterparty">往来单位</option>
          </select>
          <button disabled={busy || aliasForm.name.trim().length < 2} data-testid="alias-add"
            onClick={() => post("/api/admin", { action: "add_person_alias", input: { name: aliasForm.name.trim(), kind: aliasForm.kind } }, "脱敏别名已登记")}>登记别名</button>
        </div>
      </div>
    </div>
  );
}
