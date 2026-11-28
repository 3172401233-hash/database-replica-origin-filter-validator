import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, findLoopPath, buildOriginChain } from "../src/index.js";

const nodes = [
  { id: "node-a", version: "16.4" },
  { id: "node-b", version: "15.8" },
  { id: "node-c", version: "16.4" },
];

// 纯链 A -> B -> C，无回边，不构成回环。
const chainSubscriptions = [
  { id: "sub-a-to-b", from: "node-a", to: "node-b" },
  { id: "sub-b-to-c", from: "node-b", to: "node-c" },
];

function ringSubscriptions() {
  return [...chainSubscriptions, { id: "sub-c-to-a", from: "node-c", to: "node-a" }];
}

test("三节点链：变更沿链多跳传播，origin 链逐跳累积且每条记录只应用一次", () => {
  const result = validate({
    nodes,
    subscriptions: chainSubscriptions,
    rules: [],
    transactions: [
      {
        txnId: "txn-1",
        originNodeId: "node-a",
        changes: [
          { recordKey: "orders:1", type: "insert", relation: "orders", lsn: "0/16B3748" },
        ],
      },
    ],
  });

  assert.equal(result.summary.totalArrivals, 2);
  const atB = result.decisions.find((item) => item.receiverNodeId === "node-b");
  const atC = result.decisions.find((item) => item.receiverNodeId === "node-c");
  assert.equal(atB.decision, "accept");
  assert.equal(atC.decision, "accept");
  assert.deepEqual(atB.originChain, ["node-a"]);
  assert.deepEqual(atC.originChain, ["node-a", "node-b"]);
  assert.equal(atC.hops, 2);
  assert.equal(atC.loop, false);
  assert.equal(result.summary.conflicts, 0);
  assert.equal(result.loopPaths.length, 0);
  assert.deepEqual(result.repairSteps, []);
});

test("三节点链：工具函数正确构造 origin 链并识别多跳回环", () => {
  const change = {
    originId: "node-a",
    originChain: ["node-b", "node-c"],
  };
  assert.deepEqual(buildOriginChain(change), ["node-a", "node-b", "node-c"]);
  assert.deepEqual(findLoopPath(change, "node-a"), ["node-a", "node-b", "node-c", "node-a"]);
  assert.equal(findLoopPath(change, "node-x"), null);
});

test("三节点闭合环：末端回边把变更带回诞生节点，完整过滤时按多跳回环丢弃", () => {
  const result = validate({
    nodes,
    subscriptions: ringSubscriptions(),
    rules: [
      { subscriptionId: "sub-c-to-a", origin: "node-a", scope: "all" },
      { subscriptionId: "sub-b-to-c", origin: "node-b", scope: "all" },
      { subscriptionId: "sub-a-to-b", origin: "node-a", scope: "all" },
    ],
    transactions: [
      {
        txnId: "txn-2",
        originNodeId: "node-a",
        changes: [
          { recordKey: "orders:2", type: "insert", relation: "orders", lsn: "0/16B3800" },
        ],
      },
    ],
  });

  const loopBack = result.decisions.find(
    (item) => item.receiverNodeId === "node-a" && item.recordKey === "orders:2",
  );
  assert.equal(loopBack.loop, true);
  assert.equal(loopBack.decision, "drop");
  assert.deepEqual(loopBack.loopPath, ["node-a", "node-b", "node-c", "node-a"]);
  assert.equal(loopBack.hops, 3);
  assert.deepEqual(result.loopPaths[0].path, ["node-a", "node-b", "node-c", "node-a"]);
  assert.equal(result.summary.misapplied, 0);
});

test("三节点闭合环：诞生节点缺失过滤规则时三跳后重复应用并按依赖顺序修复", () => {
  const result = validate({
    nodes,
    subscriptions: ringSubscriptions(),
    rules: [
      // sub-c-to-a 上针对 node-a 的过滤规则缺失。
      { subscriptionId: "sub-b-to-c", origin: "node-b", scope: "all" },
      { subscriptionId: "sub-a-to-b", origin: "node-a", scope: "all" },
    ],
    transactions: [
      {
        txnId: "txn-3",
        originNodeId: "node-a",
        changes: [
          { recordKey: "orders:3", type: "insert", relation: "orders", lsn: "0/16B3900" },
          { recordKey: "ddl:add-column", type: "ddl", relation: "orders", lsn: "0/16B3910" },
        ],
      },
    ],
  });

  const misapplied = result.misapplied;
  assert.equal(misapplied.length, 2);
  for (const item of misapplied) {
    assert.equal(item.receiverNodeId, "node-a");
    assert.equal(item.subscriptionId, "sub-c-to-a");
    assert.equal(item.decision, "accept");
    assert.equal(item.conflict, true);
    assert.equal(item.conflictType, "unique-violation");
    assert.deepEqual(item.loopPath, ["node-a", "node-b", "node-c", "node-a"]);
  }

  const actions = result.repairSteps.map((step) => step.action);
  assert.deepEqual(actions, [
    "pause-subscription",
    "add-filter-rule",
    "resolve-conflict",
    "resolve-conflict",
    "resume-subscription",
  ]);

  const addRule = result.repairSteps.find((step) => step.action === "add-filter-rule");
  assert.equal(addRule.target, "subscription:sub-c-to-a,origin:node-a,scope:all");
  assert.deepEqual(addRule.recordKeys, ["orders:3", "ddl:add-column"]);

  const pauseOrder = result.repairSteps.find((step) => step.action === "pause-subscription").order;
  const resumeOrder = result.repairSteps.find((step) => step.action === "resume-subscription").order;
  assert.equal(pauseOrder < resumeOrder, true);
});

test("三节点闭合环：DDL 与 DML 混合事务在规则齐全时分别被正确过滤", () => {
  const result = validate({
    nodes,
    subscriptions: ringSubscriptions(),
    rules: [
      { subscriptionId: "sub-c-to-a", origin: "node-a", scope: "all" },
      { subscriptionId: "sub-b-to-c", origin: "node-b", scope: "all" },
      { subscriptionId: "sub-a-to-b", origin: "node-a", scope: "all" },
    ],
    transactions: [
      {
        txnId: "txn-4",
        originNodeId: "node-a",
        changes: [
          { recordKey: "orders:4", type: "update", relation: "orders", lsn: "0/16B4000" },
          { recordKey: "ddl:create-index", type: "ddl", relation: "orders", lsn: "0/16B4010" },
        ],
      },
    ],
  });

  for (const recordKey of ["orders:4", "ddl:create-index"]) {
    const loopBack = result.decisions.find(
      (item) => item.recordKey === recordKey && item.receiverNodeId === "node-a",
    );
    assert.equal(loopBack.decision, "drop");
    assert.equal(loopBack.reasons.includes("origin-filtered"), true);
    assert.equal(loopBack.misapplied, false);
  }
  assert.equal(result.summary.conflicts, 0);
});
