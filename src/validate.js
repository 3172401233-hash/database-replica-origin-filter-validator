import { simulate } from "./simulate.js";
import { buildRepairOrder } from "./repair-order.js";

// 离线 origin 过滤验证器主入口：纯数据计算，不建立任何数据库连接。
export function validate(input) {
  const simulation = simulate(input);
  const repairSteps = buildRepairOrder({
    nodes: input.nodes ?? [],
    rules: input.rules ?? [],
    simulationResult: simulation,
  });
  return {
    ...simulation,
    repairSteps,
  };
}
