import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import { requireRepo } from "@forgepilot/core-contracts";
import type { AuthContext, CodeHit, IToolExecutorService, VerificationResult } from "@forgepilot/core-contracts";
import type { Context } from "cordis";

const outputLimit = 128_000;
const dockerEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(FORGEPILOT_MODEL_|OPENAI_API_KEY$|DEEPSEEK_API_KEY$|ANTHROPIC_API_KEY$)/i.test(key)));

export async function command(
  executable: string,
  args: readonly string[],
  signal: AbortSignal,
  input?: string | NodeJS.ReadableStream,
): Promise<{ exitCode: number; output: string }> {
  signal.throwIfAborted();
  const child = spawn(executable, args, { signal, windowsHide: true, env: dockerEnvironment });
  let output = Buffer.alloc(0);
  const collect = (piece: Buffer) => {
    output = Buffer.concat([output, piece]).subarray(-outputLimit);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const completion = new Promise<{ exitCode: number; output: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ exitCode: code ?? 1, output: output.toString("utf8") }));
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

  async start(image: string, bundle: string): Promise<void> {
    checked(await command("docker", [
      "run", "--pull=never", "--detach", "--init", "--name", this.name,
      "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
      "--cpus=2", "--memory=2g", "--pids-limit=128", "--user=1000:1000",
      "--tmpfs=/tmp:rw,nosuid,nodev,uid=1000,gid=1000,size=128m",
      "--tmpfs=/workspace:rw,nosuid,nodev,uid=1000,gid=1000,size=512m",
      image,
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

  async verify(): Promise<VerificationResult> {
    const result = await command("docker", [
      "exec", this.name, "npm", "--offline", "--ignore-scripts", "test",
    ], this.signal);
    return { exitCode: result.exitCode, summary: result.output.trim().slice(-8_000) };
  }

  async diff(): Promise<string> {
    return checked(await command("docker", [
      "exec", this.name, "git", "--no-pager", "diff", "--no-ext-diff", "--no-textconv", "HEAD",
    ], this.signal), "读取修改差异失败");
  }
}

export function sandboxTools(ctx: Context, workspace: DockerWorkspace): void {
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
      if (/(^|\/)(tests?|__tests__)(\/|$)|\.(test|spec)\.[^/]+$|(^|\/)(package\.json|\.npmrc)$/i.test(path)) {
        throw new Error("修复任务禁止修改测试和测试入口配置");
      }
      await workspace.invoke("replace", { path, before, after });
    },
    async runVerification(repo: string, auth: AuthContext) {
      requireRepo(auth, workspace.repo, repo);
      if (!auth.canRunShell) throw new Error("当前任务没有验证执行权限");
      return workspace.verify();
    },
  };
  ctx.set("forgeToolExecutor", executor);
}
