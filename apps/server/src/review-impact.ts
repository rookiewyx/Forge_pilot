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
        const startLine = Number(match[1]);
        const count = Number(match[2] ?? 1);
        // An insertion before the first line cannot lie inside a baseline export.
        if (startLine === 0) continue;
        changes.push(count === 0
          ? { filePath, startLine, endLine: startLine, insertionAfter: true }
          : { filePath, startLine, endLine: startLine + count - 1 });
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
        ? "按基线改动位置列出部分静态引用。包内同名导出和复杂重导出需人工复核。"
        : "已索引的基线中未找到与改动行重叠的导出符号。",
    };
  } catch {
    signal.throwIfAborted();
    return { impactNotice: "此次未能查询基线索引，请在评审时复核跨仓影响。" };
  }
}
