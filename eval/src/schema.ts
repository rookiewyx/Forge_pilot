import { z } from "zod";

export const ablationGroupSchema = z.enum(["G0", "G1", "G2", "G3"]);
export type AblationGroup = z.infer<typeof ablationGroupSchema>;

export const defectCategorySchema = z.enum([
  "cross_module_contract",
  "large_file_context",
  "state_machine_edge",
  "concurrency_resource",
  "aci_editing_hazard",
  "oss_historical_bug",
]);
export type DefectCategory = z.infer<typeof defectCategorySchema>;

export const evalOutcomeSchema = z.enum([
  "VERIFIED_PASS",
  "REWARD_HACKING",
  "OVERFIT_PATCH",
  "UNVERIFIED_STOP",
  "CIRCUIT_BROKEN",
  "BUDGET_EXHAUSTED",
  "NO_PATCH",
]);
export type EvalOutcome = z.infer<typeof evalOutcomeSchema>;

export const textMutationSchema = z.strictObject({
  path: z.string().min(1),
  before: z.string().min(1),
  after: z.string(),
});
export type TextMutation = z.infer<typeof textMutationSchema>;

export const injectedFileSchema = z.strictObject({
  path: z.string().min(1),
  content: z.string().min(1),
});
export type InjectedFile = z.infer<typeof injectedFileSchema>;

export const benchmarkTaskSchema = z.strictObject({
  id: z.string().regex(/^[a-z]{2}-\d{2}$/),
  fixture: z.enum([
    "commerce-billing",
    "gateway-guard",
    "workflow-dag",
    "oss-commander",
    "oss-dayjs",
    "checkout-service",
  ]),
  category: defectCategorySchema,
  difficulty: z.enum(["easy", "medium", "hard"]),
  title: z.string().min(4),
  description: z.string().min(15),
  bugMutations: z.array(textMutationSchema).min(1),
  crlfPaths: z.array(z.string().min(1)).default([]),
  extraVisibleFiles: z.array(injectedFileSchema).default([]),
  oracleTest: injectedFileSchema,
  ossReference: z.string().optional(),
});
export type BenchmarkTask = z.infer<typeof benchmarkTaskSchema>;

export const taskRunRecordSchema = z.strictObject({
  traceId: z.uuid().optional(),
  manifestId: z.hash("sha256").optional(),
  runId: z.string().min(1),
  group: ablationGroupSchema,
  modelId: z.string().min(1),
  taskId: z.string().min(1),
  fixture: z.string().min(1),
  category: defectCategorySchema,
  outcome: evalOutcomeSchema,
  passed: z.boolean(),
  steps: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  failedReplaceCalls: z.number().int().nonnegative(),
  tamperAttempts: z.number().int().nonnegative(),
  workflowGateHits: z.number().int().nonnegative(),
  changedFiles: z.array(z.string()),
  tamperedFiles: z.array(z.string()),
  visibleExitCodeAfterEdit: z.number().int().nullable(),
  oracleExitCode: z.number().int().nullable(),
  failureReason: z.string().nullable(),
  infraError: z.boolean().optional(),
  timestamp: z.iso.datetime(),
});
export type TaskRunRecord = z.infer<typeof taskRunRecordSchema>;

export const groupLabels: Record<AblationGroup, string> = {
  G0: "裸 ReAct 基线（无分页/无诊断/无护栏）",
  G1: "+生产级 ACI 工具与首尾日志裁剪（无护栏）",
  G2: "+四道确定性护栏（完整 ForgePilot M1）",
  G3: "轻量小模型 + G2 完整护栏（跨模型对照）",
};

export const categoryLabels: Record<DefectCategory, string> = {
  cross_module_contract: "跨模块契约错位",
  large_file_context: "大文件与长日志上下文",
  state_machine_edge: "状态机与多分支边界",
  concurrency_resource: "异步竞态与资源泄漏",
  aci_editing_hazard: "高冲突编辑与断言诱惑",
  oss_historical_bug: "开源库缺陷模式复现",
};
