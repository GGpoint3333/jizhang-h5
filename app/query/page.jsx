// 一句话查账页：问句→只读预定义指标→金额/口径/期间/来源；任何输入不写流水。
"use client";
import { useState, useEffect, useRef, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useSession, api, fmtCent, TopBar, Err, useProjectSync } from "@/components/shared.jsx";

// 明确点名其他项目的问题，答案作用域可能不等于页面当前项目；候选按钮必须绑定答案项目，
// 不能拿页面 projectId 误拦跨项目续问。pending.projectId 是服务端写回的答案作用域兜底。
function answerProjectOf(a, fallback = null) {
  return a?.scope?.projectId ?? a?.pending?.projectId ?? fallback ?? null;
}

// 新候选优先给 projectId；兼容旧候选的数字 id / key，以及 project:<id> 形式的 key。
function projectChoiceIdOf(o) {
  for (const value of [o?.projectId, o?.id, o?.key]) {
    const direct = Number(value);
    if (Number.isInteger(direct) && direct > 0) return direct;
    const matched = String(value ?? "").match(/(?:^|:)(\d+)$/);
    if (matched) return Number(matched[1]);
  }
  return null;
}

function sameProjectId(a, b) {
  if (a == null || b == null) return a == null && b == null;
  return Number(a) === Number(b);
}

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
  const projectReady = useRef(false);
  // 答案落地时的 seq：旧答案里的按钮在切项目/发起新查询后一律不得再发请求。
  const answerSeq = useRef(0);
  const lastQuestion = useRef("");

  useEffect(() => {
    // 只初始化一次。switchProject 同步 URL 会让 useSearchParams 返回新对象；
    // 若这里再次 ++seq，就会把刚发出的查询误判为过期，导致 API 已返回却不渲染。
    if (projectReady.current) return;
    const myInit = ++seq.current;
    answerSeq.current = -1;
    api("/api/projects").then((d) => {
      if (myInit !== seq.current) return;
      setProjects(d.projects || []);
      const q = Number(sp.get("project")) || Number(localStorage.getItem("jz-project")) || null;
      setProjectId(q);
      liveProject.current = q;
      projectReady.current = true;
      answerSeq.current = -1;
    }).catch((e) => {
      if (myInit === seq.current) setErr(e);
    });
  }, [sp]);

  // 项目切换：作废在途请求 + 清空上一项目的答案/追问上下文/澄清待定。
  function switchProject(v) {
    if (v === liveProject.current) return;
    seq.current += 1;
    answerSeq.current = -1;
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
    const originalText = override?.originalText || override?.text || text;
    const q = override?.text ?? text;
    const pend = override && Object.prototype.hasOwnProperty.call(override, "pending") ? override.pending : pending;
    if (!String(q || "").trim()) return;
    if (override?.fromAnswer) {
      // 只允许当前答案的按钮续问。跨项目明确问题的 forProject 可能不等于页面 projectId，
      // 因此不能再用页面项目做相等判断；切项目/新发问会递增 seq，旧按钮随之失效。
      if (override.answerSeq !== answerSeq.current) return;
      if (!sameProjectId(override.forProject, answerProjectOf(answer, answerProject))) return;
    }
    const mySeq = ++seq.current;
    answerSeq.current = -1;
    const myPageProject = liveProject.current ?? projectId;
    // 答案内的口径选项属于答案项目（可能与页面项目不同）；请求也沿用该项目，
    // 否则服务端会因 pending.projectId 与页面 projectId 不一致而丢弃澄清上下文。
    const requestProject = override?.fromAnswer && override.forProject != null
      ? override.forProject
      : myPageProject;
    lastQuestion.current = String(originalText || q);
    setBusy(true); setErr(null); setAnswer(null);
    try {
      // 同页连续追问（「那进货价呢」）必须把上一题 intent 传给服务端 inherit 链，
      // 否则「那/这/呢」类追问拿不到品名（m14202 线上实测 Q5 回「请指定材料品名」）。
      // 项目候选选择是重放原问题，不是把项目名当成新问句；pending 必须原样回传。
      const input = {
        projectId: requestProject,
        text: q,
        ...(override?.projectChoice ? { projectChoice: override.projectChoice } : {}),
        ...(prevIntent && !override?.projectChoice ? { inherit: prevIntent } : {}),
        ...(pend ? { pending: pend } : {}),
      };
      const d = await api("/api/ai", { method: "POST", body: { action: "query", input } });
      // 慢响应：切项目后旧请求才返回 → 丢弃，绝不覆盖新项目答案。
      if (mySeq !== seq.current || myPageProject !== liveProject.current) return;
      setAnswer(d);
      const resolvedProject = answerProjectOf(d, requestProject);
      setAnswerProject(resolvedProject);
      answerSeq.current = mySeq;
      if (d && d.intent) setPrevIntent(d.intent);
      // 只有服务端明确给出待定范围时才保留；否则清掉，避免下一题误用。
      setPending(d && d.result_state === "clarify" && d.pending ? d.pending : null);
    } catch (e) {
      if (mySeq !== seq.current || myPageProject !== liveProject.current) return;
      setErr(e);
    } finally {
      if (mySeq === seq.current) setBusy(false);
    }
  }

  const cur = projects.find((p) => p.id === projectId);
  const answerScopeProject = answerProjectOf(answer, answerProject);
  const verifiableSubtotal = answer?.complete === false && answer?.coverage === "verifiable_subtotal";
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
                {(answer.options || []).map((o, i) => {
                  const isProjectChoice = answer.pending?.kind === "project"
                    || o?.projectId != null || /^project:/.test(String(o?.key ?? ""));
                  const choiceProject = isProjectChoice ? projectChoiceIdOf(o) : null;
                  const optionKey = o.key ?? `${isProjectChoice ? "project" : "option"}:${choiceProject ?? o.id ?? i}`;
                  const optionTestId = o.key ?? `${isProjectChoice ? "project" : "option"}:${choiceProject ?? o.id ?? i}`;
                  const originalText = answer.pending?.originalText ?? lastQuestion.current;
                  const forProject = answerProjectOf(answer, answerProject);
                  return (
                    <button key={optionKey} type="button" data-testid={`query-option-${optionTestId}`} disabled={busy}
                      onClick={() => ask(isProjectChoice ? {
                        text: originalText || o.text || o.title,
                        originalText,
                        pending: answer.pending,
                        projectChoice: { projectId: choiceProject ?? o.id ?? o.key, originalText },
                        forProject,
                        fromAnswer: true,
                        answerSeq: answerSeq.current,
                      } : {
                        text: o.text || o.title,
                        pending: answer.pending,
                        forProject,
                        fromAnswer: true,
                        answerSeq: answerSeq.current,
                      })}>{o.title || o.label || o.name || o.text}</button>
                  );
                })}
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
          {verifiableSubtotal && (
            <p className="readonly-note" data-testid="query-verifiable-subtotal">
              <b>可核对小计（不是全部未付）</b>
              {answer.pendingCount != null ? ` ｜ 待核对 ${answer.pendingCount} 张` : ""}
              {answer.pendingCent != null ? ` ｜ 另有 ${fmtCent(answer.pendingCent)} 元未计入` : ""}
              {answer.pendingCount == null && answer.pendingCent == null ? " ｜ 另有未核对单据未计入。" : ""}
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
                  {/* m27015 A3：答案归属项目（跨项目问句时 ≠ 页面项目）——打开原单必须用答案自己的 projectId，
                      用页面项目拼链接会跳到查不到这笔账的账本。 */}
                  {d.business_no && answerScopeProject ? (
                    <a className="link" data-testid={`query-open-${i}`} href={`/ledger?project=${answerScopeProject}&bizno=${encodeURIComponent(d.business_no)}`}>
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
