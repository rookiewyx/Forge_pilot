import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import type { CodeHit, VerificationCommand, VerificationResult } from "@forgepilot/core-contracts";
import { checked, command } from "./command.ts";

export function summarizeOutput(raw: string, maxChars = 8_000, truncated = false): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const headBudget = Math.floor(maxChars * 0.45);
  const markerReserve = 64;
  const tailBudget = Math.max(1, maxChars - headBudget - markerReserve);
  const omitted = trimmed.length - headBudget - tailBudget;
  return `${trimmed.slice(0, headBudget)}\n... [已省略中间 ${truncated ? "至少 " : ""}${omitted} 字符日志] ...\n${trimmed.slice(-tailBudget)}`;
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

  async invoke(operation: "list" | "search" | "read" | "replace", input: object): Promise<string> {
    return checked(await command("docker", [
      "exec", "-i", this.name, "node", "/opt/forgepilot/worker.mjs", operation,
    ], this.signal, JSON.stringify(input)), "沙箱工具执行失败");
  }

  async list(directory?: string): Promise<string[]> {
    return JSON.parse(await this.invoke("list", { directory }));
  }

  async search(query: string): Promise<CodeHit[]> {
    return JSON.parse(await this.invoke("search", { query }));
  }

  async verify(args: VerificationCommand, rawTailLimit?: number): Promise<VerificationResult> {
    const start = performance.now();
    const result = await command("docker", [
      "exec", this.name, ...args,
    ], this.signal);
    return {
      exitCode: result.exitCode,
      summary: rawTailLimit ? result.output.trim().slice(-rawTailLimit) : summarizeOutput(result.output, 8_000, result.truncated),
      durationMs: Math.round(performance.now() - start),
    };
  }

  async diff(path?: string): Promise<string> {
    const result = await command("docker", [
      "exec", this.name, "git", "--no-pager", "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-color",
      ...(path ? ["--unified=0", "HEAD", "--", path] : ["HEAD"]),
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
