"use client";
import { SessionProvider, useSession } from "./shared.jsx";
import BottomNav from "./bottom-nav.jsx";
import { usePathname } from "next/navigation";

function Shell({ children }) {
  const { user, loaded } = useSession();
  const pathname = usePathname();
  const isLogin = pathname === "/";
  return (
    <>
      {children}
      {loaded && user && !isLogin ? <BottomNav /> : null}
    </>
  );
}

export default function ClientLayout({ children }) {
  return (
    <SessionProvider>
      <Shell>{children}</Shell>
    </SessionProvider>
  );
}