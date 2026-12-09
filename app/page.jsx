"use client";
import { useEffect, useState } from "react";
import { useSession, api, TopBar, Err } from "@/components/shared.jsx";

function Gate() {
  const { user, loaded, refresh } = useSession();
  const [status, setStatus] = useState(null);
  const [form, setForm] = useState({ loginSubject: "", password: "", displayName: "" });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (loaded && status === null) {
      api("/api/auth").then(setStatus).catch(setErr);
      setStatus("loading");
    }
  }, [loaded, status]);
  useEffect(() => {
    if (loaded && user) api('/api/auth').then(s=>{window.location.href=s.v2Enabled?'/v2':'/home'}).catch(setErr);
  }, [loaded, user]);
  if (!loaded || status === "loading" || status === null) return <div className="wrap"><p className="muted">加载中…</p></div>;

  if (user) {
    return <div className="wrap"><p className="muted">已登录，跳转中…</p></div>;
  }

  const needBootstrap = status && status.initialized === false;
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  async function submit(e) {
    e.preventDefault();
    setErr(null); setBusy(true);
    try {
      await api("/api/auth", { method: "POST", body: { action: needBootstrap ? "bootstrap" : "login", ...form } });
      await refresh();
      const s = await api('/api/auth');
      window.location.href = s.v2Enabled ? '/v2' : '/home';
    } catch (e2) { setErr(e2); } finally { setBusy(false); }
  }

  return (
    <>
      <TopBar title={needBootstrap ? "初始化主管理" : "登录"} />
      <div className="wrap">
        <div className="panel">
          {needBootstrap ? (
            <>
              <h2>首次启用：配置唯一主管理</h2>
              <p className="muted">全系统恰好一名主管理，启用前必须配置一次。口令至少 8 位。</p>
            </>
          ) : (
            <h2>登录</h2>
          )}
          <form onSubmit={submit}>
            <label className="field"><span>登录账号</span>
              <input data-testid="login-subject" value={form.loginSubject} onChange={set("loginSubject")} autoComplete="username" required />
            </label>
            {needBootstrap && (
              <label className="field"><span>显示名（代号即可）</span>
                <input data-testid="login-display" value={form.displayName} onChange={set("displayName")} required />
              </label>
            )}
            <label className="field"><span>口令</span>
              <input data-testid="login-password" type="password" value={form.password} onChange={set("password")} autoComplete={needBootstrap ? "new-password" : "current-password"} required minLength={needBootstrap ? 8 : undefined} />
            </label>
            <button data-testid="login-submit" disabled={busy}>{needBootstrap ? "启用系统" : "登录"}</button>
            <Err e={err} />
          </form>
        </div>
      </div>
    </>
  );
}

export default function Page() {
  return <Gate />;
}
