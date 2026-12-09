// 语音优先会话页（3.0 T03/T04）：无障碍大按钮 + 会话状态机 + 回读 + 确认。
// 诚实性：语音识别未配置时，页面明确降级为「手动输入（隔空转写未配置）」，绝不冒充语音交付。
"use client";
import { useEffect, useState, useRef, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { api, useSession, fmtCent, TopBar, Err, useProjectSync } from "@/components/shared.jsx";

const STATE_LABEL = {
  listening: "正在监听", transcribing: "正在转写", parsing: "解析草稿",
  awaiting_supplement: "等待补充", readback: "回读", awaiting_confirm: "等待确认",
  submitting: "提交中", done: "完成", paused: "暂停", failed: "失败", cancelled: "已取消", waiting_input: "等待输入",
};

const PAY_LABEL = { paid: "已付", partial: "部分已付", unpaid: "未付", unknown: "付款状态未说明", income: "收入" };

// 草稿卡：分字段展示，E01/R01 完整字段留卡片；缺项+主动作（E04/R03）。
// 付款账户 / 专户在此卡内即可选（不必回首页或记账页改）。
// m11808 Issue2：品名 / 业务日期 / 用途 就地可编辑（submitPatch → update_draft），不必回首页改草稿。
function DraftCard({ draft, submitCategory, accounts, lots, submitPatch, onConfirm, busy, projectName, sessionState, readbackDone }) {
  const card = draft?.card || null;
  const f = draft?.fields || card || null;
  if (!f) return null;
  const items = f.items || card?.items || [];
  const isLot = f.kind === "lot" || f.op === "advance" || f.op === "recovery";
  const pay = card?.payStatus || (f.payStatus) || ((f.accountId || f.accountName) ? "paid" : (f.direction === "in" ? "income" : (f.kind === "cost_only" ? "unknown" : (f.amount ? "paid" : "unknown"))));
  const missing = card?.missing || [];
  const cats = card?.categoryCandidates || f.categoryCandidates || [];
  // P0②：明细行冲突（单位错配/计价数量≤0/合计对不上）——与服务端同一套规则，有冲突就不许确认。
  const lineIssues = card?.lineIssues || [];
  const needsCategory = missing.some((m) => m.field === "category");
  const costConflict = card?.costConflict || f.costConflict || null;
  const hasAmount = Number(f.amount) > 0;
  const isCostOnly = f.kind === "cost_only" && !hasAmount;
  // 取消强制回读：字段齐全且无冲突时直接给出一个与业务动作对应的主按钮，点一次即可提交。
  // 回读只是可选操作（未播放/静音/无音色/播放失败都不影响确认）。
  const canConfirm = lineIssues.length === 0 && !needsCategory && !costConflict && missing.length === 0;
  const primaryAction = lineIssues.length > 0 ? `明细有冲突，请先修正：${lineIssues[0].message}`
    : costConflict ? `金额与明细不一致：原话 ${costConflict.stated}，按明细算 ${costConflict.computed}，请修正后确认`
    : needsCategory ? (cats.length ? `请澄清费用类别：${cats.join(" / ")}` : "请补充费用类别")
    : missing.some((m) => m.field === "accountId") ? "请补充付款账户"
    : missing.some((m) => m.field === "amount") ? "请补充实付金额"
    : missing.some((m) => m.field === "cost") ? "请补充成本金额"
    : missing.some((m) => m.field === "businessDate") ? "请补充业务日期"
    : isCostOnly ? "确认记成本" : "确认记账";

  // 就地编辑字段：onBlur 提交，避免每次按键都打服务端。
  const patchField = (k, v) => submitPatch({ [k]: v });
  // 改第一个明细的品名：同时改顶层 items[0].item_name（服务端 update_draft 整包覆盖 fields）。
  const patchItemName = (v) => {
    const next = (items || []).map((it, i) => i === 0 ? { ...it, item_name: v } : it);
    submitPatch({ items: next });
  };
  return (
    <div className="panel" style={{ background: "var(--bg)" }} data-testid="voice-draft-card">
      <table className="voice-field-table">
        <tbody>
          <tr><td>项目</td><td data-testid="voice-card-project">{card?.project || projectName || ""}</td></tr>
          <tr><td>品名</td><td>
            <input data-testid="voice-card-item" value={items[0]?.item_name || f.labor?.workType || f.machine?.workType || ""}
              onChange={(e) => patchItemName(e.target.value)}
              placeholder={items[0]?.item_name || f.labor?.workType || f.machine?.workType ? "" : "（无品名，点击填写）"} />
          </td></tr>
          <tr><td>业务日期</td><td>
            <input type="date" data-testid="voice-card-date" value={f.businessDate || ""}
              onChange={(e) => patchField("businessDate", e.target.value)} />
            {!f.businessDate && card?.businessDateHint
              ? <><b style={{ color: "var(--danger)" }}>缺日期</b> <span className="hint">建议 {card.businessDateHint}（自动建议，请核对）</span></>
              : null}
          </td></tr>
          <tr><td>入账方式</td><td>{isCostOnly ? (pay === "unpaid" ? "确认成本 · 未付款" : "确认成本 · 付款待核实") : f.direction === "in" ? "收入" : "已付/待付"}</td></tr>
          <tr><td>成本金额</td><td>{f.cost || "—"}{card?.costConflict ? <><span className="hint" style={{ color: "var(--danger)" }}> 与原话/明细不一致</span><span className="hint">（原话 {card.costConflict.stated}，明细算 {card.costConflict.computed}）</span></> : null}</td></tr>
          <tr><td>实付金额</td><td>{f.amount || "待确认"}</td></tr>
          <tr><td>付款状态</td><td>{PAY_LABEL[pay] || PAY_LABEL.unknown}</td></tr>
          <tr><td>付款账户</td><td>{f.accountName || f.accountId || "待确认"}</td></tr>
          <tr><td>类别</td><td>{needsCategory ? <b style={{ color: "var(--danger)" }}>待澄清{cats.length ? `（${cats.join(" / ")}）` : ""}</b> : (f.category ? <>{f.category}{card?.categoryHint ? <span className="hint">（自动建议：{card.categoryHint}）</span> : null}</> : "待分类")}</td></tr>
          <tr><td>用途/位置</td><td>
            <input data-testid="voice-card-location" value={f.location || items[0]?.location || ""}
              onChange={(e) => patchField("location", e.target.value)} placeholder="（点击填写用途/位置）" />
          </td></tr>
          <tr><td>摘要</td><td>{f.description || "—"}</td></tr>
        </tbody>
      </table>
      {cats.length > 0 && (
        <div className="row" style={{ marginTop: 6, flexWrap: "wrap", gap: 4 }} data-testid="voice-category-pick">
          {cats.map((c) => (
            <button key={c} data-testid={`voice-cat-${c}`} className="chip" style={{ cursor: "pointer" }} onClick={() => submitCategory(c)}>{c}</button>
          ))}
        </div>
      )}
      {items.filter((it) => it.item_name).map((it, i) => {
        // P0②：有计价数量时两组都显示，并说明金额按计价数量算。
        const hasPriced = it.priced_qty != null && String(it.priced_qty).trim() !== "";
        const split = hasPriced && String(it.priced_qty) !== String(it.qty);
        const unitForMoney = hasPriced ? (it.priced_unit || it.unit || "") : (it.unit || "");
        return (
          <div key={i} className="item-card" style={{ marginTop: 8 }}>
            <div className="row"><b>{it.item_name}</b>{it.spec ? <span className="hint">规格 {it.spec}</span> : null}</div>
            <p className="hint">
              实物数量 {it.qty || "—"}{it.unit || ""}
              {hasPriced && <>{" · "}计价数量 <b>{it.priced_qty}{it.priced_unit || ""}</b>{split ? <span className="hint">（金额按计价数量算）</span> : null}</>}
            </p>
            <p className="hint">
              进货单价 {it.buy_unit || "—"} 元/{unitForMoney}（进货金额 {it.buy_amount || "—"}）
              {" · "}结算单价 {it.settle_unit || "—"} 元/{unitForMoney}（结算金额 {it.settle_amount || "—"}）
            </p>
            {(it.recipient || it.location) && <p className="hint">签收 {it.recipient || "—"} ｜ 位置 {it.location || "—"}</p>}
          </div>
        );
      })}
      {lineIssues.length > 0 && (
        <div data-testid="voice-line-issues">
          {lineIssues.map((x, i) => (
            <p key={i} className="err-code" data-testid={`voice-line-issue-${i}`}>
              {x.index != null ? `第 ${x.index + 1} 行 · ` : ""}{x.message}（{x.code}）
            </p>
          ))}
        </div>
      )}
      {missing.length > 0 && (
        <p className="err-code" data-testid="voice-missing">
          待确认：{missing.map((m) => m.label).join("、")}
        </p>
      )}
      {/* m13039：付款补充账户匹配不到或同名多个时，把候选列出来让用户选，已识别的实付金额保留。 */}
      {draft?.accountCandidates?.length > 0 && (
        <p className="err-code" data-testid="voice-account-candidates">
          付款账户「{draft.accountMissing || f.accountName || ""}」不唯一或无匹配，请在下方选择：{draft.accountCandidates.join(" / ")}
        </p>
      )}
      {/* 付款账户 / 专户：草稿卡内直接选，不必回首页或记账页改（m08551） */}
      {!isLot && (f.amount || f.kind !== "cost_only") && (
        <div className="row" style={{ marginTop: 6 }}>
          <select data-testid="voice-card-account" value={f.accountId ?? ""} onChange={(e) => {
            const a = accounts.find((x) => x.id === Number(e.target.value));
            submitPatch({ accountId: e.target.value || null, accountName: a?.name || "" });
          }}>
            <option value="">选付款账户</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </div>
      )}
      {isLot && (
        <div style={{ marginTop: 6 }}>
          <div className="row">
            <select data-testid="voice-card-lot-account" value={f.accountId ?? ""} onChange={(e) => {
              const a = accounts.find((x) => x.id === Number(e.target.value));
              submitPatch({ accountId: e.target.value || null, accountName: a?.name || "" });
            }}>
              <option value="">选付款账户</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </div>
          <div className="row" style={{ marginTop: 4 }}>
            <select data-testid="voice-card-lot" value={f.lotId ?? ""} onChange={(e) => {
              const l = lots.find((x) => x.id === Number(e.target.value));
              submitPatch({ lotId: e.target.value || null, lotName: l ? `${l.counterparty}·${l.lot_no}` : "" });
            }}>
              <option value="">选专户（保证金/借款）</option>
              {lots.map((l) => <option key={l.id} value={l.id}>{l.counterparty} · {l.lot_no}（{l.kind === "deposit" ? "保证金" : "借款"}）</option>)}
            </select>
          </div>
        </div>
      )}
      <p className="hint" data-testid="voice-primary-action">当前可执行：{primaryAction}</p>
      {/* 取消强制回读：字段齐全且无冲突时，卡片内一个主按钮即可提交（含实付=确认记账，仅成本=确认记成本）。 */}
      {canConfirm && (
        <div className="row" style={{ marginTop: 8 }}>
          <button className="primary" data-testid="voice-direct-confirm" disabled={busy}
            onClick={() => onConfirm && onConfirm(isCostOnly ? "cost" : "paid")}>
            {isCostOnly ? "确认记成本" : "确认记账"}
          </button>
        </div>
      )}
    </div>
  );
}

function VoiceInner() {
  const { user, loaded } = useSession();
  const params = useSearchParams();
  const router = useRouter();
  const syncProject = useProjectSync();
  // m21307 §9：URL 没带项目时回退到当前项目（与文字页同一来源），绝不静默落到首个项目。
  const urlPid = Number(params.get("project") || 0);
  const [pidState, setPidState] = useState(urlPid || (typeof window !== "undefined" ? Number(localStorage.getItem("jz-project") || 0) : 0));
  const projectId = urlPid || pidState;
  const [allProjects, setAllProjects] = useState([]);

  // 切项目：立即丢弃上一项目的会话/草稿/答案/回读，避免跨项目串账（服务端会另起新会话）。
  useEffect(() => {
    setSession(null); setDraft(null); setAnswer(null); setReadback(null);
    setReadbackDone(false); setDone(null); setErr(null); setJustTranscribed(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, mode]);

  const mode = params.get("mode") === "query" ? "query" : "record";

  const [session, setSession] = useState(null);
  const [text, setText] = useState("");
  const [readback, setReadback] = useState(null);
  const [readbackDone, setReadbackDone] = useState(false); // m13039：是否回读过本草稿（用于区分「先回读」vs「重新回读」）
  const [done, setDone] = useState(null);
  const [answer, setAnswer] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [asr, setAsr] = useState(null);
  const [draft, setDraft] = useState(null);       // 最近一次 segment 返回的草稿{fields,revision,card?}
  const [accounts, setAccounts] = useState([]);      // 可记账账户（草稿卡内选付款账户）
  const [lots, setLots] = useState([]);              // 专户列表（保证金/借款）
  const [projectName, setProjectName] = useState(""); // m11808 Issue1：草稿卡顶部显示项目名
  const [mic, setMic] = useState("idle"); // idle | requesting | recording | transcribing | denied
  const [ttsLocal, setTtsLocal] = useState(null); // null 未知 | true 本地音色 | false 无本地音色
  const [justTranscribed, setJustTranscribed] = useState(false); // 转写完成，等待用户核对/修改后再手动提交
  const recRef = useRef(null);
  const streamRef = useRef(null);

  useEffect(() => {
    if (!loaded || !user || !projectId) return;
    api("/api/voice", { method: "POST", body: { action: "start", input: { projectId, mode } } })
      .then((d) => { setSession(d); setAsr(d.asr); })
      .catch(setErr);
    // 可记账账户 + 专户 → 草稿卡内直接选，不必回首页/记账页
    api("/api/projects").then((d) => {
      const p = (d.projects || []).find((x) => x.id === projectId);
      setAccounts(p?.postableAccounts || []);
      setProjectName(p?.name || "");
      setAllProjects(d.projects || []);
    }).catch(() => {});
    api("/api/accounts?project=" + projectId).then((d) => setLots(d.lots || [])).catch(() => {});
  }, [loaded, user, projectId, mode]);

  // TTS 本地音色核验（必须在任何条件 return 之前挂载 hook，否则条件渲染导致 hooks 数量变化 → React #310）
  useEffect(() => {
    if (typeof window !== "undefined" && window.speechSynthesis) {
      checkLocalTts();
      window.speechSynthesis.onvoiceschanged = checkLocalTts;
      const t = setTimeout(checkLocalTts, 800);
      return () => { window.speechSynthesis.onvoiceschanged = null; clearTimeout(t); };
    }
  }, []);

  if (!loaded) return <div className="wrap">加载中…</div>;
  if (!user) { router.replace("/"); return null; }

  async function submitText(override) {
    const t = (override ?? text).trim();
    if (!t || !session) return;
    setBusy(true); setErr(null); setReadback(null); setDone(null); setAnswer(null);
    try {
      const clientEventId = `ev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const d = await api("/api/voice", { method: "POST", body: { action: "segment", input: { sessionId: session.sessionId, clientEventId, text: t, kind: "segment" } } });
      if (mode === "query") setAnswer(d);
      else if (d.state === "done") {
        // m11808 Issue3：文本框/语音输入「确认记账」走 segment 口令确认，服务端返回 state=done + businessNo。
        // 必须 setDone 才能渲染「已入账」回执面板；同时清掉草稿/回读面板，避免旧确认操作残留（用户实测投诉点）。
        setDone(d); setReadback(null); setDraft(null);
        setSession((s) => ({ ...s, state: "done", draftId: null }));
        setText("");
      } else {
        // m13039：切换到新草稿（draftId 变化）时重置「已回读」标记，避免旧标记误导提示。
        if (d.draftId && session?.draftId !== d.draftId) setReadbackDone(false);
        setSession((s) => ({ ...s, state: d.state, draftId: d.draftId })); if (d.fields) setDraft(d); setText("");
      }
    } catch (e) { setErr(e); }
    setBusy(false);
  }

  async function doReadback() {
    setBusy(true); setErr(null); setReadback(null);
    try {
      const d = await api("/api/voice", { method: "POST", body: { action: "readback", input: { sessionId: session.sessionId } } });
      setReadback(d);
      if (d.card) setDraft(d);
      setReadbackDone(true);
      setSession((s) => ({ ...s, state: "awaiting_confirm" }));
      speakLocal(d.readback);
    } catch (e) { setErr(e); }
    setBusy(false);
  }

  async function doConfirm(modeConfirm) {
    setBusy(true); setErr(null);
    try {
      const d = await api("/api/voice", { method: "POST", body: { action: "confirm", input: { sessionId: session.sessionId, expectedRevision: draft?.revision ?? readback?.revision ?? null, mode: modeConfirm } } });
      // m11808 Issue3：成功后立刻清空草稿/回读面板，只留「已入账」回执，避免旧确认操作残留。
      setDone(d); setReadback(null); setDraft(null);
      setSession((s) => ({ ...s, state: "done", draftId: null }));
    } catch (e) { setErr(e); }
    setBusy(false);
  }

  // 类别澄清：把「待澄清」类别确定下来（走 segment 口令，服务端 parseCommand 识为 category）。
  async function submitCategory(c) {
    if (!session) return;
    setBusy(true); setErr(null);
    try {
      const clientEventId = `ev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const d = await api("/api/voice", { method: "POST", body: { action: "segment", input: { sessionId: session.sessionId, clientEventId, text: c, kind: "correction" } } });
      if (d.fields) setDraft(d);
      setSession((s) => ({ ...s, state: d.state, draftId: d.draftId }));
    } catch (e) { setErr(e); }
    setBusy(false);
  }

  // 草稿卡内直接改付款账户/专户（与服务端口令等价：updateDraft + 状态回 awaiting_supplement）。
  async function submitPatch(patch) {
    if (!session?.draftId) return;
    setErr(null);
    try {
      const d = await api("/api/ai", { method: "POST", body: { action: "update_draft", input: { draftId: session.draftId, patch } } });
      if (d.fields) setDraft(d);
      setSession((s) => ({ ...s, state: "awaiting_supplement" }));
    } catch (e) { setErr(e); }
  }

  // 确认后跳转：记下一笔（重开 record 会话）/ 查看明细账。
  function nextRecord() {
    const q = new URLSearchParams({ project: String(projectId), mode: "record", t: String(Date.now()) });
    router.replace(`/voice?${q.toString()}`);
  }
  function viewLedger() {
    router.push(`/ledger?project=${projectId}`);
  }

  // 回读本地 TTS：只在用户手势下触发，不自动播报（A07 播报不自触发）
  function speakLocal(t) {
    try {
      if (typeof window !== "undefined" && window.speechSynthesis) {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(t);
        u.lang = "zh-CN";
        // 优先绑定本地音色，避免含姓名的回读文本流向远程默认音色。
        const vs = window.speechSynthesis.getVoices() || [];
        const local = vs.find((v) => v.lang?.startsWith("zh") && v.localService === true);
        if (local) u.voice = local;
        window.speechSynthesis.speak(u);
      }
    } catch {}
  }

  // 核验本地音色：SpeechSynthesisVoice.localService===true 才是本机合成，否则回读文本可能外发。
  function checkLocalTts() {
    try {
      if (typeof window === "undefined" || !window.speechSynthesis) { setTtsLocal(false); return; }
      const vs = window.speechSynthesis.getVoices() || [];
      const local = vs.filter((v) => v.lang?.startsWith("zh") && v.localService === true);
      setTtsLocal(local.length > 0);
    } catch { setTtsLocal(false); }
  }

  // 麦克风录音 → 上传 /api/voice 转写（原始音频正文即为转写请求，服务器本机 ASR，不出机器）。
  async function startRecording() {
    if (!session) return;
    setErr(null);
    try {
      if (!navigator.mediaDevices?.getUserMedia) { setMic("denied"); setErr({ message: "当前浏览器不支持麦克风录音" }); return; }
      setMic("requesting");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      recRef.current = new MediaRecorder(stream);
      const chunks = [];
      recRef.current.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
      recRef.current.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        const blob = new Blob(chunks, { type: recRef.current?.mimeType || "audio/webm" });
        recRef.current = null;
        if (!blob.size) { setMic("idle"); return; }
        setMic("transcribing");
        try {
          const d = await api("/api/voice", { method: "POST", raw: true, body: blob, headers: { "content-type": blob.type || "audio/webm" } });
          setText(d.text || "");
          setMic("idle");
          setJustTranscribed(true); // 先预览可改，确认后再手动提交，不自动入账解析
        } catch (e) { setMic("idle"); setErr(e); }
      };
      recRef.current.start();
      setMic("recording");
    } catch (e) {
      setMic("denied");
      setErr({ message: "麦克风权限被拒绝或不可用" });
    }
  }
  function stopRecording(andTranscribe = true) {
    if (recRef.current && recRef.current.state !== "inactive") {
      // 标记后停止；ondataavailable/onstop 会触发转写（除非调用方明确丢弃）。
      if (andTranscribe) { try { recRef.current.stop(); } catch {} }
      else { recRef.current.onstop = null; try { recRef.current.stop(); } catch {} streamRef.current?.getTracks().forEach((t) => t.stop()); streamRef.current = null; recRef.current = null; setMic("idle"); }
    }
  }
  function discardRecording() {
    stopRecording(false);
    setText("");
  }

  const isOwner = user.role === "owner";
  return (
    <div className="wrap">
      <TopBar title="语音记账" />
      <div className="panel">
        {/* m21307 §9：开口前必须看得见当前项目，并且能在本页切换（与文字记账一致）。 */}
        <label>当前项目（开口前请先核对，可在本页切换）</label>
        <select data-testid="voice-project" value={projectId || ""} onChange={(e) => {
          const v = Number(e.target.value) || 0;
          setPidState(v);
          syncProject(v);
        }}>
          <option value="">未选择</option>
          {allProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <p className="hint" data-testid="voice-project-name">本笔将记到：{projectName || "（未选择项目）"}</p>
        {asr && !asr.ok && (
          <p className="readonly-note" data-testid="voice-asr-blocked">{asr.message}</p>
        )}
        {asr && asr.ok && <p className="hint" data-testid="voice-asr-ok">{asr.message}</p>}
        {ttsLocal === false && (
          <p className="readonly-note" data-testid="voice-tts-remote">未检测到本机离线音色（回读文本含姓名，不会外发合成）；将只显示文字回读，请自配受控 TTS。</p>
        )}
        {/* m11808 Issue3：入账成功后不再显示「会话状态：完成」这行——「已入账」回执面板即状态，避免旧确认感残留。 */}
        {!(done && mode === "record") && (
          <p className="hint" data-testid="voice-state">会话状态：{session ? (STATE_LABEL[session.state] || session.state) : "启动中…"}</p>
        )}
        {mic !== "idle" && (
          <p className="hint" data-testid="voice-mic-state">
            {mic === "requesting" ? "等待麦克风授权…" : mic === "recording" ? "正在录音…（点击「停止录音」转写）" : mic === "transcribing" ? "正在转写…" : mic === "denied" ? "麦克风不可用" : ""}
          </p>
        )}

        {mode === "query" ? (
          <div>
            <button className="bigentry" data-testid="voice-start-talk" disabled={!session || (mic !== "idle" && mic !== "recording" && mic !== "transcribing")}
              style={{ width: "100%", minHeight: 64, fontSize: 20 }}
              onClick={() => (asr?.ok ? startRecording() : speakLocal("语音转写未配置，请用下方文字输入。"))}>
              {mic === "recording" ? "正在录音（点此停止并转写）" : "开始说话问账"}
              <small style={{ display: "block", fontWeight: 400 }}>
                {asr?.ok ? "说完一段，点击停止后转写；先核对文字再查账" : "语音转写未配置则以文字查账"}
              </small>
            </button>
            {mic === "idle" && (
              <button className="primary" data-testid="voice-mic-start" disabled={busy || !session || !asr?.ok} onClick={startRecording}
                style={{ width: "100%", minHeight: 56, marginTop: 8 }}>
                🎙️ 录音问账
              </button>
            )}
            {mic === "recording" && (
              <div className="row" style={{ marginTop: 8 }}>
                <button className="primary" data-testid="voice-mic-stop" onClick={() => stopRecording(true)}>停止并转写</button>
                <button data-testid="voice-mic-cancel" onClick={discardRecording}>取消</button>
              </div>
            )}
            {mic === "transcribing" && <p className="hint">转写中，请稍候…</p>}
            {justTranscribed && mic === "idle" && (
              <p className="panel" style={{ marginTop: 8, border: "1px solid var(--accent)" }} data-testid="voice-preview-hint">
                语音已转写，请先核对下面的文字（可直接修改），确认无误后再点「查账」。
              </p>
            )}
            <label style={{ marginTop: 12 }}>问一句话（只读，不会写流水；可先修改再查）</label>
            <textarea data-testid="voice-query-text" rows={3} value={text} onChange={(e) => { setText(e.target.value); setJustTranscribed(false); }} placeholder="例如：广告成本一共多少钱？" />
            <div className="row" style={{ marginTop: 8 }}>
              <button className="primary" data-testid="voice-ask" disabled={busy || !session || !text.trim()} onClick={() => { setJustTranscribed(false); submitText(); }}>{busy ? "查询中…" : "查账"}</button>
              {justTranscribed && <button data-testid="voice-re-record" onClick={discardRecording}>重录</button>}
            </div>
          </div>
        ) : (
          <div>
            <button className="bigentry" data-testid="voice-start-talk" disabled={!session || (mic !== "idle" && mic !== "recording" && mic !== "transcribing")}
              style={{ width: "100%", minHeight: 64, fontSize: 20 }}
              onClick={() => (asr?.ok ? startRecording() : speakLocal("语音转写未配置，请用下方文字输入。"))}>
              {mic === "recording" ? "正在录音（点此停止并转写）" : "开始说话"}
              <small style={{ display: "block", fontWeight: 400 }}>
                {asr?.ok ? "按住说完一段，点击停止后转写；先核对文字、确认无误再提交" : "语音转写未配置则以文字录入，逐句补充"}
              </small>
            </button>
            {mic === "idle" && !done && (
              <button className="primary" data-testid="voice-mic-start" disabled={busy || !session || !asr?.ok} onClick={startRecording}
                style={{ width: "100%", minHeight: 56, marginTop: 8 }}>
                🎙️ 录音一段
              </button>
            )}
            {mic === "recording" && (
              <div className="row" style={{ marginTop: 8 }}>
                <button className="primary" data-testid="voice-mic-stop" onClick={() => stopRecording(true)}>停止并转写</button>
                <button data-testid="voice-mic-cancel" onClick={discardRecording}>取消</button>
              </div>
            )}
            {mic === "transcribing" && <p className="hint">转写中，请稍候…</p>}
            {justTranscribed && mic === "idle" && (
              <p className="panel" style={{ marginTop: 8, border: "1px solid var(--accent)" }} data-testid="voice-preview-hint">
                语音已转写，请先核对下面的文字（可直接修改），确认无误后再点「提交这句」生成账务草稿。
              </p>
            )}
            <label style={{ marginTop: 12 }}>说一句（转写结果 / 手动输入，可先修改再提交）</label>
            <textarea data-testid="voice-text" rows={3} value={text} onChange={(e) => { setText(e.target.value); setJustTranscribed(false); }} placeholder="例如：11月3日买结构胶2支花了25元" />
            <div className="row" style={{ marginTop: 8 }}>
              <button className="primary" data-testid="voice-submit" disabled={busy || !session || !text.trim()} onClick={() => { setJustTranscribed(false); submitText(); }}>{busy ? "处理中…" : "提交这句"}</button>
              {justTranscribed && <button data-testid="voice-re-record" onClick={discardRecording}>重录</button>}
            </div>
          </div>
        )}
        <Err err={err} />
      </div>

      {mode === "record" && !done && session?.draftId && (
        <div className="panel" data-testid="voice-draft">
          <h3>草稿已生成</h3>
          <p className="hint" data-testid="voice-draft-meta">草稿 #{session.draftId}{draft?.revision ? ` · 版本 v${draft.revision}` : ""}</p>
          <DraftCard draft={draft} submitCategory={submitCategory} accounts={accounts} lots={lots} submitPatch={submitPatch} onConfirm={doConfirm} busy={busy} projectName={projectName} sessionState={session?.state} readbackDone={readbackDone} />
          <button className="primary" data-testid="voice-readback" disabled={busy} onClick={doReadback}>回读给我听</button>
        </div>
      )}

      {readback && !done && (() => {
        const rbCard = readback.card || {};
        const rbMissing = rbCard.missing || [];
        const rbIssues = rbCard.lineIssues || [];
        const hasMissing = rbMissing.length > 0;
        const hasIssues = rbIssues.length > 0;
        return (
          <div className="panel" data-testid="voice-readback-panel">
            <h3>回读确认</h3>
            <p className="result" data-testid="voice-readback-text">{readback.readback}</p>
            <p className="hint">版本 v{readback.revision}。请口语确认「确认记账」或「确认记成本」。</p>
            {hasMissing || hasIssues ? (
              <p className="readonly-note" data-testid="voice-readback-missing">
                {hasIssues
                  ? `明细有冲突：${rbIssues[0].message}。请先修正后再回读确认（当前不能入账）。`
                  : `还需补充：${rbMissing.map((m) => m.label).join("、")}。请先补全字段后再回读确认（当前不能入账）。`}
              </p>
            ) : (
              <div className="row">
                <button className="primary" data-testid="voice-confirm-paid" disabled={busy} onClick={() => doConfirm("paid")}>确认记账</button>
                <button data-testid="voice-confirm-cost" disabled={busy} onClick={() => doConfirm("cost")}>确认记成本</button>
              </div>
            )}
          </div>
        );
      })()}

      {done && mode === "record" && (
        <div className="panel" data-testid="voice-done">
          <h3>已入账</h3>
          <p data-testid="voice-done-kind">业务号 {done.businessNo} · {
            // P1③：统一文案——「确认成本」是操作，「付款待核实 / 未付款 / 已付款」是状态。
            done.kind === "cost_only"
              ? `成本已确认 · ${done.payStatus === "unpaid" ? "未付款" : "付款待核实"} ${fmtCent(done.amountCent)}`
              : done.kind === "income" ? `收入 ${fmtCent(done.amountCent)}`
              : done.payStatus === "partial"
                ? `部分已付 · 成本 ${fmtCent(done.costCent)} · 实付 ${fmtCent(done.amountCent)}`
                : `已付款 ${fmtCent(done.amountCent)}`
          }</p>
          {done.kind === "cost_only" && <p className="hint" data-testid="voice-done-no-cash">本次只确认成本，未产生现金流水。</p>}
          <div className="row" style={{ marginTop: 8 }}>
            <button className="primary" data-testid="voice-next" onClick={nextRecord}>记下一笔</button>
            {/* P1④：回执直接通往该笔明细 */}
            {done.businessNo && (
              <button data-testid="voice-view-entry" onClick={() => router.push(`/ledger?project=${projectId}&bizno=${encodeURIComponent(done.businessNo)}`)}>查看本笔</button>
            )}
            <button data-testid="voice-goto-ledger" onClick={viewLedger}>查看明细账</button>
          </div>
        </div>
      )}

      {answer && (
        <div className="panel" data-testid="voice-answer">
          <h3>{answer.message}</h3>
          <p className="hint" data-testid="voice-scope">指标：{answer.metric_code} ｜ 状态：{answer.result_state}</p>
          {/* m18048：语音/转写入口与「普通查账」展示同一套澄清协议——选项由服务端 pending 校验，前端只回传选项文本 */}
          {answer.result_state === "clarify" && (
            <div data-testid="voice-clarify">
              <p className="readonly-note">{answer.question || answer.message}</p>
              <div className="row">
                {(answer.options || []).map((o) => (
                  <button key={o.key} type="button" data-testid={`voice-option-${o.key}`} disabled={busy}
                    onClick={() => submitText(o.text || o.title)}>{o.title}</button>
                ))}
              </div>
            </div>
          )}
          {answer.result_state === "unverifiable" && <p className="readonly-note" data-testid="voice-unverifiable">{answer.message}</p>}
          {answer.result_state === "missing" && <p className="readonly-note" data-testid="voice-missing">{answer.message}</p>}
          {answer.result_state === "value" && answer.value_scaled != null && (
            // m18048 §2：数量类指标必须显示「值+单位」，不能硬编码成「元」（问数量答金额是最严重的错）。
            <p className="result" data-testid="voice-value">
              {answer.display || (/cent/.test(answer.value_unit || "") || !answer.value_unit
                ? `${fmtCent(answer.value_scaled)} 元`
                : `${(answer.value_scaled / 100).toFixed(answer.value_scaled % 100 === 0 ? 0 : 2)} ${answer.value_unit}`)}
            </p>
          )}
          {Array.isArray(answer.detail) && answer.detail.length > 0 && (
            <div data-testid="voice-detail">
              {answer.detail.map((d, i) => (
                <div key={i} className="todo-item"><b>{d.title || d.item || d.category || d.account || d.internal_no || d.option}</b>
                  <span className="ledger-sub">{d.cost != null ? `${d.cost} 元` : d.value != null ? `${d.value} 元` : ""}{d.history ? " ｜ 含历史快照" : ""}{d.buy_unit != null ? `进货 ${d.buy_unit} 元/${d.unit}` : ""}{d.settle_unit != null ? ` ｜ 结算 ${d.settle_unit} 元/${d.unit}` : ""}{d.qty != null ? ` ｜ ${d.qty} ${d.unit}` : ""}{d.message ? ` ｜ ${d.message}` : ""}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function VoicePage() {
  return <Suspense fallback={<div className="wrap">加载中…</div>}><VoiceInner /></Suspense>;
}