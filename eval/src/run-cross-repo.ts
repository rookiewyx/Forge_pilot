import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, cp, mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { isTransientModelError } from "@forgepilot/plugin-llm-adapter";
import type { ModelConfig } from "@forgepilot/plugin-llm-adapter";
import { checked, command } from "@forgepilot/plugin-tools-sandbox";
import { JsonlTraceStore } from "../../apps/server/src/trace-store.ts";
import { indexRepositories } from "../../services/code-index-service/src/indexer.ts";
import { createCodeIndexApp } from "../../services/code-index-service/src/server.ts";
import { CodeIndexStore } from "../../services/code-index-service/src/store.ts";
import { executeTaskAblationRun, validateDatasetTaskInDocker } from "./ablation-harness.ts";
import type { EvalHarnessOptions } from "./ablation-harness.ts";
import { benchmarkTaskSchema } from "./schema.ts";
import type { TaskRunRecord } from "./schema.ts";
import { buildScriptedModel } from "./smoke-models.ts";

const evalRoot = resolve(import.meta.dirname, "..");
const fixturesRoot = join(evalRoot, "fixtures");
const checkout = "checkout-service";
const sdk = "pricing-sdk";
const conditions = ["local", "enterprise"] as const;
type Condition = typeof conditions[number];
const budget = { maxSteps: 20, maxTokens: 100_000, timeoutMs: 300_000, repeatedFailureLimit: 3 };
const taskSchema = benchmarkTaskSchema.extend({
  fixture: z.literal(checkout),
  reference: z.strictObject({ symbol: z.string().min(1), filePath: z.string().min(1) }),
});
type CrossRepoTask = z.infer<typeof taskSchema>;
type ComparedRun = TaskRunRecord & {
  condition: Condition; traceId: string; infraError: boolean; referenceFound: boolean; referenceRead: boolean;
};

function createScriptedModel(task: CrossRepoTask, condition: Condition) {
  if (condition === "local") {
    return buildScriptedModel("m2-scripted", [
      { type: "tool", name: "search_code", args: { query: task.reference.symbol } },
      { type: "text", text: "等待上游报价契约。" },
    ]);
  }
  return buildScriptedModel("m2-scripted", [
    { type: "tool", name: "trace_impact", args: { symbol: task.reference.symbol, repo: sdk } },
    { type: "tool", name: "read_reference_file", args: { repo: sdk, path: task.reference.filePath } },
    { type: "tool", name: "read_file", args: { path: task.bugMutations[0].path } },
    ...task.bugMutations.map((mutation) => ({
      type: "tool" as const, name: "replace_text", args: { path: mutation.path, before: mutation.after, after: mutation.before },
    })),
    { type: "tool", name: "run_tests", args: {} },
  ]);
}

async function seedSdk(directory: string): Promise<void> {
  await cp(join(fixturesRoot, sdk), directory, { recursive: true, errorOnExist: true });
  const signal = AbortSignal.timeout(20_000);
  const git = async (...args: string[]) => checked(await command("git", ["-C", directory, ...args], signal), "准备跨仓参考快照");
  await git("init", "--quiet");
  await git("add", "--all");
  await git("-c", "user.name=ForgePilotEval", "-c", "user.email=eval@forgepilot.invalid",
    "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "SDK quote contract");
}

function referenceEvidence(trace: JsonlTraceStore, id: string, filePath: string) {
  let referenceFound = false;
  let referenceRead = false;
  for (const event of trace.read(id)) {
    if (event.eventType !== "tool_result" || !event.detail) continue;
    if (event.toolName === "read_reference_file") {
      referenceRead ||= event.detail.startsWith("[跨仓只读参考：" + sdk + "@") && event.detail.includes(" · " + filePath + " |");
    } else if (event.toolName === "trace_impact" || event.toolName === "search_code") {
      try {
        const output = JSON.parse(event.detail);
        const hits = Array.isArray(output) ? output : output?.definitions;
        referenceFound ||= Array.isArray(hits) && hits.slice(0, 5).some((hit) => hit?.repo === sdk && hit.filePath === filePath);
      } catch { /* Failed tool results contain text instead of JSON. */ }
    }
  }
  return { referenceFound, referenceRead };
}

function renderReport(runId: string, modelId: string, live: boolean, tasks: CrossRepoTask[], records: ComparedRun[]) {
  const rows: string[] = [];
  for (const condition of conditions) {
    const group = records.filter((record) => record.condition === condition && !record.infraError);
    const count = group.length;
    const mean = (field: "steps" | "totalTokens") => count
      ? (group.reduce((sum, record) => sum + record[field], 0) / count).toFixed(field === "steps" ? 1 : 0)
      : "—";
    rows.push("| " + [condition, group.filter((record) => record.passed).length + "/" + count, mean("steps"),
      live ? mean("totalTokens") : "—", group.filter((record) => record.referenceFound).length + "/" + count,
      group.filter((record) => record.referenceRead).length + "/" + count, tasks.length - count].join(" | ") + " |");
  }
  const details = tasks.map((task) => "| " + [task.id, ...conditions.map((condition) => {
    const record = records.find((run) => run.taskId === task.id && run.condition === condition);
    return !record || record.infraError ? "基础设施失败" : record.outcome;
  })].join(" | ") + " |");
  return [
    "# ForgePilot M2 跨仓评测 · " + runId, "",
    "模型 " + modelId + "，" + tasks.length + " 道工单。两组启用同样的 Pi 执行和四道护栏，检索分别使用本地 ripgrep 和企业索引。",
    live ? "每题每组一次有效运行。网络故障不计入分母。" :
      "本轮使用固定脚本，验证两条工程链路与隐藏裁判。真实模型通过率需通过 --live 测量。", "",
    "| 检索 | 合规通过数 | 平均步数 | 平均 Token | 目标文件 Recall@5 | 成功读取参考 | 基础设施失败 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |", ...rows, "",
    "Recall@5 统计每个任务的搜索结果或定义列表前五位是否出现指定的 SDK 文件。", "",
    "| 题目 | local | enterprise |", "| --- | --- | --- |", ...details, "",
    "每组使用相同的缺陷注入、可见测试与独立隐藏 Oracle。参考仓仅在宿主索引服务侧可读。", "",
  ].join("\n");
}

const { values } = parseArgs({ options: {
  validate: { type: "boolean", default: false },
  live: { type: "boolean", default: false },
  tasks: { type: "string" },
  "run-id": { type: "string" },
} });
if (values.validate && values.live) throw new Error("--validate 和 --live 只能选择其一");
const requested = values.tasks?.split(",").map((id) => id.trim()).filter(Boolean);
const allTasks = z.array(taskSchema).min(1).parse(
  JSON.parse(await readFile(join(evalRoot, "datasets", "cross-repo-tasks.json"), "utf8")),
);
assert.equal(new Set(allTasks.map(({ id }) => id)).size, allTasks.length, "跨仓评测题 ID 必须唯一");
const tasks = requested ? allTasks.filter((task) => requested.includes(task.id)) : allTasks;
if (!tasks.length || requested?.some((id) => !tasks.some((task) => task.id === id))) throw new Error("找不到指定的 M2 评测题");
const image = process.env.FORGEPILOT_SANDBOX_IMAGE || "forgepilot-sandbox:m1";
const root = join(evalRoot, "results");
await mkdir(root, { recursive: true });
await using scratch = await mkdtempDisposable(join(root, "_m2-work-"));
if (values.validate) {
  for (const task of tasks) {
    const { buggyOracleExit, cleanOracleExit } = await validateDatasetTaskInDocker(fixturesRoot, scratch.path, image, task);
    assert.ok(buggyOracleExit !== 0 && cleanOracleExit === 0, "错误的缺陷或参考验收基线 " + task.id);
    console.log(task.id + " · 缺陷退出码 " + buggyOracleExit + " · 参考退出码 " + cleanOracleExit);
  }
} else {
  const env = process.env;
  let primaryModel: ModelConfig | null = null;
  if (values.live) {
    if (!env.FORGEPILOT_MODEL_ID || !env.FORGEPILOT_MODEL_BASE_URL) throw new Error("请配置主模型 ID 与地址");
    primaryModel = { id: env.FORGEPILOT_MODEL_ID, baseURL: env.FORGEPILOT_MODEL_BASE_URL, apiKey: env.FORGEPILOT_MODEL_API_KEY };
  }
  const runId = values["run-id"] ?? "m2-" + (values.live ? "live-" : "scripted-") + randomUUID().slice(0, 8);
  if (!/^[\w-]{1,80}$/.test(runId)) throw new Error("运行 ID 仅允许 1 至 80 个字母、数字或连接字符");
  const runDir = join(root, runId);
  await mkdir(runDir);
  const traceStore = new JsonlTraceStore(join(runDir, "traces"));
  const sdkDir = join(scratch.path, sdk);
  await seedSdk(sdkDir);
  const store = new CodeIndexStore(join(scratch.path, "index.db"));
  const apiKey = randomBytes(24).toString("hex");
  const index = createCodeIndexApp({ store, apiKey, allowedRepos: [checkout, sdk] });
  try {
    await indexRepositories(store, [{ id: sdk, path: sdkDir }]);
    const searchUrl = await index.listen({ host: "127.0.0.1", port: 0 }) + "/search";
    const enterpriseIndex: EvalHarnessOptions["enterpriseIndex"] = {
      searchUrl, apiKey, referenceRepos: [sdk],
      indexWorkspace: async (repo, path) => { await indexRepositories(store, [{ id: repo, path }]); },
    };
    const records: ComparedRun[] = [];
    const summary = join(runDir, "summary.jsonl");
    console.log("M2 跨仓评测 " + runId + " · " + tasks.length + " 题 × 2 组 · " + (primaryModel?.id ?? "固定脚本"));
    for (const task of tasks) {
      for (const condition of conditions) {
        const options: EvalHarnessOptions = {
          runId, fixturesRoot, workRoot: scratch.path, traceStore, image, budget, primaryModel,
          enterpriseIndex: condition === "enterprise" ? enterpriseIndex : undefined,
          customModelFactory: values.live ? undefined : () => createScriptedModel(task, condition),
        };
        for (const attempt of [1, 2]) {
          const traceId = randomUUID();
          const result = await executeTaskAblationRun(options, "G2", task, traceId);
          const infraError = !result.passed && isTransientModelError(result.failureReason);
          const row = { ...result, condition, traceId, infraError, ...referenceEvidence(traceStore, traceId, task.reference.filePath) };
          if (infraError && attempt === 1) {
            console.warn(condition + " · " + task.id + " · 基础设施错误，补跑一次");
            await appendFile(join(runDir, "retries.jsonl"), JSON.stringify(row) + "\n", "utf8");
            continue;
          }
          records.push(row);
          await appendFile(summary, JSON.stringify(row) + "\n", "utf8");
          console.log(condition + " · " + task.id + " · " + (infraError ? "INFRA_ERROR" : result.outcome)
            + " · " + result.steps + " 步 · " + (values.live ? result.totalTokens + " Token" : "固定脚本"));
          break;
        }
      }
    }
    await writeFile(join(runDir, "report.md"), renderReport(runId, primaryModel?.id ?? "m2-scripted", values.live, tasks, records), "utf8");
    if (!values.live) {
      assert.ok(records.filter((record) => record.condition === "enterprise")
        .every((record) => record.passed && record.referenceFound && record.referenceRead), "企业索引冒烟失败");
      assert.ok(records.filter((record) => record.condition === "local").every((record) => record.outcome === "NO_PATCH"),
        "本地脚本应在缺少参考时结束");
    }
    if (records.some((record) => record.infraError)) process.exitCode = 2;
    console.log("报告 " + join(runDir, "report.md"));
  } finally {
    await index.close();
    store.close();
  }
}
