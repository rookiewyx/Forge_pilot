import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { Context } from "cordis";
import { demoDescription, requireAllowedRepo, requireRepo } from "@forgepilot/core-contracts";
import type { TraceEntry } from "@forgepilot/core-contracts";
import { isTransientModelError, wrapStreamWithTransientRetry } from "@forgepilot/plugin-llm-adapter";
import type { ForgeModel } from "@forgepilot/plugin-llm-adapter";
import { piAgentLoop } from "@forgepilot/plugin-loop-pi";
import { createApp } from "../apps/server/src/app.ts";
import { parseProjectConfig } from "../apps/server/src/project-config.ts";
import { createTaskService } from "../apps/server/src/task-service.ts";
import { JsonlTraceStore } from "../apps/server/src/trace-store.ts";
import { enterpriseRetriever } from "@forgepilot/plugin-retriever-enterprise";
import { isProtectedPath, summarizeOutput } from "@forgepilot/plugin-tools-sandbox";
import { createVerificationBreaker } from "../packages/plugin-loop-pi/src/verification-breaker.ts";

const policy = parseProjectConfig({ testCmd: ["node", "--test"] });

test("repository access is bound to both the authorized repos and the current workspace", () => {
  const auth = { userId: "a", teamId: "local", allowedRepos: ["shipping-example"], canWriteCode: true, canRunShell: true };
  assert.doesNotThrow(() => requireRepo(auth, "shipping-example", "shipping-example"));
  assert.throws(() => requireRepo(auth, "other", "shipping-example"), /没有目标仓库/);
  assert.throws(() => requireRepo(auth, "other", "other"), /没有目标仓库/);
});

test("task submission validates input and restores the completed result and SSE after restart", async () => {
  await using traces = await mkdtempDisposable(join(tmpdir(), "forgepilot-api-"));
  const options = {
    repo: "shipping-example", demo: true, tracePath: traces.path, policy,
    async run({ auth, emit }: Parameters<Parameters<typeof createApp>[0]["run"]>[0]) {
      assert.deepEqual(auth.allowedRepos, ["shipping-example"]);
      emit({ eventType: "verification", title: "最终测试 · 退出码 0", exitCode: 0 });
      return { summary: "已通过", diff: "example diff" };
    },
  };
  const app = createApp(options);
  const headers = { host: "127.0.0.1" };
  const url = "/api/tasks";
  const submit = (description: string) => app.inject({ method: "POST", url, headers, payload: { description } });
  assert.equal((await submit("")).statusCode, 400);
  assert.equal((await submit("another valid defect")).statusCode, 422);
  assert.equal((await app.inject({ url: "/api/config", headers: { ...headers, origin: "https://other.example" } })).statusCode, 403);
  const result = await submit(demoDescription);
  assert.equal(result.statusCode, 202);
  const { id } = result.json();
  const sse = await app.inject({ url: `${url}/${id}/events`, headers });
  assert.match(sse.headers["content-type"]!, /^text\/event-stream/);
  assert.match(sse.body, /最终测试/);
  assert.match(sse.body, /"status":"succeeded"/);
  const persisted = await readFile(join(traces.path, id + ".jsonl"), "utf8");
  assert.equal(persisted.trim().split("\n").length, 4);
  await app.close();
  const restarted = createApp({ ...options, async run() { throw new Error("history must not rerun"); } });
  try {
    const history = await restarted.inject({ url, headers });
    assert.equal(history.json()[0].id, id);
    const replay = await restarted.inject({ url: `${url}/${id}/events`, headers: { ...headers, "last-event-id": "2" } });
    assert.doesNotMatch(replay.body, /id: [12]\n/);
    assert.match(replay.body, /id: 3\n/);
    assert.match(replay.body, /"exitCode":0/);
    const task = await restarted.inject({ url: `${url}/${id}`, headers });
    assert.deepEqual(task.json().result, { summary: "已通过", diff: "example diff" });
  } finally {
    await restarted.close();
  }
});

test("legacy JSONL and a torn last write keep valid history, with running work marked interrupted", async () => {
  await using traces = await mkdtempDisposable(join(tmpdir(), "forgepilot-legacy-"));
  const id = randomUUID();
  const now = new Date().toISOString();
  await writeFile(join(traces.path, id + ".jsonl"), [
    JSON.stringify({ id: 1, kind: "status", status: "queued", title: "任务已提交", detail: demoDescription, time: now }),
    JSON.stringify({ id: 2, kind: "status", status: "running", title: "开始执行", time: now }),
    '{"id":3',
  ].join("\n"));
  const options = {
    repo: "shipping-example", demo: true, tracePath: traces.path, policy,
    async run() { throw new Error("history must not rerun"); },
  };
  const first = createApp(options);
  await first.close();
  const restarted = createApp(options);
  try {
    const response = await restarted.inject({ url: `/api/tasks/${id}/events`, headers: { host: "127.0.0.1" } });
    assert.match(response.body, /"status":"interrupted"/);
    assert.doesNotMatch(response.body, /id: 4/);
  } finally {
    await restarted.close();
  }
});

test("verification breaker ignores timing and stack locations, and resets on success", () => {
  const shouldStop = createVerificationBreaker(3);
  const result = (code: number, output: string) => ({ exitCode: code, durationMs: 4, summary: output });
  assert.equal(shouldStop(result(1, "✖ test case (1.934ms)\nAssertionError\napp.js:3:9\nduration_ms: 0.99")), false);
  assert.equal(shouldStop(result(1, "✖ test case (0.421ms)\nAssertionError\napp.js:4:9\nduration_ms: 0.10")), false);
  assert.equal(shouldStop(result(1, "✖ test case (2.105ms)\nAssertionError\napp.js:4:6\nduration_ms: 0.21")), true);
  assert.equal(shouldStop(result(0, "pass")), false);
  assert.equal(shouldStop(result(1, "AssertionError\napp.js:4:6")), false);
});

test("project verification commands are argument arrays and protected paths add to built-in rules", () => {
  assert.throws(() => parseProjectConfig({ testCmd: "npm test" }));
  assert.throws(() => parseProjectConfig({ testCmd: ["node"], protectedPaths: ["../outside"] }));
  assert.equal(isProtectedPath("lib/module.test.mts", []), true);
  assert.equal(isProtectedPath("pkg/worker_test.go", []), true);
  assert.equal(isProtectedPath("checks/config.yaml", ["checks/**"]), true);
  assert.equal(isProtectedPath("src/worker.go", ["checks/**"]), false);
});

test("enterprise retrieval requests and returns only allowed repositories", async (t) => {
  const hit = { commit: "a".repeat(40), filePath: "src/main.ts", line: 1, snippet: "export {}" };
  const request = t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(typeof options?.body, "string");
    assert.deepEqual(JSON.parse(options!.body as string), { query: "export", repos: ["workspace", "shared"], limit: 12 });
    return Response.json({ hits: [{ ...hit, repo: "shared" }, { ...hit, repo: "private" }] });
  });
  const ctx = new Context();
  ctx.plugin(enterpriseRetriever, { repo: "workspace", searchUrl: "https://index.example.invalid/search",
    signal: new AbortController().signal });
  await ctx.start();
  try {
    const auth = { teamId: "local", userId: "operator", allowedRepos: ["workspace", "shared"],
      canWriteCode: true, canRunShell: true };
    await assert.rejects(ctx.forgeRetriever.searchCode("private", "export", auth), /没有目标仓库/);
    assert.deepEqual(await ctx.forgeRetriever.searchCode("workspace", "export", auth), [{ ...hit, repo: "shared" }]);
    assert.equal(request.mock.callCount(), 1);
  } finally {
    await ctx.stop();
  }
});

test("requireAllowedRepo allows authorized cross-repo reads while requireRepo enforces workspace binding", () => {
  const auth = { userId: "a", teamId: "local", allowedRepos: ["workspace", "shared"], canWriteCode: true, canRunShell: true };
  assert.doesNotThrow(() => requireAllowedRepo(auth, "shared"));
  assert.throws(() => requireAllowedRepo(auth, "secret"), /没有目标仓库/);
  assert.throws(() => requireRepo(auth, "workspace", "shared"), /没有目标仓库/);
});

test("summarizeOutput preserves both initial root-cause error and final summary when logs overflow", () => {
  const headError = "ERROR src/index.ts(12,5): TS2322 Type 'string' is not assignable to type 'number'.";
  const middleNoise = "\n" + "intermediate log line ".repeat(600) + "\n";
  const tailSummary = "Test Suites: 1 failed, 12 passed, 13 total";
  const summary = summarizeOutput(headError + middleNoise + tailSummary, 800);
  assert.ok(summary.length <= 800);
  assert.ok(summary.includes("TS2322"));
  assert.ok(summary.includes("已省略中间"));
  assert.ok(summary.includes(tailSummary));
});

test("sandbox worker supports file listing, paginated line-numbered reads, CRLF replacement, and multi-match line diagnostics", async () => {
  await using workspace = await mkdtempDisposable(join(tmpdir(), "forgepilot-worker-"));
  await mkdir(join(workspace.path, "src"), { recursive: true });
  await mkdir(join(workspace.path, ".git"), { recursive: true });
  await writeFile(join(workspace.path, ".git", "config"), "secret");
  const lines = Array.from({ length: 10 }, (_, index) => `const v${index + 1} = ${index % 2 === 0 ? "TARGET" : index};`);
  await writeFile(join(workspace.path, "src", "sample.ts"), lines.join("\r\n") + "\r\n", "utf8");

  const workerPath = resolve(import.meta.dirname, "../docker/sandbox-worker.mjs");
  const invokeWorker = (op: string, payload: object) => new Promise<{ code: number; stdout: string; stderr: string }>((res, rej) => {
    const child = spawn(process.execPath, [workerPath, op], {
      env: { ...process.env, FORGEPILOT_WORKSPACE_ROOT: workspace.path },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", rej);
    child.once("close", (code) => res({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });

  const listed = await invokeWorker("list", {});
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), ["src/sample.ts"]);

  const forbidden = await invokeWorker("list", { directory: ".git" });
  assert.notEqual(forbidden.code, 0);

  const page = await invokeWorker("read", { path: "src/sample.ts", startLine: 2, endLine: 4 });
  assert.equal(page.code, 0, page.stderr);
  assert.match(page.stdout, /第 2-4 行 \/ 共 10 行/);
  assert.match(page.stdout, /2 \| const v2 = 1;/);
  assert.match(page.stdout, /startLine=5/);

  const ambiguous = await invokeWorker("replace", { path: "src/sample.ts", before: "TARGET", after: "UPDATED" });
  assert.notEqual(ambiguous.code, 0);
  assert.match(ambiguous.stderr, /匹配到 5 处（位于第 1, 3, 5, 7, 9 行）/);

  const overlapPath = join(workspace.path, "src", "overlap.ts");
  await writeFile(overlapPath, "aaa");
  const overlap = await invokeWorker("replace", { path: "src/overlap.ts", before: "aa", after: "X" });
  assert.notEqual(overlap.code, 0);
  assert.match(overlap.stderr, /匹配到 2 处/);
  assert.equal(await readFile(overlapPath, "utf8"), "aaa");

  const crlfPatch = await invokeWorker("replace", {
    path: "src/sample.ts",
    before: "const v1 = TARGET;\nconst v2 = 1;",
    after: "const v1 = 42;\nconst v2 = 1;",
  });
  assert.equal(crlfPatch.code, 0, crlfPatch.stderr);
  const updatedRaw = await readFile(join(workspace.path, "src", "sample.ts"), "utf8");
  assert.ok(updatedRaw.startsWith("const v1 = 42;\r\nconst v2 = 1;\r\n"));
});

function createScriptedModel(turns: Array<
  | { type: "tool"; name: string; args: JsonObject }
  | { type: "text"; text: string }
>): ForgeModel {
  const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const model: ForgeModel["model"] = {
    id: "scripted-test-model",
    name: "Scripted Test Model",
    provider: "forgepilot",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1",
    reasoning: false,
    input: ["text"],
    cost: zeroCost,
    contextWindow: 65_536,
    maxTokens: 4_096,
  };
  let cursor = 0;
  return {
    model,
    stream(activeModel) {
      const step = turns[cursor++];
      const message: AssistantMessage = {
        role: "assistant",
        content: step?.type === "tool"
          ? [{ type: "toolCall", id: `call-${cursor}`, name: step.name, arguments: step.args }]
          : [{ type: "text", text: step?.type === "text" ? step.text : "已完成" }],
        api: activeModel.api,
        provider: activeModel.provider,
        model: activeModel.id,
        stopReason: step?.type === "tool" ? "toolUse" : "stop",
        usage: { ...zeroCost, input: 10, output: 10, totalTokens: 20, cost: { ...zeroCost, total: 0 } },
        timestamp: Date.now(),
      };
      const eventStream = createAssistantMessageEventStream();
      eventStream.push({ type: "start", partial: message });
      eventStream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
      return eventStream;
    },
  };
}

test("piAgentLoop workflow gate intercepts premature stop on unverified edits and allows self-verification", async () => {
  const ctx = new Context();
  let patchCount = 0;
  let verifyCount = 0;
  ctx.set("forgeRetriever", { async searchCode() { return []; } });
  ctx.set("forgeToolExecutor", {
    verificationKinds: ["build", "test"],
    async listFiles() { return ["src/shipping.js"]; },
    async readFile() { return "1 | code"; },
    async applyPatch() { patchCount += 1; },
    async runVerification(_repo, _auth, kind = "test") {
      verifyCount += 1;
      return { exitCode: 0, summary: `${kind} passed`, durationMs: 12 };
    },
  });
  ctx.set("forgeModel", createScriptedModel([
    { type: "tool", name: "replace_text", args: { path: "src/shipping.js", before: "a", after: "b" } },
    { type: "text", text: "我改好了但忘了跑单测" },
    { type: "tool", name: "run_tests", args: { kind: "test" } },
    { type: "text", text: "已运行单测并确认通过。" },
  ]));
  ctx.plugin(piAgentLoop);
  await ctx.start();
  try {
    const events: TraceEntry[] = [];
    const summary = await ctx.forgeAgentLoop.run({
      task: { id: randomUUID(), repo: "demo", description: "fix bug" },
      auth: { userId: "u", teamId: "t", allowedRepos: ["demo"], canWriteCode: true, canRunShell: true },
      budget: { maxSteps: 10, maxTokens: 10_000, repeatedFailureLimit: 3, signal: new AbortController().signal },
      onEvent: (entry) => events.push(entry),
    });
    assert.equal(patchCount, 1);
    assert.equal(verifyCount, 1);
    assert.equal(summary, "已运行单测并确认通过。");
    assert.ok(events.some((event) => event.eventType === "guardrail" && event.title === "验证门禁拦截"));
  } finally {
    await ctx.stop();
  }
});

test("piAgentLoop aborts when the agent thrashes on the same file without passing verification", async () => {
  const ctx = new Context();
  ctx.set("forgeRetriever", { async searchCode() { return []; } });
  ctx.set("forgeToolExecutor", {
    async readFile() { return "1 | code"; },
    async applyPatch() { /* no-op */ },
    async runVerification() { return { exitCode: 1, summary: "fail", durationMs: 5 }; },
  });
  ctx.set("forgeModel", createScriptedModel(
    Array.from({ length: 7 }, (_, i) => ({
      type: "tool" as const,
      name: "replace_text",
      args: { path: "src/app.ts", before: `v${i}`, after: `v${i + 1}` },
    })),
  ));
  ctx.plugin(piAgentLoop);
  await ctx.start();
  try {
    await assert.rejects(
      ctx.forgeAgentLoop.run({
        task: { id: randomUUID(), repo: "demo", description: "fix bug" },
        auth: { userId: "u", teamId: "t", allowedRepos: ["demo"], canWriteCode: true, canRunShell: true },
        budget: { maxSteps: 15, maxTokens: 10_000, repeatedFailureLimit: 3, signal: new AbortController().signal },
        onEvent: () => {},
      }),
      /对文件 src\/app\.ts 连续修改 6 次/,
    );
  } finally {
    await ctx.stop();
  }
});

test("task service queues excess submissions in FIFO order and supports zero-cost queued cancellation", async () => {
  await using traces = await mkdtempDisposable(join(tmpdir(), "forgepilot-queue-"));
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((res) => {
    releaseFirst = res;
  });
  let unblockFirst!: () => void;
  const firstGate = new Promise<void>((res) => {
    unblockFirst = res;
  });
  const executed: string[] = [];

  const service = createTaskService({
    repo: "demo",
    auth: { userId: "u", teamId: "t", allowedRepos: ["demo"], canWriteCode: true, canRunShell: true },
    store: new JsonlTraceStore(traces.path),
    maxConcurrent: 1,
    maxQueued: 2,
    reportError: () => {},
    async run({ task }) {
      executed.push(task.description);
      if (task.description === "task-1") {
        releaseFirst();
        await firstGate;
      }
      return { summary: `done ${task.description}`, diff: "diff" };
    },
  });

  try {
    const id1 = service.submit("task-1")!;
    await firstStarted;
    const id2 = service.submit("task-2")!;
    const id3 = service.submit("task-3")!;
    const id4 = service.submit("task-4");

    assert.ok(id1 && id2 && id3);
    assert.equal(id4, undefined);
    assert.equal(service.get(id1)?.status, "running");
    assert.equal(service.get(id2)?.status, "queued");
    assert.equal(service.get(id3)?.status, "queued");

    assert.equal(service.cancel(id2), true);
    assert.equal(service.get(id2)?.status, "cancelled");

    unblockFirst();
    while (service.get(id3)?.status !== "succeeded") {
      await new Promise((res) => setTimeout(res, 10));
    }
    assert.deepEqual(executed, ["task-1", "task-3"]);
  } finally {
    await service.close();
  }
});

test("wrapStreamWithTransientRetry transparently recovers from mid-stream ECONNRESET without leaking partial error", async () => {
  assert.equal(isTransientModelError("Connection error.: read ECONNRESET"), true);
  assert.equal(isTransientModelError("Invalid API key"), false);

  const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let attempts = 0;
  const flakyBase: ForgeModel["stream"] = (activeModel) => {
    attempts += 1;
    const stream = createAssistantMessageEventStream();
    const baseMsg: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: attempts === 1 ? "partial" : "recovered response" }],
      api: activeModel.api,
      provider: activeModel.provider,
      model: activeModel.id,
      stopReason: attempts === 1 ? "error" : "stop",
      errorMessage: attempts === 1 ? "Connection error.: read ECONNRESET" : undefined,
      usage: { ...zeroCost, input: 5, output: 5, totalTokens: 10, cost: { ...zeroCost, total: 0 } },
      timestamp: Date.now(),
    };
    stream.push({ type: "start", partial: baseMsg });
    if (attempts === 1) {
      stream.push({ type: "error", reason: "error", error: baseMsg });
    } else {
      stream.push({ type: "done", reason: "stop", message: baseMsg });
    }
    return stream;
  };

  const wrapped = wrapStreamWithTransientRetry(flakyBase, { maxAttempts: 3, baseDelayMs: 5 });
  const dummyModel = createScriptedModel([]).model;
  const fakeCtx = { messages: [] } as unknown as Parameters<ForgeModel["stream"]>[1];
  const finalMsg = await wrapped(dummyModel, fakeCtx).result();

  assert.equal(attempts, 2);
  assert.equal(finalMsg.stopReason, "stop");
  assert.deepEqual(finalMsg.content, [{ type: "text", text: "recovered response" }]);
});

test("stream retry settles throws, premature closes and cancellation exactly once", { timeout: 4000 }, async () => {
  const model = createScriptedModel([]).model;
  const ctx = { messages: [] } as unknown as Parameters<ForgeModel["stream"]>[1];
  let attempts = 0;
  const retry = wrapStreamWithTransientRetry(() => {
    if (++attempts === 1) throw new Error("ECONNRESET");
    const stream = createAssistantMessageEventStream();
    stream.end();
    return stream;
  }, { maxAttempts: 2, baseDelayMs: 1 });
  const failed = await retry(model, ctx).result();
  assert.equal(failed.stopReason, "error");
  assert.match(failed.errorMessage!, /Premature close/);
  assert.equal(attempts, 2);
  const cancelled = await retry(model, ctx, { signal: AbortSignal.abort() }).result();
  assert.equal(cancelled.stopReason, "aborted");
  assert.equal(attempts, 2);
  assert.throws(() => wrapStreamWithTransientRetry(retry, { maxAttempts: 0 }));
});
