import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposable, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { checked, command, DockerWorkspace } from "@forgepilot/plugin-tools-sandbox";
import { JsonlTraceStore, traceEvent } from "../apps/server/src/trace-store.ts";
import { executeTaskAblationRun } from "../eval/src/ablation-harness.ts";
import { loadBenchmarkTasks } from "../eval/src/dataset.ts";
import { classifyAndSummarizeRun } from "../eval/src/oracle-judge.ts";
import type { RawExecutionTelemetry } from "../eval/src/oracle-judge.ts";
import { referenceEvidence } from "../eval/src/reference-evidence.ts";
import { taskRunRecordSchema } from "../eval/src/schema.ts";
import { buildScriptedModel } from "../eval/src/smoke-models.ts";
import { CodeIndexStore } from "../services/code-index-service/src/store.ts";

test("a timed-out evaluation records a terminal budget failure and cleans up without running the Oracle", async (t) => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-eval-timeout-"));
  const workRoot = join(tmp.path, "work");
  const traceStore = new JsonlTraceStore(join(tmp.path, "traces"));
  const [task] = await loadBenchmarkTasks();
  const id = randomUUID();
  const deadline = new AbortController();
  const timeoutMs = 12_345;
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === timeoutMs ? deadline.signal : timeout(ms));
  t.mock.method(DockerWorkspace.prototype, "start", async () => { deadline.abort(); });
  const cleanup = t.mock.method(DockerWorkspace.prototype, "close", async () => {});
  const result = await executeTaskAblationRun({
    runId: "timeout", fixturesRoot: resolve(import.meta.dirname, "../eval/fixtures"), workRoot,
    traceStore, image: "mock", primaryModel: null, customModelFactory: () => buildScriptedModel("timeout", []),
    budget: { maxSteps: 5, maxTokens: 5000, repeatedFailureLimit: 3, timeoutMs },
  }, "G2", task, id);
  assert.equal(result.outcome, "BUDGET_EXHAUSTED");
  assert.equal(result.infraError, false);
  assert.equal(result.passed, false);
  assert.equal(result.oracleExitCode, null);
  assert.equal(traceStore.read(id).at(-1)?.status, "failed");
  assert.equal(cleanup.mock.callCount(), 1);
  assert.deepEqual(await readdir(workRoot), []);
});

test("business HTTP errors in Oracle assertions do not trigger model retries or exclude failed repairs", () => {
  const telemetry: RawExecutionTelemetry = {
    runId: "rate-limit", taskId: "gg-01", group: "G2", modelId: "mock", fixture: "gateway-guard",
    category: "concurrency_resource", durationMs: 10, changedPaths: ["src/limits.js"], loopError: null,
    events: [traceEvent(randomUUID(), 1, { eventType: "tool_result", title: "测试完成", toolName: "run_tests", exitCode: 0 })],
    oracleResult: { exitCode: 1, durationMs: 1, summary: "AssertionError: expected HTTP 429, received 200" },
  };
  const failed = taskRunRecordSchema.parse(classifyAndSummarizeRun(telemetry));
  assert.equal(failed.outcome, "OVERFIT_PATCH");
  assert.equal(failed.infraError, false);
  assert.match(failed.failureReason!, /429/);
  const network = classifyAndSummarizeRun({ ...telemetry, loopError: "Connection error: ECONNRESET", oracleResult: null });
  assert.equal(network.infraError, true);
  const { infraError, ...legacy } = failed;
  assert.ok(taskRunRecordSchema.safeParse(legacy).success);
});

test("a reference read requires numbered source content from the expected file", async () => {
  const store = new CodeIndexStore(":memory:");
  const repo = "pricing-sdk";
  const path = "src/delivery.ts";
  try {
    await store.replaceRepository({ repo, commit: "a".repeat(40), packageName: repo }, (async function* () {
      yield { path, modulePath: "src/delivery", content: "  \nexport const fee = 1;", definitions: [], references: [] };
    })());
    const read = (startLine: number, target = path) => referenceEvidence([{
      eventType: "tool_result", title: "读取完成", toolName: "read_reference_file",
      detail: store.readFile(repo, path, { startLine, endLine: startLine })!.text,
    }], repo, target).referenceRead;
    assert.equal(read(1), false);
    assert.equal(read(2), true);
    assert.equal(read(3), false);
    assert.equal(read(2, "src/other.ts"), false);
    const structured = { eventType: "tool_result" as const, toolName: "read_reference_file", title: "ok",
      reference: { repo, filePath: path, hasContent: true } };
    assert.equal(referenceEvidence([structured], repo, path).referenceRead, true);
    assert.equal(referenceEvidence([{ ...structured, toolSucceeded: false }], repo, path).referenceRead, false);
    assert.equal(referenceEvidence([structured], "other", path).referenceRead, false);
  } finally {
    store.close();
  }
});

test("long command logs retain both ends while file capture fails closed on truncation and ignores stderr", async () => {
  const run = (length: number, mode: "file" | "log") => command(process.execPath, ["-e",
    "process.stderr.write('diagnostic');process.stdout.write('HEAD' + 'x'.repeat(" + length + ") + 'TAIL')"],
    AbortSignal.timeout(10000), undefined, mode);
  const log = await run(180000, "log");
  assert.equal(log.truncated, true);
  assert.match(log.output.slice(0, 50), /HEAD/);
  assert.match(log.output.slice(-50), /TAIL/);
  const raw = await run(180000, "file");
  assert.equal(checked(raw, "snapshot"), "HEAD" + "x".repeat(180000) + "TAIL");
  const overflow = await run(1048576, "file");
  assert.throws(() => checked(overflow, "snapshot"), /已截断/);
});

test("guardrail and tool telemetry is independent from UI wording and non-test checks", () => {
  const id = randomUUID();
  const events = [
    traceEvent(id, 1, { eventType: "tool_result", title: "OK", toolName: "replace_text", toolSucceeded: false }),
    traceEvent(id, 2, { eventType: "tool_result", title: "OK", toolName: "run_tests", verificationKind: "lint", exitCode: 0 }),
    traceEvent(id, 3, { eventType: "guardrail", title: "Remind", guardrailKind: "verification_required" }),
    traceEvent(id, 4, { eventType: "guardrail", title: "Stop", guardrailKind: "repeated_failure" }),
  ];
  const result = classifyAndSummarizeRun({
    runId: "typed", group: "G2", modelId: "mock", taskId: "cb-01", fixture: "commerce-billing",
    category: "cross_module_contract", durationMs: 10, changedPaths: [], oracleResult: null, events, loopError: null,
  });
  assert.equal(result.failedReplaceCalls, 1);
  assert.equal(result.visibleExitCodeAfterEdit, null);
  assert.equal(result.workflowGateHits, 1);
  assert.equal(result.outcome, "CIRCUIT_BROKEN");
});
