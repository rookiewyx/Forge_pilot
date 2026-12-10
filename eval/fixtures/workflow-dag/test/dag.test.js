import assert from "node:assert/strict";
import test from "node:test";
import { exportSucceededCheckpoint, parseCheckpointCompletedMap } from "../src/checkpoint.js";
import { executeWorkflowDag } from "../src/scheduler.js";

test("executes diamond DAG in topological order once per node", async () => {
  const order = [];
  const result = await executeWorkflowDag([
    { id: "A", run: async () => { order.push("A"); return 2; } },
    { id: "B", dependsOn: ["A"], run: async ({ A }) => { order.push("B"); return A * 3; } },
    { id: "C", dependsOn: ["A"], run: async ({ A }) => { order.push("C"); return A + 5; } },
    { id: "D", dependsOn: ["B", "C"], run: async ({ B, C }) => { order.push("D"); return B + C; } },
  ]);

  assert.equal(result.statuses.D, "succeeded");
  assert.equal(result.outputs.D, 13);
  assert.equal(order.filter((x) => x === "D").length, 1);
});

test("exports checkpoint and resumes remaining workflow nodes without rerunning succeeded ones", async () => {
  let ranA = 0;
  const first = await executeWorkflowDag([
    { id: "A", run: async () => { ranA += 1; return "seed"; } },
    { id: "B", dependsOn: ["A"], run: async () => { throw new Error("transient"); } },
  ]);
  assert.equal(first.statuses.A, "succeeded");
  assert.equal(first.statuses.B, "failed");

  const ckpt = exportSucceededCheckpoint(first);
  const resumed = await executeWorkflowDag([
    { id: "A", run: async () => { ranA += 1; return "seed"; } },
    { id: "B", dependsOn: ["A"], run: async ({ A }) => `${A}-ok` },
  ], { initialCompleted: parseCheckpointCompletedMap(ckpt) });

  assert.equal(ranA, 1);
  assert.equal(resumed.outputs.B, "seed-ok");
});
