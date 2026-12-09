"use client";
// 流水账：项目+期间过滤，现场角色只见本人/分配记录（服务端过滤）。
import { useEffect, useState, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { api, useSession, fmtCent, TopBar, Err } from "../../components/shared";

const KIND_LABEL = { expense: "支出", income: "收入", cost_only: "仅成本", pay_only: "仅支付", opening: "期初", transfer: "调拨", advance: "专户付出", recovery: "专户收回", reclass: "改类", reverse: "冲销" };

function LedgerInner() {
  const { user, loaded } = useSession();
  const params = useSearchParams();
  const projectId = Number(params.get("project") || 0);
  const [rows, setRows] = useState([]);
  const [err, setErr] = useState(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [cats, setCats] = useState([]);
  const [rc, setRc] = useState(null); // {row, from, to, amount, reason}
  const [rcMsg, setRcMsg] = useState(null);
  const [openDetail, setOpenDetail] = useState(null); // 展开明细的业务号
  // P1④：从记账回执「查看本笔」跳进来时带 ?bizno=，落到该笔并自动展开明细。
  const bizno = params.get("bizno") || "";
  const canClassify = user && ["admin", "finance", "material", "field"].includes(user.role);

  const load = () => {
    const q = new URLSearchParams({ project: String(projectId) });
    if (from) q.set("from", from);
    if (to) q.set("to", to);
    api("/api/ledger/list?" + q).then((d) => setRows(d.rows)).catch(setErr);
  };
  useEffect(() => { if (loaded && user && projectId) load(); }, [loaded, user, projectId]);
  // 定位并展开回执指定的那一笔（列表加载完成后再执行一次）。
  useEffect(() => {
    if (!bizno || rows.length === 0) return;
    const hit = rows.find((r) => r.business_no === bizno);
    if (!hit) return;
    setOpenDetail(bizno);
    const el = document.querySelector(`[data-bizno="${bizno}"]`);
    if (el && el.scrollIntoView) el.scrollIntoView({ block: "center" });
  }, [bizno, rows]);
  useEffect(() => {
    if (loaded && user) api("/api/projects").then((d) => {
      const p = (d.projects || []).find((x) => x.id === projectId);
      setCats(p?.categories || []);
    }).catch(() => {});
  }, [loaded, user, projectId]);

  const openRc = (r) => {
    const first = (r.cost_categories || [])[0];
    setRcMsg(null);
    setRc({ row: r, from: first?.category || "", to: "", amount: first ? (first.cent / 100).toFixed(2) : "", reason: "" });
  };
  const doRc = async () => {
    try {
      const res = await api("/api/ledger", { method: "POST", body: { action: "reclass", input: {
        targetEvent: rc.row.event_id, from: rc.from, to: rc.to, amount: rc.amount, reason: rc.reason,
        expectedRevision: rc.row.current_revision, requestKey: "ui-rc-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
      } } });
      setRcMsg({ ok: true, text: res.replay ? "该请求已生效（重试只生效一次）" : "改类已生效，业务号不变" });
      setRc(null);
      load();
    } catch (e) { setRcMsg({ ok: false, text: e.code === "VERSION" ? "版本冲突：该流水已被他人改类，请刷新后重试" : (e.message || String(e.code || e)) }); }
  };
  if (!loaded) return <div className="wrap">加载中…</div>;
  if (!user) return <div className="wrap"><TopBar title="流水账" /><p>请先登录。</p></div>;

  return (
    <div className="wrap">
      <TopBar title="流水账" />
      <div className="panel">
        <div className="row">
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="开始日期" />
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="结束日期" />
          <button onClick={load}>筛选</button>
        </div>
      </div>
      <Err e={err} />
      {bizno && rows.length > 0 && !rows.some((r) => r.business_no === bizno) && (
        <div className="panel" data-testid="bizno-missing" style={{ color: "#b33" }}>没在当前项目里找到业务号 {bizno}，可能不属于本项目或已被冲销。</div>
      )}
      <div className="panel">
        <p className="hint">共 {rows.length} 笔（最多显示 500）</p>
        {rows.map((r, i) => (
          <div key={r.event_id ?? `h-${i}`} className="ledger-row" data-bizno={r.business_no || undefined} data-testid={r.history ? "history-row" : "ledger-row"}
            style={!r.history && bizno && r.business_no === bizno ? { borderLeft: "3px solid var(--brand)", paddingLeft: 8 } : undefined}>
            <div className="ledger-head">
              <span>{r.business_date}</span>
              <span className="kind">{KIND_LABEL[r.kind] || r.kind}{!r.history && r.revision > 1 ? ` ·v${r.revision}` : r.history ? " ·历史只读" : ""}</span>
              <span className={r.cash_cent > 0 ? "in" : "out"}>{r.cash_cent != null ? fmtCent(r.cash_cent) : "—"}</span>
            </div>
            <div className="ledger-sub">
              {r.business_no} · {r.description || "（无摘要）"}
              {r.history && r.category ? ` · ${r.category}` : ""}
              {!r.history && r.accounts ? ` · ${r.accounts}` : ""}
              {!r.history && r.recorder_name ? ` · ${r.recorder_name}` : ""}
              {r.history && r.payer ? ` · 经手 ${r.payer}` : ""}
              {r.history && r.payee ? ` · 收方 ${r.payee}` : ""}
              {r.history && r.note ? ` · ${r.note}` : ""}
              {r.cost_cent != null && r.cost_cent !== 0 ? ` · 成本 ${fmtCent(r.cost_cent)}` : ""}
              {/* P1④：付款状态——成本口径区分「明确未付」vs「付款待核实」 */}
              {!r.history && r.kind === "cost_only" && (
                <span style={{ color: "var(--brand)" }}> · {r.pay_status === "unpaid" ? "未付款" : "付款待核实"}</span>
              )}
            </div>
            {/* P2⑤：查看详情/展开明细 */}
            {!r.history && (r.items || []).length > 0 && (
              <button
                className="linkbtn"
                data-testid="ledger-detail-toggle"
                onClick={() => setOpenDetail(openDetail === r.business_no ? null : r.business_no)}
              >{openDetail === r.business_no ? "收起明细" : "查看详情"}</button>
            )}
            {!r.history && openDetail === r.business_no && (r.items || []).map((it, j) => (
              <div key={j} className="ledger-detail" data-testid="ledger-detail">
                <div className="ledger-detail-item">
                  {it.is_labor ? "工种" : it.is_machine ? "机械" : "品名"}：{it.item_name}
                  {it.workType ? `（${it.workType}）` : ""}
                  {it.spec ? ` · 规格 ${it.spec}` : ""}
                  {/* P0②：实物数量与计价数量分开显示（普通材料只有一个数量） */}
                  {it.qty != null || it.unit ? ` · 实物数量 ${it.qty ?? ""}${it.unit ?? ""}` : ""}
                  {it.priced_qty != null ? ` · 计价数量 ${it.priced_qty}${it.priced_unit || ""}` : ""}
                  {it.buy_unit != null ? ` · ${it.is_labor || it.is_machine ? "成本单价" : "进货单价"} ${fmtCent(Math.round(it.buy_unit * 100))}` : ""}
                  {it.settle_unit != null ? ` · 结算单价 ${fmtCent(Math.round(it.settle_unit * 100))}` : ""}
                  {it.line_cost != null ? ` · 成本 ${fmtCent(Math.round(it.line_cost * 100))}` : ""}
                  {it.line_settle != null ? ` · 结算 ${fmtCent(Math.round(it.line_settle * 100))}` : ""}
                  {it.location ? ` · ${it.location}` : ""}
                </div>
              </div>
            ))}
            {!r.history && (r.cost_categories || []).length > 0 && (
              <div className="ledger-sub" data-testid="ledger-cats">
                分类：{r.cost_categories.map((c) => `${c.category} ${fmtCent(c.cent)}`).join("、")}
                {canClassify && <button className="linkbtn" data-testid="reclass-open" onClick={() => openRc(r)}>改类</button>}
              </div>
            )}
          </div>
        ))}
      </div>
      {rcMsg && <div className="panel" data-testid="reclass-msg" style={{ color: rcMsg.ok ? "var(--brand)" : "#b33" }}>{rcMsg.text}</div>}
      {rc && (
        <div className="panel" data-testid="reclass-form">
          <h3>改类 · {rc.row.business_no}（v{rc.row.current_revision}）</h3>
          <label>从类别
            <select data-testid="reclass-from" value={rc.from} onChange={(e) => setRc({ ...rc, from: e.target.value })}>
              {(rc.row.cost_categories || []).map((c) => <option key={c.category} value={c.category}>{c.category}（{fmtCent(c.cent)}）</option>)}
            </select>
          </label>
          <label>到类别
            <select data-testid="reclass-to" value={rc.to} onChange={(e) => setRc({ ...rc, to: e.target.value })}>
              <option value="">请选择</option>
              {cats.map((c) => <option key={c.id ?? c.name} value={c.name}>{c.name}</option>)}
            </select>
          </label>
          <label>金额（元）<input data-testid="reclass-amount" value={rc.amount} onChange={(e) => setRc({ ...rc, amount: e.target.value })} /></label>
          <label>原因<input data-testid="reclass-reason" value={rc.reason} onChange={(e) => setRc({ ...rc, reason: e.target.value })} /></label>
          <div className="row">
            <button className="primary" data-testid="reclass-submit" onClick={doRc}>确认改类</button>
            <button onClick={() => setRc(null)}>取消</button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function LedgerPage() {
  return <Suspense fallback={<div className="wrap">加载中…</div>}><LedgerInner /></Suspense>;
}
