import { isIndexFilePath, maxIndexChanges } from "@forgepilot/core-contracts";
import type { AuthContext, IndexedChange, IRetrieverService, ReviewCard } from "@forgepilot/core-contracts";
import type { DockerWorkspace } from "@forgepilot/plugin-tools-sandbox";

export async function collectReviewImpact(
  retriever: IRetrieverService, workspace: DockerWorkspace, commit: string, paths: string[],
  auth: AuthContext, signal: AbortSignal,
): Promise<Pick<ReviewCard, "impacts" | "impactNotice">> {
  if (!retriever.traceChangedImpact) return {};
  try {
    const changes: IndexedChange[] = [];
    for (const filePath of paths.filter((path) => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path) && isIndexFilePath(path))) {
      const diff = await workspace.diff(filePath);
      for (const match of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
        const startLine = Math.max(1, Number(match[1]));
        const count = Number(match[2] ?? 1);
        changes.push({ filePath, startLine, endLine: startLine + Math.max(0, count - 1) });
        if (changes.length > maxIndexChanges) {
          return { impactNotice: "改动范围超过自动影响分析上限，请人工检查跨仓调用。" };
        }
      }
    }
    if (!changes.length) return {};
    const impacts = await retriever.traceChangedImpact(workspace.repo, commit, changes, auth);
    return {
      impacts,
      impactNotice: impacts.length
        ? "影响面来自基线提交中已索引的导出和引用。"
        : "已索引的基线中未找到与改动行重叠的导出符号。",
    };
  } catch {
    signal.throwIfAborted();
    return { impactNotice: "此次未能查询基线索引，请在评审时复核跨仓影响。" };
  }
}
