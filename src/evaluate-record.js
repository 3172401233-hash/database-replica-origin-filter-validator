import { isLegacyNode } from "./pg-version.js";
import { buildOriginChain, findLoopPath } from "./origin-chain.js";

const SCOPED_TYPES = new Set(["insert", "update", "delete", "truncate"]);

function normalizeScope(rule) {
  if (rule?.ddl === true) {
    return "ddl";
  }
  const scope = rule?.scope ?? "all";
  if (scope !== "all" && scope !== "dml" && scope !== "ddl") {
    throw new Error(`未知的过滤规则 scope: ${String(scope)}`);
  }
  return scope;
}

function ruleApplies(rule, change) {
  if (change.originId !== rule.origin) {
    return false;
  }
  const scope = normalizeScope(rule);
  if (scope === "all") {
    return true;
  }
  return scope === "ddl" ? change.type === "ddl" : SCOPED_TYPES.has(change.type);
}

function findFilterRule(rules, change, subscriptionId) {
  return (rules ?? []).find(
    (rule) => rule.subscriptionId === subscriptionId && ruleApplies(rule, change),
  );
}

// 判定一条变更记录在某个订阅端应被接受还是丢弃。
// 这是纯函数：所有状态都由输入参数给出，不访问任何数据库。
export function evaluateRecord({
  change,
  receiverNodeId,
  subscriptionId,
  nodes = [],
  rules = [],
  replayEvent = null,
  appliedKeys = [],
}) {
  const receiver = nodes.find((node) => node.id === receiverNodeId);
  if (!receiver) {
    throw new Error(`拓扑中不存在订阅端节点: ${String(receiverNodeId)}`);
  }

  const chain = buildOriginChain(change);
  const loopPath = findLoopPath(change, receiverNodeId);
  const loop = loopPath !== null;
  const legacy = isLegacyNode(receiver);
  const alreadyApplied = appliedKeys.includes(change.recordKey);
  const isReplay = replayEvent?.recordKey === change.recordKey;

  const reasons = [];
  let decision;
  let matchedRule = null;

  if (isReplay && alreadyApplied) {
    decision = "drop";
    reasons.push("replay-duplicate");
  } else if (loop) {
    reasons.push("origin-loop");
    matchedRule = findFilterRule(rules, change, subscriptionId);
    if (legacy) {
      decision = "accept";
      reasons.push("legacy-node-origin-unsupported");
    } else if (matchedRule) {
      decision = "drop";
      reasons.push("origin-filtered");
    } else {
      decision = "accept";
      const sameOriginRules = (rules ?? []).filter(
        (rule) => rule.subscriptionId === subscriptionId && rule.origin === change.originId,
      );
      const dmlRuleCoversDml = sameOriginRules.some((rule) =>
        ruleApplies(rule, { ...change, type: "insert" }),
      );
      reasons.push(
        change.type === "ddl" && dmlRuleCoversDml
          ? "ddl-filter-missing"
          : "filter-rule-missing",
      );
    }
  } else {
    decision = "accept";
    if (isReplay) {
      reasons.push("replay-reapply");
    } else if (legacy) {
      reasons.push("first-arrival", "legacy-node-origin-unsupported");
    } else {
      reasons.push("first-arrival");
    }
  }

  const conflict = decision === "accept" && alreadyApplied;

  // 非回环的首次到达本就应该接受；回环场景下正确行为是丢弃。
  // 旧节点丢失 origin 元数据时 loop 可能检测不到，但重复应用（alreadyApplied），
  // 或记录带有被旧节点剥离 origin 的标记，同样说明该记录本应被过滤，按错误应用处理。
  const originStripped = Boolean(change.originStrippedAt);
  const expectedDecision =
    loop || legacy || (originStripped && alreadyApplied) ? "drop" : "accept";
  const misapplied = decision !== expectedDecision;

  return {
    recordKey: change.recordKey,
    lsn: change.lsn ?? null,
    receiverNodeId,
    subscriptionId,
    originId: change.originId ?? null,
    originChain: chain,
    loop: Boolean(loop),
    loopPath,
    originStripped,
    type: change.type,
    relation: change.relation ?? null,
    legacy,
    replay: Boolean(isReplay),
    alreadyApplied,
    decision,
    expectedDecision,
    reasons,
    matchedRule: matchedRule ? { ...matchedRule } : null,
    conflict,
    conflictType: conflict ? "unique-violation" : null,
    misapplied,
  };
}

export { normalizeScope };
