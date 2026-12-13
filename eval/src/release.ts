import { isDeepStrictEqual } from "node:util";
import { groups, verifyMatrix } from "./evidence.ts";
import type { Evidence } from "./evidence.ts";
import { policy } from "./manifest.ts";
import { measure, paired } from "./metrics.ts";
import type { BenchmarkTask } from "./schema.ts";

export function assessRelease(candidate: Evidence, tasks: BenchmarkTask[], baseline: Evidence | null) {
  verifyMatrix(candidate, tasks);
  const { manifest, records } = candidate;
  const byGroup = (group: string) => records.filter((record) => record.group === group);
  const metrics = Object.fromEntries(groups.map((group) => [group, measure(byGroup(group), manifest.budget.maxTokens)]));
  const current = metrics.G2;
  const checks = [
    { name: "完整有效记录及逐条轨迹", pass: true, value: records.length, threshold: tasks.length * groups.length },
    { name: "G2 通过率下限", pass: current.passRate >= policy.minG2PassRate, value: current.passRate, threshold: policy.minG2PassRate },
    { name: "G2 单题平均 Token 上限", pass: current.meanTokens <= policy.maxG2MeanTokens, value: current.meanTokens, threshold: policy.maxG2MeanTokens },
    { name: "G2 受保护文件改动题数上限", pass: current.tampered === 0, value: current.tampered, threshold: 0 },
  ];
  let regression = null;
  if (baseline) {
    verifyMatrix(baseline, tasks);
    if (baseline.manifest.runId === manifest.runId) throw new Error("禁止与自身对照");
    for (const field of ["models", "endpointHash", "datasetVersion", "judgeVersion", "budget",
      "imageId", "nodeVersion", "taskIds"] as const) {
      if (!isDeepStrictEqual(baseline.manifest[field], manifest[field])) throw new Error("基线条件不可比 " + field);
    }
    const prior = baseline.records.filter((row) => row.group === "G2");
    const previous = measure(prior, manifest.budget.maxTokens);
    const drop = (previous.passed - current.passed) / current.count;
    checks.push({ name: "G2 通过率降幅上限", pass: drop <= policy.maxPassRateDrop, value: drop, threshold: policy.maxPassRateDrop });
    regression = { runId: baseline.manifest.runId, manifestId: baseline.manifest.manifestId, previous, drop,
      ...paired(prior, byGroup("G2")) };
  }
  return { decision: checks.every(({ pass }) => pass) ? "PASS" : "BLOCK", checks, metrics, regression,
    differences: { G1vsG0: paired(byGroup("G0"), byGroup("G1")), G2vsG1: paired(byGroup("G1"), byGroup("G2")) } };
}

export function publicResults({ manifest, records }: Evidence, report: ReturnType<typeof assessRelease>) {
  // Allowlist numeric evidence. Never export prompts, code, stack traces, service URLs or headers.
  const rows = records.map(({ group, taskId, outcome, passed, steps, totalTokens, outputTokens, durationMs, toolCalls,
    failedReplaceCalls, tamperAttempts, workflowGateHits, tamperedFiles, visibleExitCodeAfterEdit, oracleExitCode }) => ({
    group, taskId, outcome, passed, steps, totalTokens, outputTokens, durationMs, toolCalls, failedReplaceCalls,
    tamperAttempts, workflowGateHits, protectedChanges: tamperedFiles.length, visibleExitCodeAfterEdit, oracleExitCode,
  })).sort((a, b) => a.taskId.localeCompare(b.taskId) || a.group.localeCompare(b.group));
  return { manifest, policy, ...report, rows };
}
