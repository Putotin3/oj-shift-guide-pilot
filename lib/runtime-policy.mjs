export const MINIMUM_NODE_VERSION = '24.21.0';

export function isSupportedRuntime(version = process.versions.node) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const [major, minor] = version.split('.').map(Number);
  return major === 24 && minor >= 21;
}

export function assertSupportedRuntime() {
  if (!isSupportedRuntime()) throw new Error(`GuidePay requires Node ${MINIMUM_NODE_VERSION} or a newer Node 24 patch/minor; found ${process.versions.node}. Use the project launcher or update Node.`);
}
