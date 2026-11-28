import { evaluateRecord } from "./evaluate-record.js";
import { isLegacyNode } from "./pg-version.js";

function cloneChange(change) {
  return {
    ...change,
    originChain: [...(change.originChain ?? [])],
    originStrippedAt: change.originStrippedAt,
  };
}

function forwardChange(change, receiverNodeId, receiverNode) {
  const forwarded = cloneChange(change);
  if (isLegacyNode(receiverNode)) {
    // 旧版本节点无法维护 origin，转发后变更看起来像本地诞生的新变更。
    forwarded.originId = undefined;
    forwarded.originChain = [];
    forwarded.originStrippedAt = receiverNodeId;
  } else {
    forwarded.originChain = [...forwarded.originChain, receiverNodeId];
  }
  return forwarded;
}

// 在给定拓扑上离线重放所有事务与重放事件，逐跳计算每条记录的接受/丢弃结果。
export function simulate(input) {
  const {
    nodes = [],
    subscriptions = [],
    transactions = [],
    rules = [],
    replayEvents = [],
    maxHops = 64,
  } = input;

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  for (const node of nodes) {
    if (!nodeById.has(node.id)) {
      throw new Error(`重复的节点 ID: ${String(node.id)}`);
    }
  }
  for (const sub of subscriptions) {
    if (!nodeById.has(sub.from) || !nodeById.has(sub.to)) {
      throw new Error(`订阅 ${String(sub.id)} 引用了拓扑中不存在的节点`);
    }
  }

  const appliedKeysByNode = new Map(nodes.map((node) => [node.id, []]));
  const queue = [];

  for (const txn of transactions) {
    if (!nodeById.has(txn.originNodeId)) {
      throw new Error(`事务 ${String(txn.txnId)} 的诞生节点不存在: ${String(txn.originNodeId)}`);
    }
    for (const change of txn.changes) {
      const localApplied = appliedKeysByNode.get(txn.originNodeId);
      if (!localApplied.includes(change.recordKey)) {
        localApplied.push(change.recordKey);
      }
      const seeded = cloneChange({ ...change, originId: change.originId ?? txn.originNodeId });
      for (const sub of subscriptions.filter((item) => item.from === txn.originNodeId)) {
        queue.push({
          receiverNodeId: sub.to,
          subscriptionId: sub.id,
          change: cloneChange(seeded),
          hops: 1,
          path: [txn.originNodeId, sub.to],
        });
      }
    }
  }

  for (const event of replayEvents) {
    if (!nodeById.has(event.nodeId)) {
      throw new Error(`重放事件的节点不存在: ${String(event.nodeId)}`);
    }
    queue.push({
      receiverNodeId: event.nodeId,
      subscriptionId: event.subscriptionId,
      change: {
        recordKey: event.recordKey,
        originId: event.originId,
        originChain: [...(event.originChain ?? [])],
        type: event.type,
        relation: event.relation,
        lsn: event.lsn ?? null,
      },
      hops: 1,
      path: [event.nodeId],
      replay: true,
      replayEventId: event.eventId,
      recordKey: event.recordKey,
    });
  }

  const decisions = [];
  const loopPaths = [];
  const hopsLimitErrors = [];
  const rememberLoop = (path) => {
    const signature = path.join(" -> ");
    if (!loopPaths.some((item) => item.path.join(" -> ") === signature)) {
      loopPaths.push({ path: [...path] });
    }
  };

  while (queue.length > 0) {
    const message = queue.shift();
    const { receiverNodeId, subscriptionId, change } = message;

    if (message.hops > maxHops) {
      hopsLimitErrors.push({ recordKey: change.recordKey, path: [...message.path], maxHops });
      continue;
    }

    const result = evaluateRecord({
      change,
      receiverNodeId,
      subscriptionId,
      nodes,
      rules,
      replayEvent: message.replay ? message : null,
      appliedKeys: appliedKeysByNode.get(receiverNodeId),
    });
    result.txnId = change.txnId ?? null;
    result.hops = message.hops;
    result.path = [...message.path];
    if (message.replayEventId) {
      result.replayEventId = message.replayEventId;
    }
    decisions.push(result);
    if (result.loopPath) {
      rememberLoop(result.loopPath);
    }

    if (result.decision !== "accept") {
      continue;
    }

    const applied = appliedKeysByNode.get(receiverNodeId);
    if (!applied.includes(change.recordKey)) {
      applied.push(change.recordKey);
    }

    if (result.loop || result.conflict) {
      // 回环记录被错误接受，或节点重复应用产生唯一键冲突时，
      // 再次转发只会让同一个回环无限重复，停止扩散；
      // 旧节点首次接受（尚未冲突）仍继续转发，以便暴露下游问题。
      continue;
    }

    const receiverNode = nodeById.get(receiverNodeId);
    const forwarded = forwardChange(change, receiverNodeId, receiverNode);
    for (const sub of subscriptions.filter((item) => item.from === receiverNodeId)) {
      queue.push({
        receiverNodeId: sub.to,
        subscriptionId: sub.id,
        change: cloneChange(forwarded),
        hops: message.hops + 1,
        path: [...message.path, sub.to],
      });
    }
  }

  const misapplied = decisions.filter((item) => item.misapplied);
  const summary = {
    totalArrivals: decisions.length,
    accepted: decisions.filter((item) => item.decision === "accept").length,
    dropped: decisions.filter((item) => item.decision === "drop").length,
    misapplied: misapplied.length,
    conflicts: decisions.filter((item) => item.conflict).length,
    loops: loopPaths.length,
  };

  return { decisions, loopPaths, misapplied, hopsLimitErrors, summary };
}
