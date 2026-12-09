import "./globals.css";
import ClientLayout from "../components/client-layout.jsx";

export const metadata = {
  title: "工程记账",
  description: "内部工程收支记账 H5",
};

export const viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }) {
  return (
    <html lang="zh-CN">
      <body><ClientLayout>{children}</ClientLayout></body>
    </html>
  );
}
