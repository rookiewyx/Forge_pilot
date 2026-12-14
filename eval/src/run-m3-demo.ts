import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Context } from "cordis";
import { memoryPlugin, localEmbedding, openSQLite } from "@forgepilot/plugin-memory";
import { piTriage } from "@forgepilot/plugin-triage";
import { createApp } from "../../apps/server/src/app.ts";
import { runWithDocker } from "../../apps/server/src/harness.ts";
import { parseProjectConfig } from "../../apps/server/src/project-config.ts";
import { buildScriptedModel } from "./smoke-models.ts";

const root = resolve(import.meta.dirname, "../..");
const directory = join(root, ".forgepilot", "m3-demo");
const repo = "shipping-example";
const policy = parseProjectConfig({ testCmd: ["node", "--test"] });
const ticket = "结算时本应免运费，实际多收了 12 元。请修复并验证。";
const fixture = { taskType: "bug_fix", phenomenon: "运费多收", triggerCondition: "", actualResult: "收取了 12 元",
  expectedResult: "免运费", missingInfo: ["triggerCondition"], candidateRepos: [repo], confidence: 1 };
const ctx = new Context();
await mkdir(directory, { recursive: true });
ctx.plugin((context: Context) => {
  const scripted = buildScriptedModel("offline-triage", []);
  context.set("forgeModel", { ...scripted, stream(model, input, options) {
    return buildScriptedModel("offline-triage", [{ type: "text", text: JSON.stringify(fixture) }])
      .stream(model, input, options);
  } });
});
ctx.plugin(piTriage);
ctx.plugin(memoryPlugin, { store: await openSQLite(join(directory, "memory.sqlite")), embedding: localEmbedding });
await ctx.start();
const app = createApp({
  repo, demo: true, demoTicket: ticket, policy, webPath: join(root, "apps", "web", "dist"),
  tracePath: join(directory, "traces"), triage: ctx.forgeTriage, memory: ctx.forgeMemory,
  async run(input) {
    if (input.triage?.triggerCondition !== "订单正好100元") throw new Error("固定演示只接受「订单正好100元」，请重新提交示例。");
    const model = buildScriptedModel("offline-shipping", [
      { type: "tool", name: "search_code", args: { query: "freeShippingThreshold" } },
      { type: "tool", name: "read_file", args: { path: "src/shipping.js" } },
      { type: "tool", name: "replace_text", args: { path: "src/shipping.js",
        before: "subtotalCents > freeShippingThreshold", after: "subtotalCents >= freeShippingThreshold" } },
      { type: "tool", name: "run_tests", args: {} },
      { type: "text", text: "已将免运费条件改为大于或等于门槛，并运行测试。" },
    ]);
    return runWithDocker({ repo, workPath: join(directory, "work"), image: "forgepilot-sandbox:m1",
      model, policy, examplePath: join(root, "examples", "shipping-bug") })(input);
  },
});
app.addHook("onClose", async () => { await ctx.stop(); });
const address = await app.listen({ port: 4312, host: "127.0.0.1" });
console.log("M3 固定脚本演示 · " + address + " · 填入示例缺陷，触发条件填写「订单正好100元」");
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close());
