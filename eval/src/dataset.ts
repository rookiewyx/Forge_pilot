import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { benchmarkTaskSchema } from "./schema.ts";
import type { BenchmarkTask } from "./schema.ts";

const datasetFileSchema = z.array(benchmarkTaskSchema).min(1);

export async function loadBenchmarkTasks(
  datasetPath = resolve(import.meta.dirname, "../datasets/tasks.json"),
): Promise<BenchmarkTask[]> {
  const raw = JSON.parse(await readFile(datasetPath, "utf8"));
  const tasks = datasetFileSchema.parse(raw);
  const seen = new Set<string>();
  for (const task of tasks) {
    if (seen.has(task.id)) {
      throw new Error(`评测集存在重复题目 ID: ${task.id}`);
    }
    seen.add(task.id);
  }
  return tasks;
}
