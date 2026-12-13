import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";

const outputLimit = 128_000;
const commandEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(FORGEPILOT_MODEL_|FORGEPILOT_TEAM_|FORGEPILOT_INDEX_API_KEY$|OPENAI_API_KEY$|DEEPSEEK_API_KEY$|ANTHROPIC_API_KEY$|GIT_TOKEN$|GITHUB_TOKEN$|GH_TOKEN$)/i.test(key)));

export async function command(
  executable: string,
  args: readonly string[],
  signal: AbortSignal,
  input?: string | NodeJS.ReadableStream,
  capture: "log" | "file" = "log",
): Promise<{ exitCode: number; output: string; truncated: boolean }> {
  signal.throwIfAborted();
  const child = spawn(executable, args, { signal, windowsHide: true, env: commandEnvironment });
  // Log consumers need the first error and the final result. A file must be
  // byte-complete and must never contain a Docker diagnostic from stderr.
  const limit = capture === "file" ? 1_048_576 : outputLimit;
  const half = limit / 2;
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  let errors = Buffer.alloc(0);
  let bytes = 0;
  const collect = (piece: Buffer) => {
    bytes += piece.length;
    const take = Math.min(half - head.length, piece.length);
    if (take) head = Buffer.concat([head, piece.subarray(0, take)]);
    if (take < piece.length) tail = Buffer.concat([tail, piece.subarray(take)]).subarray(-half);
  };
  child.stdout.on("data", collect);
  if (capture === "file") {
    child.stderr.on("data", (chunk: Buffer) => { errors = Buffer.concat([errors, chunk]).subarray(-4096); });
  } else child.stderr.on("data", collect);
  const completion = new Promise<{ exitCode: number; output: string; truncated: boolean }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      const output = code !== 0 && errors.length ? errors.toString("utf8") : Buffer.concat([head, tail]).toString("utf8");
      resolve({ exitCode: code ?? 1, output, truncated: bytes > limit });
    });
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

export function checked(result: { exitCode: number; output: string; truncated?: boolean }, action: string): string {
  if (result.exitCode !== 0) throw new Error(`${action}：${result.output.trim().slice(-1500)}`);
  if (result.truncated) throw new Error(action + "：命令输出已截断，拒绝使用不完整的数据");
  return result.output;
}
