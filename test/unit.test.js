import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateRecord,
  parseVersion,
  compareVersions,
  isLegacyNode,
  buildOriginChain,
  findLoopPath,
  validate,
} from "../src/index.js";

test("版本工具：major < 12 判定为旧版本节点，显式 legacy 标志优先", () => {
  assert.deepEqual(parseVersion("11.22"), { major: 11, minor: 22 });
  assert.deepEqual(parseVersion(16), { major: 16, minor: 0 });
  assert.equal(compareVersions("11.22", "12.0") < 0, true);
  assert.equal(compareVersions("16.4", "16.4"), 0);
  assert.equal(isLegacyNode({ version: "11.22" }), true);
  assert.equal(isLegacyNode({ version: "16.4" }), false);
  assert.equal(isLegacyNode({ legacy: true, version: "16.4" }), true);
  assert.equal(isLegacyNode({ legacy: false, version: "11.22" }), false);
  assert.throws(() => parseVersion("not-a-version"), /无法解析/);
});

test("origin 链：去重并忽略空值，回环路径返回到达节点闭合", () => {
  assert.deepEqual(
    buildOriginChain({ originId: "a", originChain: ["b", "a", "c", null, ""] }),
    ["a", "b", "c"],
  );
  assert.deepEqual(findLoopPath({ originId: "a", originChain: ["b", "c"] }, "b"), [
    "b",
    "c",
    "b",
  ]);
  assert.equal(findLoopPath({ originId: "a", originChain: ["b"] }, "x"), null);
});

test("evaluateRecord：未知订阅端直接抛错，规则 scope 非法时抛错", () => {
  assert.throws(
    () =>
      evaluateRecord({
        change: { recordKey: "k:1", originId: "a", type: "insert" },
        receiverNodeId: "ghost",
        subscriptionId: "s",
        nodes: [{ id: "a", version: "16.4" }],
      }),
    /不存在订阅端节点/,
  );

  assert.throws(
    () =>
      evaluateRecord({
        change: { recordKey: "k:1", originId: "a", type: "insert" },
        receiverNodeId: "a",
        subscriptionId: "s",
        nodes: [{ id: "a", version: "16.4" }],
        rules: [{ subscriptionId: "s", origin: "a", scope: "weird" }],
      }),
    /未知的过滤规则 scope/,
  );
});

test("validate：拓扑引用不存在的节点或事务诞生节点非法时抛错", () => {
  assert.throws(
    () =>
      validate({
        nodes: [{ id: "a", version: "16.4" }],
        subscriptions: [{ id: "s", from: "a", to: "ghost" }],
        transactions: [],
      }),
    /不存在的节点/,
  );
  assert.throws(
    () =>
      validate({
        nodes: [{ id: "a", version: "16.4" }],
        subscriptions: [],
        transactions: [{ txnId: "t", originNodeId: "ghost", changes: [] }],
      }),
    /诞生节点不存在/,
  );
});

test("validate：空拓扑与空事务返回空结果而不是抛错", () => {
  const result = validate({ nodes: [], subscriptions: [], transactions: [] });
  assert.deepEqual(result.summary, {
    totalArrivals: 0,
    accepted: 0,
    dropped: 0,
    misapplied: 0,
    conflicts: 0,
    loops: 0,
  });
  assert.deepEqual(result.decisions, []);
  assert.deepEqual(result.repairSteps, []);
});
