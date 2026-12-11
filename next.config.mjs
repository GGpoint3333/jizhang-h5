import { assertSupportedNodeVersion } from './lib/node-runtime.mjs';

assertSupportedNodeVersion();

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  serverExternalPackages: [],
};
export default nextConfig;
