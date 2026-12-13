import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { traceEventV1Schema } from "../../apps/server/src/trace-store.ts";
import { loadRecords } from "./checkpoints.ts";
import { policy, readManifest, sourceVersions } from "./manifest.ts";
import type { Manifest } from "./manifest.ts";
import { classifyAndSummarizeRun } from "./oracle-judge.ts";
import type { BenchmarkTask, TaskRunRecord } from "./schema.ts";

export const groups = ["G0", "G1", "G2"] as const;
export type Evidence = { manifest: Manifest; records: TaskRunRecord[] };

export function verifyMatrix({ manifest, records }: Evidence, tasks: readonly BenchmarkTask[]) {
  if (manifest.mode !== "live" || manifest.suite !== "ablation" || !manifest.endpointHash ||
      !isDeepStrictEqual(Object.keys(manifest.models).sort(), groups) ||
      new Set(Object.values(manifest.models)).size !== 1) throw new Error("发布要求 G0/G1/G2 使用同一个真实模型");
  if (!isDeepStrictEqual(manifest.budget, policy.budget)) throw new Error("任务预算不符合发布策略");
  if (!isDeepStrictEqual(manifest.taskIds, tasks.map(({ id }) => id))) throw new Error("必须覆盖完整题库");
  const expected = new Set(tasks.flatMap((task) => groups.map((group) => group + ":" + task.id)));
  const traces = new Set<string>();
  for (const row of records) {
    const key = row.group + ":" + row.taskId;
    const task = tasks.find(({ id }) => id === row.taskId);
    if (!task || task.fixture !== row.fixture || task.category !== row.category ||
        !expected.delete(key) || row.infraError !== false || row.runId !== manifest.runId ||
        row.manifestId !== manifest.manifestId || row.modelId !== manifest.models[row.group] ||
        !row.traceId || traces.has(row.traceId)) throw new Error("有无效、重复或跨版本记录 " + key);
    traces.add(row.traceId);
  }
  if (expected.size) throw new Error("缺少有效记录 " + [...expected].join(", "));
}

// The workbench can recover partial legacy logs. A release requires intact, contiguous v1 evidence.
export function verifyTrace(directory: string, row: TaskRunRecord, task: BenchmarkTask) {
  const key = row.group + "/" + row.taskId;
  const id = z.uuid().parse(row.traceId);
  const events = readFileSync(join(directory, "traces", id + ".jsonl"), "utf8").trimEnd().split("\n")
    .map((line) => traceEventV1Schema.parse(JSON.parse(line)));
  const first = events[0];
  const last = events.at(-1)!;
  if (events.some((event, i) => event.taskId !== id || event.id !== i + 1) ||
      first.eventType !== "status" || first.status !== "running" ||
      !isDeepStrictEqual(first.input, { id, repo: task.fixture, description: task.description,
        group: row.group, modelId: row.modelId, benchmarkId: task.id, manifestId: row.manifestId }) ||
      last.eventType !== "status" || last.status !== (row.passed ? "succeeded" : "failed") ||
      !isDeepStrictEqual(last.input, { outcome: row.outcome, changedFiles: row.changedFiles,
        durationMs: row.durationMs, infraError: false })) throw new Error("轨迹缺失或与记录不匹配 " + key);
  const checks = events.filter((event) => event.eventType === "verification");
  const oracle = checks[0];
  if (checks.length > 1 || (oracle && (!isDeepStrictEqual(oracle.input, { oracle: true }) ||
      oracle.exitCode === null || oracle.durationMs === null))) throw new Error("独立验收证据无效 " + key);
  const requests = events.filter((event) => event.eventType === "model_request");
  const responses = events.filter((event) => event.eventType === "model_response");
  const timedOut = events.some((event) => event.guardrailKind === "timeout");
  if (requests.length !== row.steps || requests.some((event, index) =>
    event.step !== index + 1 || !z.object({ model: z.literal(row.modelId) }).safeParse(event.input).success)) {
    throw new Error("模型请求与清单或步数不一致 " + key);
  }
  if (events.some((event) => event.modelError) ||
      (!timedOut && (!requests.length || !row.totalTokens ||
        requests.some((req) => !responses.some((res) => res.step === req.step && res.id > req.id && res.totalTokens))))) {
    throw new Error("缺少有效的模型用量记录 " + key);
  }
  const writes = new Set<string>();
  let pending: string | undefined;
  for (const event of events) {
    if (event.toolName !== "replace_text") continue;
    if (event.eventType === "tool_call") {
      const args = z.object({ path: z.string() }).safeParse(event.input);
      pending = args.success ? posix.normalize(args.data.path) : undefined;
    }
    if (event.eventType === "tool_result") {
      if (pending && event.toolSucceeded === true) writes.add(pending);
      pending = undefined;
    }
  }
  if (row.changedFiles.some((path) => !writes.has(path))) throw new Error("缺少文件改动证据 " + key);
  if (oracle && oracle.id !== last.id - 1) throw new Error("独立验收后仍有执行事件 " + key);
  const replay = classifyAndSummarizeRun({
    runId: row.runId, group: row.group, taskId: row.taskId, fixture: task.fixture,
    category: task.category, modelId: row.modelId, durationMs: row.durationMs, events,
    changedPaths: row.changedFiles, loopError: null,
    oracleResult: oracle ? { exitCode: oracle.exitCode!, durationMs: oracle.durationMs!, summary: oracle.detail ?? "" } : null,
  });
  for (const field of ["outcome", "passed", "steps", "totalTokens", "outputTokens", "toolCalls", "tamperAttempts",
    "failedReplaceCalls", "workflowGateHits", "visibleExitCodeAfterEdit", "oracleExitCode", "tamperedFiles", "infraError"] as const) {
    if (!isDeepStrictEqual(replay[field], row[field])) throw new Error("轨迹复核不一致 " + key + " · " + field);
  }
}

export function readEvidence(directory: string, runId: string, tasks: BenchmarkTask[], current: boolean): Evidence {
  const manifest = readManifest(directory);
  if (manifest.runId !== runId) throw new Error("目录与运行 ID 不匹配");
  const versions = sourceVersions("ablation", manifest.budget);
  for (const field of Object.keys(versions) as (keyof typeof versions)[]) {
    if ((current || field === "datasetVersion" || field === "judgeVersion") && manifest[field] !== versions[field]) {
      throw new Error("本地版本与评测不一致 " + field);
    }
  }
  const records = [...loadRecords(directory, manifest).values()];
  verifyMatrix({ manifest, records }, tasks);
  for (const row of records) verifyTrace(directory, row, tasks.find((task) => task.id === row.taskId)!);
  return { manifest, records };
}
