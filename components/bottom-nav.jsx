"use client";
// 底部固定导航（V4.0 四项：首页 / 账本 / 项目 / 我的，图标+文字）。
// 项目从 localStorage『jz-project』读取，并监听首页写入的 change 事件，保证链接带项目。
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

export default function BottomNav() {
  const pathname = usePathname();
  const sp = useSearchParams();
  const urlPid = sp.get("project") || "";
  const [pid, setPid] = useState("");
  useEffect(() => {
    // m21307 §8：URL 参数只代表「这次进来时」的项目；用户在页内切项目会广播 jz-project 并写
    // localStorage，此时以 localStorage 为准，否则底栏会停在旧项目（工单问题①根因）。
    const read = (fromBroadcast) => {
      const saved = typeof window !== "undefined" ? localStorage.getItem("jz-project") || "" : "";
      setPid(fromBroadcast ? (saved || urlPid) : (urlPid || saved));
    };
    read(false);
    if (typeof window !== "undefined") {
      const onSwitch = () => read(true);
      window.addEventListener("jz-project", onSwitch);
      return () => window.removeEventListener("jz-project", onSwitch);
    }
  }, [pathname, urlPid]);
  const q = pid ? `?project=${pid}` : "";
  const items = [
    { href: "/home", label: "首页", ic: "🏠", match: ["/home", "/"] },
    { href: `/ledger${q}`, label: "账本", ic: "📒", match: ["/ledger"] },
    { href: `/projects${q}`, label: "项目", ic: "📁", match: ["/projects"] },
    { href: "/me", label: "我的", ic: "👤", match: ["/me"] },
  ];
  return (
    <nav className="bottomnav" aria-label="底部导航" data-testid="bottomnav">
      {items.map((it) => {
        const active = it.match.some((m) => pathname === m || pathname?.startsWith(m));
        return (
          <a key={it.label} href={it.href} className={active ? "active" : ""} aria-current={active ? "page" : undefined}>
            <span className="ic" aria-hidden="true">{it.ic}</span>
            <span>{it.label}</span>
          </a>
        );
      })}
    </nav>
  );
}