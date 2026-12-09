// 一句话查账页：问句→只读预定义指标→金额/口径/期间/来源；任何输入不写流水。
"use client";
import { useState, useEffect, useRef, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useSession, api, fmtCent, TopBar, Err, useProjectSync } from "@/components/shared.jsx";

function QueryInner() {
  const { user } = useSession();
  const syncProject = useProjectSync();
  const sp = useSearchParams();
  const [projectId, setProjectId] = useState(null);
  const [projects, setProjects] = useState([]);
  const [text, setText] = useState("");
  const [answer, setAnswer] = useState(null);
  const [prevIntent, setPrevIntent] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  // m17015：口径澄清的待定范围。用户点选项时把 pending 一起回传，服务端按上一轮
  // 项目/期间/类别继续算，避免「成本/实付」这种短回复丢掉上下文。
  const [pending, setPending] = useState(null);
  // 当前答案属于哪个项目：澄清按钮只在同一项目内有效（m19642 §2D）。
  const [answerProject, setAnswerProject] = useState(null);
  // m19642 §2D：切项目必须立刻清掉旧结果/按钮/pending，并让在途慢响应作废。
  // seq 每次发问/切项目自增；响应回来时序号不符即丢弃（旧响应不得覆盖新项目）。
  const seq = useRef(0);
  const liveProject = useRef(null);

  useEffect(() => {
    api("/api/projects").then((d) => {
      setProjects(d.projects || []);
      const q = Number(sp.get("project")) || Number(localStorage.getItem("jz-project")) || null;
      setProjectId(q);
      liveProject.current = q;
    }).catch(setErr);
  }, [sp]);

  // 项目切换：作废在途请求 + 清空上一项目的答案/追问上下文/澄清待定。
  function switchProject(v) {
    if (v === projectId) return;
    seq.current += 1;
    liveProject.current = v;
    setProjectId(v);
    setAnswer(null);
    setAnswerProject(null);
    setPrevIntent(null);
    setPending(null);
    setErr(null);
    setBusy(false);
    // m21307 §8：三件事一次做完（localStorage + 广播 + URL），底栏与刷新后都跟到新项目。
    syncProject(v);
  }

  async function ask(override) {
    const q = override?.text ?? text;
    const pend = override ? override.pending : pending;
    if (!q.trim()) return;
    // 澄清按钮绑定产生它的项目：项目已切换则旧按钮不得再触发（双标签/返回上一页同理）。
    if (override && override.forProject != null && override.forProject !== projectId) return;
    const mySeq = ++seq.current;
    const myProject = projectId;
    setBusy(true); setErr(null); setAnswer(null);
    try {
      // 同页连续追问（「那进货价呢」）必须把上一题 intent 传给服务端 inherit 链，
      // 否则「那/这/呢」类追问拿不到品名（m14202 线上实测 Q5 回「请指定材料品名」）。
      const input = { projectId: myProject, text: q, ...(prevIntent ? { inherit: prevIntent } : {}), ...(pend ? { pending: pend } : {}) };
      const d = await api("/api/ai", { method: "POST", body: { action: "query", input } });
      // 慢响应：切项目后旧请求才返回 → 丢弃，绝不覆盖新项目答案。
      if (mySeq !== seq.current || myProject !== liveProject.current) return;
      setAnswer(d);
      setAnswerProject(myProject);
      if (d && d.intent) setPrevIntent(d.intent);
      // 只有服务端明确给出待定范围时才保留；否则清掉，避免下一题误用。
      setPending(d && d.result_state === "clarify" && d.pending ? d.pending : null);
    } catch (e) {
      if (mySeq !== seq.current || myProject !== liveProject.current) return;
      setErr(e);
    } finally {
      if (mySeq === seq.current) setBusy(false);
    }
  }

  const cur = projects.find((p) => p.id === projectId);
  return (
    <main className="wrap">
      <TopBar title="一句话查账" />
      <div className="panel">
        <label>当前项目</label>
        <select data-testid="query-project" value={projectId || ""} onChange={(e) => switchProject(Number(e.target.value) || null)}>
          <option value="">未选择</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <label>问一句话（只读查询，不会写入流水）</label>
        <textarea data-testid="query-text" rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="例如：广告成本一共多少钱？结构胶多少钱一只？" />
        <button className="primary" data-testid="query-ask" disabled={busy} onClick={() => ask()}>{busy ? "查询中…" : "查账"}</button>
        <Err err={err} />
      </div>

      {answer && (
        <div className="panel" data-testid="query-answer">
          <h3>{answer.message}</h3>
          <p className="hint" data-testid="query-scope">
            指标：{answer.metric_code} ｜ 项目：{answer.scope?.project || "—"} ｜ 期间：{typeof answer.scope?.period === "string" ? answer.scope.period : (answer.scope?.period?.label || (answer.scope?.period ? `${answer.scope.period.start} ~ ${answer.scope.period.end}` : "全部期间"))} ｜ 状态：{answer.result_state}
          </p>
          <p className="hint" data-testid="query-evidence">
            解析来源：{{ model: "外部模型", mock: "本地规则（未启用外部模型）", fallback: "外部模型失败，已回退本地规则" }[answer.parseSource] || answer.parseSource || "—"}
            {answer.parseReason && answer.parseReason !== "ok" ? `（${answer.parseReason}）` : ""}
            {answer.requestId ? ` · 请求 ${answer.requestId}` : ""}
          </p>
          {answer.result_state === "clarify" && (
            <div data-testid="query-clarify">
              <p className="readonly-note">{answer.question || answer.message}</p>
              <div className="row">
                {(answer.options || []).map((o) => (
                  <button key={o.key} type="button" data-testid={`query-option-${o.key}`} disabled={busy}
                    onClick={() => ask({ text: o.text || o.title, pending: answer.pending, forProject: answerProject })}>{o.title}</button>
                ))}
              </div>
            </div>
          )}
          {answer.result_state === "unverifiable" && (
            <p className="readonly-note" data-testid="query-unverifiable">{answer.message}</p>
          )}
          {answer.result_state === "value" && answer.value_scaled != null && (
            // 数量类指标按「值+单位」显示（100 米），金额类才加「元」——问数量答金额是最严重的错。
            <p className="result" data-testid="query-value">
              {answer.display || (/cent/.test(answer.value_unit || "") || !answer.value_unit
                ? `${fmtCent(answer.value_scaled)} 元`
                : `${(answer.value_scaled / 100).toFixed(answer.value_scaled % 100 === 0 ? 0 : 2)} ${answer.value_unit}`)}
            </p>
          )}
          {answer.result_state === "denied" && <p className="readonly-note" data-testid="query-denied">超出可见范围</p>}
          {answer.result_state === "missing" && <p className="readonly-note" data-testid="query-missing">{answer.message}</p>}
          {Array.isArray(answer.detail) && answer.detail.length > 0 && (
            <div data-testid="query-detail">
              {answer.detail.map((d, i) => (
                <div key={i} className="todo-item">
                  {d.title ? <b>{d.title}</b> : <b>{d.item || d.category || d.account || d.internal_no || d.option}</b>}
                  <span className="ledger-sub">
                    {d.value != null ? `${d.value} 元` : ""}
                    {d.cost != null ? `${d.cost} 元` : ""}
                    {d.confirmed != null ? `已确认 ${d.confirmed} 元` : ""}
                    {d.history ? ` ｜ 含历史快照` : ""}
                    {d.buy_unit != null ? `进货 ${d.buy_unit} 元/${d.unit}` : ""}
                    {d.settle_unit != null ? ` ｜ 结算 ${d.settle_unit} 元/${d.unit}` : ""}
                    {d.line_settle != null ? ` ｜ 结算参考额 ${d.line_settle} 元（非已确认结算）` : ""}
                    {d.qty != null ? ` ｜ ${d.qty} ${d.unit}` : ""}
                    {d.balance != null ? `余额 ${d.balance} 元` : ""}
                    {d.paid != null ? `支付 ${d.paid} 元` : ""}
                    {d.date ? ` ｜ ${d.date}` : ""}
                    {d.message ? ` ｜ ${d.message}` : ""}
                  </span>
                  {d.business_no && projectId ? (
                    <a className="link" data-testid={`query-open-${i}`} href={`/ledger?project=${projectId}&bizno=${encodeURIComponent(d.business_no)}`}>
                      打开原单 {d.business_no}
                    </a>
                  ) : null}
                </div>
              ))}
            </div>
          )}
          {answer.evidence?.length > 0 && <p className="hint">来源证据 {answer.evidence.length} 条（事件/结算版本/发票版本）</p>}
        </div>
      )}
    </main>
  );
}

export default function QueryPage() {
  return <Suspense fallback={<main className="wrap">加载中…</main>}><QueryInner /></Suspense>;
}
