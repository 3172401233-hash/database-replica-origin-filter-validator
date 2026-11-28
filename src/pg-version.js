// PostgreSQL 版本能力判定（纯离线模拟，不连接数据库）。
// 旧版本节点（major < 12）无法使用 origin 过滤，也不会保留 origin 元数据。

export const MIN_FILTER_MAJOR = 12;

export function parseVersion(version) {
  if (typeof version === "number") {
    return { major: Math.trunc(version), minor: 0 };
  }
  const match = String(version ?? "").trim().match(/^(\d+)(?:\.(\d+))?/);
  if (!match) {
    throw new Error(`无法解析的 PostgreSQL 版本号: ${String(version)}`);
  }
  return { major: Number(match[1]), minor: Number(match[2] ?? 0) };
}

export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (left.major !== right.major) {
    return left.major - right.major;
  }
  return left.minor - right.minor;
}

export function isLegacyNode(node) {
  if (node?.legacy === true) {
    return true;
  }
  if (node?.legacy === false) {
    return false;
  }
  return parseVersion(node?.version ?? MIN_FILTER_MAJOR).major < MIN_FILTER_MAJOR;
}

export function supportsOriginFilter(node) {
  return !isLegacyNode(node);
}
