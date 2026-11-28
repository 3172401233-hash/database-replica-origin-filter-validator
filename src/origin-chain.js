// origin 链构造与回环检测。
// origin 链按变更实际经过的节点排列：[诞生节点, ..., 转发节点]。

export function buildOriginChain(change) {
  const chain = [];
  const push = (nodeId) => {
    if (nodeId !== undefined && nodeId !== null && nodeId !== "" && !chain.includes(nodeId)) {
      chain.push(nodeId);
    }
  };
  push(change?.originId);
  for (const nodeId of change?.originChain ?? []) {
    push(nodeId);
  }
  return chain;
}

export function findLoopPath(change, receiverNodeId) {
  const chain = buildOriginChain(change);
  const loopIndex = chain.indexOf(receiverNodeId);
  if (loopIndex === -1) {
    return null;
  }
  return [...chain.slice(loopIndex), receiverNodeId];
}

export function hasOriginLoop(change, receiverNodeId) {
  return findLoopPath(change, receiverNodeId) !== null;
}
