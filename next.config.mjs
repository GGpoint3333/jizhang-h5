import { assertSupportedNodeVersion } from './lib/node-runtime.mjs';

assertSupportedNodeVersion();

/** @type {import('next').NextConfig} */
const nextConfig = {
  webpack(config, { buildId, webpack }) {
    config.plugins.push(new webpack.DefinePlugin({ 'process.env.NEXT_PUBLIC_BUILD_ID': JSON.stringify(buildId) }));
    return config;
  },
  poweredByHeader: false,
  reactStrictMode: true,
  serverExternalPackages: [],
};
export default nextConfig;
