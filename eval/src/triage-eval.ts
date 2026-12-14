import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { taskTypes, triageFields } from "@forgepilot/core-contracts";
import type { ITriageService, TriageField } from "@forgepilot/core-contracts";
import { startServices } from "../../apps/server/src/services.ts";
import { analyzeTask } from "../../apps/server/src/triage-workflow.ts";

const root = resolve(import.meta.dirname, "../..");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function checkCandidates(csv: string) {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  if (header !== "instance_id,repo,base_commit,pr_url,base_commit_url,split,local_status") throw new Error("候选表头错误");
  const ids = new Set<string>();
  const repositories = new Set<string>();
  for (const line of lines) {
    const [id, repo, sha, pr, commit, split, status, ...extra] = line.split(",");
    const number = id.split("-").at(-1)!;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(number) || id !== repo.replace("/", "__") + "-" + number ||
      !/^[0-9a-f]{40}$/.test(sha) || pr !== "https://github.com/" + repo + "/pull/" + number ||
      commit !== "https://github.com/" + repo + "/commit/" + sha || split !== "test" || !status ||
      extra.length || ids.has(id)) throw new Error("候选记录无效或重复，第 " + (ids.size + 2) + " 行");
    ids.add(id);
    repositories.add(repo);
  }
  if (ids.size !== 43 || repositories.size !== 7) throw new Error("JS/TS 候选集数量与已确定的版本不符");
  return { candidates: ids.size, repositories: repositories.size, sha256: digest(csv), ids };
}

const label = z.strictObject({
  sourceId: z.string().trim().min(1).max(200),
  repo: z.string().trim().min(1).max(400),
  description: z.string().trim().min(5).max(4000),
  reviewed: z.literal(true),
  taskType: z.enum(taskTypes),
  missingInfo: z.array(z.enum(triageFields)).max(3),
}).refine((item) => new Set(item.missingInfo).size === item.missingInfo.length &&
  (item.taskType === "bug_fix" || !item.missingInfo.length));

export function parseLabels(content: string, reserved: Set<string>) {
  const ids = new Set<string>();
  const descriptions = new Set<string>();
  const lines = content.trim().split(/\r?\n/);
  if (lines.length !== 100) throw new Error("正式工单测试集需要 100 条人工复核记录");
  return lines.map((line, i) => {
    let row;
    try { row = label.parse(JSON.parse(line)); }
    catch { throw new Error("工单格式或复核标记无效，第 " + (i + 1) + " 行"); }
    const normalized = row.description.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
    if (ids.has(row.sourceId) || reserved.has(row.sourceId) || descriptions.has(normalized)) {
      throw new Error("存在重复记录或与保留题目重合，第 " + (i + 1) + " 行");
    }
    ids.add(row.sourceId);
    descriptions.add(normalized);
    return row;
  });
}

export async function evaluateTriage(rows: z.infer<typeof label>[], service: ITriageService) {
  let correct = 0, expected = 0, found = 0, asked = 0, complete = 0, unnecessary = 0, failures = 0;
  const predictions = [];
  for (const [i, row] of rows.entries()) {
    const task = { id: String(i + 1), repo: row.repo, description: row.description };
    const auth = { teamId: "eval", userId: "eval", canWriteCode: false, canRunShell: false, allowedRepos: [row.repo] };
    // The analyzer receives neither the labels nor any project history or tools.
    const analysis = await analyzeTask(service, { task, auth, signal: AbortSignal.timeout(50_000) }).catch(() => undefined);
    const result = analysis?.state.result;
    if (!result) failures++;
    if (result?.taskType === row.taskType) correct++;
    const fields: TriageField[] = result?.missingInfo ?? [];
    expected += row.missingInfo.length;
    asked += fields.length;
    found += fields.filter((field) => row.missingInfo.includes(field)).length;
    if (row.taskType === "bug_fix" && !row.missingInfo.length) {
      complete++;
      if (fields.length) unnecessary++;
    }
    predictions.push({ index: i + 1, taskType: result?.taskType ?? null, missingInfo: result?.missingInfo ?? null });
    if (failures === 3) throw new Error("累计 3 次工单分析失败，已停止本次评测，不生成部分成绩");
  }
  const rate = (n: number, d: number) => d ? n / d : null;
  return { count: rows.length, failures, classificationAccuracy: rate(correct, rows.length),
    missingRecall: rate(found, expected), missingPrecision: rate(found, asked),
    unnecessaryQuestionRate: rate(unnecessary, complete), predictions };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dataset: { type: "string" }, live: { type: "boolean" } } });
  const metadata = checkCandidates(await readFile(join(root, "docs/m3-data/js-ts-eval.csv"), "utf8"));
  console.log("已校验 " + metadata.candidates + " 条候选索引，涉及 " + metadata.repositories + " 个仓库。本次没有执行修复。");
  if (values.live && !values.dataset) throw new Error("请显式提供 --dataset 和已复核的 JSONL 文件");
  if (values.dataset) {
    const content = await readFile(values.dataset, "utf8");
    const rows = parseLabels(content, metadata.ids);
    console.log("100 条工单格式及去重检查通过。请独立核对标注来源和近重复。");
    if (values.live) {
      const { FORGEPILOT_MODEL_ID: id, FORGEPILOT_MODEL_BASE_URL: baseURL, FORGEPILOT_MODEL_API_KEY: apiKey } = process.env;
      if (!id || !baseURL) throw new Error("请配置真实模型");
      const services = await startServices({ FORGEPILOT_TRIAGE_MODE: "pi" }, { id, baseURL, apiKey });
      try {
        const result = await evaluateTriage(rows, services.triage!);
        const folder = join(root, "eval/results/m3-triage-" + randomUUID());
        await mkdir(folder, { recursive: true });
        const report = { model: id, datasetHash: digest(content), endpointHash: digest(baseURL),
          createdAt: new Date().toISOString(), ...result };
        await writeFile(join(folder, "report.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
        console.log("分类与追问报告写入 " + folder);
      } finally { await services.stop(); }
    }
  }
}
