import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { buildSystemPrompt } from "@forgepilot/plugin-loop-pi";
import { checked, command } from "@forgepilot/plugin-tools-sandbox";
import { resolveGroupConfig } from "./ablation-harness.ts";
import type { AblationGroup } from "./schema.ts";

const root = resolve(import.meta.dirname, "../..");
const digest = z.hash("sha256");
const positive = z.number().int().positive();
const rate = z.number().min(0).max(1);
const budget = z.strictObject({ maxSteps: positive, maxTokens: positive, timeoutMs: positive, repeatedFailureLimit: positive });
export const policy = z.strictObject({
  version: z.literal(1), minG2PassRate: rate, maxG2MeanTokens: positive, maxPassRateDrop: rate, budget,
}).parse(JSON.parse(readFileSync(join(root, "eval/release-policy.json"), "utf8")));
export const runIdSchema = z.string().regex(/^[\w-]{1,80}$/).refine(
  (s) => !/^(con|prn|aux|nul|com\d|lpt\d|smoke-selfcheck|_validate-work)$/i.test(s), "运行 ID 被保留",
);
const scopeSchema = z.strictObject({
  runId: runIdSchema, suite: z.enum(["ablation", "cross-repo"]), mode: z.enum(["scripted", "live"]),
  taskIds: z.array(z.string().regex(/^[a-z]{2}-\d{2}$/)).min(1).refine((ids) => new Set(ids).size === ids.length),
  models: z.partialRecord(z.enum(["G0","G1","G2","G3","local","enterprise"]), z.string().min(1))
    .refine((models) => Object.keys(models).length > 0),
  budget,
});
const identity = scopeSchema.extend({
  schemaVersion: z.literal(1), commitSha: z.string().regex(/^[a-f0-9]{40,64}$/), dirty: z.boolean(),
  nodeVersion: z.string(), imageId: z.string().regex(/^sha256:[0-9a-f]{64}$/), endpointHash: digest.nullable(),
  agentVersion: digest, promptVersion: digest, toolVersion: digest, retrieverVersion: digest,
  policyVersion: digest, datasetVersion: digest, judgeVersion: digest, runnerVersion: digest,
});
const manifestSchema = identity.extend({ createdAt: z.iso.datetime(), manifestId: digest });
export type Manifest = z.infer<typeof manifestSchema>;

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Only hash files used for execution. Never include .env, traces or generated reports.
function filesHash(...paths: string[]) {
  const entries: string[] = [];
  function visit(path: string) {
    const full = join(root, path);
    if (statSync(full).isDirectory()) {
      for (const name of readdirSync(full).sort()) visit(path + "/" + name);
    } else {
      entries.push(path, createHash("sha256").update(readFileSync(full)).digest("hex"));
    }
  }
  paths.forEach(visit);
  return hash(entries);
}

export function sourceVersions(suite: Manifest["suite"], limits: Manifest["budget"]) {
  const cross = suite === "cross-repo";
  const groups: AblationGroup[] = cross ? ["G2"] : ["G0", "G1", "G2", "G3"];
  const configs = groups.map(resolveGroupConfig);
  const prompts = configs.map(({ loopOptions }) => buildSystemPrompt(["test"], !!loopOptions.rawPrompt, false));
  if (cross) prompts.push(buildSystemPrompt(["test"], false, true));
  return {
    agentVersion: filesHash("packages/plugin-loop-pi/src", "packages/plugin-llm-adapter/src",
      "packages/core-contracts/src", "package-lock.json"),
    promptVersion: hash(prompts),
    toolVersion: filesHash("packages/plugin-tools-sandbox/src", "docker/sandbox-worker.mjs", "docker/sandbox-worker.Dockerfile"),
    retrieverVersion: filesHash("packages/plugin-retriever-local/src",
      ...(cross ? ["packages/plugin-retriever-enterprise/src", "services/code-index-service/src"] : [])),
    policyVersion: hash({ policy, configs, limits }),
    datasetVersion: filesHash(...(cross ? ["eval/datasets/cross-repo-tasks.json", "eval/fixtures/checkout-service",
      "eval/fixtures/pricing-sdk"] : ["eval/datasets/tasks.json", "eval/fixtures/commerce-billing", "eval/fixtures/gateway-guard",
      "eval/fixtures/workflow-dag", "eval/fixtures/oss-commander", "eval/fixtures/oss-dayjs"])),
    judgeVersion: filesHash("eval/src/oracle-judge.ts", "eval/src/ablation-harness.ts", "eval/src/schema.ts",
      ...(cross ? ["eval/src/reference-evidence.ts"] : ["eval/src/dataset.ts"])),
    runnerVersion: filesHash("apps/server/src/trace-store.ts", "eval/src/manifest.ts",
      ...(cross ? ["eval/src/run-cross-repo.ts"] : ["eval/src/run-benchmark.ts", "eval/src/checkpoints.ts"])),
  };
}

export function sealManifest(fields: z.input<typeof identity>, createdAt = new Date().toISOString()): Manifest {
  const data = identity.parse(fields);
  return manifestSchema.parse({ ...data, createdAt, manifestId: hash(data) });
}

export async function createManifest(scope: z.input<typeof scopeSchema>, image: string, endpoint?: string) {
  const data = scopeSchema.parse(scope);
  const run = async (cmd: string, args: string[]) =>
    checked(await command(cmd, args, AbortSignal.timeout(20_000)), "读取版本信息失败 " + cmd).trim();
  const [commitSha, status, imageId] = await Promise.all([
    run("git", ["-C", root, "rev-parse", "HEAD"]),
    run("git", ["-C", root, "status", "--porcelain"]),
    run("docker", ["image", "inspect", "--format", "{{.Id}}", image]),
  ]);
  return sealManifest({ ...data, schemaVersion: 1, commitSha, dirty: !!status, nodeVersion: process.version,
    imageId, endpointHash: endpoint ? hash(endpoint) : null, ...sourceVersions(scope.suite, data.budget) });
}

export function readManifest(directory: string) {
  const result = manifestSchema.parse(JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")));
  const { manifestId, createdAt, ...fields } = result;
  if (sealManifest(fields, createdAt).manifestId !== manifestId) throw new Error("运行清单摘要校验失败");
  return result;
}

export function bindManifest(directory: string, current: Manifest, fresh = false) {
  const path = join(directory, "manifest.json");
  if (!existsSync(path)) {
    if (readdirSync(directory).some((name) => name !== "runner.lock")) throw new Error("已有评测目录缺少版本清单，请换用新的 --run-id");
    writeFileSync(path, JSON.stringify(current, null, 2) + "\n", { flag: "wx" });
    return current;
  }
  const previous = readManifest(directory);
  if (fresh || previous.manifestId !== current.manifestId) {
    throw new Error("运行 ID 已使用或版本/样本/预算已变化，请换用新的 --run-id，原记录已保留");
  }
  return previous;
}
