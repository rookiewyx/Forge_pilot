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
): Promise<{ exitCode: number; output: string; truncated: boolean }> {
  signal.throwIfAborted();
  const child = spawn(executable, args, { signal, windowsHide: true, env: commandEnvironment });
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
