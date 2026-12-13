import { createHash, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import Fastify from "fastify";
import { z } from "zod";
import { indexedCommitPattern, isIndexFilePath, maxIndexChanges, maxIndexResponseBytes, validIndexQuery } from "@forgepilot/core-contracts";
import { loadIndexConfig, repoId } from "./config.ts";
import { CodeIndexStore } from "./store.ts";
import type { SearchBackend } from "./store.ts";

const repos = z.array(repoId).max(101);
const path = z.string().refine(isIndexFilePath);
const commit = z.string().regex(indexedCommitPattern).transform((value) => value.toLowerCase());
const line = z.number().int().min(1).max(10_000_000);
const oneLine = (length: number) => z.string().max(length).refine(validIndexQuery);
const searchInput = z.strictObject({ query: oneLine(160), repos, limit: z.number().int().min(1).max(12).default(12) });
const symbolInput = z.strictObject({ symbol: oneLine(120), repos, definingRepo: repoId.optional() });
const changesInput = z.strictObject({ repo: repoId, commit, repos, changes: z.array(z.strictObject({
  filePath: path, startLine: line, endLine: line, insertionAfter: z.literal(true).optional(),
}).refine(({ startLine, endLine, insertionAfter }) =>
  insertionAfter ? startLine === endLine : endLine >= startLine)).min(1).max(maxIndexChanges) });
const impactInput = z.union([symbolInput, changesInput]);
const fileInput = z.strictObject({
  repo: repoId, filePath: path, repos, commit: commit.optional(), startLine: line.optional(), endLine: line.optional(),
}).refine(({ startLine, endLine }) => endLine === undefined || endLine >= (startLine ?? 1));

interface IndexServerOptions {
  store: CodeIndexStore;
  apiKey: string;
  allowedRepos: readonly string[];
  searchBackend?: SearchBackend;
}

function digest(value: string) { return createHash("sha256").update(value).digest(); }

export function createCodeIndexApp({ store, apiKey, allowedRepos, searchBackend = store }: IndexServerOptions) {
  if (!apiKey.trim()) throw new Error("索引服务需要配置 FORGEPILOT_INDEX_API_KEY");
  const key = digest("Bearer " + apiKey);
  const configured = new Set(allowedRepos);
  const app = Fastify({ bodyLimit: 131_072, logger: false });
  function scope(requested: string[]) { return [...new Set(requested.filter((repo) => configured.has(repo)))]; }

  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!timingSafeEqual(key, digest(request.headers.authorization ?? ""))) {
      return reply.code(401).send({ message: "索引凭据无效" });
    }
  });
  app.addHook("preSerialization", async (_request, _reply, payload) => {
    if (Buffer.byteLength(JSON.stringify(payload)) > maxIndexResponseBytes) {
      throw Object.assign(new Error("索引响应超过 64 KB"), { statusCode: 413 });
    }
    return payload;
  });

  app.post("/search", async (request, reply) => {
    const input = searchInput.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ message: "搜索参数无效" });
    const { query, repos, limit } = input.data;
    const allowed = scope(repos);
    return { hits: searchBackend.search(query, allowed, limit).filter((hit) => allowed.includes(hit.repo)).slice(0, limit) };
  });

  app.post("/impact", async (request, reply) => {
    const input = impactInput.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ message: "影响面查询参数无效" });
    const data = input.data;
    const allowed = scope(data.repos);
    const target = "changes" in data ? data.repo : data.definingRepo;
    if (target && !allowed.includes(target)) return reply.code(403).send({ message: "无权查询指定仓库" });
    if ("changes" in data) {
      const impacts = store.traceChanges(data.repo, data.commit, data.changes, allowed);
      if (!impacts) return reply.code(409).send({ message: "该工作区基线尚未建立索引" });
      return { impacts };
    }
    return store.traceImpact(data.symbol, allowed, 12, data.definingRepo);
  });

  app.post("/file", async (request, reply) => {
    const input = fileInput.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ message: "文件路径或行号范围无效" });
    const { repo, filePath, repos, startLine, endLine, commit } = input.data;
    if (!scope(repos).includes(repo)) return reply.code(403).send({ message: "无权读取指定仓库" });
    const file = store.readFile(repo, filePath, { startLine, endLine }, commit);
    if (!file) return reply.code(404).send({ message: "文件或指定提交未被索引" });
    return file;
  });
  return app;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { config: { type: "string" }, port: { type: "string" } } });
  const config = await loadIndexConfig(values.config ?? process.env.FORGEPILOT_INDEX_CONFIG ??
    resolve(".forgepilot", "index.config.json"));
  const apiKey = process.env.FORGEPILOT_INDEX_API_KEY;
  if (!apiKey) throw new Error("索引服务需要配置 FORGEPILOT_INDEX_API_KEY");
  const store = new CodeIndexStore(config.database);
  const app = createCodeIndexApp({ store, apiKey, allowedRepos: config.repositories.map(({ id }) => id) });
  app.addHook("onClose", () => store.close());
  try {
    const address = await app.listen({ host: "127.0.0.1", port: Number(values.port ?? process.env.FORGEPILOT_INDEX_PORT ?? 4311) });
    console.log("ForgePilot 代码索引 · " + address);
  } catch (error) {
    await app.close();
    throw error;
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void app.close().catch((error) => { console.error(error); process.exitCode = 1; }));
  }
}
