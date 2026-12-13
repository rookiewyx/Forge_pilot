import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Manifest } from "./manifest.ts";
import { taskRunRecordSchema } from "./schema.ts";
import type { TaskRunRecord } from "./schema.ts";

export function addRecord(records: Map<string, TaskRunRecord>, manifest: Manifest, value: unknown) {
  const row = taskRunRecordSchema.parse(value);
  const key = row.group + ":" + row.taskId;
  if (row.runId !== manifest.runId || row.manifestId !== manifest.manifestId ||
      !row.traceId || manifest.models[row.group] !== row.modelId || !manifest.taskIds.includes(row.taskId) ||
      row.infraError !== false || row.passed !== (row.outcome === "VERIFIED_PASS")) {
    throw new Error("记录与运行清单不一致或包含基础设施错误 " + key);
  }
  if (records.has(key) || [...records.values()].some((item) => item.traceId === row.traceId)) {
    throw new Error("重复的题目或轨迹 " + key);
  }
  records.set(key, row);
}

export function loadRecords(directory: string, manifest: Manifest) {
  const records = new Map<string, TaskRunRecord>();
  const path = join(directory, "summary.jsonl");
  if (!existsSync(path)) return records;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (line.trim()) addRecord(records, manifest, JSON.parse(line));
  }
  return records;
}

// Serial, atomic snapshots keep the previous complete checkpoint even on process interruption.
export function saveRecords(directory: string, records: Map<string, TaskRunRecord>) {
  const file = join(directory, "summary.jsonl");
  const tmp = file + "." + process.pid + ".tmp";
  writeFileSync(tmp, [...records.values()].map((row) => JSON.stringify(row) + "\n").join(""));
  renameSync(tmp, file);
}
