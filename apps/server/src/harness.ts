import { cp, mkdir, mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { Context } from "cordis";
import { indexedCommitPattern, requireRepo } from "@forgepilot/core-contracts";
import type { AuthContext, ReviewCard, TaskResult, TaskSpec, TraceEntry, VerificationEvidence, VerificationKind } from "@forgepilot/core-contracts";
import { modelAdapter } from "@forgepilot/plugin-llm-adapter";
import type { ForgeModel, ModelConfig } from "@forgepilot/plugin-llm-adapter";
import { piAgentLoop } from "@forgepilot/plugin-loop-pi";
import { enterpriseRetriever } from "@forgepilot/plugin-retriever-enterprise";
import { localRetriever } from "@forgepilot/plugin-retriever-local";
import { checked, command, DockerWorkspace, isProtectedPath, sandboxTools } from "@forgepilot/plugin-tools-sandbox";
import type { ProjectPolicy } from "./project-config.ts";
import type { MemoryExample, TriageResult } from "@forgepilot/core-contracts";
import { agentTask } from "./task-memory.ts";
import { collectReviewImpact } from "./review-impact.ts";

export interface ProjectConfig {
  repo: string;
  repoPath?: string;
  examplePath: string;
  workPath: string;
  image: string;
  model: ModelConfig | ForgeModel | null;
  policy: ProjectPolicy;
  indexApiKey?: string;
}

export interface TaskRun {
  task: TaskSpec;
  triage?: TriageResult;
  examples?: MemoryExample[];
  auth: AuthContext;
  signal: AbortSignal;
  emit: (event: TraceEntry) => void;
}

function groupChanges(paths: string[]): ReviewCard["changes"] {
  const groups = new Map<ReviewCard["changes"][number]["kind"], string[]>();
  for (const path of paths) {
    let kind: ReviewCard["changes"][number]["kind"] = "source";
    if (/(^|\/)(docs?\/|readme\b)|\.(md|rst)$/i.test(path)) kind = "documentation";
    else if (/\.(json|ya?ml|toml|ini)$|(^|\/)Dockerfile/i.test(path)) kind = "configuration";
    const group = groups.get(kind) ?? [];
    group.push(path);
    groups.set(kind, group);
  }
  return [...groups].map(([kind, files]) => ({ kind, files }));
}

async function prepareBundle(project: ProjectConfig, directory: string, signal: AbortSignal) {
  const repository = project.repoPath ?? join(directory, "example");
  const git = async (...args: string[]) => checked(
    await command("git", ["-C", repository, ...args], signal), "准备 Git 源代码失败",
  );
  if (!project.repoPath) {
    await cp(project.examplePath, repository, { recursive: true, errorOnExist: true });
    await git("init", "--quiet");
    await git("add", "--all");
    await git("-c", "user.name=ForgePilot", "-c", "user.email=forgepilot@example.invalid",
      "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "Add reproducible shipping regression");
  } else {
    checked(
      await command("git", ["-C", repository, "rev-parse", "--verify", "HEAD"], signal),
      `目标仓库不可用或尚无已提交的 HEAD（${repository}）`,
    );
  }
  const bundle = join(directory, "source.bundle");
  await git("bundle", "create", bundle, "HEAD");
  const commit = (await git("bundle", "list-heads", bundle, "HEAD")).trim().split(/\s+/)[0];
  if (!indexedCommitPattern.test(commit)) throw new Error("无法读取沙箱基线提交");
  return { bundle, commit };
}

export function runWithDocker(project: ProjectConfig) {
  return async ({ task, auth, triage, examples, signal: cancel, emit }: TaskRun): Promise<TaskResult> => {
    requireRepo(auth, project.repo, task.repo);
    const { budget, commands, retrieval, protectedPaths } = project.policy;
    const timeout = AbortSignal.timeout(budget.timeoutMs);
    const signal = AbortSignal.any([cancel, timeout]);
    await mkdir(project.workPath, { recursive: true });
    await using directory = await mkdtempDisposable(join(project.workPath, "task-"));
    const { bundle, commit } = await prepareBundle(project, directory.path, signal);
    const workspace = new DockerWorkspace(task.repo, signal);
    const context = new Context();
    let failure: unknown;
    try {
      emit({ eventType: "status", title: "正在创建隔离容器" });
      await workspace.start(project.image, bundle, task.id, budget.timeoutMs);
      emit({ eventType: "status", title: "已在容器内检出代码" });
      context.plugin(sandboxTools, { workspace, commands, protectedPaths });
      if (retrieval.type === "enterprise") {
        context.plugin(enterpriseRetriever, { repo: task.repo, searchUrl: retrieval.searchUrl, crossRepo: retrieval.crossRepo,
          signal, apiKey: project.indexApiKey });
      } else {
        context.plugin(localRetriever, workspace);
      }
      if (project.model && "stream" in project.model) {
        const model = project.model;
        context.plugin((ctx: Context) => { ctx.set("forgeModel", model); });
      } else {
        context.plugin(modelAdapter, { config: project.model });
      }
      context.plugin(piAgentLoop);
      await context.start();
      async function verify(kind: VerificationKind, phase: "baseline" | "final"): Promise<VerificationEvidence> {
        const command = commands[kind]!;
        const result = await context.forgeToolExecutor.runVerification(task.repo, auth, kind);
        const label = { build: "构建", test: "测试", lint: "静态检查" }[kind];
        emit({ eventType: "verification", input: { phase, command, kind }, exitCode: result.exitCode,
          durationMs: result.durationMs, title: `${phase === "baseline" ? "基线" : "最终"}${label} · 退出码 ${result.exitCode}`,
          detail: result.summary });
        return { ...result, kind, command };
      }
      const baseline = await verify("test", "baseline");
      const summary = await context.forgeAgentLoop.run({
        task: agentTask(task, triage, examples),
        auth, budget: { ...budget, signal }, onEvent: emit,
      });
      const diff = await workspace.diff();
      if (!diff.trim()) throw new Error("本次执行没有生成代码差异");
      const paths = await workspace.changedPaths();
      if (paths.some((path) => isProtectedPath(path, protectedPaths))) {
        throw new Error("工作区含受保护文件的改动，拒绝交付");
      }
      const final = [];
      for (const kind of ["build", "test", "lint"] as const) {
        if (commands[kind]) final.push(await verify(kind, "final"));
      }
      if (diff !== await workspace.diff()) throw new Error("验证命令修改了已跟踪文件，验证证据无法绑定到同一份补丁");
      const impact = final.every(({ exitCode }) => exitCode === 0)
        ? await collectReviewImpact(context.forgeRetriever, workspace, commit, paths, auth, signal)
        : {};
      return {
        summary: summary || "代码已修改，请查看验证证据。",
        diff,
        reviewCard: { intent: task.description, changes: groupChanges(paths), baseline, final, ...impact },
      };
    } catch (error) {
      failure = error;
      if (timeout.aborted && !cancel.aborted) throw new Error(`任务超过 ${budget.timeoutMs} ms 执行时限`);
      throw error;
    } finally {
      const results = await Promise.allSettled([context.stop(), workspace.close()]);
      for (const result of results) {
        if (result.status === "rejected") {
          if (!failure) throw result.reason;
          emit({ eventType: "status", title: "任务资源清理失败", detail: String(result.reason) });
        }
      }
    }
  };
}
