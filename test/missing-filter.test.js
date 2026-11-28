import { test } from "node:test";
import assert from "node:assert/strict";
import { validate } from "../src/index.js";

const subscriptions = [
  { id: "sub-a-to-b", from: "node-a", to: "node-b" },
  { id: "sub-b-to-a", from: "node-b", to: "node-a" },
];

test("过滤缺失：node-a 的订阅缺少 origin 规则时回环记录被重复应用并触发唯一键冲突", () => {
  const result = validate({
    nodes: [
      { id: "node-a", version: "16.4" },
      { id: "node-b", version: "16.4" },
    ],
    subscriptions,
    rules: [
      // 只有 node-b 侧的过滤规则，node-a 侧 sub-b-to-a 的规则缺失。
      { subscriptionId: "sub-a-to-b", origin: "node-b", scope: "all" },
    ],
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

  const loopBack = result.decisions.find(
    (item) => item.receiverNodeId === "node-a" && item.recordKey === "orders:1",
  );
  assert.equal(loopBack.loop, true);
  assert.equal(loopBack.decision, "accept");
  assert.equal(loopBack.reasons.includes("filter-rule-missing"), true);
  assert.equal(loopBack.conflict, true);
  assert.equal(loopBack.conflictType, "unique-violation");
  assert.equal(loopBack.misapplied, true);
  assert.deepEqual(loopBack.loopPath, ["node-a", "node-b", "node-a"]);

  assert.equal(result.summary.misapplied, 1);
  assert.equal(result.summary.conflicts, 1);

  const actions = result.repairSteps.map((step) => step.action);
  assert.deepEqual(actions, [
    "pause-subscription",
    "add-filter-rule",
    "resolve-conflict",
    "resume-subscription",
  ]);

  const addRule = result.repairSteps.find((step) => step.action === "add-filter-rule");
  assert.equal(addRule.target, "subscription:sub-b-to-a,origin:node-a,scope:all");
  assert.equal(addRule.recordKeys.includes("orders:1"), true);

  const pause = result.repairSteps.find((step) => step.action === "pause-subscription");
  assert.equal(pause.target, "sub-b-to-a");
  const resume = result.repairSteps.find((step) => step.action === "resume-subscription");
  assert.equal(resume.order > addRule.order, true);
});

test("过滤缺失：仅覆盖 DML 的规则拦不住回环 DDL，需要补 DDL 规则", () => {
  const result = validate({
    nodes: [
      { id: "node-a", version: "16.4" },
      { id: "node-b", version: "16.4" },
    ],
    subscriptions,
    rules: [
      { subscriptionId: "sub-a-to-b", origin: "node-b", scope: "all" },
      { subscriptionId: "sub-b-to-a", origin: "node-a", scope: "dml" },
    ],
    transactions: [
      {
        txnId: "txn-2",
        originNodeId: "node-a",
        changes: [
          { recordKey: "ddl:alter-orders", type: "ddl", relation: "orders", lsn: "0/16B3810" },
          { recordKey: "orders:2", type: "insert", relation: "orders", lsn: "0/16B3800" },
        ],
      },
    ],
  });

  const ddlLoop = result.decisions.find(
    (item) => item.receiverNodeId === "node-a" && item.recordKey === "ddl:alter-orders",
  );
  assert.equal(ddlLoop.decision, "accept");
  assert.equal(ddlLoop.reasons.includes("ddl-filter-missing"), true);
  assert.equal(ddlLoop.misapplied, true);

  const dmlLoop = result.decisions.find(
    (item) => item.receiverNodeId === "node-a" && item.recordKey === "orders:2",
  );
  assert.equal(dmlLoop.decision, "drop");
  assert.equal(dmlLoop.misapplied, false);

  const addRule = result.repairSteps.find((step) => step.action === "add-filter-rule");
  assert.equal(addRule.target, "subscription:sub-b-to-a,origin:node-a,scope:ddl");
});

test("过滤缺失：链路上的旧版本节点剥离 origin，下游重复应用并生成升级类修复步骤", () => {
  const result = validate({
    nodes: [
      { id: "node-a", version: "16.4" },
      { id: "node-b", version: "11.22" },
      { id: "node-c", version: "16.4" },
    ],
    subscriptions: [
      { id: "sub-a-to-b", from: "node-a", to: "node-b" },
      { id: "sub-b-to-c", from: "node-b", to: "node-c" },
      { id: "sub-c-to-a", from: "node-c", to: "node-a" },
      // node-c -> node-b 回边让被剥离 origin 的记录回到已经应用过它的旧节点，
      // 在那里以唯一键冲突的形式暴露问题。
      { id: "sub-c-to-b", from: "node-c", to: "node-b" },
    ],
    rules: [
      { subscriptionId: "sub-c-to-a", origin: "node-a", scope: "all" },
    ],
    transactions: [
      {
        txnId: "txn-3",
        originNodeId: "node-a",
        changes: [
          { recordKey: "orders:4", type: "insert", relation: "orders", lsn: "0/16B4000" },
        ],
      },
    ],
  });

  const atLegacy = result.decisions.find(
    (item) => item.receiverNodeId === "node-b" && item.recordKey === "orders:4",
  );
  assert.equal(atLegacy.legacy, true);
  assert.equal(atLegacy.decision, "accept");
  assert.equal(atLegacy.misapplied, true);
  assert.equal(atLegacy.reasons.includes("legacy-node-origin-unsupported"), true);

  const atC = result.decisions.find(
    (item) => item.receiverNodeId === "node-c" && item.recordKey === "orders:4",
  );
  assert.equal(atC.originStripped, true);
  assert.equal(atC.originId, null);
  assert.equal(atC.decision, "accept");
  assert.equal(atC.misapplied, false);

  const conflictAtLegacy = result.decisions.find(
    (item) => item.receiverNodeId === "node-b" && item.recordKey === "orders:4" && item.conflict,
  );
  assert.ok(conflictAtLegacy);
  assert.equal(conflictAtLegacy.conflictType, "unique-violation");
  assert.equal(conflictAtLegacy.originStripped, true);
  assert.equal(conflictAtLegacy.misapplied, true);

  // 冲突发生后模拟器停止扩散，避免旧节点场景下无限循环。
  assert.equal(result.hopsLimitErrors.length, 0);

  // 旧节点接受本身就是风险点，修复计划仍应覆盖升级、origin 与规则。
  const actions = result.repairSteps.map((step) => step.action);
  assert.equal(actions.includes("pause-subscription"), true);
  assert.equal(actions.includes("upgrade-node"), true);
  assert.equal(actions.includes("create-replication-origin"), true);
  assert.equal(actions.includes("resolve-conflict"), true);
  assert.equal(actions.indexOf("upgrade-node") < actions.indexOf("create-replication-origin"), true);
  assert.equal(actions.indexOf("create-replication-origin") < actions.indexOf("resume-subscription"), true);
});
