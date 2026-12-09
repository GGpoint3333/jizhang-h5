import { NextResponse } from 'next/server';
// 试点开关开启后，旧业务 API 不得绕过 v2 的行/字段授权。认证与试点配置仍可用。
export function middleware(request) {
  if (process.env.JIZHANG_V2_ENABLED!=='1') return NextResponse.next();
  const path=request.nextUrl.pathname;
  if (!path.startsWith('/api/')) return NextResponse.next();
  if (['/api/v2','/api/v2/audio','/api/v2/attachment','/api/v2/export','/api/auth','/api/me','/api/users','/api/admin'].includes(path)) return NextResponse.next();
  return NextResponse.json({error:'V2_LEGACY_DISABLED'},{status:403});
}
export const config={matcher:'/api/:path*'};
