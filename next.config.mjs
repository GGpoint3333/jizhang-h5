import { assertSupportedNodeVersion } from './lib/node-runtime.mjs';

assertSupportedNodeVersion();

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  serverExternalPackages: [],
};
export default nextConfig;
