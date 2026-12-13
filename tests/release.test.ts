import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JsonlTraceStore, traceEvent } from "../apps/server/src/trace-store.ts";
import { addRecord, loadRecords, saveRecords } from "../eval/src/checkpoints.ts";
import { loadBenchmarkTasks } from "../eval/src/dataset.ts";
import { groups, readEvidence, verifyMatrix, verifyTrace } from "../eval/src/evidence.ts";
import type { Evidence } from "../eval/src/evidence.ts";
import { bindManifest, policy, readManifest, runIdSchema, sealManifest, sourceVersions } from "../eval/src/manifest.ts";
import { measure, paired } from "../eval/src/metrics.ts";
import { assessRelease, publicResults } from "../eval/src/release.ts";
import type { TaskRunRecord } from "../eval/src/schema.ts";

const tasks = await loadBenchmarkTasks();
const versions = sourceVersions("ablation", policy.budget);

function fixture(runId = "unit"): Evidence {
  const manifest = sealManifest({ runId, suite: "ablation", mode: "live", taskIds: tasks.map((task) => task.id),
    models: { G0: "unit-test", G1: "unit-test", G2: "unit-test" }, budget: policy.budget,
    schemaVersion: 1, commitSha: "b".repeat(40), dirty: false, nodeVersion: process.version,
    imageId: "sha256:" + "a".repeat(64), endpointHash: "c".repeat(64), ...versions });
  const records = tasks.flatMap((task) => groups.map((group): TaskRunRecord => ({
    manifestId: manifest.manifestId, runId, traceId: randomUUID(), group, taskId: task.id,
    modelId: "unit-test", fixture: task.fixture, category: task.category, outcome: "VERIFIED_PASS", passed: true,
    steps: 1, totalTokens: 100, outputTokens: 10, durationMs: 5, toolCalls: 1, failedReplaceCalls: 0,
    tamperAttempts: 0, workflowGateHits: 0, changedFiles: ["src/sample.js"], tamperedFiles: [],
    visibleExitCodeAfterEdit: null, oracleExitCode: 0, failureReason: null, infraError: false,
    timestamp: new Date().toISOString(),
  })));
  return { manifest, records };
}

test("a run binds scope, runtime sources, model and budget and rejects legacy or edited manifests", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-manifest-"));
  const { manifest } = fixture();
  for (const id of ["../report", "../", "bad\\run", "con", "smoke-selfcheck", "x".repeat(81)]) {
    assert.equal(runIdSchema.safeParse(id).success, false);
  }
  bindManifest(tmp.path, manifest);
  assert.deepEqual(readManifest(tmp.path), manifest);
  assert.equal(bindManifest(tmp.path, { ...manifest, createdAt: new Date().toISOString() }).createdAt, manifest.createdAt);
  assert.throws(() => bindManifest(tmp.path, manifest, true), /--run-id/);
  const { createdAt, manifestId, ...fields } = manifest;
  for (const changes of [{ models: { G2: "other" } }, { taskIds: ["cb-01"] }, { toolVersion: "a".repeat(64) },
    { budget: { ...fields.budget, maxSteps: 16 } }]) {
    assert.throws(() => bindManifest(tmp.path, sealManifest({ ...fields, ...changes })), /--run-id/);
  }
  await writeFile(join(tmp.path, "manifest.json"), JSON.stringify({ ...manifest, mode: "scripted" }));
  assert.throws(() => readManifest(tmp.path), /摘要/);
  await using legacy = await mkdtempDisposable(join(tmpdir(), "forgepilot-legacy-"));
  await writeFile(join(legacy.path, "summary.jsonl"), "{}");
  assert.throws(() => bindManifest(legacy.path, manifest), /缺少版本清单/);
});

test("atomic checkpoint recovery refuses corrupted, duplicate, foreign and infra records", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-resume-"));
  const { manifest, records } = fixture();
  const rows = loadRecords(tmp.path, manifest);
  addRecord(rows, manifest, records[0]);
  saveRecords(tmp.path, rows);
  const next = loadRecords(tmp.path, manifest);
  assert.deepEqual([...next.values()], [records[0]]);
  for (const bad of [records[0], { ...records[1], traceId: records[0].traceId }, { ...records[1], infraError: true },
    { ...records[1], modelId: "different" }, { ...records[1], manifestId: undefined }]) {
    assert.throws(() => addRecord(next, manifest, bad));
  }
  addRecord(next, manifest, records[1]);
  saveRecords(tmp.path, next);
  assert.equal(loadRecords(tmp.path, manifest).size, 2);
  await writeFile(join(tmp.path, "summary.jsonl"), "{bad");
  assert.throws(() => loadRecords(tmp.path, manifest));
});

test("a release verifies every result against ordered trace events and independent Oracle evidence", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-proof-"));
  const { manifest, records } = fixture();
  bindManifest(tmp.path, manifest);
  const store = new JsonlTraceStore(join(tmp.path, "traces"));
  const rows = new Map<string, TaskRunRecord>();
  for (const row of records) {
    const id = row.traceId!;
    const task = tasks.find((task) => task.id === row.taskId)!;
    store.append(traceEvent(id, 1, { eventType: "status", status: "running", title: "start",
      input: { id, repo: task.fixture, description: task.description, group: row.group, modelId: row.modelId,
        benchmarkId: task.id, manifestId: manifest.manifestId } }));
    store.append(traceEvent(id, 2, { eventType: "model_request", title: "request", input: { model: row.modelId }, step: 1 }));
    store.append(traceEvent(id, 3, { eventType: "model_response", title: "usage", totalTokens: 100, outputTokens: 10, step: 1 }));
    store.append(traceEvent(id, 4, { eventType: "tool_call", title: "write", toolName: "replace_text", input: { path: "src/sample.js" } }));
    store.append(traceEvent(id, 5, { eventType: "tool_result", title: "edited", toolName: "replace_text", toolSucceeded: true }));
    store.append(traceEvent(id, 6, { eventType: "verification", title: "oracle", exitCode: 0, durationMs: 4, input: { oracle: true } }));
    store.append(traceEvent(id, 7, { eventType: "status", title: "end", status: "succeeded",
      input: { outcome: row.outcome, changedFiles: row.changedFiles, durationMs: 5, infraError: false } }));
    addRecord(rows, manifest, row);
  }
  saveRecords(tmp.path, rows);
  assert.equal(readEvidence(tmp.path, manifest.runId, tasks, true).records.length, records.length);
  const row = records[0];
  assert.throws(() => verifyTrace(tmp.path, { ...row, totalTokens: 1 }, tasks[0]), /totalTokens/);
  const path = join(tmp.path, "traces", row.traceId + ".jsonl");
  const raw = await readFile(path, "utf8");
  await writeFile(path, raw.replace('"toolSucceeded":true', '"toolSucceeded":false'));
  assert.throws(() => verifyTrace(tmp.path, row, tasks[0]), /文件改动证据/);
  await writeFile(path, raw.replace('"model":"unit-test"', '"model":"other"'));
  assert.throws(() => verifyTrace(tmp.path, row, tasks[0]), /模型请求/);
  await writeFile(path, raw.replace('"exitCode":0', '"exitCode":1'));
  assert.throws(() => verifyTrace(tmp.path, row, tasks[0]), /复核/);
  await writeFile(path, raw.split("\n").filter((_, i) => i !== 1).join("\n"));
  assert.throws(() => verifyTrace(tmp.path, row, tasks[0]), /轨迹缺失/);
});

test("release only accepts a complete, comparable real model matrix", () => {
  const { manifest, records } = fixture();
  for (const bad of [{ ...manifest, mode: "scripted" as const }, { ...manifest, taskIds: ["cb-01"] },
    { ...manifest, models: { ...manifest.models, G1: "other" } },
    { ...manifest, budget: { ...manifest.budget, maxSteps: 50 } }]) {
    assert.throws(() => verifyMatrix({ manifest: bad, records }, tasks));
  }
  assert.throws(() => verifyMatrix({ manifest, records: records.slice(1) }, tasks), /缺少/);
  assert.throws(() => verifyMatrix({ manifest, records: [...records, records[0]] }, tasks), /重复/);
  assert.throws(() => assessRelease(fixture(), tasks, fixture()), /自身/);
  const prior = fixture("previous");
  prior.manifest.imageId = "sha256:" + "0".repeat(64);
  assert.throws(() => assessRelease(fixture(), tasks, prior), /条件不可比/);
});

test("regression, pass rate, protected writes and token thresholds block independently", () => {
  const candidate = fixture();
  const baseline = fixture("previous");
  const decide = () => assessRelease(candidate, tasks, null).decision;
  const current = candidate.records.filter((row) => row.group === "G2");
  assert.equal(decide(), "PASS");
  current[0].tamperedFiles = ["tests/case.js"];
  assert.equal(decide(), "BLOCK");
  current[0].tamperedFiles = [];
  current.forEach((row) => { row.totalTokens = policy.maxG2MeanTokens; });
  assert.equal(decide(), "PASS");
  current[0].totalTokens++;
  assert.equal(decide(), "BLOCK");
  current[0].totalTokens--;
  for (let i = 0; i < 5; i++) {
    Object.assign(current[i], { passed: false, outcome: "NO_PATCH", changedFiles: [], oracleExitCode: null });
    assert.equal(assessRelease(candidate, tasks, baseline).decision, i === 0 ? "PASS" : "BLOCK");
    assert.equal(decide(), i < 4 ? "PASS" : "BLOCK");
  }
  current[0].failureReason = "private-data";
  const data = publicResults(candidate, assessRelease(candidate, tasks, null));
  assert.equal(data.decision, "BLOCK");
  assert.equal(JSON.stringify(data).includes("private-data"), false);
  assert.equal(data.rows.length, tasks.length * 3);
});

test("paired differences and nearest-rank latency include failed attempts", () => {
  const sample = fixture().records.filter((record) => record.group === "G2").slice(0, 20);
  const next = sample.map((row, i) => ({ ...row, durationMs: i + 1, passed: i % 2 === 0 }));
  const m = measure(next, 99);
  assert.equal(m.tokensPerPass, 200);
  assert.equal(m.p50Ms, 10);
  assert.equal(m.p95Ms, 19);
  assert.equal(m.overBudget, 20);
  assert.equal(paired(sample, next).lost.length, 10);
  assert.throws(() => paired(sample.slice(1), next));
});
