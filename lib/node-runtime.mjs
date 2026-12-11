export function assertSupportedNodeVersion(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  if (major > 22 || (major === 22 && minor >= 16)) return;

  throw new Error(`工程记账 H5 需要 Node.js 22.16 或更高版本，当前版本为 ${version}。`);
}
