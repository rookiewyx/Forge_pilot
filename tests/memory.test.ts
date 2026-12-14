import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMemory, localEmbedding, memoryText, openAIEmbedding, openSQLite } from "@forgepilot/plugin-memory";
import { startServices } from "../apps/server/src/services.ts";
import { approvedRows } from "../apps/server/src/export-approved.ts";
import { createTaskService } from "../apps/server/src/task-service.ts";
import { agentTask, recallExamples } from "../apps/server/src/task-memory.ts";
import { JsonlTraceStore } from "../apps/server/src/trace-store.ts";
import { auth, completed, task, verifyMemoryStore } from "./memory-cases.ts";

test("SQLite checks approval and verification, restricts scope before ranking and separates spaces", async () => {
  const store = await openSQLite(":memory:");
  try { await verifyMemoryStore(store); }
  finally { await store.close(); }
});

test("Cordis opens durable SQLite storage, refuses unscoped configuration and preserves decisions across restarts", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-memory-"));
  const config = { FORGEPILOT_MEMORY_BACKEND: "sqlite", FORGEPILOT_TRIAGE_MODE: "off" };
  const model = { id: "no-network", baseURL: "http://127.0.0.1" };
  await assert.rejects(startServices(config, model, tmp.path), /repoId/);
  const launch = async () => {
    const runtime = await startServices(config, model, tmp.path, task.repo);
    const memory = runtime.memory!;
    const store = new JsonlTraceStore(join(tmp.path, "traces"));
    const service = createTaskService({ repo: task.repo, auth, memory, store,
      reportError: (error) => { throw error; },
      async run() { const result = completed(); delete result.reviewCard!.decision; return result; },
    });
    const query = { task, auth, signal: AbortSignal.timeout(5000) };
    const submit = async () => {
      const id = service.submit(task.description)!;
      const stream = service.events(id)!;
      await new Promise<void>((resolve) => {
        const off = stream.subscribe((event) => {
          if (event.status === "succeeded") { off(); resolve(); }
        });
      });
      return id;
    };
    return { service, submit, store, recall: () => memory.recall(query), close: async () => {
      await service.close(); await runtime.stop();
    } };
  };
  const first = await launch();
  let source: string;
  try {
    const rejected = await first.submit();
    await first.service.decide(rejected, { status: "rejected" });
    assert.deepEqual(await first.recall(), []);
    source = await first.submit();
    assert.equal((await first.service.decide(source, { status: "approved" }, { ...auth, canReview: false })).error, "forbidden");
    assert.deepEqual(await first.recall(), []);
    await first.service.decide(source, { status: "approved" });
    await first.service.decide(source, { status: "approved" });
    const events = first.store.read(source);
    assert.deepEqual(events.slice(-2).map(({ eventType }) => eventType), ["review_decision", "memory_write"]);
    assert.equal(events.filter((event) => event.eventType === "memory_write").length, 1);
    assert.equal((await first.recall())[0].taskId, source);
    const rows = [...approvedRows(first.store, task.repo, auth)];
    assert.deepEqual(rows, [{ version: 1, taskId: source, description: task.description,
      files: ["src/shipping.ts"], needsHumanReview: true }]);
    assert.deepEqual([...approvedRows(first.store, task.repo, { ...auth, teamId: "other" })], []);
    assert.deepEqual([...approvedRows(first.store, task.repo, { ...auth, allowedRepos: [task.repo] })], []);
    assert.throws(() => [...approvedRows(first.store, task.repo, { ...auth, canReview: false })]);
  } finally { await first.close(); }
  const second = await launch();
  try {
    assert.equal(second.service.get(source)?.result?.reviewCard?.decision?.status, "approved");
    assert.equal((await second.recall())[0].taskId, source);
    const id = await second.submit();
    assert.deepEqual(second.store.read(id).find((event) => event.eventType === "memory_recall")?.input, { taskIds: [source] });
  } finally { await second.close(); }
});

test("an explicitly enabled compatible embedding endpoint receives only a filtered excerpt, never code or review data", async (t) => {
  assert.throws(() => openAIEmbedding({ baseURL: "http://external.invalid/v1", apiKey: "token" }));
  const embedding = openAIEmbedding({ baseURL: "https://external.invalid/v1/", apiKey: "separate" });
  const store = await openSQLite(":memory:");
  const memory = createMemory(store, embedding);
  const vector = Array<number>(1536).fill(1);
  const request = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "https://external.invalid/v1/embeddings");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer separate");
    assert.equal(init.redirect, "error");
    assert.deepEqual(JSON.parse(String(init.body)), { input: task.description,
      model: "text-embedding-3-small", encoding_format: "float" });
    return Response.json({ data: [{ embedding: vector }] });
  });
  const signal = AbortSignal.timeout(2000);
  try {
    const description = task.description + "\nuser@site.org\nhttps://site.org/path\n\x60\x60\x60secret\x60\x60\x60\napi_key=secret";
    assert.equal(memoryText(description), task.description);
    await memory.remember({ task: { ...task, description }, teamId: auth.teamId,
      repos: auth.allowedRepos, result: completed(), signal });
    assert.equal(request.mock.calls.length, 1);
    vector.pop();
    await assert.rejects(memory.recall({ auth, task, signal }), /1536/);
    await assert.rejects(createMemory(store, { ...localEmbedding, async embed() { return [NaN]; } })
      .recall({ auth, task, signal }), /向量/);
  } finally { await store.close(); }
});

test("memory failure never changes the human decision, leaks provider errors or blocks the next execution", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-memory-down-"));
  const store = new JsonlTraceStore(tmp.path);
  const down = async () => { throw new Error("private gateway keys"); };
  const service = createTaskService({ repo: task.repo, auth, store, memory: { remember: down, recall: down },
    reportError: (error) => { throw error; },
    async run({ examples }) {
      assert.deepEqual(examples, []);
      const result = completed();
      delete result.reviewCard!.decision;
      return result;
    },
  });
  const id = service.submit(task.description)!;
  await new Promise<void>((resolve) => service.events(id)!.subscribe(({ status }) => {
    if (status === "succeeded") resolve();
  }));
  assert.equal((await service.decide(id, { status: "approved" })).decision?.status, "approved");
  assert.deepEqual(store.read(id).at(-1)?.input, { outcome: "failed" });
  assert.doesNotMatch(JSON.stringify(store.read(id)), /private gateway/);
  await service.close();
});

test("similar examples have an explicit context limit and cannot replace the original ticket", async () => {
  const examples = await recallExamples({ async remember() { return "skipped"; }, async recall() {
    return ["x".repeat(2000), "valid", "valid-2", "valid-3"].map((description) => ({ taskId: description, description, files: [] }));
  } }, task, auth, AbortSignal.timeout(500), () => {});
  assert.ok(JSON.stringify(examples).length <= 1800);
  assert.deepEqual(examples.map((row) => row.description), ["valid", "valid-2"]);
  const prompt = agentTask(task, undefined, examples).description;
  assert.equal(prompt.startsWith(task.description), true);
  assert.match(prompt, /relatedFixes/);
  assert.equal(agentTask(task, undefined, []), task);
});
