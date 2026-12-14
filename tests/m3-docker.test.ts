import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtempDisposable, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { TraceEvent } from "@forgepilot/core-contracts";
import { createApp } from "../apps/server/src/app.ts";
import { runWithDocker } from "../apps/server/src/harness.ts";
import { parseProjectConfig } from "../apps/server/src/project-config.ts";
import { startServices } from "../apps/server/src/services.ts";
import { buildScriptedModel } from "../eval/src/smoke-models.ts";

test("Pi over local HTTP → clarification → real Docker → approval → related task", { timeout: 120_000 }, async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-m3-e2e-"));
  const repo = "shipping-example";
  const workPath = join(tmp.path, "work");
  const prompts: string[] = [];
  const gateway = createServer(async (request, response) => {
    let prompt = "";
    request.setEncoding("utf8");
    for await (const chunk of request) prompt += chunk;
    prompts.push(prompt);
    const content = JSON.stringify({ taskType: "bug_fix", phenomenon: "免运费临界值错误",
      triggerCondition: prompts.length === 1 ? "" : "订单金额为100元", actualResult: "收取12元", expectedResult: "应免运费",
      candidateRepos: [repo], missingInfo: [], confidence: 0.95 });
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write("data: " + JSON.stringify({ id: "local", object: "chat.completion.chunk", model: "triage",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] }) + "\n\n");
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve, reject) => {
    gateway.once("error", reject);
    gateway.listen(0, "127.0.0.1", resolve);
  });
  const address = gateway.address();
  assert.ok(address && typeof address === "object");
  const services = await startServices({ FORGEPILOT_MEMORY_BACKEND: "sqlite" },
    { id: "triage", baseURL: "http://127.0.0.1:" + address.port + "/v1" }, tmp.path, repo);
  const policy = parseProjectConfig({ testCmd: ["node", "--test"] });
  const model = buildScriptedModel("shipping", [
    { type: "tool", name: "read_file", args: { path: "src/shipping.js" } },
    { type: "tool", name: "replace_text", args: { path: "src/shipping.js",
      before: "subtotalCents > freeShippingThreshold", after: "subtotalCents >= freeShippingThreshold" } },
    { type: "tool", name: "run_tests", args: {} },
    { type: "text", text: "已修复" },
  ]);
  const execute = runWithDocker({ repo, workPath, image: "forgepilot-sandbox:m1", model, policy,
    examplePath: resolve(import.meta.dirname, "../examples/shipping-bug") });
  let runs = 0;
  const app = createApp({ demo: false, repo, tracePath: join(tmp.path, "traces"), policy,
    memory: services.memory, triage: services.triage,
    async run(input) {
      runs++;
      if (runs === 2) return { summary: "召回检查", diff: "" };
      return execute(input);
    },
  });
  const description = "结算时多收12元运费，应该免运费";
  try {
    const server = await app.listen({ port: 0, host: "127.0.0.1" });
    const post = async (path: string, data: object) => {
      const response = await fetch(server + "/api/tasks" + path, { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
      assert.ok(response.ok, await response.clone().text());
      return await response.json() as { id: string };
    };
    const { id } = await post("", { description });
    const endpoint = server + "/api/tasks/" + id;
    const stream = await fetch(endpoint + "/events", { signal: AbortSignal.timeout(85_000) });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    let sse = "";
    while (!sse.includes('"status":"waiting_input"')) {
      const result = await reader.read();
      assert.ok(!result.done, sse);
      sse += result.value;
    }
    assert.equal(runs, 0);
    assert.equal(existsSync(workPath), false);
    await post("/" + id + "/clarify", { round: 1, answers: { triggerCondition: "订单正好100元" } });
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      sse += result.value;
    }
    const events = sse.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)) as TraceEvent);
    assert.deepEqual(events.flatMap((event) => event.status ? [event.status] : []),
      ["queued", "triaging", "waiting_input", "queued", "triaging", "running", "succeeded"], sse.slice(-1000));
    assert.equal(runs, 1);
    assert.match(prompts[1], /订单正好100元/);
    assert.ok(prompts.every((prompt) => !JSON.parse(prompt).tools?.length));
    const card = events.at(-1)?.result?.reviewCard;
    assert.equal(card?.baseline.exitCode, 1);
    assert.equal(card?.final[0].exitCode, 0);
    assert.match(card?.intent ?? "", /订单正好100元/);
    assert.doesNotMatch(card?.intent ?? "", /candidateRepos/);
    assert.deepEqual(await readdir(workPath), []);
    await post("/" + id + "/decision", { status: "approved" });
    const next = await post("", { description: description + "，订单正好100元" });
    const replay = await app.inject({ url: "/api/tasks/" + next.id + "/events" });
    assert.ok(replay.body.includes(JSON.stringify({ taskIds: [id] })), replay.body);
  } finally {
    await app.close();
    await services.stop();
    gateway.close();
  }
});
