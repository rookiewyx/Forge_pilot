import assert from "node:assert/strict";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { ITriageService, TriageResult } from "@forgepilot/core-contracts";
import { createPiTriage } from "@forgepilot/plugin-triage";
import { createApp } from "../apps/server/src/app.ts";
import { parseProjectConfig } from "../apps/server/src/project-config.ts";
import { createTaskService } from "../apps/server/src/task-service.ts";
import { startServices } from "../apps/server/src/services.ts";
import { JsonlTraceStore } from "../apps/server/src/trace-store.ts";
import { withDeadline } from "../apps/server/src/deadline.ts";
import { buildScriptedModel } from "../eval/src/smoke-models.ts";

const repo = "shop";
const description = "结算时收取了额外的运费";
const full: TriageResult = {
  taskType: "bug_fix", phenomenon: "运费不正确", triggerCondition: "满百", actualResult: "收取12元",
  expectedResult: "免运费", missingInfo: [], candidateRepos: [repo], confidence: 0.95,
};
const auth = { userId: "author", teamId: "a", canWriteCode: true, canRunShell: true, allowedRepos: [repo] };
const policy = parseProjectConfig({ testCmd: ["npm", "test"] });
const task = { id: "id", repo, description };
const headers = { host: "127.0.0.1" };
const answer = { round: 1, answers: { triggerCondition: "金额等于100元" } };
const apiPath = "/api/tasks";
const success = { summary: "fixed", diff: "diff" };

test("the process Cordis scope registers Pi only with a configured model", async () => {
  const demo = await startServices({}, null);
  assert.equal(demo.triage, undefined);
  await demo.stop();
  await assert.rejects(startServices({ FORGEPILOT_TRIAGE_MODE: "pi" }, null));
  const real = await startServices({}, { id: "test", baseURL: "http://127.0.0.1" });
  try { assert.equal(typeof real.triage?.analyze, "function"); }
  finally { await real.stop(); }
});

test("Pi triage is tool-free, rejects invalid fields, retries once and counts both attempts", async () => {
  const scripted = buildScriptedModel("triage", [
    { type: "text", text: JSON.stringify({ ...full, canWriteCode: true }) },
    { type: "text", text: JSON.stringify(full) },
  ]);
  const service = createPiTriage({ model: scripted.model, stream(model, context, options) {
    assert.equal(context.tools, undefined);
    assert.equal(options?.maxTokens, 1024);
    assert.match(JSON.stringify(context.messages), /等于100元/);
    return scripted.stream(model, context, options);
  } });
  const input = { task, answers: answer.answers, signal: AbortSignal.timeout(2000), allowedRepos: [repo] };
  const result = await service.analyze(input);
  assert.deepEqual(result, { result: full, totalTokens: 360, outputTokens: 120 });
  await assert.rejects(createPiTriage(buildScriptedModel("bad", [
    { type: "tool", name: "run_tests", args: {} }, { type: "text", text: "not JSON" },
    { type: "text", text: JSON.stringify(full) },
  ])).analyze(input), /有效结构/);
});

test("two clarification rounds survive restart, preserve human answers and scope, and run exactly once", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "forgepilot-clarify-"));
  const team = { id: "a", members: [{ userId: "author", tokenEnv: "AUTHOR" }, { userId: "member", tokenEnv: "MEMBER" }],
    canWriteCode: true, canRunShell: true, allowedRepos: [repo] };
  const alpha = { ...headers, "x-forgepilot-team": "a", authorization: "Bearer author" };
  const other = { ...alpha, authorization: "Bearer member" };
  let calls = 0;
  let runs = 0;
  const options: Parameters<typeof createApp>[0] = {
    demo: false, repo, tracePath: temp.path, credentials: { AUTHOR: "author", MEMBER: "member" },
    policy: parseProjectConfig({ testCmd: ["npm", "test"], teams: [team] }),
    triage: { async analyze(input) {
      calls++;
      assert.deepEqual(input.allowedRepos, [repo]);
      assert.equal(input.task.description, description);
      if (calls > 1) assert.equal(input.answers.triggerCondition, "金额等于100元");
      if (calls === 3) assert.equal(input.answers.expectedResult, "运费为0");
      return { result: { ...full, triggerCondition: "", expectedResult: calls === 1 ? full.expectedResult : "未知",
        candidateRepos: [repo, "not-authorized", repo], missingInfo: [] } };
    } },
    async run(input) {
      runs++;
      assert.deepEqual(input.auth.allowedRepos, [repo]);
      assert.deepEqual(input.triage?.candidateRepos, [repo]);
      assert.equal(input.triage?.expectedResult, "运费为0");
      assert.match(input.task.description, /金额等于100元[\s\S]*运费为0/);
      return success;
    },
  };
  let app = createApp(options);
  try {
    const submitted = await app.inject({ method: "POST", url: apiPath, headers: alpha, payload: { description } });
    assert.equal(submitted.statusCode, 202);
    const id = submitted.json().id;
    const url = apiPath + "/" + id;
    const get = async (round: number) => {
      for (let i = 0; i < 50; i++) {
        const data = (await app.inject({ url, headers: alpha })).json();
        if (data.status === "waiting_input" && data.pending.round === round) return data;
        await delay(5);
      }
      assert.fail("没有等到第 " + round + " 轮追问");
    };
    const post = (payload: object, user = alpha) =>
      app.inject({ method: "POST", url: url + "/clarify", headers: user, payload });
    assert.equal((await get(1)).pending.questions[0].field, "triggerCondition");
    assert.equal(runs, 0);
    assert.equal((await post(answer, other)).statusCode, 403);
    assert.equal((await post({ round: 1, answers: { triggerCondition: "  " } })).statusCode, 400);
    assert.equal((await post({ round: 1, answers: { ...answer.answers, actualResult: "oops" } })).statusCode, 400);
    assert.equal((await post({ ...answer, round: 2 })).statusCode, 409);
    assert.equal((await post(answer)).statusCode, 202);
    assert.equal((await get(2)).pending.questions[0].field, "expectedResult");
    assert.equal((await post(answer)).statusCode, 409);
    await app.close();
    app = createApp({ ...options, triage: undefined });
    assert.equal((await get(2)).pending.canAnswer, false);
    const second = { round: 2, answers: { expectedResult: "运费为0" } };
    assert.equal((await post(second)).statusCode, 403);
    await app.close();
    const expanded = { ...team, allowedRepos: [repo, "new"] };
    app = createApp({ ...options, policy: parseProjectConfig({ testCmd: ["npm", "test"], teams: [expanded],
      retrieval: { type: "enterprise", searchUrl: "http://127.0.0.1/search", allowedRepos: ["new"] } }) });
    assert.equal((await get(2)).pending.canAnswer, true);
    assert.equal(calls, 2);
    assert.equal(runs, 0);
    const replies = await Promise.all([post(second), post(second)]);
    assert.deepEqual(replies.map((reply) => reply.statusCode).sort(), [202, 409]);
    const stream = await app.inject({ url: url + "/events", headers: alpha });
    assert.match(stream.body, /"status":"succeeded"/);
    assert.equal(runs, 1);
    assert.equal(calls, 3);
    assert.doesNotMatch(await readFile(join(temp.path, id + ".jsonl"), "utf8"), /not-authorized|Bearer/);
    assert.deepEqual((await app.inject({ url, headers: alpha })).json().result, success);
  } finally { await app.close(); }
});

test("waiting work frees the only slot, is cancellable and cannot be resumed after cancellation", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "forgepilot-wait-"));
  const ran: string[] = [];
  const service = createTaskService({ repo, auth, reportError: (error) => { throw error; }, maxConcurrent: 1,
    store: new JsonlTraceStore(temp.path),
    triage: { async analyze({ task }) { return { result: task.description === description
      ? { ...full, missingInfo: ["triggerCondition"] } : full }; } },
    async run({ task }) { ran.push(task.id); return success; },
  });
  try {
    const a = service.submit(description)!;
    const b = service.submit("ok to run")!;
    await delay(30);
    assert.equal(service.get(a)?.status, "waiting_input");
    assert.equal(service.get(b)?.status, "succeeded");
    assert.deepEqual(ran, [b]);
    assert.equal(service.clarify(a, answer, { ...auth, canRunShell: false }), "forbidden");
    assert.equal(service.clarify(a, answer, { ...auth, allowedRepos: [] }), "not_found");
    assert.equal(service.cancel(a), true);
    assert.equal(service.get(a)?.status, "cancelled");
    assert.equal(service.clarify(a, answer), "conflict");
  } finally { await service.close(); }
});

test("invalid, non-repair, stalled or cancelled triage never reaches the executor", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "forgepilot-triage-"));
  const controller = new AbortController();
  const hold = delay(60);
  await assert.rejects(withDeadline(controller.signal, 5, () => hold), /timeout/i);
  let calls = 0;
  const triage: ITriageService = { async analyze({ task }) {
    if (task.description === "cancel") return new Promise(() => {});
    if (task.description === "error") throw new Error("secret from gateway");
    return { result: { ...full, taskType: "code_qa" } };
  } };
  const service = createTaskService({ repo, auth, triage, reportError: (error) => { throw error; }, store: new JsonlTraceStore(temp.path),
    async run() { calls++; return success; },
  });
  const ids = ["error", "question", "cancel"].map((description) => service.submit(description)!);
  await delay(30);
  service.cancel(ids[2]);
  await service.close();
  assert.deepEqual(ids.map((id) => service.get(id)?.status), ["failed", "failed", "cancelled"]);
  assert.doesNotMatch(service.get(ids[0])!.failure!, /secret/);
  assert.equal(calls, 0);
});

test("shutdown ends a live waiting SSE stream without cancelling the persisted ticket", { timeout: 9000 }, async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "forgepilot-live-wait-"));
  const options = { demo: false, repo, policy, workspaceKey: "a".repeat(64), tracePath: temp.path,
    triage: { async analyze() { return { result: { ...full, triggerCondition: "" } }; } },
    async run() { throw new Error("should wait"); } };
  const app = createApp(options);
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const created = await app.inject({ url: apiPath, method: "POST", payload: { description } });
  const url = apiPath + "/" + created.json().id;
  const response = await fetch(address + url + "/events", { signal: AbortSignal.timeout(5000) });
  const body = response.text();
  await app.close();
  assert.match(await body, /"status":"waiting_input"/);
  const other = createApp({ ...options, workspaceKey: "b".repeat(64) });
  try { assert.equal((await other.inject({ url })).statusCode, 404); }
  finally { await other.close(); }
  const next = createApp(options);
  try {
    const record = (await next.inject({ url })).json();
    assert.equal(record.pending.round, 1);
    assert.equal(record.pending.canAnswer, true);
  } finally { await next.close(); }
});

test("a third missing field after two rounds stops before execution", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "forgepilot-rounds-"));
  let runs = 0;
  const service = createTaskService({ repo, auth, store: new JsonlTraceStore(temp.path),
    reportError: (error) => { throw error; },
    triage: { async analyze({ answers }) {
      const field = answers.expectedResult ? "actualResult" : answers.triggerCondition ? "expectedResult" : "triggerCondition";
      return { result: { ...full, missingInfo: [field] } };
    } },
    async run() { runs++; return success; },
  });
  try {
    const id = service.submit(description)!;
    await delay(10);
    assert.equal(service.clarify(id, answer), "accepted");
    await delay(10);
    assert.equal(service.clarify(id, { round: 2, answers: { expectedResult: "免运费" } }), "accepted");
    await delay(10);
    assert.equal(service.get(id)?.status, "failed");
    assert.match(service.get(id)?.failure ?? "", /追问上限/);
    assert.equal(runs, 0);
  } finally { await service.close(); }
});
