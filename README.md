# database-replica-origin-filter-validator

双向（多向）逻辑复制中，每个节点都把本地变更转发给对端，对端应用后又再次转发，
从而形成复制回环。PostgreSQL 逻辑复制依赖 replication origin 标识变更来源，
订阅端必须按 origin 过滤掉“源自自己”的变更。一旦某个订阅端缺少 origin 过滤规则，
或链路上存在不支持 origin 的旧版本节点，回环记录就会被重复应用并触发唯一键冲突。

本项目是一个**纯离线的 origin 过滤验证器**：给定拓扑、事务、过滤规则和重放事件，
在内存中逐跳模拟变更传播，计算每条记录在每个订阅端应被**接受（accept）**还是
**丢弃（drop）**，并输出回环路径、错误应用记录与有序修复计划。

> 不连接数据库：本工具不读取 `pg_subscription`、不连接任何 PostgreSQL 实例、
> 不执行 SQL，也不访问网络。所有判定都来自调用方传入的 JSON 数据结构，
> 仅使用 Node.js 内置模块，零第三方依赖。

## 运行环境

- Node.js `24.16.0`（`engines` 要求 `>=24.16.0`）
- 测试运行器：内置 `node:test` 与 `node:assert/strict`

```bash
node --test
# 或
npm test
```

## 快速开始

```js
import { validate } from "./src/index.js";

const report = validate({
  nodes: [
    { id: "node-a", version: "16.4" },
    { id: "node-b", version: "16.4" },
  ],
  subscriptions: [
    { id: "sub-a-to-b", from: "node-a", to: "node-b" },
    { id: "sub-b-to-a", from: "node-b", to: "node-a" },
  ],
  // node-a 侧缺少针对自己 origin 的过滤规则，回环记录会被重复应用。
  rules: [{ subscriptionId: "sub-a-to-b", origin: "node-b", scope: "all" }],
  transactions: [
    {
      txnId: "txn-1",
      originNodeId: "node-a",
      changes: [
        { recordKey: "orders:1", type: "insert", relation: "orders", lsn: "0/16B3748" },
      ],
    },
  ],
  replayEvents: [],
});

console.log(report.summary);       // 到达数、接受/丢弃、错误应用、冲突、回环数
console.log(report.loopPaths);     // 回环路径
console.log(report.misapplied);    // 错误应用记录（含唯一键冲突）
console.log(report.repairSteps);   // 有序修复计划
```

## 输入模型

`validate(input)` 接收一个对象，字段如下：

| 字段 | 说明 |
| --- | --- |
| `nodes` | 节点列表，每项含 `id`、`version`（如 `"16.4"`），可选 `legacy` 显式标记旧版本节点 |
| `subscriptions` | 订阅边，每项含 `id`、`from`（发布端）、`to`（订阅端） |
| `rules` | origin 过滤规则，每项含 `subscriptionId`、`origin`（要拦截的来源节点 ID）、`scope` |
| `transactions` | 事务列表，每项含 `txnId`、`originNodeId`（诞生节点）与 `changes` |
| `replayEvents` | 重放事件列表，模拟订阅重启后再次投递的变更 |
| `maxHops` | 单条记录最大传播跳数，默认 `64`，防止异常拓扑无限扩散 |

变更记录 `changes[]` 字段：

| 字段 | 说明 |
| --- | --- |
| `recordKey` | 记录唯一键（如 `表:主键`），用于重复应用与唯一键冲突判定 |
| `type` | `insert` / `update` / `delete` / `truncate`（DML）或 `ddl` |
| `relation` | 表名或对象名 |
| `lsn` | 可选，WAL LSN 标识 |
| `originId` / `originChain` | 可选，显式 origin 与已走过的节点链；默认从事务诞生节点派生 |

过滤规则 `scope` 取值：

- `all`（默认）：DML 与 DDL 都过滤，生产环境的推荐配置
- `dml`：只过滤 DML，回环 DDL 会漏过，判定原因标记为 `ddl-filter-missing`
- `ddl`：只过滤 DDL

重放事件 `replayEvents[]` 字段：`eventId`、`nodeId`、`subscriptionId`、`recordKey`、
`originId`、`originChain`、`type`、`relation`、可选 `lsn`。

## 判定规则

每条记录到达订阅端时，按以下顺序判定：

1. **重放幂等**：重放事件对应的记录已在该节点应用过 → `drop`，原因 `replay-duplicate`。
2. **回环检测**：接收节点已出现在 origin 链中即构成回环，记录回环路径
   （如 `node-a -> node-b -> node-a`）。
3. **旧版本节点**：`major < 12`（或 `legacy: true`）不支持 origin 过滤，
   也无法保留 origin 元数据，转发时剥离 origin（结果中 `originStripped: true`）。
4. **origin 过滤**：回环记录若命中当前订阅的规则（origin 与 scope 都匹配）→ `drop`，
   原因 `origin-filtered`；否则 → `accept`，原因 `filter-rule-missing` 或
   `ddl-filter-missing`，并标记为错误应用。
5. **冲突判定**：被接受的记录若已存在于该节点已应用集合 → `conflict: true`、
   `conflictType: "unique-violation"`，对应唯一键冲突。
6. **多跳传播**：被接受的非冲突记录沿出向订阅继续传播，origin 链逐跳累积；
   回环接受或发生冲突时停止扩散，避免无限循环。

## 输出结构

| 字段 | 说明 |
| --- | --- |
| `decisions` | 每条记录每次到达的判定结果（接受/丢弃、原因、origin 链、冲突、跳数、路径等） |
| `loopPaths` | 去重后的回环路径列表 |
| `misapplied` | 错误应用记录子集（本应丢弃却被接受），含冲突类型与回环路径 |
| `hopsLimitErrors` | 超过 `maxHops` 仍未收敛的记录，用于发现异常拓扑 |
| `summary` | `totalArrivals` / `accepted` / `dropped` / `misapplied` / `conflicts` / `loops` 统计 |
| `repairSteps` | 有序修复计划，按依赖关系编号 |

修复顺序固定遵循操作依赖：

1. `pause-subscription` 暂停涉及的订阅，阻止回环继续
2. `upgrade-node` 升级不支持 origin 的旧版本节点
3. `create-replication-origin` 在升级后的节点上创建复制 origin，恢复元数据追踪
4. `add-filter-rule` 补齐缺失的 origin 过滤规则（含 DDL 专项规则）
5. `resolve-conflict` 清理重复应用记录，消除唯一键冲突并人工核对数据
6. `resume-subscription` 修复完成后恢复订阅

## 代码结构

```
src/
  index.js          统一导出
  validate.js       顶层编排：模拟 + 修复计划
  simulate.js       拓扑级逐跳重放引擎
  evaluate-record.js 单条记录的 origin 过滤判定（纯函数）
  origin-chain.js   origin 链构造与回环路径检测
  pg-version.js     版本解析与旧版本节点能力判定
  repair-order.js   有序修复计划生成
test/
  dual-master.test.js       双主拓扑：健康过滤、DDL/DML 混合、重放幂等
  missing-filter.test.js    过滤缺失、DDL 规则缺口、旧版本节点剥离 origin
  three-node-chain.test.js  三节点链：多跳传播、闭合回环、混合事务与修复顺序
  unit.test.js              版本/origin 链工具、输入校验与边界
```

## 测试场景覆盖

- **双主（dual master）**：规则齐全时回环记录被正确丢弃；DDL 与 DML 混合事务
  各自过滤；重放事件对已应用记录幂等丢弃。
- **过滤缺失**：订阅端缺少 origin 规则时回环记录被重复应用并产生唯一键冲突，
  输出完整修复顺序；仅 DML 规则拦不住回环 DDL；旧版本节点剥离 origin 后下游冲突。
- **三节点链**：纯链多跳传播不产生回环；闭合环 `A -> B -> C -> A` 的多跳回环
  在规则齐全时丢弃、规则缺失时按跳数暴露冲突并生成修复计划。

## 与真实数据库的边界

本工具只做**配置与数据流的离线推理**，用于评审复制拓扑设计、预演过滤规则变更和
复盘线上冲突。真实环境中的 `CREATE SUBSCRIPTION`、`pg_replication_origin_create`、
冲突数据修复等操作仍需 DBA 在数据库上执行；本工具输出的 `repairSteps` 是这些
操作的建议顺序，而不是自动执行脚本。
