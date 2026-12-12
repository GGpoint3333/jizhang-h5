'use client';
import { useEffect, useRef, useState } from 'react';
import { money, money4, units, units4 } from '../lib/money.mjs';

export function parseMoneyCent(raw, parse = units) {
  const s = String(raw ?? '').trim();
  if (!s) return { empty: true, valid: true, cent: null };
  try {
    return { empty: false, valid: true, cent: parse(s) };
  } catch {
    return { empty: false, valid: false, cent: null };
  }
}

/**
 * M07 统一金额输入组件（K02 / K03 / RG03）：
 * - 输入中间态全程保留原始字符串缓冲（如 "1"、"12."、"12.3"、"12.345"），不在 onChange 中改写或压平为 0
 * - 所有元/分转换共用 lib/money.mjs（无浮点 Number(x)*100）
 * - 失焦或有效值时同步整数分到父组件；非法态通知父组件禁用保存
 */
export default function MoneyInput({
  valueCent,
  onCommitCent,
  onValidityChange,
  unitPrice = false,
  nullable = true,
  allowZero = true,
  syncKey = 0,
  ariaLabel,
  placeholder,
  style,
  disabled = false,
  invalid = false,
}) {
  const format = unitPrice ? money4 : money;
  const [text, setText] = useState(() => (valueCent == null ? '' : format(valueCent)));
  const focusedRef = useRef(false);
  const lastCommittedRef = useRef(valueCent);
  const lastSyncKeyRef = useRef(syncKey);

  useEffect(() => {
    const keyChanged = syncKey !== lastSyncKeyRef.current;
    if (keyChanged || (!focusedRef.current && valueCent !== lastCommittedRef.current)) {
      lastSyncKeyRef.current = syncKey;
      lastCommittedRef.current = valueCent;
      setText(valueCent == null ? '' : format(valueCent));
      onValidityChange?.(false);
    }
  }, [valueCent, syncKey, onValidityChange, format]);

  const evaluateAndCommit = (raw) => {
    const res = parseMoneyCent(raw, unitPrice ? units4 : units);
    if (res.empty) {
      if (nullable) {
        lastCommittedRef.current = null;
        onCommitCent(null);
        onValidityChange?.(false);
      } else {
        onValidityChange?.(true);
      }
      return;
    }
    if (!res.valid || (!allowZero && res.cent === 0)) {
      onValidityChange?.(true);
      return;
    }
    lastCommittedRef.current = res.cent;
    onCommitCent(res.cent);
    onValidityChange?.(false);
  };

  return (
    <input
      aria-label={ariaLabel}
      aria-invalid={invalid}
      placeholder={placeholder}
      inputMode="decimal"
      style={style}
      disabled={disabled}
      value={text}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        evaluateAndCommit(raw);
      }}
      onBlur={() => {
        focusedRef.current = false;
        evaluateAndCommit(text);
      }}
    />
  );
}
