import assert from "node:assert/strict";
import type { AuthContext, TaskResult } from "@forgepilot/core-contracts";
import { createMemory, localEmbedding } from "@forgepilot/plugin-memory";
import type { MemoryStore } from "@forgepilot/plugin-memory";

export const auth: AuthContext = { teamId: "shop", userId: "a", allowedRepos: ["checkout", "prices"],
  canRunShell: true, canWriteCode: true, canReview: true };
export const task = { id: "new", repo: "checkout", description: "满100元订单免运费失效" };
export function completed(): TaskResult {
  const check = { kind: "test" as const, summary: "test output", command: ["npm", "test"] as const, durationMs: 10 };
  return { summary: "untrusted model narrative", diff: "implementation here", reviewCard: {
    intent: task.description, changes: [{ kind: "source", files: ["src/shipping.ts"] }],
    baseline: { ...check, exitCode: 1 }, final: [{ ...check, exitCode: 0 }],
    decision: { reviewer: "user", status: "approved", decidedAt: new Date().toISOString() },
  } };
}

export async function verifyMemoryStore(store: MemoryStore) {
  const memory = createMemory(store, localEmbedding);
  const signal = AbortSignal.timeout(15_000);
  const query = { task, auth, signal };
  const base = { task: { ...task, id: "prior" }, teamId: auth.teamId, repos: auth.allowedRepos, signal };
  const missing = completed();
  delete missing.reviewCard!.decision;
  const rejected = completed();
  rejected.reviewCard!.decision = { ...rejected.reviewCard!.decision!, status: "rejected" };
  const failed = completed();
  failed.reviewCard!.final[0].exitCode = 1;
  const noTests = completed();
  noTests.reviewCard!.final = [];
  for (const result of [missing, rejected, failed, noTests]) {
    assert.equal(await memory.remember({ ...base, result }), "skipped");
  }
  assert.deepEqual(await memory.recall(query), []);
  const row = { ...base, result: completed() };
  assert.equal(await memory.remember(row), "stored");
  await memory.remember(row);
  const example = { taskId: "prior", description: task.description, files: ["src/shipping.ts"] };
  assert.deepEqual(await memory.recall(query), [example]);
  assert.deepEqual(await memory.recall({ ...query, task: base.task }), []);
  assert.deepEqual(await memory.recall({ ...query, auth: { ...auth, teamId: "outsider" } }), []);
  assert.deepEqual(await memory.recall({ ...query, auth: { ...auth, allowedRepos: [task.repo] } }), []);
  assert.deepEqual(await memory.recall({ ...query, task: { ...task, repo: "prices" } }), []);
  await assert.rejects(memory.recall({ ...query, auth: { ...auth, allowedRepos: [] } }));
  const alternative = createMemory(store, { ...localEmbedding, id: "incompatible" });
  assert.deepEqual(await alternative.recall(query), []);
  assert.deepEqual(await memory.recall({ ...query, task: { ...task, description: "analytics cache expired" } }), []);
  for (let index = 0; index < 5; index++) {
    await memory.remember({ ...row, task: { ...task, id: "private-" + index }, repos: [...row.repos, "private"] });
  }
  assert.deepEqual(await memory.recall(query), [example]);
  assert.equal((await memory.recall({ ...query, auth: { ...auth, allowedRepos: [...row.repos, "private"] } })).length, 3);
}
