import { requireRepo } from "@forgepilot/core-contracts";
import type { CodeHit, IRetrieverService } from "@forgepilot/core-contracts";
import type { Context } from "cordis";

export function localRetriever(ctx: Context, workspace: {
  repo: string;
  search(query: string): Promise<CodeHit[]>;
}): void {
  const retriever: IRetrieverService = {
    async searchCode(repo, query, auth) {
      requireRepo(auth, workspace.repo, repo);
      if (!query.trim() || query.length > 160 || /[\r\n\u0000]/.test(query)) {
        throw new Error("搜索词应为 1 到 160 个字符的单行文本");
      }
      return (await workspace.search(query)).map((hit) => ({ ...hit, repo }));
    },
  };
  ctx.set("forgeRetriever", retriever);
}
