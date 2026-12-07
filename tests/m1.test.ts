import assert from "node:assert/strict";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { demoDescription, requireRepo } from "@forgepilot/core-contracts";
import { createApp } from "../apps/server/src/app.ts";

test("repository access is bound to both the authorized repos and the current workspace", () => {
  const auth = { userId: "a", teamId: "local", allowedRepos: ["shipping-example"], canWriteCode: true, canRunShell: true };
  assert.doesNotThrow(() => requireRepo(auth, "shipping-example", "shipping-example"));
  assert.throws(() => requireRepo(auth, "other", "shipping-example"), /没有目标仓库/);
  assert.throws(() => requireRepo(auth, "other", "other"), /没有目标仓库/);
});

test("task submission validates input, records a successful run and replays SSE by event ID", async (t) => {
  await using traces = await mkdtempDisposable(join(tmpdir(), "forgepilot-api-"));
  const app = createApp({
    repo: "shipping-example", demo: true, tracePath: traces.path,
    async run({ auth, emit }) {
      assert.deepEqual(auth.allowedRepos, ["shipping-example"]);
      emit({ kind: "verification", title: "最终测试 · 退出码 0" });
      return { summary: "已通过", diff: "example diff" };
    },
  });
  t.after(() => app.close());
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
  const replay = await app.inject({ url: `${url}/${id}/events`, headers: { ...headers, "last-event-id": "2" } });
  assert.doesNotMatch(replay.body, /id: [12]\n/);
  assert.match(replay.body, /id: 3\n/);
  const persisted = await readFile(join(traces.path, id + ".jsonl"), "utf8");
  assert.equal(persisted.trim().split("\n").length, 4);
  const task = await app.inject({ url: `${url}/${id}`, headers });
  assert.deepEqual(task.json().result, { summary: "已通过", diff: "example diff" });
});
