import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { VerificationCommands } from "@forgepilot/core-contracts";

const command = z.tuple([z.string().trim().min(1)]).rest(z.string()).refine(
  (args) => args.every((arg) => arg.length <= 2000 && !/[\u0000\r\n]/.test(arg)),
  "命令必须是单行的参数数组",
);
const indexUrl = z.url().refine((value) => {
  const url = new URL(value);
  return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
}, "索引地址应为不含内嵌凭据的 HTTP 或 HTTPS URL");
const configSchema = z.strictObject({
  repoId: z.string().trim().min(1).max(400).optional(),
  buildCmd: command.nullish(),
  testCmd: command,
  lintCmd: command.nullish(),
  protectedPaths: z.array(z.string().min(1).refine((path) =>
    !path.startsWith("/") && !/[\\:\u0000-\u001f]/.test(path) &&
      !path.split("/").some((part) => part === ".." || part === "."))).default([]),
  budget: z.strictObject({
    maxSteps: z.number().int().positive().max(100).default(25),
    maxTokens: z.number().int().positive().max(1_000_000).default(120_000),
    timeoutMs: z.number().int().positive().max(3_600_000).default(600_000),
    repeatedFailureLimit: z.number().int().min(2).max(10).default(3),
  }).prefault({}),
  retrieval: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("local") }),
    z.strictObject({
      type: z.literal("enterprise"),
      searchUrl: indexUrl,
      allowedRepos: z.array(z.string().trim().min(1)).max(100).default([]),
    }),
  ]).default({ type: "local" }),
});

export function parseProjectConfig(input: unknown) {
  const { buildCmd, testCmd, lintCmd, ...policy } = configSchema.parse(input);
  const commands: VerificationCommands = {
    test: testCmd,
    ...(buildCmd ? { build: buildCmd } : {}),
    ...(lintCmd ? { lint: lintCmd } : {}),
  };
  return { ...policy, commands };
}

export type ProjectPolicy = ReturnType<typeof parseProjectConfig>;

export async function loadProjectConfig(path: string): Promise<ProjectPolicy> {
  try {
    return parseProjectConfig(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    throw new Error(`读取项目配置失败（${path}）：${error instanceof Error ? error.message : String(error)}`);
  }
}
