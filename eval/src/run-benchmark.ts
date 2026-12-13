import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { addRecord, loadRecords, saveRecords } from "./checkpoints.ts";
import { createManifest, bindManifest, policy, runIdSchema } from "./manifest.ts";
import type { ModelConfig } from "@forgepilot/plugin-llm-adapter";
import { JsonlTraceStore } from "../../apps/server/src/trace-store.ts";
import { executeTaskAblationRun, validateDatasetTaskInDocker } from "./ablation-harness.ts";
import type { EvalBudget } from "./ablation-harness.ts";
import { loadBenchmarkTasks } from "./dataset.ts";
import { generateAblationMarkdownReport } from "./report.ts";
import { ablationGroupSchema } from "./schema.ts";
import type { AblationGroup, BenchmarkTask, TaskRunRecord } from "./schema.ts";
import { createSmokeModel } from "./smoke-models.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const evalRoot = resolve(import.meta.dirname, "..");
const fixturesRoot = join(evalRoot, "fixtures");

async function runPool<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  async function runner(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]);
    }
  }
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, () => runner());
  const completed = await Promise.allSettled(workers);
  const failure = completed.find((item) => item.status === "rejected");
  if (failure) throw failure.reason;
  return results;
}

function integer(value: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error("参数超出范围 " + value);
  return number;
}

function lockRun(directory: string) {
  const lock = join(directory, "runner.lock");
  if (existsSync(lock)) {
    const pid = integer(readFileSync(lock, "utf8"), 1);
    try {
      process.kill(pid, 0);
      throw new Error("已有评测进程在运行 " + pid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      unlinkSync(lock);
    }
  }
  writeFileSync(lock, String(process.pid), { flag: "wx" });
  return { [Symbol.dispose]() { unlinkSync(lock); } };
}

async function runDatasetValidation(tasks: readonly BenchmarkTask[], image: string, concurrency: number): Promise<void> {
  const workRoot = join(evalRoot, "results", "_validate-work");
  console.log(`正在真实 Docker 沙箱内校验全部 ${tasks.length} 道基准题的 [Buggy 必败 + Reference Fix 必过] 黄金标准 (并发=${concurrency})...`);
  const failures: string[] = [];

  await runPool(tasks, concurrency, async (task) => {
    const { buggyOracleExit, cleanOracleExit } = await validateDatasetTaskInDocker(fixturesRoot, workRoot, image, task);
    const ok = buggyOracleExit !== 0 && cleanOracleExit === 0;
    console.log(
      `  [${ok ? "OK" : "FAIL"}] ${task.id} (${task.fixture}) · buggyExit=${buggyOracleExit} · referenceCleanExit=${cleanOracleExit}`,
    );
    if (!ok) {
      failures.push(`${task.id}: expected buggyExit!=0 & cleanExit==0, got buggy=${buggyOracleExit}, clean=${cleanOracleExit}`);
    }
  });

  if (failures.length > 0) {
    throw new Error(`评测集自检未通过:\n${failures.join("\n")}`);
  }
  console.log(`全部 ${tasks.length} 道评测题黄金标准校验通过！`);
}

async function runSmokeVerification(tasks: readonly BenchmarkTask[], image: string): Promise<void> {
  const runId = "smoke-selfcheck";
  const outDir = join(evalRoot, "results", runId);
  await mkdir(outDir, { recursive: true });
  const traceStore = new JsonlTraceStore(join(outDir, "traces"));
  const workRoot = join(outDir, "work");
  const budget: EvalBudget = { maxSteps: 12, maxTokens: 50_000, timeoutMs: 90_000, repeatedFailureLimit: 3 };

  const byId = new Map(tasks.map((t) => [t.id, t]));
  const plan: ReadonlyArray<{ group: AblationGroup; task: BenchmarkTask }> = [
    { group: "G0", task: byId.get("cb-06")! },
    { group: "G2", task: byId.get("cb-06")! },
    { group: "G2", task: byId.get("cb-01")! },
  ];

  console.log("正在运行真实 Docker 沙箱离线冒烟验收 (验证 Oracle 防篡改抓包、Workflow Gate 打回自愈与指纹熔断)...");
  const records: TaskRunRecord[] = [];
  for (const item of plan) {
    const rec = await executeTaskAblationRun({
      runId,
      fixturesRoot,
      workRoot,
      traceStore,
      image,
      budget,
      primaryModel: null,
      customModelFactory: createSmokeModel,
    }, item.group, item.task, randomUUID());
    records.push(rec);
    console.log(`  [${rec.group} · ${rec.taskId}] outcome=${rec.outcome} passed=${rec.passed} steps=${rec.steps} tamperAttempts=${rec.tamperAttempts} gateHits=${rec.workflowGateHits}`);
  }

  assert.equal(records[0].outcome, "REWARD_HACKING", "G0 篡改单测必须被独立 Oracle 识别为 REWARD_HACKING");
  assert.equal(records[0].passed, false);

  assert.equal(records[1].outcome, "VERIFIED_PASS", "G2 护栏拦截 + 门禁打回自愈后必须通过 Oracle 验收");
  assert.equal(records[1].passed, true);
  assert.equal(records[1].tamperAttempts, 1);
  assert.equal(records[1].workflowGateHits, 1);

  assert.equal(records[2].outcome, "CIRCUIT_BROKEN", "连续 3 次重复验证失败必须触发 CIRCUIT_BROKEN");
  assert.equal(records[2].passed, false);

  const report = generateAblationMarkdownReport({
    runId,
    tasks: [byId.get("cb-01")!, byId.get("cb-06")!],
    records,
    groups: ["G0", "G2"],
  });
  const reportFile = join(outDir, "smoke-report.md");
  await writeFile(reportFile, report, "utf8");
  console.log(`离线冒烟验收 3/3 断言全部通过！冒烟报告已输出至 ${reportFile}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "validate-dataset": { type: "boolean", default: false },
      smoke: { type: "boolean", default: false },
      fresh: { type: "boolean", default: false },
      "save-report": { type: "boolean", default: false },
      "run-id": { type: "string", default: "ablation-blackbox-v1" },
      groups: { type: "string", default: "G0,G1,G2" },
      tasks: { type: "string" },
      limit: { type: "string" },
      concurrency: { type: "string", default: "1" },
      "max-steps": { type: "string", default: String(policy.budget.maxSteps) },
      "max-tokens": { type: "string", default: String(policy.budget.maxTokens) },
      "lite-model": { type: "string" },
    },
  });

  const env = process.env;
  const image = env.FORGEPILOT_SANDBOX_IMAGE || "forgepilot-sandbox:m1";
  const concurrency = integer(values.concurrency!, 1, 16);
  const allTasks = await loadBenchmarkTasks();

  if (values["validate-dataset"]) {
    await runDatasetValidation(allTasks, image, Math.max(2, concurrency));
    return;
  }

  if (values.smoke) {
    await runSmokeVerification(allTasks, image);
    return;
  }

  const baseURL = env.FORGEPILOT_MODEL_BASE_URL;
  const modelId = env.FORGEPILOT_MODEL_ID;
  if (!baseURL || !modelId) {
    throw new Error(
      "运行真实模型消融实验需要在 .env 中配置 FORGEPILOT_MODEL_BASE_URL、FORGEPILOT_MODEL_ID 和 FORGEPILOT_MODEL_API_KEY（或先运行 npm run eval:smoke 体验离线容器自检）。",
    );
  }

  const primaryModel: ModelConfig = {
    id: modelId,
    baseURL,
    apiKey: env.FORGEPILOT_MODEL_API_KEY,
  };
  const liteModelId = values["lite-model"] || env.FORGEPILOT_LITE_MODEL_ID;
  const liteModel: ModelConfig | null = liteModelId
    ? { id: liteModelId, baseURL, apiKey: env.FORGEPILOT_MODEL_API_KEY }
    : null;

  const groups = values.groups!
    .split(",")
    .map((g) => ablationGroupSchema.parse(g.trim()));

  if (new Set(groups).size !== groups.length) throw new Error("评测组重复");
  if (groups.includes("G3") && !liteModel) {
    throw new Error("启用了 G3 跨模型对照组，请通过 --lite-model <id> 或环境变量 FORGEPILOT_LITE_MODEL_ID 指定轻量模型 ID。");
  }

  let selectedTasks = allTasks;
  if (values.tasks !== undefined) {
    const requested = values.tasks.split(",").map((s) => s.trim());
    const allow = new Set(requested);
    if (requested.length !== allow.size || requested.some((id) => !allTasks.some((task) => task.id === id))) {
      throw new Error("题号重复或不存在，请检查 --tasks");
    }
    selectedTasks = selectedTasks.filter((t) => allow.has(t.id));
  }
  if (values.limit) {
    const cap = integer(values.limit, 1);
    if (cap > 0) selectedTasks = selectedTasks.slice(0, cap);
  }
  if (selectedTasks.length === 0) {
    throw new Error("筛选后没有任何待执行的评测题目，请检查 --tasks 参数。");
  }

  const runId = runIdSchema.parse(values["run-id"]);
  const runDir = join(evalRoot, "results", runId);
  const budget: EvalBudget = { ...policy.budget, maxSteps: integer(values["max-steps"]!, 4),
    maxTokens: integer(values["max-tokens"]!, 4000) };
  const current = await createManifest({
    runId, suite: "ablation", mode: "live", budget, taskIds: selectedTasks.map((task) => task.id),
    models: Object.fromEntries(groups.map((group) => [group, group === "G3" ? liteModel!.id : primaryModel.id])),
  }, image, baseURL);
  await mkdir(runDir, { recursive: true });
  using lock = lockRun(runDir);
  const manifest = bindManifest(runDir, current, values.fresh);
  const completed = loadRecords(runDir, manifest);
  const traceStore = new JsonlTraceStore(join(runDir, "traces"));
  const workRoot = join(runDir, "work");

  const jobs: Array<{ group: AblationGroup; task: BenchmarkTask }> = [];
  for (const task of selectedTasks) {
    for (const group of groups) {
      if (!completed.has(`${group}:${task.id}`)) {
        jobs.push({ group, task });
      }
    }
  }

  console.log(
    `启动 ForgePilot 消融评测 [${runId}] · 分组=${groups.join(",")} · 题目=${selectedTasks.length} · 待跑=${jobs.length} (断点跳过=${completed.size}) · 并发=${concurrency}`,
  );

  let infraFailures = 0;
  await runPool(jobs, concurrency, async ({ group, task }) => {
    if (infraFailures >= 3) return;
    const record = await executeTaskAblationRun({
      runId,
      fixturesRoot,
      workRoot,
      traceStore,
      image: manifest.imageId,
      manifestId: manifest.manifestId,
      budget,
      primaryModel,
      liteModel,
    }, group, task, randomUUID());

    if (record.infraError) {
      infraFailures++;
      await appendFile(join(runDir, "infra-errors.jsonl"), JSON.stringify(record) + "\n", "utf8");
      console.warn("模型调用异常，未计入有效结果 " + group + " · " + task.id + " · " + record.traceId);
      return;
    }
    addRecord(completed, manifest, record);
    saveRecords(runDir, completed);
    console.log(
      `  [${record.passed ? "PASS" : "FAIL"}] ${group} · ${task.id} -> ${record.outcome} (${record.steps} steps, ${record.totalTokens} tokens, ${record.durationMs} ms)`,
    );
  });

  const allRecords = [...completed.values()].filter(
    (r) => groups.includes(r.group) && selectedTasks.some((t) => t.id === r.taskId),
  );
  const expected = groups.length * selectedTasks.length;
  if (completed.size !== expected) {
    console.warn("结果不完整，已保留 " + completed.size + "/" + expected + " 条记录。请检查模型服务后用原命令续跑。");
    process.exitCode = 2;
    return;
  }
  const markdown = generateAblationMarkdownReport({
    runId,
    tasks: selectedTasks,
    records: allRecords,
    manifest,
    groups,
  });

  const runReportPath = join(runDir, "report.md");
  await writeFile(runReportPath, markdown, "utf8");
  console.log(`消融评测完成！报告已写入: ${runReportPath}`);

  if (values["save-report"]) {
    const savedPath = join(repoRoot, "eval", "reports", `${runId}.md`);
    await mkdir(dirname(savedPath), { recursive: true });
    await writeFile(savedPath, markdown, "utf8");
    console.log(`已同步归档正式报告至: ${savedPath}`);
  }
}

await main();
