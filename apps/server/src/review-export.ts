import type { ReviewCard } from "@forgepilot/core-contracts";

const names = { build: "构建", test: "测试", lint: "静态检查" };

function markdown(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\\`*_[\]|]/g, "\\$&").replace(/\r?\n/g, " ");
}

export function renderPrDescription(repo: string, card: ReviewCard): string {
  const checks = [
    ["基线测试", card.baseline] as const,
    ...card.final.map((check) => ["最终" + names[check.kind], check] as const),
  ];
  return [
    "# ForgePilot 修复评审", "",
    "仓库 " + markdown(repo), "",
    "## 修复意图", "", markdown(card.intent), "",
    "## 变更文件", "",
    ...card.changes.flatMap((group) => group.files.map((file) => "- " + markdown(file))), "",
    "## 验证证据", "",
    "| 阶段 | 命令 | 退出码 | 耗时 |", "| --- | --- | ---: | ---: |",
    ...checks.map(([stage, check]) =>
      "| " + stage + " | " + markdown(check.command.join(" ")) + " | " + check.exitCode + " | " + check.durationMs + " ms |"),
    "",
    ...(card.impacts?.length || card.impactNotice ? [
      "## 跨仓影响面", "",
      ...(card.impactNotice ? [markdown(card.impactNotice), ""] : []),
      ...(card.impacts ?? []).flatMap((impact) => [
        "- " + markdown(impact.symbol),
        ...[...impact.definitions, ...impact.callers].map((hit) =>
          "  - " + (hit.kind === "definition" ? "定义" : hit.kind === "import" ? "导入" : "调用") +
          " · " + markdown(hit.repo + "@" + hit.commit.slice(0, 8) + " " + hit.filePath + ":" + hit.line)),
      ]), "",
    ] : []),
    ...(card.decision ? [
      "## 人工评审", "",
      (card.decision.status === "approved" ? "已采纳" : "已驳回") + " · " + markdown(card.decision.reviewer) +
        " · " + card.decision.decidedAt,
      ...(card.decision.note ? ["", markdown(card.decision.note)] : []), "",
    ] : []),
  ].join("\n");
}
