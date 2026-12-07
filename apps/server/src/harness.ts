import { cp, mkdir, mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { Context } from "cordis";
import type { AuthContext, TaskSpec, TraceEntry } from "@forgepilot/core-contracts";
import { modelAdapter } from "@forgepilot/plugin-llm-adapter";
import type { ModelConfig } from "@forgepilot/plugin-llm-adapter";
import { piAgentLoop } from "@forgepilot/plugin-loop-pi";
import { localRetriever } from "@forgepilot/plugin-retriever-local";
import { checked, command, DockerWorkspace, sandboxTools } from "@forgepilot/plugin-tools-sandbox";

export interface ProjectConfig {
  repo: string;
  repoPath?: string;
  examplePath: string;
  workPath: string;
  image: string;
  model: ModelConfig | null;
}

export interface TaskRun {
  task: TaskSpec;
  auth: AuthContext;
  signal: AbortSignal;
  emit: (event: TraceEntry) => void;
}

export interface TaskResult {
  summary: string;
  diff: string;
}

async function prepareBundle(project: ProjectConfig, directory: string, signal: AbortSignal): Promise<string> {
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
  }
  const bundle = join(directory, "source.bundle");
  await git("bundle", "create", bundle, "HEAD");
  return bundle;
}

export function runWithDocker(project: ProjectConfig) {
  return async ({ task, auth, signal: cancel, emit }: TaskRun): Promise<TaskResult> => {
    const timeout = AbortSignal.timeout(600_000);
    const signal = AbortSignal.any([cancel, timeout]);
    await mkdir(project.workPath, { recursive: true });
    await using directory = await mkdtempDisposable(join(project.workPath, "task-"));
    const bundle = await prepareBundle(project, directory.path, signal);
    const workspace = new DockerWorkspace(task.repo, signal);
    const context = new Context();
    let failure: unknown;
    try {
      emit({ kind: "status", title: "正在创建隔离容器" });
      await workspace.start(project.image, bundle);
      emit({ kind: "status", title: "已在容器内检出代码" });
      context.plugin(sandboxTools, workspace);
      context.plugin(localRetriever, workspace);
      context.plugin(modelAdapter, { config: project.model });
      context.plugin(piAgentLoop);
      await context.start();
      const verify = () => context.forgeToolExecutor.runVerification(task.repo, auth);
      const baseline = await verify();
      emit({ kind: "verification", title: `基线测试 · 退出码 ${baseline.exitCode}`, detail: baseline.summary });
      const summary = await context.forgeAgentLoop.run({
        task, auth, budget: { maxSteps: 25, maxTokens: 120_000, signal }, onEvent: emit,
      });
      const diff = await workspace.diff();
      if (!diff.trim()) throw new Error("本次执行没有生成代码差异");
      const verification = await verify();
      emit({ kind: "verification", title: `最终测试 · 退出码 ${verification.exitCode}`, detail: verification.summary });
      if (verification.exitCode !== 0) throw new Error("最终测试未通过");
      return { summary: summary || "代码已修改，最终测试已通过。", diff };
    } catch (error) {
      failure = error;
      if (timeout.aborted && !cancel.aborted) throw new Error("任务超过 10 分钟执行时限");
      throw error;
    } finally {
      const results = await Promise.allSettled([context.stop(), workspace.close()]);
      for (const result of results) {
        if (result.status === "rejected") {
          if (!failure) throw result.reason;
          emit({ kind: "status", title: "任务资源清理失败", detail: String(result.reason) });
        }
      }
    }
  };
}
