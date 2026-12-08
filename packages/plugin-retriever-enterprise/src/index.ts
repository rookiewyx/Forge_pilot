import { z } from "zod";
import type { Context } from "cordis";
import { requireRepo } from "@forgepilot/core-contracts";
import type { IRetrieverService } from "@forgepilot/core-contracts";

const hitsSchema = z.object({ hits: z.array(z.object({
  repo: z.string(),
  commit: z.string().regex(/^[a-f0-9]{40}([a-f0-9]{24})?$/i),
  filePath: z.string().min(1).max(400),
  line: z.number().int().positive(),
  snippet: z.string(),
})).max(100) });

export function enterpriseRetriever(ctx: Context, config: {
  repo: string; searchUrl: string; signal: AbortSignal; apiKey?: string;
}): void {
  const retriever: IRetrieverService = {
    async searchCode(repo, query, auth) {
      requireRepo(auth, config.repo, repo);
      if (!query.trim() || query.length > 160 || /[\r\n\u0000]/.test(query)) {
        throw new Error("搜索词应为 1 到 160 个字符的单行文本");
      }
      const repos = [...new Set(auth.allowedRepos)];
      const response = await fetch(config.searchUrl, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([config.signal, AbortSignal.timeout(8000)]),
        headers: {
          "Content-Type": "application/json",
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify({ query, repos, limit: 12 }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`企业索引返回 HTTP ${response.status}`);
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error("企业索引没有返回内容");
      const decoder = new TextDecoder();
      let bytes = 0;
      let text = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > 64_000) throw new Error("企业索引响应超过 64 KB");
          text += decoder.decode(value, { stream: true });
        }
      } finally {
        await reader.cancel();
      }
      const { hits } = hitsSchema.parse(JSON.parse(text + decoder.decode()));
      return hits.filter((hit) => repos.includes(hit.repo)).slice(0, 12)
        .map((hit) => ({ ...hit, snippet: hit.snippet.slice(0, 250) }));
    },
  };
  ctx.set("forgeRetriever", retriever);
}
