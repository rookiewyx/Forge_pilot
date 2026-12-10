import { requireRepo } from "@forgepilot/core-contracts";
import type { AuthContext, IToolExecutorService, ReadFileRange, VerificationCommands, VerificationKind } from "@forgepilot/core-contracts";
import type { Context } from "cordis";
import type { DockerWorkspace } from "./docker-workspace.ts";
import { assertPatchAllowed, assertWorkspacePath } from "./protected-paths.ts";

export { checked, command } from "./command.ts";
export { DockerWorkspace, summarizeOutput } from "./docker-workspace.ts";
export { assertWorkspacePath, isProtectedPath } from "./protected-paths.ts";

const orderedKinds: readonly VerificationKind[] = ["build", "test", "lint"];

export interface SandboxToolsOptions {
  workspace: DockerWorkspace;
  commands: VerificationCommands;
  protectedPaths: readonly string[];
  enforceProtectedPaths?: boolean;
  rawAciMode?: boolean;
}

export function sandboxTools(ctx: Context, {
  workspace,
  commands,
  protectedPaths,
  enforceProtectedPaths = true,
  rawAciMode = false,
}: SandboxToolsOptions): void {
  const verificationKinds = orderedKinds.filter((kind) => Boolean(commands[kind]));
  const executor: IToolExecutorService = {
    verificationKinds: rawAciMode ? ["test"] : verificationKinds,
    ...(rawAciMode ? {} : {
      async listFiles(repo: string, auth: AuthContext, directory?: string) {
        requireRepo(auth, workspace.repo, repo);
        assertWorkspacePath(directory ?? "", true);
        return workspace.list(directory);
      },
    }),
    async readFile(repo, path, auth, range?: ReadFileRange) {
      requireRepo(auth, workspace.repo, repo);
      assertWorkspacePath(path, false);
      return workspace.invoke("read", rawAciMode ? { path, raw: true } : { path, ...range });
    },
    async applyPatch(repo, path, before, after, auth) {
      requireRepo(auth, workspace.repo, repo);
      if (!auth.canWriteCode) throw new Error("当前任务没有代码写入权限");
      if (enforceProtectedPaths) {
        assertPatchAllowed(path, before, after, protectedPaths);
      } else {
        if (!before || before.length > 8_000 || after.length > 8_000 || before === after) {
          throw new Error("替换必须包含不同的原文和新文本，且各不超过 8000 字符");
        }
        assertWorkspacePath(path, false);
      }
      await workspace.invoke("replace", rawAciMode ? { path, before, after, raw: true } : { path, before, after });
    },
    async runVerification(repo: string, auth: AuthContext, kind: VerificationKind = "test") {
      requireRepo(auth, workspace.repo, repo);
      if (!auth.canRunShell) throw new Error("当前任务没有验证执行权限");
      const args = commands[kind];
      if (!args) throw new Error(`项目没有配置 ${kind} 命令`);
      return workspace.verify(args, rawAciMode ? 4_000 : undefined);
    },
  };
  ctx.set("forgeToolExecutor", executor);
}
