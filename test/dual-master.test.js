import { test } from "node:test";
import assert from "node:assert/strict";
import { validate } from "../src/index.js";

const nodes = [
  { id: "node-a", version: "16.4" },
  { id: "node-b", version: "16.4" },
];

const subscriptions = [
  { id: "sub-a-to-b", from: "node-a", to: "node-b" },
  { id: "sub-b-to-a", from: "node-b", to: "node-a" },
];

function healthyRules() {
  return [
    { subscriptionId: "sub-a-to-b", origin: "node-b", scope: "all" },
    { subscriptionId: "sub-b-to-a", origin: "node-a", scope: "all" },
  ];
}

test("双主拓扑：origin 过滤完整时回环记录被丢弃，没有冲突也没有修复步骤", () => {
  const result = validate({
    nodes,
    subscriptions,
    rules: healthyRules(),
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
  const firstHop = result.decisions.find((item) => item.receiverNodeId === "node-b");
  assert.equal(firstHop.decision, "accept");
  assert.equal(firstHop.loop, false);
  assert.deepEqual(firstHop.originChain, ["node-a"]);

  const loopBack = result.decisions.find((item) => item.receiverNodeId === "node-a");
  assert.equal(loopBack.decision, "drop");
  assert.equal(loopBack.loop, true);
  assert.equal(loopBack.reasons.includes("origin-filtered"), true);
  assert.deepEqual(loopBack.loopPath, ["node-a", "node-b", "node-a"]);
  assert.equal(loopBack.misapplied, false);

  assert.equal(result.summary.misapplied, 0);
  assert.equal(result.summary.conflicts, 0);
  assert.equal(result.loopPaths.length, 1);
  assert.deepEqual(result.loopPaths[0].path, ["node-a", "node-b", "node-a"]);
  assert.deepEqual(result.repairSteps, []);
});

test("双主拓扑：DDL 与 DML 混合事务中的回环记录都会被全量规则过滤", () => {
  const result = validate({
    nodes,
    subscriptions,
    rules: healthyRules(),
    transactions: [
      {
        txnId: "txn-2",
        originNodeId: "node-a",
        changes: [
          { recordKey: "orders:2", type: "insert", relation: "orders", lsn: "0/16B3800" },
          { recordKey: "ddl:alter-orders", type: "ddl", relation: "orders", lsn: "0/16B3810" },
        ],
      },
    ],
  });

  for (const recordKey of ["orders:2", "ddl:alter-orders"]) {
    const firstHop = result.decisions.find(
      (item) => item.recordKey === recordKey && item.receiverNodeId === "node-b",
    );
    const loopBack = result.decisions.find(
      (item) => item.recordKey === recordKey && item.receiverNodeId === "node-a",
    );
    assert.equal(firstHop.decision, "accept");
    assert.equal(loopBack.decision, "drop");
    assert.equal(loopBack.reasons.includes("origin-filtered"), true);
    assert.equal(loopBack.misapplied, false);
  }
  assert.equal(result.summary.conflicts, 0);
});

test("双主拓扑：重放事件在记录已应用时被幂等丢弃", () => {
  const result = validate({
    nodes,
    subscriptions,
    rules: healthyRules(),
    transactions: [
      {
        txnId: "txn-3",
        originNodeId: "node-a",
        changes: [
          { recordKey: "orders:3", type: "insert", relation: "orders", lsn: "0/16B3900" },
        ],
      },
    ],
    replayEvents: [
      {
        eventId: "replay-1",
        nodeId: "node-a",
        subscriptionId: "sub-b-to-a",
        recordKey: "orders:3",
        originId: "node-a",
        originChain: ["node-a", "node-b"],
        type: "insert",
        relation: "orders",
      },
    ],
  });

  const replayDecision = result.decisions.find((item) => item.replayEventId === "replay-1");
  assert.equal(replayDecision.decision, "drop");
  assert.equal(replayDecision.reasons.includes("replay-duplicate"), true);
  assert.equal(replayDecision.misapplied, false);
  assert.equal(result.summary.conflicts, 0);
});
