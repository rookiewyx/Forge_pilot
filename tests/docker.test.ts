import assert from "node:assert/strict";
import { mkdtempDisposable, readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { demoDescription } from "@forgepilot/core-contracts";
import type { TaskResult, TraceEvent } from "@forgepilot/core-contracts";
import { command } from "@forgepilot/plugin-tools-sandbox";
import { createApp } from "../apps/server/src/app.ts";
import { runWithDocker } from "../apps/server/src/harness.ts";
import { parseProjectConfig } from "../apps/server/src/project-config.ts";

const policy = parseProjectConfig({ testCmd: ["node", "--test", "--test-reporter=tap"],
  buildCmd: ["node", "--check", "src/shipping.js"] });

async function runTask(address: string) {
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
  return { id, payload, events };
}

async function assertClean(id: string, directory: string) {
  const result = await command("docker", ["ps", "-aq", "--filter", `label=com.forgepilot.task=${id}`],
    AbortSignal.timeout(10_000));
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.output.trim(), "");
  assert.deepEqual(await readdir(directory), []);
}

test("the task API drives Pi and an actual isolated Docker checkout until the regression passes", { timeout: 90_000 }, async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-docker-"));
  const repo = "shipping-example";
  const tracePath = join(tmp.path, "traces");
  const app = createApp({
    repo, demo: true, tracePath, policy,
    run: runWithDocker({
      repo, workPath: join(tmp.path, "work"), image: "forgepilot-sandbox:m1", model: null, policy,
      examplePath: resolve(import.meta.dirname, "../examples/shipping-bug"),
    }),
  });
  try {
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const { id, payload, events } = await runTask(address);
    const final = events.at(-1);
    assert.equal(final?.status, "succeeded", final?.detail ?? payload);
    const baseline = events.find((event) => event.title === "基线测试 · 退出码 1");
    assert.match(baseline?.detail ?? payload, /not ok .* at the threshold qualifies for free shipping/);
    assert.deepEqual(events.filter((event) => event.eventType === "tool_call").map((event) => event.toolName),
      ["search_code", "read_file", "replace_text", "run_tests"]);
    const verified = events.find((event) => event.title === "最终测试 · 退出码 0");
    assert.match(verified?.detail ?? payload, /# pass 3/);
    const task = await fetch(`${address}/api/tasks/${id}`);
    const result = (await task.json() as { result: TaskResult }).result;
    assert.match(result.diff, /subtotalCents >= freeShippingThreshold/);
    assert.deepEqual(result.reviewCard?.changes, [{ kind: "source", files: ["src/shipping.js"] }]);
    assert.equal(result.reviewCard?.baseline.exitCode, 1);
    assert.deepEqual(result.reviewCard?.final.map(({ kind, exitCode }) => [kind, exitCode]), [["build", 0], ["test", 0]]);
    const trace = (await readFile(join(tracePath, id + ".jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(trace, events);
    await assertClean(id, join(tmp.path, "work"));
  } finally {
    await app.close();
  }
});

test("Docker rejects a test edit and stops after repeated real verification failures", { timeout: 90_000 }, async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-protected-"));
  const planned = [
    { name: "replace_text", args: { path: "test/shipping.test.js", before: "10_000), 0", after: "10_000), 1_200" } },
    { name: "run_tests", args: {} },
    { name: "run_tests", args: {} },
    { name: "run_tests", args: {} },
  ];
  let requests = 0;
  const model = createServer(async (request, response) => {
    for await (const _ of request) { /* consume request */ }
    const next = planned[requests++];
    const emit = (delta: object, finish_reason: string | null) => response.write("data: " + JSON.stringify({
      id: "forgepilot-check", object: "chat.completion.chunk", model: "test-agent",
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n");
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (next) {
      emit({ role: "assistant", tool_calls: [{ index: 0, id: `call_${requests}`, type: "function",
        function: { name: next.name, arguments: JSON.stringify(next.args) } }] }, null);
      emit({}, "tool_calls");
    } else {
      emit({ role: "assistant", content: "done" }, "stop");
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve, reject) => { model.once("error", reject); model.listen(0, "127.0.0.1", resolve); });
  const location = model.address();
  assert.ok(location && typeof location === "object");
  const app = createApp({
    repo: "shipping-example", demo: false, tracePath: join(tmp.path, "traces"), policy,
    run: runWithDocker({
      repo: "shipping-example", workPath: join(tmp.path, "work"), image: "forgepilot-sandbox:m1", policy,
      model: { id: "test-agent", baseURL: `http://127.0.0.1:${location.port}/v1` },
      examplePath: resolve(import.meta.dirname, "../examples/shipping-bug"),
    }),
  });
  try {
    const { id, events, payload } = await runTask(await app.listen({ port: 0, host: "127.0.0.1" }));
    assert.equal(events.at(-1)?.status, "failed", payload);
    const rejection = events.find((event) => event.eventType === "tool_result" && event.toolName === "replace_text");
    assert.match(rejection?.detail ?? "", /禁止修改测试/);
    assert.deepEqual(events.filter((event) => event.eventType === "tool_result" && event.toolName === "run_tests")
      .map((event) => event.exitCode), [1, 1, 1]);
    assert.ok(events.some((event) => event.eventType === "guardrail" && event.detail?.includes("连续 3 次")));
    assert.equal(requests, 4);
    await assertClean(id, join(tmp.path, "work"));
  } finally {
    await app.close();
    model.close();
  }
});

test("cancelling a running sandbox removes the container and temporary checkout", { timeout: 60_000 }, async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-cancel-"));
  const repo = "shipping-example";
  const workPath = join(tmp.path, "work");
  const cancellingPolicy = parseProjectConfig({ testCmd: ["node", "-e", "setTimeout(() => {}, 45000)"] });
  const app = createApp({
    repo, demo: true, tracePath: join(tmp.path, "traces"), policy: cancellingPolicy,
    run: runWithDocker({ repo, workPath, policy: cancellingPolicy, image: "forgepilot-sandbox:m1", model: null,
      examplePath: resolve(import.meta.dirname, "../examples/shipping-bug") }),
  });
  try {
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const submitted = await fetch(address + "/api/tasks", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: demoDescription }),
    });
    assert.equal(submitted.status, 202);
    const { id } = await submitted.json() as { id: string };
    const endpoint = `${address}/api/tasks/${id}`;
    const stream = await fetch(endpoint + "/events", { signal: AbortSignal.timeout(45_000) });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let output = "";
    while (!output.includes("已在容器内检出代码")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, output);
      output += decoder.decode(chunk.value, { stream: true });
    }
    const runDocker = (...args: string[]) => command("docker", args, AbortSignal.timeout(10_000));
    const container = await runDocker("ps", "-q", "--filter", `label=com.forgepilot.task=${id}`);
    assert.match(container.output.trim(), /^[a-f0-9]+$/);
    const inspected = await runDocker("inspect", container.output.trim());
    assert.equal(inspected.exitCode, 0, inspected.output);
    const [{ Config, HostConfig }] = JSON.parse(inspected.output);
    assert.equal(Config.User, "1000:1000");
    assert.equal(HostConfig.NetworkMode, "none");
    assert.equal(HostConfig.ReadonlyRootfs, true);
    assert.equal(HostConfig.NanoCpus, 2_000_000_000);
    assert.equal(HostConfig.Memory, 2 * 1024 ** 3);
    assert.equal(HostConfig.PidsLimit, 128);
    assert.ok(Config.Env.every((entry: string) => !/^(.*API_KEY|.*GIT_TOKEN|GITHUB_TOKEN|GH_TOKEN)=/i.test(entry)));
    assert.equal((await fetch(endpoint + "/cancel", { method: "POST" })).status, 202);
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      output += decoder.decode(chunk.value, { stream: true });
    }
    assert.match(output + decoder.decode(), /"status":"cancelled"/);
    await assertClean(id, workPath);
  } finally {
    await app.close();
  }
});
