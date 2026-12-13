"use client";
import { SessionProvider } from "./shared.jsx";

export default function ClientLayout({ children }) {
  return <SessionProvider>{children}</SessionProvider>;
}
