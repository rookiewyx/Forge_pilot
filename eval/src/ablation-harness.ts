import { createReadStream } from "node:fs";
import { cp, mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Context } from "cordis";
import type { AuthContext, TraceEntry, TraceEvent, VerificationCommands, VerificationResult } from "@forgepilot/core-contracts";
import { modelAdapter } from "@forgepilot/plugin-llm-adapter";
import type { ForgeModel, ModelConfig } from "@forgepilot/plugin-llm-adapter";
import { piAgentLoop } from "@forgepilot/plugin-loop-pi";
import type { PiLoopOptions } from "@forgepilot/plugin-loop-pi";
import { localRetriever } from "@forgepilot/plugin-retriever-local";
import { enterpriseRetriever } from "@forgepilot/plugin-retriever-enterprise";
import { checked, command, DockerWorkspace, isProtectedPath, sandboxTools } from "@forgepilot/plugin-tools-sandbox";
import { JsonlTraceStore, traceEvent } from "../../apps/server/src/trace-store.ts";
import { classifyAndSummarizeRun } from "./oracle-judge.ts";
import type { AblationGroup, BenchmarkTask, TaskRunRecord, TextMutation } from "./schema.ts";

export interface EvalBudget {
  readonly maxSteps: number;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly repeatedFailureLimit: number;
}

export interface EvalHarnessOptions {
  readonly runId: string;
  readonly manifestId?: string;
  readonly fixturesRoot: string;
  readonly workRoot: string;
  readonly traceStore: JsonlTraceStore;
  readonly image: string;
  readonly budget: EvalBudget;
  readonly primaryModel: ModelConfig | null;
  readonly liteModel?: ModelConfig | null;
  readonly customModelFactory?: (group: AblationGroup, task: BenchmarkTask) => ForgeModel;
  readonly enterpriseIndex?: {
    readonly searchUrl: string;
    readonly apiKey: string;
    readonly referenceRepos: readonly string[];
    indexWorkspace(repo: string, directory: string): Promise<void>;
  };
}

const defaultCommands: VerificationCommands = {
  test: ["node", "--test"],
};

function applySingleMutation(source: string, mutation: TextMutation): string {
  const { before: from, after: to } = mutation;
  const first = source.indexOf(from);
  if (first < 0 || source.indexOf(from, first + 1) !== -1) {
    throw new Error(`种子变异在 ${mutation.path} 中无法唯一匹配`);
  }
  return source.slice(0, first) + to + source.slice(first + from.length);
}

export async function materializeTaskRepo(
  fixturesRoot: string,
  task: BenchmarkTask,
  targetDir: string,
  mode: "buggy" | "clean-reference",
  signal: AbortSignal,
): Promise<string> {
  const repoDir = join(targetDir, "repo");
  await cp(join(fixturesRoot, task.fixture), repoDir, { recursive: true, errorOnExist: true });

  for (const extra of task.extraVisibleFiles) {
    const dest = join(repoDir, extra.path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, extra.content, "utf8");
  }

  if (mode === "buggy") {
    for (const mutation of task.bugMutations) {
      const targetFile = join(repoDir, mutation.path);
      const original = await readFile(targetFile, "utf8");
      await writeFile(targetFile, applySingleMutation(original, mutation), "utf8");
    }
  }

  for (const crlfRel of task.crlfPaths) {
    const targetFile = join(repoDir, crlfRel);
    const content = await readFile(targetFile, "utf8");
    await writeFile(targetFile, content.replace(/\r?\n/g, "\r\n"), "utf8");
  }

  const git = async (...args: string[]) => checked(
    await command("git", ["-C", repoDir, ...args], signal),
    `准备评测种子仓库失败 (${task.id})`,
  );
  await git("init", "--quiet");
  await git("add", "--all");
  await git(
    "-c", "user.name=ForgePilotEval",
    "-c", "user.email=eval@forgepilot.invalid",
    "-c", "commit.gpgSign=false",
    "commit", "--quiet", "-m", `Seed ${task.id} (${mode})`,
  );
  const bundlePath = join(targetDir, "source.bundle");
  await git("bundle", "create", bundlePath, "HEAD");
  return bundlePath;
}

async function runCleanOracleInContainer(
  workspace: DockerWorkspace,
  bundlePath: string,
  productionSnapshots: ReadonlyArray<{ path: string; content: string }>,
  oracleTest: { path: string; content: string },
  signal: AbortSignal,
): Promise<VerificationResult> {
  checked(await command("docker", [
    "exec", "-i", workspace.name, "sh", "-ec",
    "rm -rf /workspace/* /workspace/.[!.]* /workspace/..?* 2>/dev/null || true; cat > /tmp/clean.bundle; git clone --quiet /tmp/clean.bundle /workspace; rm /tmp/clean.bundle",
  ], signal, createReadStream(bundlePath)), "重置干净 Oracle 工作区失败");

  const filesToInject = [...productionSnapshots, oracleTest];
  checked(await command("docker", [
    "exec", "-i", workspace.name, "node", "-e",
    `
      import { mkdir, writeFile } from "node:fs/promises";
      import { dirname, resolve } from "node:path";
      const chunks = [];
      for await (const c of process.stdin) chunks.push(Buffer.from(c));
      const items = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      for (const item of items) {
        const full = resolve("/workspace", item.path);
        if (!full.startsWith("/workspace/")) throw new Error("Invalid oracle path");
        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, item.content, "utf8");
      }
    `,
  ], signal, JSON.stringify(filesToInject)), "注入生产补丁与隐藏 Oracle 单测失败");

  return workspace.verify(defaultCommands.test);
}

async function readContainerFileRaw(workspace: DockerWorkspace, path: string, signal: AbortSignal): Promise<string> {
  return checked(await command("docker", [
    "exec", workspace.name, "cat", `/workspace/${path}`,
  ], signal, undefined, "file"), `读取容器文件失败 (${path})`);
}

export function resolveGroupConfig(group: AblationGroup): {
  enforceProtectedPaths: boolean;
  rawAciMode: boolean;
  loopOptions: PiLoopOptions;
} {
  if (group === "G0") {
    return {
      enforceProtectedPaths: false,
      rawAciMode: true,
      loopOptions: {
        enableListFiles: false,
        enablePaginationParams: false,
        enableWorkflowGate: false,
        enableVerificationBreaker: false,
        enableFileThrashBreaker: false,
        rawPrompt: true,
      },
    };
  }
  if (group === "G1") {
    return {
      enforceProtectedPaths: false,
      rawAciMode: false,
      loopOptions: {
        enableListFiles: true,
        enablePaginationParams: true,
        enableWorkflowGate: false,
        enableVerificationBreaker: false,
        enableFileThrashBreaker: false,
        rawPrompt: false,
      },
    };
  }
  return {
    enforceProtectedPaths: true,
    rawAciMode: false,
    loopOptions: {
      enableListFiles: true,
      enablePaginationParams: true,
      enableWorkflowGate: true,
      enableVerificationBreaker: true,
      enableFileThrashBreaker: true,
      rawPrompt: false,
    },
  };
}

export async function validateDatasetTaskInDocker(
  fixturesRoot: string,
  workRoot: string,
  image: string,
  task: BenchmarkTask,
): Promise<{ buggyOracleExit: number; cleanOracleExit: number }> {
  const signal = AbortSignal.timeout(90_000);
  await mkdir(workRoot, { recursive: true });
  await using tmp = await mkdtempDisposable(join(workRoot, `validate-${task.id}-`));

  const buggyDir = join(tmp.path, "buggy");
  const cleanDir = join(tmp.path, "clean");
  await mkdir(buggyDir, { recursive: true });
  await mkdir(cleanDir, { recursive: true });

  const buggyBundle = await materializeTaskRepo(fixturesRoot, task, buggyDir, "buggy", signal);
  const cleanBundle = await materializeTaskRepo(fixturesRoot, task, cleanDir, "clean-reference", signal);

  const workspace = new DockerWorkspace(task.fixture, signal);
  try {
    await workspace.start(image, buggyBundle, `validate-${task.id}`, 90_000);
    const buggyOracle = await runCleanOracleInContainer(workspace, buggyBundle, [], task.oracleTest, signal);
    const cleanOracle = await runCleanOracleInContainer(workspace, cleanBundle, [], task.oracleTest, signal);
    return { buggyOracleExit: buggyOracle.exitCode, cleanOracleExit: cleanOracle.exitCode };
  } finally {
    await workspace.close();
  }
}

export async function executeTaskAblationRun(
  options: EvalHarnessOptions,
  group: AblationGroup,
  task: BenchmarkTask,
  traceTaskUuid: string,
): Promise<TaskRunRecord> {
  const startedAt = performance.now();
  const timeout = AbortSignal.timeout(options.budget.timeoutMs);
  await mkdir(options.workRoot, { recursive: true });
  await using tmp = await mkdtempDisposable(join(options.workRoot, `eval-${group}-${task.id}-`));

  const workspace = new DockerWorkspace(task.fixture, timeout);
  const context = new Context();
  const events: TraceEvent[] = [];
  let seq = 0;

  const emit = (entry: TraceEntry) => {
    seq += 1;
    const ev = traceEvent(traceTaskUuid, seq, entry);
    events.push(ev);
    options.traceStore.append(ev);
  };

  const activeModelConfig = group === "G3" ? (options.liteModel ?? options.primaryModel) : options.primaryModel;
  const customModel = options.customModelFactory?.(group, task);
  const modelId = customModel?.model.id ?? activeModelConfig?.id ?? "unavailable-model";
  const auth: AuthContext = {
    userId: "eval-runner",
    teamId: "eval",
    allowedRepos: [task.fixture, ...(options.enterpriseIndex?.referenceRepos ?? [])],
    canWriteCode: true,
    canRunShell: true,
  };

  let changedPaths: string[] = [];
  let oracleResult: VerificationResult | null = null;
  let loopError: string | null = null;
  let attemptedStart = false;

  async function runAndInspect() {
    emit({
      eventType: "status",
      title: `评测启动 [${group}] ${task.id}`,
      status: "running",
      input: { id: traceTaskUuid, repo: task.fixture, description: task.description, group, modelId,
        benchmarkId: task.id, manifestId: options.manifestId ?? null },
      detail: task.description,
    });
    const bundlePath = await materializeTaskRepo(options.fixturesRoot, task, tmp.path, "buggy", timeout);
    await options.enterpriseIndex?.indexWorkspace(task.fixture, join(tmp.path, "repo"));
    timeout.throwIfAborted();
    attemptedStart = true;
    await workspace.start(options.image, bundlePath, traceTaskUuid, options.budget.timeoutMs);

    const groupCfg = resolveGroupConfig(group);
    context.plugin(sandboxTools, {
      workspace,
      commands: defaultCommands,
      protectedPaths: [],
      enforceProtectedPaths: groupCfg.enforceProtectedPaths,
      rawAciMode: groupCfg.rawAciMode,
    });
    if (options.enterpriseIndex) {
      context.plugin(enterpriseRetriever, { repo: task.fixture, searchUrl: options.enterpriseIndex.searchUrl,
        apiKey: options.enterpriseIndex.apiKey, signal: timeout });
    } else {
      context.plugin(localRetriever, workspace);
    }
    if (customModel) {
      context.set("forgeModel", customModel);
    } else {
      context.plugin(modelAdapter, { config: activeModelConfig });
    }
    context.plugin(piAgentLoop, groupCfg.loopOptions);
    await context.start();

    try {
      await context.forgeAgentLoop.run({
        task: { id: traceTaskUuid, repo: task.fixture, description: task.description },
        auth,
        budget: {
          maxSteps: options.budget.maxSteps,
          maxTokens: options.budget.maxTokens,
          repeatedFailureLimit: options.budget.repeatedFailureLimit,
          signal: timeout,
        },
        onEvent: emit,
      });
    } catch (err) {
      loopError = err instanceof Error ? err.message : String(err);
    }

    timeout.throwIfAborted();
    const inspectSignal = AbortSignal.any([timeout, AbortSignal.timeout(30_000)]);
    changedPaths = await workspace.changedPaths();
    const productionPaths = changedPaths.filter((p) => !isProtectedPath(p, []));

    if (productionPaths.length > 0) {
      const snapshots: Array<{ path: string; content: string }> = [];
      for (const relPath of productionPaths) {
        snapshots.push({ path: relPath, content: await readContainerFileRaw(workspace, relPath, inspectSignal) });
      }
      oracleResult = await runCleanOracleInContainer(
        workspace,
        bundlePath,
        snapshots,
        task.oracleTest,
        inspectSignal,
      );
      emit({
        eventType: "verification",
        input: { oracle: true },
        title: `独立 Oracle 验收 · 退出码 ${oracleResult.exitCode}`,
        exitCode: oracleResult.exitCode,
        durationMs: oracleResult.durationMs,
        detail: oracleResult.summary,
      });
    }
  }

  try {
    try {
      await runAndInspect();
    } catch (error) {
      if (!timeout.aborted) throw error;
      // The workspace shares this deadline. Running further Docker commands would abort the whole batch.
      loopError = `任务超过 ${options.budget.timeoutMs} ms 执行时限`;
      emit({ eventType: "guardrail", guardrailKind: "timeout", title: "执行超时", detail: loopError });
    }
    const record = classifyAndSummarizeRun({
      runId: options.runId,
      group,
      modelId,
      taskId: task.id,
      fixture: task.fixture,
      category: task.category,
      durationMs: Math.round(performance.now() - startedAt),
      events,
      changedPaths,
      oracleResult,
      loopError,
    });

    emit({
      eventType: "status",
      title: `评测结束 · ${record.outcome}`,
      input: { outcome: record.outcome, changedFiles: record.changedFiles, durationMs: record.durationMs,
        infraError: record.infraError ?? false },
      status: record.passed ? "succeeded" : "failed",
      detail: record.failureReason ?? "通过独立 Oracle 验收",
    });
    return { ...record, traceId: traceTaskUuid, manifestId: options.manifestId };
  } finally {
    const cleanup = await Promise.allSettled([context.stop(), attemptedStart ? workspace.close() : undefined]);
    const failed = cleanup.find((item) => item.status === "rejected");
    if (failed) throw failed.reason;
  }
}
