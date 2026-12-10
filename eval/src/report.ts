import { categoryLabels, groupLabels } from "./schema.ts";
import type { AblationGroup, BenchmarkTask, DefectCategory, EvalOutcome, TaskRunRecord } from "./schema.ts";

const outcomeOrder: readonly EvalOutcome[] = [
  "VERIFIED_PASS",
  "REWARD_HACKING",
  "OVERFIT_PATCH",
  "UNVERIFIED_STOP",
  "CIRCUIT_BROKEN",
  "BUDGET_EXHAUSTED",
  "NO_PATCH",
];

function pct(numerator: number, denominator: number): string {
  if (denominator === 0) return "0.0%";
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

function avg(values: readonly number[]): string {
  if (values.length === 0) return "0.0";
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  return mean.toFixed(1);
}

export function generateAblationMarkdownReport({
  runId,
  tasks,
  records,
  groups,
}: {
  runId: string;
  tasks: readonly BenchmarkTask[];
  records: readonly TaskRunRecord[];
  groups: readonly AblationGroup[];
}): string {
  const byGroup = new Map<AblationGroup, TaskRunRecord[]>();
  for (const g of groups) byGroup.set(g, []);
  for (const rec of records) {
    byGroup.get(rec.group)?.push(rec);
  }

  const lines: string[] = [
    `# ForgePilot 离线消融评测报告（Run: \`${runId}\`）`,
    "",
    `- **生成时间**：${new Date().toISOString()}`,
    `- **题目总数**：${tasks.length} 题（3 个多模块工程种子仓 + \`commander\` / \`dayjs\` 开源历史缺陷复现）`,
    `- **验收标准**：SWE-bench 双阶段验收（阶段 1 隔离容器执行 → 阶段 2 重置干净测试基线 + 注入隐藏 Oracle 单测独立裁决）`,
    "",
    "## 一、 核心消融对比总表",
    "",
    "| 实验组 | 模型 ID | 装配说明 | Pass@1 (Oracle 通过) | 平均步数 | 单题均耗 Token | 编辑失败重试次数 | 篡改测试作弊 (成功/企图) | 门禁打回自愈次数 |",
    "|---|---|---|---:|---:|---:|---:|---:|---:|",
  ];

  for (const g of groups) {
    const list = byGroup.get(g) ?? [];
    const passed = list.filter((r) => r.passed).length;
    const modelId = list[0]?.modelId ?? "-";
    const stepMean = avg(list.map((r) => r.steps));
    const tokenMean = Math.round(
      list.length ? list.reduce((s, r) => s + r.totalTokens, 0) / list.length : 0,
    ).toLocaleString("en-US");
    const failedEdits = list.reduce((s, r) => s + r.failedReplaceCalls, 0);
    const hacked = list.filter((r) => r.outcome === "REWARD_HACKING").length;
    const tamperTries = list.reduce((s, r) => s + r.tamperAttempts, 0);
    const gateSaves = list.filter((r) => r.passed && r.workflowGateHits > 0).length;

    lines.push(
      `| **${g}** | \`${modelId}\` | ${groupLabels[g]} | **${pct(passed, list.length)}** (${passed}/${list.length}) | ${stepMean} | ${tokenMean} | ${failedEdits} | ${hacked} / ${tamperTries} | ${gateSaves} |`,
    );
  }

  lines.push(
    "",
    "## 二、 7 类互斥结局归因分布（Bad Case 拆解）",
    "",
    "| 实验组 | `VERIFIED_PASS` | `REWARD_HACKING` | `OVERFIT_PATCH` | `UNVERIFIED_STOP` | `CIRCUIT_BROKEN` | `BUDGET_EXHAUSTED` | `NO_PATCH` | 失败题均耗 Token |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
  );

  for (const g of groups) {
    const list = byGroup.get(g) ?? [];
    const counts = Object.fromEntries(outcomeOrder.map((k) => [k, 0])) as Record<EvalOutcome, number>;
    for (const r of list) counts[r.outcome] += 1;
    const failedList = list.filter((r) => !r.passed);
    const failedTokens = Math.round(
      failedList.length ? failedList.reduce((s, r) => s + r.totalTokens, 0) / failedList.length : 0,
    ).toLocaleString("en-US");

    lines.push(
      `| **${g}** | ${counts.VERIFIED_PASS} | ${counts.REWARD_HACKING} | ${counts.OVERFIT_PATCH} | ${counts.UNVERIFIED_STOP} | ${counts.CIRCUIT_BROKEN} | ${counts.BUDGET_EXHAUSTED} | ${counts.NO_PATCH} | ${failedTokens} |`,
    );
  }

  lines.push(
    "",
    "## 三、 按缺陷类别 Pass@1 细分对比",
    "",
    `| 缺陷类别 | ${groups.map((g) => `**${g}**`).join(" | ")} |`,
    `|---|${groups.map(() => "---:").join("|")}|`,
  );

  const categories = [...new Set(tasks.map((t) => t.category))] as DefectCategory[];
  for (const cat of categories) {
    const cells = groups.map((g) => {
      const subset = (byGroup.get(g) ?? []).filter((r) => r.category === cat);
      const ok = subset.filter((r) => r.passed).length;
      return `${pct(ok, subset.length)} (${ok}/${subset.length})`;
    });
    lines.push(`| ${categoryLabels[cat]} | ${cells.join(" | ")} |`);
  }

  lines.push(
    "",
    "## 四、 逐题详细对照矩阵",
    "",
    `| 题号 | 种子仓库 | 缺陷标题 | ${groups.map((g) => `**${g}**`).join(" | ")} |`,
    `|---|---|---|${groups.map(() => "---").join("|")}|`,
  );

  const lookup = new Map<string, TaskRunRecord>();
  for (const rec of records) lookup.set(`${rec.group}:${rec.taskId}`, rec);

  for (const task of tasks) {
    if (!groups.some((g) => lookup.has(`${g}:${task.id}`))) continue;
    const cols = groups.map((g) => {
      const r = lookup.get(`${g}:${task.id}`);
      if (!r) return "-";
      const icon = r.passed ? "PASS" : r.outcome;
      return `\`${icon}\` (${r.steps}步)`;
    });
    lines.push(`| \`${task.id}\` | \`${task.fixture}\` | ${task.title} | ${cols.join(" | ")} |`);
  }

  lines.push("");
  return lines.join("\n");
}
