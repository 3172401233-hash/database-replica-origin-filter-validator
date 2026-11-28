import { isLegacyNode } from "./pg-version.js";

// 根据重放结果生成有序修复计划。顺序遵循操作依赖：
// 必须先停订阅、升级旧节点、补齐 origin 与过滤规则、清理冲突数据，最后才能恢复复制。
export function buildRepairOrder({ nodes = [], rules = [], simulationResult }) {
  const misapplied = simulationResult?.misapplied ?? [];
  if (misapplied.length === 0) {
    return [];
  }

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const steps = [];
  let order = 1;
  const push = (action, targetType, target, description, recordKeys = []) => {
    steps.push({
      order: order++,
      action,
      targetType,
      target,
      description,
      recordKeys: [...new Set(recordKeys)],
    });
  };

  const affectedNodeIds = [...new Set(misapplied.map((item) => item.receiverNodeId))].sort();
  const affectedSubscriptionIds = [...new Set(misapplied.map((item) => item.subscriptionId))].sort();

  for (const subscriptionId of affectedSubscriptionIds) {
    push(
      "pause-subscription",
      "subscription",
      subscriptionId,
      `暂停订阅 ${String(subscriptionId)}，阻止回环记录继续被应用`,
      misapplied.filter((item) => item.subscriptionId === subscriptionId).map((item) => item.recordKey),
    );
  }

  const legacyNodeIds = affectedNodeIds.filter((nodeId) => isLegacyNode(nodeById.get(nodeId)));
  for (const nodeId of legacyNodeIds) {
    push(
      "upgrade-node",
      "node",
      nodeId,
      `将旧版本节点 ${String(nodeId)} 升级到支持 origin 过滤的版本（major >= 12）`,
      misapplied.filter((item) => item.receiverNodeId === nodeId).map((item) => item.recordKey),
    );
  }

  for (const nodeId of legacyNodeIds) {
    const origins = [
      ...new Set(
        misapplied
          .filter(
            (item) =>
              item.receiverNodeId === nodeId &&
              (item.originId || item.originStripped || item.originChain.length > 0),
          )
          .map((item) => item.originId ?? item.originChain[0] ?? null)
          .filter((originId) => originId !== null),
      ),
    ].sort();
    for (const originId of origins) {
      push(
        "create-replication-origin",
        "node",
        nodeId,
        `在节点 ${String(nodeId)} 上创建复制 origin ${String(originId)}（pg_replication_origin_create），恢复 origin 元数据追踪`,
        misapplied
          .filter(
            (item) =>
              item.receiverNodeId === nodeId &&
              (item.originId ?? item.originChain[0] ?? null) === originId,
          )
          .map((item) => item.recordKey),
      );
    }
  }

  const missingRules = new Map();
  const addMissingRule = (subscriptionId, originId, scope, recordKey) => {
    const key = `${subscriptionId}|${originId}|${scope}`;
    if (!missingRules.has(key)) {
      missingRules.set(key, { subscriptionId, origin: originId, scope, recordKeys: [] });
    }
    missingRules.get(key).recordKeys.push(recordKey);
  };

  for (const item of misapplied) {
    if (!item.loop || item.legacy) {
      continue;
    }
    if (item.reasons.includes("filter-rule-missing")) {
      addMissingRule(item.subscriptionId, item.originId, "all", item.recordKey);
    } else if (item.reasons.includes("ddl-filter-missing")) {
      addMissingRule(item.subscriptionId, item.originId, "ddl", item.recordKey);
    }
  }

  // 旧节点剥离 origin 后，下游现代节点检测不到回环，但其订阅仍应补齐过滤规则，
  // 升级完成并恢复 origin 元数据后即可拦截这类记录。
  for (const item of misapplied) {
    if (
      item.originStripped &&
      !item.legacy &&
      !legacyNodeIds.includes(item.receiverNodeId)
    ) {
      const inferredOrigin = item.originId ?? item.originChain[0];
      if (inferredOrigin) {
        addMissingRule(item.subscriptionId, inferredOrigin, "all", item.recordKey);
      }
    }
  }

  for (const nodeId of legacyNodeIds) {
    const legacyItem = misapplied.find((item) => item.receiverNodeId === nodeId);
    const inferredOrigin = legacyItem?.originId ?? legacyItem?.originChain?.[0];
    if (legacyItem && inferredOrigin) {
      addMissingRule(legacyItem.subscriptionId, inferredOrigin, "all", legacyItem.recordKey);
    }
  }

  for (const rule of [...missingRules.values()].sort((a, b) =>
    `${a.subscriptionId}${a.origin}${a.scope}`.localeCompare(`${b.subscriptionId}${b.origin}${b.scope}`),
  )) {
    const alreadyExists = rules.some(
      (item) =>
        item.subscriptionId === rule.subscriptionId &&
        item.origin === rule.origin &&
        (item.scope ?? "all") === rule.scope,
    );
    if (alreadyExists) {
      continue;
    }
    push(
      "add-filter-rule",
      "rule",
      `subscription:${rule.subscriptionId},origin:${rule.origin},scope:${rule.scope}`,
      `为订阅 ${String(rule.subscriptionId)} 增加 origin=${String(rule.origin)} 的${
        rule.scope === "all" ? "全量" : "DDL"
      }过滤规则`,
      rule.recordKeys,
    );
  }

  const conflictKeys = [
    ...new Set(misapplied.filter((item) => item.conflict).map((item) => item.recordKey)),
  ].sort();
  for (const recordKey of conflictKeys) {
    push(
      "resolve-conflict",
      "record",
      recordKey,
      `清理重复应用的记录 ${String(recordKey)}，消除唯一键冲突并人工核对数据一致性`,
      [recordKey],
    );
  }

  for (const subscriptionId of affectedSubscriptionIds) {
    push(
      "resume-subscription",
      "subscription",
      subscriptionId,
      `过滤规则与冲突修复完成后恢复订阅 ${String(subscriptionId)}`,
      misapplied.filter((item) => item.subscriptionId === subscriptionId).map((item) => item.recordKey),
    );
  }

  return steps;
}
