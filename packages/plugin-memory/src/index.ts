import { isIndexFilePath, requireAllowedRepo } from "@forgepilot/core-contracts";
import type { IEmbeddingProvider, IMemoryService, TaskResult, TaskSpec } from "@forgepilot/core-contracts";
import type { Context } from "cordis";
import { normalized } from "./embeddings.ts";
import type { MemoryStore } from "./store.ts";

export { localEmbedding, openAIEmbedding } from "./embeddings.ts";
export { openPostgres, openSQLite } from "./store.ts";
export type { MemoryStore } from "./store.ts";

declare module "cordis" {
  interface Context { forgeMemory: IMemoryService }
}

// Best-effort filtering of the ticket excerpt, not a substitute for reviewing sensitive inputs.
export function memoryText(raw: string) {
  return raw.replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)/g, " ")
    .replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+\.\w+|(?:sk-|gh[pousr]_|github_pat_)[\w-]+/gi, " ")
    .replace(/(?:bearer\s+|(?:token|authorization|password|api[_-]?key|密码|密钥)["']?\s*[:=：]\s*)[^\r\n]*/gi, " ")
    .replace(/\s+/g, " ").trim().slice(0, 360);
}

export function approvedExample(task: TaskSpec, result: TaskResult) {
  const card = result.reviewCard;
  if (card?.decision?.status !== "approved" || !card.final.some((item) => item.kind === "test") ||
    !card.final.every((item) => item.exitCode === 0) || !result.diff.trim()) return;
  const description = memoryText(task.description);
  const files = card.changes.filter((group) => group.kind === "source")
    .flatMap((group) => group.files).filter(isIndexFilePath).slice(0, 4);
  if (description && files.length) return { taskId: task.id, description, files };
}

export function createMemory(store: MemoryStore, embedding: IEmbeddingProvider): IMemoryService {
  const provider = embedding.id + ":" + embedding.dimensions;
  return {
    async remember({ task, teamId, repos, result, signal }) {
      const example = approvedExample(task, result);
      if (!example || !repos.includes(task.repo)) return "skipped";
      const vector = await normalized(embedding, example.description, signal);
      await store.put({ ...example, teamId, repo: task.repo, repos, provider, vector });
      return "stored";
    },
    async recall({ task, auth, signal }) {
      requireAllowedRepo(auth, task.repo);
      const description = memoryText(task.description);
      if (!description) return [];
      const vector = await normalized(embedding, description, signal);
      return store.nearest({ teamId: auth.teamId, repo: task.repo, repos: auth.allowedRepos, taskId: task.id, provider, vector });
    },
  };
}

export function memoryPlugin(ctx: Context, config: { store: MemoryStore; embedding: IEmbeddingProvider }) {
  ctx.set("forgeMemory", createMemory(config.store, config.embedding));
  ctx.on("dispose", () => config.store.close());
}
