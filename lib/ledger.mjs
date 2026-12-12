// 账务服务：草稿→确认入账、分摊、调拨、专户、冲销、改类。
// 一切写路径：先查权 → 幂等键+载荷摘要 → BEGIN IMMEDIATE → 复验 → 同事务写事件/分录/审计。
// DDL 触发器（check_post 等）是第二道防线：本层构造的分录必须天然满足全部不变量。
import { createHash, randomBytes } from "node:crypto";
import { tx } from "./db.mjs";
import { units, money, apportion, manualSplit, lineCost, lineCostMilli, require, Reject } from "./money.mjs";
import { assertLines, effQty, normUnit } from "./pricing.mjs";
import { requireAction, requireProject, requireDomain, canPostAccount, audit, Denied } from "./v2-policy.mjs";

export function payloadHash(obj) {
  return createHash("sha256").update(JSON.stringify(obj, Object.keys(obj).sort())).digest("hex");
}
function newBusinessNo() { return "B" + Date.now().toString(36).toUpperCase() + randomBytes(3).toString("hex").toUpperCase(); }
function today() { return new Date().toISOString().slice(0, 10); }
function err(code) { const e = new Error(code); e.code = code; return e; }

// 幂等：同 request_key 同载荷 → 返回原事件；同键不同载荷 → KEY_CONFLICT
function replayOrConflict(db, requestKey, hash) {
  const prior = db.prepare("SELECT id,payload_hash,state,doc_id,revision FROM ledger_event WHERE request_key=?").get(requestKey);
  if (!prior) return null;
  if (prior.payload_hash !== hash) throw err("KEY_CONFLICT");
  return prior;
}

function nextRevision(db, docId) {
  const r = db.prepare("SELECT coalesce(max(revision),0)+1 AS n FROM ledger_event WHERE doc_id=? AND state='posted'").get(docId);
  return r.n;
}

function insertEvent(db, { docId, projectId, revision, kind, businessDate, entryDomain = "other", requestKey, hash, actorId, reverses = null, draftId = null, draftSlot = "main", payee = null, isPrepay = 0 }) {
  // m21307 §16：draft_id 由草稿确认写入，配合唯一索引 uniq_event_draft(draft_id, draft_slot)
  // 保证「同一草稿的同一笔业务最多入账一次」，即使调用方换了不同 requestKey 并发确认也挡得住
  // （request_key 只按 key 去重）。§11 一句话多笔业务用不同 slot 区分，各入账一次。
  // m24193 ④：payee 单独存「实际收款方」，与付款发生日（business_date）、被偿还原单（payment_link）分开。
  const info = db.prepare(
    "INSERT INTO ledger_event(doc_id,project_id,revision,kind,state,business_date,entry_domain,request_key,payload_hash,actor_id,reverses,draft_id,draft_slot,payee,is_prepay) VALUES(?,?,?,?, 'draft',?,?,?,?,?,?,?,?,?,?)"
  ).run(docId, projectId, revision, kind, businessDate, entryDomain, requestKey, hash, actorId, reverses, draftId, draftSlot || "main", payee || null, isPrepay ? 1 : 0);
  return Number(info.lastInsertRowid);
}
function postEvent(db, eventId) {
  db.prepare("UPDATE ledger_event SET state='posted', posted_at=CURRENT_TIMESTAMP WHERE id=?").run(eventId);
}

function categoryByName(db, projectId, name) {
  if (name === "待分类") return unclassifiedId(db, projectId);
  const row = db.prepare("SELECT id FROM category WHERE project_id=? AND (name=? OR code=?)").get(projectId, name, name);
  if (!row) throw err("CATEGORY");
  return Number(row.id);
}
function unclassifiedId(db, projectId) {
  let row = db.prepare("SELECT id FROM category WHERE project_id=? AND code='unclassified'").get(projectId);
  if (!row) {
    const info = db.prepare("INSERT INTO category(project_id,code,name) VALUES(?,'unclassified','待分类')").run(projectId);
    return Number(info.lastInsertRowid);
  }
  return Number(row.id);
}

// 自动归类：手选优先；规则唯一命中→归类；无/多命中→待分类。返回 {categoryId, method, ruleId, matched}
export function classify(db, projectId, { category, description = "", counterparty = "" }) {
  if (category) return { categoryId: categoryByName(db, projectId, category), method: "manual", ruleId: null, matched: null };
  const rules = db.prepare("SELECT id,category_id,match_field,match_value FROM class_rule WHERE project_id=? AND enabled=1").all(projectId);
  const hits = rules.filter((r) => {
    const text = r.match_field === "description" ? description : counterparty;
    return text && r.match_value && text.includes(r.match_value);
  });
  const distinct = [...new Set(hits.map((h) => h.category_id))];
  if (distinct.length === 1) return { categoryId: distinct[0], method: "rule", ruleId: hits[0].id, matched: hits[0].match_value };
  return { categoryId: unclassifiedId(db, projectId), method: "unclassified", ruleId: null, matched: null };
}

// 写分摊组（cost/payment）。lines: [{key, categoryId, cent, weight?}]
function writeAllocation(db, { projectId, eventId, basis, totalCent, method, ruleId = null, lines }) {
  const info = db.prepare("INSERT INTO allocation(project_id,event_id,basis,total_cent,method,rule_id) VALUES(?,?,?,?,?,?)")
    .run(projectId, eventId, basis, totalCent, method, ruleId);
  const gid = Number(info.lastInsertRowid);
  for (const l of lines) {
    db.prepare("INSERT INTO allocation_line(group_id,project_id,line_key,category_id,amount_cent,weight) VALUES(?,?,?,?,?,?)")
      .run(gid, projectId, l.key, l.categoryId, l.cent, l.weight ?? null);
  }
  return gid;
}

// 业务域从明细推断（不能只信客户端）：有材料行→material；工种/工时→labor/machine；否则 other。
export function inferDomain(input) {
  if (input.items && input.items.length > 0) return "material";
  if (input.labor) return "labor";
  if (input.machine) return "machine";
  return input.entryDomain || "other";
}

// 材料明细合计校验（工单 m03650 追加整改）：凡有「数量×进货单价」可算的明细行，
// 其进货行成本合计必须等于整笔成本金额，否则拒绝入账（拦截「单价误当总成本」这类错单）。
// 只统计同时给出数量与进货单价的明细行；一句里没有进货单价的（如防堵网只给结算单价）不参与，故不误伤。
// m10325 P0②：金额按「计价数量 × 单价」算（有 priced_qty 用计价数量），并校验计价单位是否错配；
// 规则集中在 lib/pricing.mjs，与草稿卡共用同一套计算与校验（单一真源）。
export function assertItemCostMatches(items, costCent) {
  if (!items || items.length === 0) return;
  assertLines(items, costCent);
}

// 人工/机械明细合计校验（P0① 串栏拦截）：凡「数量×成本单价」可算，其合计必须等于整笔成本金额，否则拒绝入账。
export function assertLaborCostMatches(labor, machine, costCent) {
  const x = labor || machine;
  if (!x || x.qty == null) return;
  if (machine) {
    const duration = x.unit === "时" || x.unit === "小时" ? "小时" : x.unit;
    const priceUnit = x.price_unit ?? x.priceUnit;
    const normalizedPrice = priceUnit === "时" ? "小时" : priceUnit;
    if (duration && normalizedPrice && duration !== normalizedPrice) throw err("UNIT_MISMATCH");
  }
  const workdayPricing = x.price_unit === "工日" || x.priceUnit === "工日";
  const workdayQty = x.workday_qty ?? x.workdayQty;
  if (workdayPricing && workdayQty == null) return; // 人数不是工日数；总成本须由明示人工费确定
  const q = units(workdayPricing ? workdayQty : x.qty);
  const b = (x.buy_unit != null) ? units(x.buy_unit) : ((x.buyUnit != null) ? units(x.buyUnit) : null);
  if (b == null || q == null) return; // 没给成本单价/可核对数量则不参与校验（与材料口径一致）
  const sum = lineCost(q, b);
  if (sum !== costCent) throw err("LINE_SUM");
}

function writeCategorizedCost(db, input, projectId, eventId, costCent) {
  const insert = db.prepare(`INSERT INTO item_line(
    event_id,item_name,spec,unit,qty_hundredth,buy_unit_cent,line_cost_cent,line_settle_cent,
    recipient,category_id,buy_unit_milli,settle_unit_milli,work_part,shift_note,is_zero_memo
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const category = db.prepare('SELECT id FROM category WHERE project_id=? AND name=? AND is_cost_category=1');
  for (const line of input.items) {
    const qty = units(line.qty);
    const cost = units(line.buy_amount);
    const buy = line.buy_unit == null ? null : units(line.buy_unit);
    const buyMilli = line.buyUnitMilli ?? (buy != null && buy <= 90071992547409 ? buy * 100 : null);
    const settle = line.settle_amount == null ? null : units(line.settle_amount);
    if (buyMilli != null) require(lineCostMilli(qty, buyMilli) === cost, 'LINE_SUM');
    if (line.settleUnitMilli != null) require(lineCostMilli(qty, line.settleUnitMilli) === settle, 'LINE_SUM');
    require((cost === 0 || settle === 0) === line.isZeroMemo, 'ZERO_MEMO_CONFIRMATION');
    const c = category.get(projectId, line.categoryName);
    require(c, 'CATEGORY');
    insert.run(eventId, line.item_name, line.spec ?? null, line.unit, qty, buy, cost, settle,
      line.recipient ?? null, c.id, buyMilli, line.settleUnitMilli, line.workPart, line.shiftNote, Number(line.isZeroMemo));
  }
  const groups = db.prepare(`SELECT category_id, SUM(line_cost_cent) AS cent
    FROM item_line WHERE event_id=? GROUP BY category_id ORDER BY category_id`).all(eventId);
  require(groups.length && groups.reduce((sum, group) => sum + group.cent, 0) === costCent, 'LINE_SUM');
  writeAllocation(db, {
    projectId, eventId, basis: 'cost', totalCent: costCent, method: 'manual',
    lines: groups.map((row) => ({ key: String(row.category_id), categoryId: row.category_id, cent: row.cent })),
  });
}

// ── 普通流水：expense / income / cost_only / pay_only ─────────────────────────
// input: {projectId, businessDate, direction:'out'|'in', amount:'20.00', accountId,
//         description, counterparty?, location?, category?, split?{name:'60.00'}, weights?{name:1},
//         cost?:'100.00', costSplit?, items?:[{name,spec?,unit?,qty?,buyUnit?,settleUnit?,recipient?,location?}],
//         labor?:{workType,qty}, machine?:{hours,shifts}, refSettle?, lot?:{kind,lotId,counterparty},
//         requestKey, sourceRowId?}
export function postEntry(db, user, input) {
  require(typeof input.requestKey === "string" && input.requestKey.length > 0, "BAD_INPUT");
  const hash = input.categorizedLines
    ? payloadHash({ ...input, items: JSON.stringify(input.items) })
    : payloadHash(input);
  const prior = replayOrConflict(db, input.requestKey, hash);
  if (prior) return { replay: true, eventId: prior.id, docId: prior.doc_id, state: prior.state };

  const projectId = Number(input.projectId);
  requireProject(db, user, projectId);
  const domain = inferDomain(input);
  requireDomain(db, user, domain);

  const amountCent = units(input.amount);
  const categorized = input.categorizedLines === true;
  if (categorized) {
    require(user._v2Authorized === true && input.kind === 'cost_only' && input.direction === 'out'
      && input.items?.length && !input.split && !input.weights && !input.costSplit, 'BAD_INPUT');
  }
  const fundedBond = user._v2Authorized === true && input.fundedBond === true
    && input.kind === 'cost_only' && input.direction === 'out' && amountCent === 0;
  require(amountCent > 0 || categorized || fundedBond, "AMOUNT");
  const businessDate = input.businessDate || today();
  require(/^\d{4}-\d{2}-\d{2}$/.test(businessDate), "BAD_INPUT");

  const hasCash = input.kind !== "cost_only";
  // 收入方向由 kind/direction 任一明确信号确定，旧客户端或混合模型给出矛盾组合时
  // 不得写成 expense 的负现金；opening 是独立的期初入账类型，不能被改写成收入。
  const kind = input.kind === "opening"
    ? "opening"
    : (input.kind === "income" || input.direction === "in"
      ? "income"
      : (input.kind || "expense"));
  const hasCost = kind !== "pay_only" && kind !== "income" && input.direction !== "in";
  require(["expense", "income", "cost_only", "pay_only", "opening"].includes(kind), "BAD_INPUT");

  let accountId = null;
  if (kind !== "cost_only") {
    accountId = Number(input.accountId);
    if (!canPostAccount(db, user, projectId, accountId)) throw new Denied("ACCOUNT");
  }

  // 专户（advance/recovery 单独走 postLot）
  const costCent = hasCost ? units(input.cost ?? input.amount) : 0;
  // 材料明细合计校验（应在任何写库前拦截，保证错单不落账）；只对确认成本的 kind 生效
  if (hasCost && !categorized) {
    assertItemCostMatches(input.items, costCent);
    // 人工/机械成本校验（P0① 串栏拦截）：qty×成本单价 可算时，必须等于整笔成本。
    assertLaborCostMatches(input.labor, input.machine, costCent);
  }

  return tx(db, () => {
    // 切账检查：已启用项目截止日及以前只查档（DDL 亦强制）；期初 opening 例外（DDL cutover_post 单独校验）
    const cutoff = db.prepare("SELECT cutoff_date FROM migration_cutover WHERE project_id=? LIMIT 1").get(projectId);
    if (cutoff && kind !== "opening" && businessDate <= cutoff.cutoff_date) throw err("ARCHIVED_DATE");

    // 同批次重复导入不重复入账（DDL no_repost_source 亦强制）
    if (input.sourceRowId) {
      const dup = db.prepare("SELECT doc_id FROM source_post WHERE source_id=?").get(Number(input.sourceRowId));
      if (dup) return { replay: true, docId: dup.doc_id, duplicateSource: true };
    }

    const docInfo = db.prepare("INSERT INTO business_doc(project_id,recorder,business_no,description,location,counterparty) VALUES(?,?,?,?,?,?)")
      .run(projectId, user.id, newBusinessNo(), input.description || "", input.location ?? null, input.counterparty ?? null);
    const docId = Number(docInfo.lastInsertRowid);
    if (input.sourceRowId) {
      db.prepare("INSERT INTO source_post(source_id,doc_id) VALUES(?,?)").run(Number(input.sourceRowId), docId);
      db.prepare("INSERT INTO doc_source(doc_id,source_id,purpose) VALUES(?,?,'origin')").run(docId, Number(input.sourceRowId));
    }
    let eventId;
    if (input.draftId != null) {
      // §16 防跨 requestKey 双写：先查该草稿该槽位是否已入账（唯一索引兜底，这里给出干净错误码）。
      // §11 一句话多笔业务用不同 draft_slot，同槽位重复确认仍被挡。
      const slot = input.draftSlot || "main";
      const already = db.prepare("SELECT id FROM ledger_event WHERE draft_id=? AND draft_slot=?").get(Number(input.draftId), slot);
      if (already) throw err("ALREADY_POSTED");
      eventId = insertEvent(db, { docId, projectId, revision: 1, kind, businessDate, entryDomain: domain, requestKey: input.requestKey, hash, actorId: user.id, draftId: Number(input.draftId), draftSlot: slot, payee: input.payee || input.recipient || null, isPrepay: input.isPrepay });
    } else {
      eventId = insertEvent(db, { docId, projectId, revision: 1, kind, businessDate, entryDomain: domain, requestKey: input.requestKey, hash, actorId: user.id, payee: input.payee || input.recipient || null, isPrepay: input.isPrepay });
    }

    if (kind !== "cost_only") {
      const signed = kind === "income" || kind === "opening" ? amountCent : -amountCent;
      db.prepare("INSERT INTO cash_line(event_id,project_id,account_id,amount_cent) VALUES(?,?,?,?)").run(eventId, projectId, accountId, signed);
    }

    let classification = null;
    // 付款拆分独立于成本拆分（验收工单A）：只要提供 split/weights，就按实付金额逐分校验；
    // pay_only 同样适用——纯付款不确认成本，但付款分类必须与现金同事务落账；Σ≠实付整笔拒绝。
    let payParts = null;
    if (kind !== "cost_only" && kind !== "income" && (input.split || input.weights)) {
      if (input.split) {
        const entries = Object.fromEntries(Object.entries(input.split).map(([name, v]) => [String(categoryByName(db, projectId, name)), v]));
        payParts = manualSplit(amountCent, entries);
      } else {
        const entries = Object.fromEntries(Object.entries(input.weights).map(([name, w]) => [String(categoryByName(db, projectId, name)), w]));
        payParts = apportion(amountCent, entries);
      }
    }
    if (categorized) {
      writeCategorizedCost(db, input, projectId, eventId, costCent);
    } else if (hasCost) {
      let costParts = null;
      if (!input.split && !input.weights) {
        classification = classify(db, projectId, input);
      }
      if (input.costSplit) {
        const entries = Object.fromEntries(Object.entries(input.costSplit).map(([name, v]) => [String(categoryByName(db, projectId, name)), v]));
        costParts = manualSplit(costCent, entries);
      } else if (payParts && costCent === amountCent) {
        costParts = payParts;
      } else if (!payParts) {
        costParts = { [String(classification.categoryId)]: costCent };
      } else {
        costParts = { [String(unclassifiedId(db, projectId))]: costCent };
      }
      const costLines = Object.entries(costParts).map(([cid, cent], i) => ({ key: String(i), categoryId: Number(cid), cent }));
      writeAllocation(db, { projectId, eventId, basis: "cost", totalCent: costCent, method: input.costSplit || input.split ? "manual" : input.weights ? "weight" : (classification?.method === "rule" ? "rule" : classification?.method === "manual" ? "manual" : "unclassified"), ruleId: classification?.ruleId ?? null, lines: costLines });
    }
    // 付款分摊 basis=payment（expense/pay_only）：有拆分按拆分落账；expense 无拆分按归类落账；pay_only 无拆分不落分摊。
    if (kind === "expense" || (kind === "pay_only" && payParts)) {
      const payLines = payParts
        ? Object.entries(payParts).map(([cid, cent], i) => ({ key: String(i), categoryId: Number(cid), cent }))
        : [{ key: "0", categoryId: classification ? classification.categoryId : unclassifiedId(db, projectId), cent: amountCent }];
      writeAllocation(db, { projectId, eventId, basis: "payment", totalCent: amountCent, method: payParts ? (input.split ? "manual" : "weight") : (classification?.method === "rule" ? "rule" : classification?.method === "manual" ? "manual" : "unclassified"), ruleId: classification?.ruleId ?? null, lines: payLines });
    }

    // 材料/人工/机械明细行。收入不是采购成本：即使旧客户端/被篡改 fields 仍带
    // cost/items/labor，也不得落出可按品名查询的“成本”或成本回执。
    if (hasCost && input.items && !categorized) {
      for (const it of input.items) {
        const qty = it.qty != null ? units(it.qty) : (it.qty_hundredth != null ? it.qty_hundredth : null);
        const buy = (it.buyUnit ?? it.buy_unit) != null ? units(it.buyUnit ?? it.buy_unit) : null;
        const settle = (it.settleUnit ?? it.settle_unit) != null ? units(it.settleUnit ?? it.settle_unit) : null;
        // 金额按「计价数量 × 单价」算（有计价数量用计价数量，否则用实物数量），与草稿卡同一规则。
        // 没有数量/单位时（「地磅安装，成本1000元，结算1600元」这类整包口径），
        // 退回原话给出的进货金额/结算金额——否则明细行金额为空，按品名查成本会返回 0.00。
        const eff = effQty(it);
        const buyAmt = it.buy_amount ?? it.buyAmount;
        const settleAmt = it.settle_amount ?? it.settleAmount;
        const lc = eff.cent != null && buy != null
          ? lineCost(eff.cent, buy)
          : (buyAmt != null && String(buyAmt).trim() !== "" ? units(buyAmt) : null);
        const ls = eff.cent != null && settle != null
          ? lineCost(eff.cent, settle)
          : (settleAmt != null && String(settleAmt).trim() !== "" ? units(settleAmt) : null);
        const pricedQtyCent = eff.priced ? eff.cent : null;
        db.prepare("INSERT INTO item_line(event_id,item_name,spec,unit,qty_hundredth,buy_unit_cent,settle_unit_cent,line_cost_cent,line_settle_cent,recipient,location,priced_qty_hundredth,priced_unit,price_unit) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
          .run(eventId, it.name ?? it.item_name, it.spec ?? null, it.unit ?? null, qty, buy, settle, lc, ls,
            it.recipient ?? null, it.location ?? null, pricedQtyCent,
            eff.priced ? (eff.unit || null) : null,
            normUnit(it.price_unit ?? it.priceUnit) || null);
      }
    }
    // m19642 §3①：整包成本落在「一笔 + 一个明细」时，明细行也要有成本，
    // 否则按品名查成本会返回 0.00（账本有 36 元、查账报 0 元）。
    if (!categorized && input.items?.length === 1 && costCent > 0) {
      db.prepare("UPDATE item_line SET line_cost_cent=? WHERE event_id=? AND line_cost_cent IS NULL AND (SELECT COUNT(*) FROM item_line WHERE event_id=?)=1")
        .run(costCent, eventId, eventId);
    }
    if (hasCost && (input.labor || input.machine)) {
      const x = input.labor || input.machine;
      // 人工/机械的成本单价×数量也应入库并可复核（P0①/P2⑤）：buy_unit_cent/settle_unit_cent/line_cost_cent/line_settle_cent。
      const workdayPricing = x.price_unit === "工日" || x.priceUnit === "工日";
      const workdayQty = x.workday_qty ?? x.workdayQty;
      const lq = workdayPricing && workdayQty != null
        ? units(workdayQty)
        : (x.qty != null ? units(x.qty) : (x.shifts != null ? units(x.shifts) : null));
      const lbu = (x.buy_unit != null) ? units(x.buy_unit) : ((x.buyUnit != null) ? units(x.buyUnit) : null);
      const lsu = (x.settle_unit != null) ? units(x.settle_unit) : ((x.settleUnit != null) ? units(x.settleUnit) : null);
      const llc = lq != null && lbu != null && !(workdayPricing && workdayQty == null)
        ? lineCost(lq, lbu)
        : (costCent != null && costCent > 0 ? costCent : null);
      // m21307 §10/§24-D：结算侧可以给「单价」（2人×260）也可以直接给「参考额总额」（一口价 520/600）。
      // 旧代码只认 settle_unit，导致 parse 抽出的 settle_amount/refSettle 整包参考额不落 line_settle_cent，
      // 明细有 2人×260=520 却查不到参考额。优先用字面总额，没有才由单价×数量算。
      const lsa = (x.settle_amount != null) ? units(x.settle_amount)
        : (x.settleAmount != null) ? units(x.settleAmount)
          : (input.refSettle != null && input.refSettle !== "") ? units(input.refSettle) : null;
      const lls = lsa != null ? lsa : (lq != null && lsu != null ? lineCost(lq, lsu) : null);
      db.prepare("INSERT INTO item_line(event_id,item_name,unit,qty_hundredth,buy_unit_cent,settle_unit_cent,line_cost_cent,line_settle_cent,recipient,extra_json) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(eventId, input.labor ? (x.workType || "人工") : "机械",
          workdayPricing ? "工日" : (input.labor ? "人" : "台班"),
          lq, lbu, lsu, llc, lls, input.recipient ?? null,
          JSON.stringify(input.labor ? { labor: x } : { machine: x }));
    }

    postEvent(db, eventId);
    audit(db, { requestId: input.requestKey, seq: 2, actorId: user.id, projectId, action: "entry", objectType: "business_doc", objectKey: String(docId), after: { kind, amountCent, businessDate, domain }, outcome: "ok" });
    const balance = kind !== "cost_only"
      ? db.prepare("SELECT coalesce(sum(amount_cent),0) AS n FROM posted_cash WHERE project_id=? AND account_id=?").get(projectId, accountId).n
      : null;
    // m21307 §12：草稿内附加付款入账后要能立刻把这笔现金行关联到被核销的原单，
    // 故回执带上本次事件的现金行 id（cost_only 无现金行为 null）。
    const cashLineId = kind === "cost_only" ? null
      : (db.prepare("SELECT id FROM cash_line WHERE event_id=?").get(eventId)?.id ?? null);
    return { replay: false, eventId, docId, cashLineId, businessNo: db.prepare("SELECT business_no FROM business_doc WHERE id=?").get(docId).business_no, kind, amountCent, accountDeltaCent: kind === "cost_only" ? 0 : (kind === "income" || kind === "opening" ? amountCent : -amountCent), accountBalanceCent: balance, classification };
  });
}

// ── 调拨：两端原子，−T/+T ─────────────────────────────────────────────────────
export function postTransfer(db, user, input) {
  require(typeof input.requestKey === "string" && input.requestKey.length > 0, "BAD_INPUT");
  const hash = payloadHash(input);
  const prior = replayOrConflict(db, input.requestKey, hash);
  if (prior) return { replay: true, eventId: prior.id, state: prior.state };
  const fromProject = Number(input.fromProject), toProject = Number(input.toProject);
  const fromAccount = Number(input.fromAccount), toAccount = Number(input.toAccount);
  const cent = units(input.amount);
  require(cent > 0, "AMOUNT");
  if (fromProject === toProject && fromAccount === toAccount) throw err("SAME_ACCOUNT");
  requireProject(db, user, fromProject);
  requireProject(db, user, toProject);
  if (!canPostAccount(db, user, fromProject, fromAccount) || !canPostAccount(db, user, toProject, toAccount)) throw new Denied("ACCOUNT");
  if (fromProject !== toProject) requireAction(db, user, "cross_transfer");
  const businessDate = input.businessDate || today();

  return tx(db, () => {
    const docInfo = db.prepare("INSERT INTO business_doc(project_id,recorder,business_no,description) VALUES(?,?,?,?)")
      .run(fromProject, user.id, newBusinessNo(), input.description || "账户调拨");
    const docId = Number(docInfo.lastInsertRowid);
    const eventId = insertEvent(db, { docId, projectId: fromProject, revision: 1, kind: "transfer", businessDate, requestKey: input.requestKey, hash, actorId: user.id, draftId: input.draftId, draftSlot: input.draftSlot });
    db.prepare("INSERT INTO cash_line(event_id,project_id,account_id,amount_cent) VALUES(?,?,?,?)").run(eventId, fromProject, fromAccount, -cent);
    db.prepare("INSERT INTO cash_line(event_id,project_id,account_id,amount_cent) VALUES(?,?,?,?)").run(eventId, toProject, toAccount, cent);
    postEvent(db, eventId);
    audit(db, { requestId: input.requestKey, seq: 2, actorId: user.id, projectId: fromProject, action: "transfer", objectType: "ledger_event", objectKey: String(eventId), after: { fromProject, fromAccount, toProject, toAccount, cent } });
    return { replay: false, eventId, docId, amountCent: cent };
  });
}

// ── 专户：保证金/借款 付出 advance、收回 recovery ─────────────────────────────
export function postLot(db, user, input) {
  require(typeof input.requestKey === "string" && input.requestKey.length > 0, "BAD_INPUT");
  const hash = payloadHash(input);
  const prior = replayOrConflict(db, input.requestKey, hash);
  if (prior) return { replay: true, eventId: prior.id, state: prior.state };
  const projectId = Number(input.projectId);
  requireProject(db, user, projectId);
  requireAction(db, user, "post_other");
  const op = input.op; // 'advance' | 'recovery'
  require(op === "advance" || op === "recovery", "BAD_INPUT");
  const kind = op === "advance" ? "advance" : "recovery";
  const cent = units(input.amount);
  require(cent > 0, "AMOUNT");
  const accountId = Number(input.accountId);
  if (!canPostAccount(db, user, projectId, accountId)) throw new Denied("ACCOUNT");
  const lotId = Number(input.lotId);
  const lot = db.prepare("SELECT id,kind,counterparty FROM receivable_lot WHERE id=? AND project_id=?").get(lotId, projectId);
  if (!lot) throw err("NOT_FOUND");
  const businessDate = input.businessDate || today();

  return tx(db, () => {
    if (op === "recovery") {
      const outstanding = db.prepare("SELECT coalesce(outstanding_cent,0) AS n FROM receivable_balance WHERE lot_id=?").get(lotId)?.n ?? 0;
      if (cent > outstanding) throw err("EXCESS_RETURN");
    }
    const docInfo = db.prepare("INSERT INTO business_doc(project_id,recorder,business_no,description,counterparty) VALUES(?,?,?,?,?)")
      .run(projectId, user.id, newBusinessNo(), input.description || (op === "advance" ? "保证金/借款付出" : "保证金/借款收回"), lot.counterparty);
    const docId = Number(docInfo.lastInsertRowid);
    const eventId = insertEvent(db, { docId, projectId, revision: 1, kind, businessDate, requestKey: input.requestKey, hash, actorId: user.id });
    const cashSign = op === "advance" ? -cent : cent;
    db.prepare("INSERT INTO cash_line(event_id,project_id,account_id,amount_cent) VALUES(?,?,?,?)").run(eventId, projectId, accountId, cashSign);
    db.prepare("INSERT INTO lot_line(project_id,event_id,lot_id,amount_cent) VALUES(?,?,?,?)").run(projectId, eventId, lotId, -cashSign);
    postEvent(db, eventId);
    audit(db, { requestId: input.requestKey, seq: 2, actorId: user.id, projectId, action: kind, objectType: "receivable_lot", objectKey: String(lotId), after: { cent, accountId } });
    const outstanding = db.prepare("SELECT coalesce(outstanding_cent,0) AS n FROM receivable_balance WHERE lot_id=?").get(lotId).n;
    return { replay: false, eventId, docId, kind, amountCent: cent, outstandingCent: outstanding };
  });
}

// ── 普通改类：即时生效，保留改前改后；仅本人（现场）或财务/主管理 ─────────────
export function reclass(db, user, input) {
  require(typeof input.requestKey === "string" && input.requestKey.length > 0, "BAD_INPUT");
  const hash = payloadHash(input);
  const prior = replayOrConflict(db, input.requestKey, hash);
  if (prior) return { replay: true, eventId: prior.id, state: prior.state };
  const targetEvent = Number(input.targetEvent);
  const ev = db.prepare("SELECT e.*, d.recorder FROM ledger_event e JOIN business_doc d ON d.id=e.doc_id WHERE e.id=? AND e.state='posted'").get(targetEvent);
  if (!ev) throw err("NOT_FOUND");
  requireProject(db, user, ev.project_id);
  if (user.role === "material" || user.role === "field") {
    requireAction(db, user, "classify_own");
    if (ev.recorder !== user.id) throw new Denied("OWN");
    requireDomain(db, user, ev.entry_domain);
  } else {
    requireAction(db, user, "classify");
  }
  if (db.prepare('SELECT 1 FROM schema_migration WHERE version=32').get()
    && db.prepare('SELECT 1 FROM item_line i JOIN ledger_event e ON e.id=i.event_id WHERE e.doc_id=? LIMIT 1').get(ev.doc_id)) {
    throw err('ITEM_RECLASS_REQUIRES_REVERSAL');
  }
  const cent = units(input.amount);
  require(cent > 0, "AMOUNT");
  // 版本控制（验收工单B）：调用方携带 expectedRevision 时须等于该单据当前最新 posted 版本，
  // 过期版本返回 VERSION(409)；同 requestKey 重试由上方 replayOrConflict 保证只生效一次。
  if (input.expectedRevision != null) {
    const cur = db.prepare("SELECT max(revision) AS r FROM ledger_event WHERE doc_id=? AND state='posted'").get(ev.doc_id);
    if (Number(input.expectedRevision) !== (cur?.r ?? 0)) throw err("VERSION");
  }
  const fromId = categoryByName(db, ev.project_id, input.from);
  const toId = categoryByName(db, ev.project_id, input.to);
  if (fromId === toId) throw err("SAME_CATEGORY");
  // 该单据该类别当前累计余额（含既往改类）必须足够（可部分改类）
  const src = db.prepare(
    "SELECT coalesce(sum(l.amount_cent),0) AS n FROM posted_allocation l WHERE l.doc_id=? AND l.basis='cost' AND l.category_id=?"
  ).get(ev.doc_id, fromId);
  if (!src || src.n < cent) throw err("SOURCE");

  return tx(db, () => {
    const revision = nextRevision(db, ev.doc_id);
    const eventId = insertEvent(db, { docId: ev.doc_id, projectId: ev.project_id, revision, kind: "reclass", businessDate: ev.business_date, entryDomain: ev.entry_domain, requestKey: input.requestKey, hash, actorId: user.id });
    writeAllocation(db, { projectId: ev.project_id, eventId, basis: "cost", totalCent: 0, method: "manual", lines: [
      { key: "from", categoryId: fromId, cent: -cent },
      { key: "to", categoryId: toId, cent },
    ] });
    postEvent(db, eventId);
    audit(db, { requestId: input.requestKey, seq: 2, actorId: user.id, projectId: ev.project_id, action: "reclass", objectType: "ledger_event", objectKey: String(targetEvent), before: { category: input.from, cent }, after: { category: input.to, cent }, reason: input.reason ?? null });
    return { replay: false, eventId, fromCent: -cent, toCent: cent };
  });
}

// ── 冲销（撤销）：镜像原分录；须审批的走 approval，这里供审批生效调用 ─────────
export function reverseEvent(db, actor, { targetEvent, requestKey, reason }) {
  const hash = payloadHash({ targetEvent, requestKey, reason, op: "reverse" });
  const prior = replayOrConflict(db, requestKey, hash);
  if (prior) return { replay: true, eventId: prior.id, state: prior.state };
  const ev = db.prepare("SELECT * FROM ledger_event WHERE id=? AND state='posted' AND kind<>'reverse'").get(targetEvent);
  if (!ev) throw err("NOT_FOUND");
  const already = db.prepare("SELECT id FROM ledger_event WHERE reverses=? AND state='posted'").get(targetEvent);
  if (already) throw err("ALREADY_REVERSED");
  return tx(db, () => {
    const revision = nextRevision(db, ev.doc_id);
    const eventId = insertEvent(db, { docId: ev.doc_id, projectId: ev.project_id, revision, kind: "reverse", businessDate: ev.business_date, entryDomain: ev.entry_domain, requestKey, hash, actorId: actor.id, reverses: targetEvent });
    for (const c of db.prepare("SELECT project_id,account_id,amount_cent FROM cash_line WHERE event_id=?").all(targetEvent)) {
      db.prepare("INSERT INTO cash_line(event_id,project_id,account_id,amount_cent) VALUES(?,?,?,?)").run(eventId, c.project_id, c.account_id, -c.amount_cent);
    }
    for (const l of db.prepare("SELECT project_id,lot_id,amount_cent FROM lot_line WHERE event_id=?").all(targetEvent)) {
      db.prepare("INSERT INTO lot_line(project_id,event_id,lot_id,amount_cent) VALUES(?,?,?,?)").run(l.project_id, eventId, l.lot_id, -l.amount_cent);
    }
    for (const a of db.prepare("SELECT id,basis,total_cent FROM allocation WHERE event_id=?").all(targetEvent)) {
      const lines = db.prepare("SELECT line_key,category_id,amount_cent FROM allocation_line WHERE group_id=?").all(a.id);
      writeAllocation(db, { projectId: ev.project_id, eventId, basis: a.basis, totalCent: -a.total_cent, method: "reversal", lines: lines.map((l) => ({ key: l.line_key, categoryId: l.category_id, cent: -l.amount_cent })) });
    }
    postEvent(db, eventId);
    audit(db, { requestId: requestKey, seq: 2, actorId: actor.id, projectId: ev.project_id, action: "reverse", objectType: "ledger_event", objectKey: String(targetEvent), reason });
    return { replay: false, eventId };
  });
}
