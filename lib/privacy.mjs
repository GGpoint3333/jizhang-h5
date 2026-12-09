// 出站脱敏：请求发送前把姓名/称呼/别名/自然人账户名替换为【人员N】等请求范围代号。
// 映射仅本地（person_alias + 本次请求动态分配）；不可脱敏→阻断外发，走本地表单。
// 禁止用后处理输出代替对输入的出站过滤。

function err(code) { const e = new Error(code); e.code = code; return e; }

// 收集本地受控敏感词：person_alias 全表 + 自然人账户名 + 用户显示名（非代号）。
// 长词优先替换；替换后复检不得残留任何敏感词（含被短词替换破坏的长词）。
export function sensitiveNames(db) {
  const names = new Set();
  for (const r of db.prepare("SELECT name FROM person_alias").all()) names.add(r.name);
  for (const r of db.prepare("SELECT name FROM cash_account WHERE kind='personal_managed'").all()) names.add(r.name);
  for (const r of db.prepare("SELECT display_name FROM app_user").all()) {
    // 显示名若已是代号（【人员N】/人员N/经管人A/主管理/老板/财务/材料员/施工员 等角色标签）不视为敏感；真实姓名才入集
    const roleLabels = /^(主管理|老板|财务|材料员|施工员|管理员)$/;
    if (!/^【?人员\d+】?$/.test(r.display_name) && !/^经管人[A-Z]$/.test(r.display_name) && !roleLabels.test(r.display_name)) names.add(r.display_name);
  }
  return [...names].filter((n) => n && n.length >= 2).sort((a, b) => b.length - a.length);
}

// 对一段文本做请求范围脱敏。返回 {text, map}。
// map: 原名→代号（仅本地保存）。按长度降序替换，避免短词破坏长词。
export function redactText(text, names, counter = { n: 0 }, map = {}) {
  let out = String(text ?? "");
  for (const name of names) {
    if (!out.includes(name)) continue;
    if (!map[name]) { counter.n += 1; map[name] = `【人员${counter.n}】`; }
    out = out.split(name).join(map[name]);
  }
  return { text: out, map };
}

// 出站载荷整体脱敏（问句/历史明细/附件OCR/追问/重试/工具结果统一入口）。
// 任何字符串字段都过滤；过滤后仍含敏感词→抛 REDACT_BLOCKED（阻断外发，走本地表单）。
export function redactPayload(payload, names) {
  const counter = { n: 0 };
  const map = {};
  const walk = (v) => {
    if (typeof v === "string") {
      const r = redactText(v, names, counter, map);
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const redacted = walk(payload);
  // 复检：出站文本不得残留任何敏感词
  const flat = JSON.stringify(redacted);
  for (const name of names) if (flat.includes(name)) throw err("REDACT_BLOCKED");
  return { redacted, map };
}

// 界面恢复：仅按本次用户权限把代号还原（本地操作，不出站）。
export function restoreText(text, map) {
  let out = String(text ?? "");
  for (const [name, code] of Object.entries(map)) out = out.split(code).join(name);
  return out;
}
