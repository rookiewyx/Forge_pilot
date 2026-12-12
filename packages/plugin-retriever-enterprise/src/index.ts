import { z } from "zod";
import type { Context } from "cordis";
import {
  indexedCommitPattern, isIndexFilePath, maxIndexResponseBytes, requireAllowedRepo, requireRepo, validIndexQuery,
} from "@forgepilot/core-contracts";
import type { AuthContext, IndexedCodeHit, IRetrieverService, SymbolImpact } from "@forgepilot/core-contracts";

const commitSchema = z.string().regex(indexedCommitPattern).transform((value) => value.toLowerCase());
const pathSchema = z.string().refine(isIndexFilePath);
const hitSchema = z.object({
  repo: z.string().min(1).max(400),
  commit: commitSchema,
  filePath: pathSchema,
  line: z.number().int().positive(),
  snippet: z.string(),
  kind: z.enum(["definition", "import", "call"]).optional(),
});
const hitsSchema = z.array(hitSchema).max(100);
const impactSchema = z.object({ symbol: z.string().min(1).max(120), definitions: hitsSchema, callers: hitsSchema });
const referenceSchema = z.object({
  repo: z.string(), commit: commitSchema, filePath: pathSchema, text: z.string().max(24_000),
});

interface EnterpriseConfig {
  repo: string;
  searchUrl: string;
  signal: AbortSignal;
  apiKey?: string;
  crossRepo?: boolean;
}

async function postBoundedJson(url: string, payload: object, config: EnterpriseConfig): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST", redirect: "error",
    signal: AbortSignal.any([config.signal, AbortSignal.timeout(8_000)]),
    headers: {
      "Content-Type": "application/json",
      ...(config.apiKey ? { Authorization: "Bearer " + config.apiKey } : {}),
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error("企业索引返回 HTTP " + response.status);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("企业索引没有返回内容");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(body + decoder.decode());
      bytes += value.length;
      if (bytes > maxIndexResponseBytes) throw new Error("企业索引响应超过 64 KB");
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const reposFor = (auth: AuthContext) => [...new Set(auth.allowedRepos)];

function allowedHits(hits: IndexedCodeHit[], repos: string[]): IndexedCodeHit[] {
  return hits.filter((hit) => repos.includes(hit.repo)).slice(0, 12)
    .map((hit) => ({ ...hit, snippet: hit.snippet.slice(0, 250) }));
}

function filterImpact(impact: SymbolImpact, repos: string[], repo?: string, commit?: string): SymbolImpact {
  const definitions = allowedHits(impact.definitions, repos)
    .filter((hit) => (!repo || hit.repo === repo) && (!commit || hit.commit === commit));
  return { symbol: impact.symbol, definitions, callers: definitions.length ? allowedHits(impact.callers, repos) : [] };
}

export function enterpriseRetriever(ctx: Context, config: EnterpriseConfig): void {
  function endpoint(name: string): string {
    const url = new URL(config.searchUrl);
    const pathname = url.pathname.replace(/\/+$/, "");
    url.pathname = pathname.slice(0, pathname.lastIndexOf("/") + 1) + name;
    return url.href;
  }
  const retriever: IRetrieverService = {
    async searchCode(repo, query, auth) {
      requireRepo(auth, config.repo, repo);
      if (query.length > 160 || !validIndexQuery(query)) {
        throw new Error("搜索词应为 1 到 160 个字符的单行文本");
      }
      const repos = reposFor(auth);
      const data = await postBoundedJson(config.searchUrl, { query, repos, limit: 12 }, config);
      return allowedHits(z.object({ hits: hitsSchema }).parse(data).hits, repos);
    },
  };
  if (config.crossRepo !== false) {
    retriever.traceImpact = async (symbol, auth, definingRepo) => {
      if (definingRepo) requireAllowedRepo(auth, definingRepo);
      if (symbol.length > 120 || !validIndexQuery(symbol)) throw new Error("符号应为 1 到 120 个字符的单行文本");
      const repos = reposFor(auth);
      const data = await postBoundedJson(endpoint("impact"), { symbol, repos, definingRepo }, config);
      const impact = impactSchema.parse(data);
      if (impact.symbol !== symbol) throw new Error("索引返回了不同的符号");
      return filterImpact(impact, repos, definingRepo);
    };
    retriever.readReferenceFile = async (repo, filePath, auth, range = {}, commit) => {
      requireAllowedRepo(auth, repo);
      const normalizedCommit = commit === undefined ? undefined : commitSchema.parse(commit);
      if (!isIndexFilePath(filePath)) throw new Error("索引文件路径无效");
      const { startLine, endLine } = range;
      const data = await postBoundedJson(endpoint("file"), {
        repo, filePath, repos: reposFor(auth), startLine, endLine, commit: normalizedCommit,
      }, config);
      const file = referenceSchema.parse(data);
      if (file.repo !== repo || file.filePath !== filePath || (normalizedCommit && file.commit !== normalizedCommit)) {
        throw new Error("索引文件响应和请求的仓库、路径或提交不一致");
      }
      return file.text;
    };
    retriever.traceChangedImpact = async (repo, commit, changes, auth) => {
      requireRepo(auth, config.repo, repo);
      const repos = reposFor(auth);
      const base = commitSchema.parse(commit);
      const data = await postBoundedJson(endpoint("impact"), { repo, commit: base, changes, repos }, config);
      return z.object({ impacts: z.array(impactSchema).max(5) }).parse(data).impacts
        .map((impact) => filterImpact(impact, repos, repo, base))
        .filter((impact) => impact.definitions.length > 0);
    };
  }
  ctx.set("forgeRetriever", retriever);
}
