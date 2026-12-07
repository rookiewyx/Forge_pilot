import assert from "node:assert/strict";
import { mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context } from "cordis";
import { demoDescription, requireRepo } from "@forgepilot/core-contracts";
import { createApp } from "../apps/server/src/app.ts";
import { parseProjectConfig } from "../apps/server/src/project-config.ts";
import { enterpriseRetriever } from "../apps/server/src/enterprise-retriever.ts";
import { isProtectedPath } from "@forgepilot/plugin-tools-sandbox";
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
  assert.equal(shouldStop(result(1, "AssertionError\napp.js:3:9\nduration_ms: 0.99")), false);
  assert.equal(shouldStop(result(1, "AssertionError\napp.js:4:9\nduration_ms: 0.10")), false);
  assert.equal(shouldStop(result(1, "AssertionError\napp.js:4:6\nduration_ms: 0.21")), true);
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
