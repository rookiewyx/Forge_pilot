import assert from "node:assert/strict";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { demoDescription } from "@forgepilot/core-contracts";
import type { TraceEvent } from "@forgepilot/core-contracts";
import { createApp } from "../apps/server/src/app.ts";
import { runWithDocker } from "../apps/server/src/harness.ts";

test("the task API drives Pi and an actual isolated Docker checkout until the regression passes", { timeout: 90_000 }, async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-docker-"));
  const repo = "shipping-example";
  const tracePath = join(tmp.path, "traces");
  const app = createApp({
    repo, demo: true, tracePath,
    run: runWithDocker({
      repo, workPath: join(tmp.path, "work"), image: "forgepilot-sandbox:m1", model: null,
      examplePath: resolve(import.meta.dirname, "../examples/shipping-bug"),
    }),
  });
  try {
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const submitted = await fetch(address + "/api/tasks", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: demoDescription }),
    });
    assert.equal(submitted.status, 202);
    const { id } = await submitted.json() as { id: string };
    const stream = await fetch(`${address}/api/tasks/${id}/events`, { signal: AbortSignal.timeout(75_000) });
    assert.equal(stream.status, 200);
    const payload = await stream.text();
    const events = payload.split("\n").filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as TraceEvent);
    const final = events.at(-1);
    assert.equal(final?.status, "succeeded", final?.detail ?? payload);
    const baseline = events.find((event) => event.title === "基线测试 · 退出码 1");
    assert.match(baseline?.detail ?? payload, /not ok .* at the threshold qualifies for free shipping/);
    assert.deepEqual(events.filter((event) => event.kind === "tool_call").map((event) => event.title),
      ["search_code", "read_file", "replace_text", "run_tests"]);
    const verified = events.find((event) => event.title === "最终测试 · 退出码 0");
    assert.match(verified?.detail ?? payload, /# pass 3/);
    const task = await fetch(`${address}/api/tasks/${id}`);
    assert.match((await task.json() as { result: { diff: string } }).result.diff, /subtotalCents >= freeShippingThreshold/);
    const trace = (await readFile(join(tracePath, id + ".jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(trace, events);
  } finally {
    await app.close();
  }
});
