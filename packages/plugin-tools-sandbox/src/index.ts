import { requireRepo } from "@forgepilot/core-contracts";
import type { AuthContext, IToolExecutorService, ReadFileRange, VerificationCommands, VerificationKind } from "@forgepilot/core-contracts";
import type { Context } from "cordis";
import type { DockerWorkspace } from "./docker-workspace.ts";
import { assertPatchAllowed, assertWorkspacePath } from "./protected-paths.ts";

export { checked, command } from "./command.ts";
export { DockerWorkspace, summarizeOutput } from "./docker-workspace.ts";
export { assertWorkspacePath, isProtectedPath } from "./protected-paths.ts";

const orderedKinds: readonly VerificationKind[] = ["build", "test", "lint"];

export function sandboxTools(ctx: Context, { workspace, commands, protectedPaths }: {
  workspace: DockerWorkspace;
  commands: VerificationCommands;
  protectedPaths: readonly string[];
}): void {
  const verificationKinds = orderedKinds.filter((kind) => Boolean(commands[kind]));
  const executor: IToolExecutorService = {
    verificationKinds,
    async listFiles(repo, auth, directory) {
      requireRepo(auth, workspace.repo, repo);
      assertWorkspacePath(directory ?? "", true);
      return workspace.list(directory);
    },
    async readFile(repo, path, auth, range?: ReadFileRange) {
      requireRepo(auth, workspace.repo, repo);
      assertWorkspacePath(path, false);
      return workspace.invoke("read", { path, ...range });
    },
    async applyPatch(repo, path, before, after, auth) {
      requireRepo(auth, workspace.repo, repo);
      if (!auth.canWriteCode) throw new Error("当前任务没有代码写入权限");
      assertPatchAllowed(path, before, after, protectedPaths);
      await workspace.invoke("replace", { path, before, after });
    },
    async runVerification(repo: string, auth: AuthContext, kind: VerificationKind = "test") {
      requireRepo(auth, workspace.repo, repo);
      if (!auth.canRunShell) throw new Error("当前任务没有验证执行权限");
      const args = commands[kind];
      if (!args) throw new Error(`项目没有配置 ${kind} 命令`);
      return workspace.verify(args);
    },
  };
  ctx.set("forgeToolExecutor", executor);
}
