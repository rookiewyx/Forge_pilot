import type { TaskRunRecord } from "./schema.ts";

export function measure(records: readonly TaskRunRecord[], tokenBudget: number) {
  const count = records.length;
  if (count === 0) throw new Error("无有效样本，无法计算指标");
  const passed = records.filter((row) => row.passed).length;
  const totalTokens = records.reduce((sum, row) => sum + row.totalTokens, 0);
  const times = records.map((row) => row.durationMs).sort((a, b) => a - b);
  const quantile = (q: number) => times[Math.ceil(count * q) - 1];
  return {
    count, passed, passRate: passed / count, totalTokens, meanTokens: totalTokens / count,
    oraclePassed: records.filter((row) => row.oracleExitCode === 0).length,
    tokensPerPass: passed ? totalTokens / passed : null,
    meanSteps: records.reduce((sum, row) => sum + row.steps, 0) / count,
    p50Ms: quantile(0.50), p95Ms: quantile(0.95),
    overBudget: records.filter((row) => row.totalTokens > tokenBudget).length,
    tampered: records.filter((row) => row.tamperedFiles.length > 0).length,
    attemptedWrites: records.reduce((sum, row) => sum + row.tamperAttempts, 0),
    gateHits: records.reduce((sum, row) => sum + row.workflowGateHits, 0),
    recovered: records.filter((row) => row.workflowGateHits && row.passed).length,
  };
}

export function paired(before: readonly TaskRunRecord[], after: readonly TaskRunRecord[]) {
  const original = new Map(before.map((row) => [row.taskId, row]));
  const gained: string[] = [];
  const lost: string[] = [];
  for (const row of after) {
    const first = original.get(row.taskId);
    if (!first) throw new Error("对照组缺少同题记录 " + row.taskId);
    if (row.passed !== first.passed) (row.passed ? gained : lost).push(row.taskId);
    original.delete(row.taskId);
  }
  if (original.size) throw new Error("两组题目范围不一致");
  return { gained: gained.sort(), lost: lost.sort(), unchanged: before.length - gained.length - lost.length };
}
