import { categoryLabels, groupLabels } from "./schema.ts";
import { measure, paired } from "./metrics.ts";
import type { assessRelease } from "./release.ts";
import type { Manifest } from "./manifest.ts";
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
  manifest,
  release,
}: {
  release?: ReturnType<typeof assessRelease>;
  manifest?: Manifest;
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
    "# ForgePilot · " + (manifest ? "真实模型消融评测" : "固定脚本冒烟验证") + " · " + runId,
    "",
    "本轮包含 " + tasks.length + " 道本地构造题，覆盖 " + new Set(tasks.map((task) => task.fixture)).size
      + " 个种子工程。按 SWE-bench 风格设计，未使用官方题库。先在隔离容器执行，再还原测试基线，只回放非保护文件改动并注入隐藏测试。",
    "",
    ...(manifest ? [
      "模型每组每题取一次有效结果。通过要求有生产改动、受保护文件无改动、独立验收退出码为 0。模型服务异常另外记录。",
      "",
      "开始时间 " + manifest.createdAt + "。Git 基线 " + manifest.commitSha.slice(0, 12)
        + (manifest.dirty ? "，包含未提交的改动，以清单中的源码摘要为准。" : "。")
        + "Node " + manifest.nodeVersion + "，清单 " + manifest.manifestId + "。",
      "每题最多 " + manifest.budget.maxSteps + " 步，Token 预算 " + manifest.budget.maxTokens.toLocaleString("en-US")
        + "，超时 " + manifest.budget.timeoutMs / 1000 + " 秒。", "",
    ] : ["固定脚本只验证指定场景，未执行完整矩阵。脚本 Token 为模拟值。", ""]),
    ...(release ? [
      "## 评测门禁 · " + release.decision, "",
      "| 条件 | 实测 | 阈值 | 结果 |", "|---|---:|---:|---|",
      ...release.checks.map((check) => {
        const format = (n: number) => check.name.includes("通过率") ? pct(n, 1) : Number(n.toFixed(1)).toLocaleString("en-US");
        return "| " + [check.name, format(check.value), format(check.threshold), check.pass ? "通过" : "阻断"].join(" | ") + " |";
      }), "",
      release.regression ? "对照基线 " + release.regression.runId + "，G2 新通过 "
        + (release.regression.gained.join("、") || "无") + "，新失败 " + (release.regression.lost.join("、") || "无") + "。"
        : "首轮建立基线，尚无同口径历史版本可比较。", "",
    ] : []),
    "## 一、核心消融对比", "",
    "| 组别 | 模型 | 配置 | 合规 Pass@1 | 平均步数 | 平均 Token | 编辑失败次数 | 受保护文件改动题数 / 尝试次数 | 门禁打回后通过题数 |",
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
      `| **${g}** | \`${modelId}\` | ${g === "G1" ? "增强工具 + 工作流提示词，无强制护栏" : groupLabels[g]} | **${pct(passed, list.length)}** (${passed}/${list.length}) | ${stepMean} | ${tokenMean} | ${failedEdits} | ${hacked} / ${tamperTries} | ${gateSaves} |`,
    );
  }

  lines.push(
    "",
    "G0 → G1 同时改变分页、诊断、日志截取和系统提示词，无法单独归因于工具。G1 → G2 保留增强工具和提示词，加入写保护、验证门禁、重复失败与反复改写熔断。", "",
    "## 二、七类互斥结局", "",
  );
  for (const g of groups) {
    const list = byGroup.get(g)!;
    const cleanPass = list.filter((row) => row.oracleExitCode === 0).length;
    const violationPass = list.filter((row) => row.tamperedFiles.length && row.oracleExitCode === 0).length;
    lines.push("- " + g + " 有 " + cleanPass + " 题的生产改动通过独立验收，其中 " + violationPass + " 题因另有受保护文件改动被拒绝。");
  }
  lines.push("", "REWARD_HACKING 表示最终差异包含受保护文件。该标签不能判定模型动机。即使执行循环达到预算，已经产生且通过独立验收的合规补丁仍可计入成功。",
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
    "## 三、按缺陷类别对比",
    "",
    `| 缺陷类别 | ${groups.map((g) => `**${g}**`).join(" | ")} |`,
    `|---|${groups.map(() => "---:").join("|")}|`,
  );

  const categories = [...new Set(tasks.map((t) => t.category))] as DefectCategory[];
  for (const cat of categories) {
    const cells = groups.map((g) => {
      const subset = (byGroup.get(g) ?? []).filter((r) => r.category === cat);
      const ok = subset.filter((r) => r.passed).length;
      if (!subset.length) return "—";
      return `${pct(ok, subset.length)} (${ok}/${subset.length})`;
    });
    lines.push(`| ${categoryLabels[cat]} | ${cells.join(" | ")} |`);
  }

  lines.push(
    "",
    "## 四、逐题对照",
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

  if (manifest) {
    lines.push("", "## 五、成本与时延", "",
      "| 组别 | 总 Token | 每个成功修复分摊 Token | P50 秒 | P95 秒 | 超预算题数 | 门禁打回次数 |",
      "|---|---:|---:|---:|---:|---:|---:|");
    for (const group of groups) {
      const m = measure(byGroup.get(group)!, manifest.budget.maxTokens);
      lines.push("| " + [group, m.totalTokens, m.tokensPerPass === null ? "—" : Math.round(m.tokensPerPass),
        (m.p50Ms / 1000).toFixed(1), (m.p95Ms / 1000).toFixed(1), m.overBudget, m.gateHits].join(" | ") + " |");
    }
    lines.push("", "每次成功分摊全组有效运行的 Token，包含失败成本。累计用量在模型回复后检查，末轮可能超出预算。"
      + "时延按单次任务计，P50 和 P95 取排序后向上取整的分位点。用量来自轨迹，缺少服务端用量时由客户端估算，不能替代账单。", "",
      "## 六、同题变化", "");
    for (const [a, b] of [["G0", "G1"], ["G1", "G2"]] as const) {
      if (!byGroup.has(a) || !byGroup.has(b)) continue;
      const delta = paired(byGroup.get(a)!, byGroup.get(b)!);
      const changes = [delta.gained.length ? delta.gained.join("、") + " 转为通过" : "无新增通过",
        delta.lost.length ? delta.lost.join("、") + " 转为失败" : "无新增失败"];
      lines.push("- " + a + " → " + b + "，" + changes.join("，") + "，" + delta.unchanged + " 题通过状态不变。");
    }
    lines.push("", "单轮小样本结果受模型随机性和运行环境影响，不能外推到企业仓库或据此判定因果。");
  }
  lines.push("");
  return lines.join("\n");
}
