import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { requireRepo } from "@forgepilot/core-contracts";
import type { AuthContext, CodeHit, IToolExecutorService, VerificationCommand, VerificationCommands, VerificationKind, VerificationResult } from "@forgepilot/core-contracts";
import type { Context } from "cordis";

const outputLimit = 128_000;
const dockerEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(FORGEPILOT_MODEL_|FORGEPILOT_INDEX_API_KEY$|OPENAI_API_KEY$|DEEPSEEK_API_KEY$|ANTHROPIC_API_KEY$|GIT_TOKEN$|GITHUB_TOKEN$|GH_TOKEN$)/i.test(key)));

export function isProtectedPath(path: string, patterns: readonly string[]): boolean {
  const normalized = path.toLowerCase();
  if (/(^|\/)(tests?|__tests__)(\/|$)|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|_test\.[^/]+$/.test(normalized)) return true;
  if (/(^|\/)(package\.json|package-lock\.json|\.npmrc|forgepilot\.config\.json|conftest\.py|pytest\.ini|pyproject\.toml|jest\.config\.[^/]+|vitest\.config\.[^/]+)$/.test(normalized)) return true;
  return patterns.some((pattern) => {
    const glob = pattern.toLowerCase().replace(/\/$/, "");
    return normalized === glob || normalized.startsWith(glob + "/") || posix.matchesGlob(normalized, glob);
  });
}

export async function command(
  executable: string,
  args: readonly string[],
  signal: AbortSignal,
  input?: string | NodeJS.ReadableStream,
): Promise<{ exitCode: number; output: string; truncated: boolean }> {
  signal.throwIfAborted();
  const child = spawn(executable, args, { signal, windowsHide: true, env: dockerEnvironment });
  let output = Buffer.alloc(0);
  let truncated = false;
  const collect = (piece: Buffer) => {
    truncated ||= output.length + piece.length > outputLimit;
    output = Buffer.concat([output, piece]).subarray(-outputLimit);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const completion = new Promise<{ exitCode: number; output: string; truncated: boolean }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ exitCode: code ?? 1, output: output.toString("utf8"), truncated }));
  });
  const writer = typeof input === "string" || input === undefined
    ? new Promise<void>((resolve, reject) => {
        child.stdin.once("error", reject);
        child.stdin.end(input, resolve);
      })
    : pipeline(input, child.stdin);
  const [result, write] = await Promise.allSettled([completion, writer]);
  if (result.status === "rejected") throw result.reason;
  if (write.status === "rejected" && result.value.exitCode === 0) throw write.reason;
  return result.value;
}

export function checked(result: { exitCode: number; output: string }, action: string): string {
  if (result.exitCode !== 0) throw new Error(`${action}：${result.output.trim().slice(-1500)}`);
  return result.output;
}

export class DockerWorkspace {
  readonly name = `forgepilot-m1-${randomUUID()}`;
  readonly repo: string;
  private readonly signal: AbortSignal;

  constructor(repo: string, signal: AbortSignal) {
    this.repo = repo;
    this.signal = signal;
  }

  async start(image: string, bundle: string, taskId: string, timeoutMs: number): Promise<void> {
    checked(await command("docker", [
      "run", "--pull=never", "--detach", "--init", "--rm", "--name", this.name,
      "--label", `com.forgepilot.task=${taskId}`, "--workdir=/workspace",
      "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
      "--cpus=2", "--memory=2g", "--pids-limit=128", "--user=1000:1000",
      "--tmpfs=/tmp:rw,nosuid,nodev,uid=1000,gid=1000,size=128m",
      "--tmpfs=/workspace:rw,nosuid,nodev,uid=1000,gid=1000,size=512m",
      "--entrypoint=sleep", image, String(Math.ceil(timeoutMs / 1000) + 60),
    ], this.signal), "启动 Docker 沙箱失败，请确认 Docker 已启动且沙箱镜像已构建");
    checked(await command("docker", [
      "exec", "-i", this.name, "sh", "-ec",
      "cat > /tmp/source.bundle; git clone --quiet /tmp/source.bundle /workspace; rm /tmp/source.bundle",
    ], this.signal, createReadStream(bundle)), "在沙箱内检出代码失败");
  }

  async close(): Promise<void> {
    const result = await command("docker", ["rm", "--force", this.name], AbortSignal.timeout(15_000));
    if (result.exitCode !== 0 && !result.output.includes("No such container")) {
      checked(result, "清理 Docker 沙箱失败");
    }
  }

  async invoke(operation: "search" | "read" | "replace", input: object): Promise<string> {
    return checked(await command("docker", [
      "exec", "-i", this.name, "node", "/opt/forgepilot/worker.mjs", operation,
    ], this.signal, JSON.stringify(input)), "沙箱工具执行失败");
  }

  async search(query: string): Promise<CodeHit[]> {
    return JSON.parse(await this.invoke("search", { query }));
  }

  async verify(args: VerificationCommand): Promise<VerificationResult> {
    const start = performance.now();
    const result = await command("docker", [
      "exec", this.name, ...args,
    ], this.signal);
    return { exitCode: result.exitCode, summary: result.output.trim().slice(-8_000), durationMs: Math.round(performance.now() - start) };
  }

  async diff(): Promise<string> {
    const result = await command("docker", [
      "exec", this.name, "git", "--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD",
    ], this.signal);
    if (result.truncated) throw new Error("代码差异超过 128 KB，请缩小修复范围");
    return checked(result, "读取修改差异失败");
  }

  async changedPaths(): Promise<string[]> {
    return checked(await command("docker", [
      "exec", this.name, "git", "diff", "--no-ext-diff", "--name-only", "-z", "HEAD",
    ], this.signal), "读取修改文件失败").split("\0").filter(Boolean);
  }
}

export function sandboxTools(ctx: Context, { workspace, commands, protectedPaths }: {
  workspace: DockerWorkspace;
  commands: VerificationCommands;
  protectedPaths: readonly string[];
}): void {
  const executor: IToolExecutorService = {
    async readFile(repo, path, auth) {
      requireRepo(auth, workspace.repo, repo);
      return workspace.invoke("read", { path });
    },
    async applyPatch(repo, path, before, after, auth) {
      requireRepo(auth, workspace.repo, repo);
      if (!auth.canWriteCode) throw new Error("当前任务没有代码写入权限");
      if (!before || before.length > 8_000 || after.length > 8_000 || before === after) {
        throw new Error("替换必须包含不同的原文和新文本，且各不超过 8000 字符");
      }
      if (path.split("/").some((part) => !part || part === "." || part === "..") || /[\\:\u0000-\u001f]/.test(path)) {
        throw new Error("需要合法的仓库相对路径");
      }
      if (isProtectedPath(path, protectedPaths)) {
        throw new Error("修复任务禁止修改测试和测试入口配置");
      }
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
