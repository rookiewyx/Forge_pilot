import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isTransientModelError } from "@forgepilot/plugin-llm-adapter";
import type { ModelConfig } from "@forgepilot/plugin-llm-adapter";
import { JsonlTraceStore } from "../../apps/server/src/trace-store.ts";
import { executeTaskAblationRun, validateDatasetTaskInDocker } from "./ablation-harness.ts";
import type { EvalBudget } from "./ablation-harness.ts";
import { loadBenchmarkTasks } from "./dataset.ts";
import { generateAblationMarkdownReport } from "./report.ts";
import { ablationGroupSchema, taskRunRecordSchema } from "./schema.ts";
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
  await Promise.all(workers);
  return results;
}

async function loadExistingRecords(summaryFile: string): Promise<Map<string, TaskRunRecord>> {
  const existing = new Map<string, TaskRunRecord>();
  let raw: string;
  try {
    raw = await readFile(summaryFile, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return existing;
    throw err;
  }
  let droppedTransient = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = taskRunRecordSchema.safeParse(JSON.parse(line));
    if (parsed.success) {
      if (!parsed.data.passed && isTransientModelError(parsed.data.failureReason)) {
        droppedTransient += 1;
        continue;
      }
      existing.set(`${parsed.data.group}:${parsed.data.taskId}`, parsed.data);
    }
  }
  if (droppedTransient > 0) {
    const cleaned = [...existing.values()].map((rec) => JSON.stringify(rec)).join("\n");
    await writeFile(summaryFile, cleaned ? cleaned + "\n" : "", "utf8");
    console.log(`已从历史检查点中自动剔除 ${droppedTransient} 条因网关网络抖动(ECONNRESET/超时)污染的记录，将自动补跑。`);
  }
  return existing;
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
      "max-steps": { type: "string", default: "20" },
      "max-tokens": { type: "string", default: "100000" },
      "lite-model": { type: "string" },
    },
  });

  const env = process.env;
  const image = env.FORGEPILOT_SANDBOX_IMAGE || "forgepilot-sandbox:m1";
  const concurrency = Math.max(1, Number.parseInt(values.concurrency!, 10) || 2);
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

  if (groups.includes("G3") && !liteModel) {
    throw new Error("启用了 G3 跨模型对照组，请通过 --lite-model <id> 或环境变量 FORGEPILOT_LITE_MODEL_ID 指定轻量模型 ID。");
  }

  let selectedTasks = allTasks;
  if (values.tasks) {
    const allow = new Set(values.tasks.split(",").map((s) => s.trim()).filter(Boolean));
    selectedTasks = selectedTasks.filter((t) => allow.has(t.id));
  }
  if (values.limit) {
    const cap = Number.parseInt(values.limit, 10);
    if (cap > 0) selectedTasks = selectedTasks.slice(0, cap);
  }
  if (selectedTasks.length === 0) {
    throw new Error("筛选后没有任何待执行的评测题目，请检查 --tasks 参数。");
  }

  const runId = values["run-id"]!;
  const runDir = join(evalRoot, "results", runId);
  await mkdir(runDir, { recursive: true });
  const summaryFile = join(runDir, "summary.jsonl");
  if (values.fresh) {
    await writeFile(summaryFile, "", "utf8");
  }

  const completed = values.fresh ? new Map<string, TaskRunRecord>() : await loadExistingRecords(summaryFile);
  const traceStore = new JsonlTraceStore(join(runDir, "traces"));
  const workRoot = join(runDir, "work");
  const budget: EvalBudget = {
    maxSteps: Math.max(4, Number.parseInt(values["max-steps"]!, 10) || 20),
    maxTokens: Math.max(4_000, Number.parseInt(values["max-tokens"]!, 10) || 100_000),
    timeoutMs: 300_000,
    repeatedFailureLimit: 3,
  };

  const jobs: Array<{ group: AblationGroup; task: BenchmarkTask }> = [];
  for (const group of groups) {
    for (const task of selectedTasks) {
      if (!completed.has(`${group}:${task.id}`)) {
        jobs.push({ group, task });
      }
    }
  }

  console.log(
    `启动 ForgePilot 消融评测 [${runId}] · 分组=${groups.join(",")} · 题目=${selectedTasks.length} · 待跑=${jobs.length} (断点跳过=${completed.size}) · 并发=${concurrency}`,
  );

  await runPool(jobs, concurrency, async ({ group, task }) => {
    const record = await executeTaskAblationRun({
      runId,
      fixturesRoot,
      workRoot,
      traceStore,
      image,
      budget,
      primaryModel,
      liteModel,
    }, group, task, randomUUID());

    if (!record.passed && isTransientModelError(record.failureReason)) {
      console.warn(
        `  [WARN · 网关断连未计入检查点] ${group} · ${task.id} 多次重试后仍遇网络错误: ${record.failureReason}（重跑命令将自动续跑该题）`,
      );
      return;
    }
    completed.set(`${group}:${task.id}`, record);
    await appendFile(summaryFile, JSON.stringify(record) + "\n", "utf8");
    console.log(
      `  [${record.passed ? "PASS" : "FAIL"}] ${group} · ${task.id} -> ${record.outcome} (${record.steps} steps, ${record.totalTokens} tokens, ${record.durationMs} ms)`,
    );
  });

  const allRecords = [...completed.values()].filter(
    (r) => groups.includes(r.group) && selectedTasks.some((t) => t.id === r.taskId),
  );
  const markdown = generateAblationMarkdownReport({
    runId,
    tasks: selectedTasks,
    records: allRecords,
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
