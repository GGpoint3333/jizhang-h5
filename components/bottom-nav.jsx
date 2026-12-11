"use client";
// 工作台、快速记账和个人页共用固定导航。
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
      let saved = "";
      try { saved = localStorage.getItem("jz-project") || ""; } catch {}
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
    { href: `/v2${q}`, label: "工作台", ic: "▤", match: ["/v2"] },
    { href: `/v2${q}#screen-2`, label: "记账", ic: "+", match: [], quick: true },
    { href: "/me", label: "我的", ic: "👤", match: ["/me"] },
  ];
  return (
    <nav className="bottomnav" aria-label="底部导航" data-testid="bottomnav">
      {items.map((it) => {
        const active = it.match.some((m) => pathname === m || pathname?.startsWith(m));
        return (
          <a key={it.label} href={it.href} className={active ? "active" : ""} aria-current={active ? "page" : undefined}
            aria-label={it.quick ? it.label : undefined}
            onClick={it.quick ? (event) => {
              if (pathname !== "/v2" || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              window.history.replaceState(window.history.state, "", it.href);
              window.dispatchEvent(new Event("v2-draft-nav"));
              window.scrollTo(0, 0);
            } : undefined}>
            <span className={it.quick ? "shark-fab" : "ic"} aria-hidden="true">{it.ic}</span>
            <span className={it.quick ? "shark-dock-label" : undefined}>{it.label}</span>
          </a>
        );
      })}
    </nav>
  );
}
