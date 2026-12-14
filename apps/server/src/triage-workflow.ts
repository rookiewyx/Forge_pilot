import { z } from "zod";
import { clarificationLabels, triageFields } from "@forgepilot/core-contracts";
import type { AuthContext, Clarification, ITriageService, TaskSpec, TraceEntry, TraceEvent,
  TriageAnswers, TriageField, TriageResult } from "@forgepilot/core-contracts";
import { triageSchema } from "@forgepilot/plugin-triage";
import { withDeadline } from "./deadline.ts";

const questionText = {
  triggerCondition: "做了什么操作、输入了什么数据后能复现问题？",
  actualResult: "实际出现了什么结果或错误提示？",
  expectedResult: "同样的操作下，正确结果应该是什么？",
};
const maxRounds = 2;
const unknownValue = /^(?:无|不清楚|未知|不详|未提供|暂无|未知信息|unknown|n\/a|null|undefined|[\s?？.。-]*)$/i;
export const clarificationInput = z.strictObject({
  round: z.number().int().min(1).max(maxRounds),
  answers: z.partialRecord(z.enum(triageFields), z.string().trim().min(1).max(1000).refine((value) => !unknownValue.test(value))),
});

export interface TriageState {
  round: number;
  answers: TriageAnswers;
  result: TriageResult;
}

export function questionsFor(result: TriageResult) {
  return result.missingInfo.map((field) => ({ field, question: questionText[field] }));
}

export function matchesQuestions(state: TriageState, { answers }: Clarification) {
  const fields = state.result.missingInfo;
  return fields.length > 0 && Object.keys(answers).length === fields.length && fields.every((field) => !!answers[field]);
}

export function restoreTriage(events: TraceEvent[]): TriageState | undefined {
  let state: TriageState | undefined;
  const answers: TriageAnswers = {};
  let round = 1;
  for (const event of events) {
    if (event.eventType === "triage_result") {
      const parsed = z.object({ round: z.literal(round), result: triageSchema }).safeParse(event.input);
      if (!parsed.success || state || round > maxRounds + 1 ||
        (event.status === "waiting_input" && round > maxRounds)) return;
      state = { round, result: parsed.data.result, answers: { ...answers } };
    }
    if (event.eventType === "clarification") {
      const clarification = clarificationInput.safeParse(event.input);
      if (!state || !clarification.success || clarification.data.round !== round ||
          !matchesQuestions(state, clarification.data)) return;
      Object.assign(answers, clarification.data.answers);
      state = undefined;
      round++;
    }
  }
  return state;
}

export function describeTask(task: TaskSpec, answers: TriageAnswers): TaskSpec {
  const lines = triageFields.filter((field) => answers[field]).map((field) => clarificationLabels[field] + "：" + answers[field]);
  const description = lines.length ? [task.description, "提交人补充", ...lines].join("\n") : task.description;
  return Object.freeze({ id: task.id, repo: task.repo, description });
}

export async function analyzeTask(service: ITriageService, input: {
  task: TaskSpec; auth: AuthContext; previous?: TriageState; signal: AbortSignal;
}): Promise<{ state: TriageState; entry: TraceEntry; error?: string }> {
  const { task, auth, previous, signal } = input;
  const start = Date.now();
  const round = (previous?.round ?? 0) + 1;
  const answers = { ...previous?.answers };
  const response = await withDeadline(signal, 45_000, (signal) => service.analyze({
    task, answers: { ...answers }, allowedRepos: auth.allowedRepos, signal,
  })).catch(() => { throw new Error("工单分析失败或超时，请检查模型配置及输出格式后重试"); });
  signal.throwIfAborted();
  const result = triageSchema.safeParse(response.result).data;
  if (!result) throw new Error("工单分析格式无效，已停止修复");
  const proposed = new Set(result.candidateRepos);
  result.candidateRepos = [...proposed].filter((repo) => auth.allowedRepos.includes(repo));
  const droppedRepos = proposed.size - result.candidateRepos.length;
  const missing = new Set<TriageField>(result.missingInfo);
  for (const field of triageFields) {
    if (answers[field]) {
      result[field] = answers[field];
      missing.delete(field);
    } else if (unknownValue.test(result[field])) missing.add(field);
  }
  result.missingInfo = result.taskType === "bug_fix" ? triageFields.filter((key) => missing.has(key)) : [];
  const waiting = result.missingInfo.length > 0 && round <= maxRounds;
  const detail = [result.phenomenon, ...triageFields.map((key) =>
    clarificationLabels[key] + "：" + (result.missingInfo.includes(key) ? "待补充" : result[key] || "未提供")),
    ...(droppedRepos ? ["已过滤 " + droppedRepos + " 个未授权仓库建议"] : [])].filter(Boolean).join("\n");
  const entry: TraceEntry = { eventType: "triage_result", title: waiting ? "等待提交人补充信息" : "工单分析完成 · " + result.taskType,
    status: waiting ? "waiting_input" : undefined, input: { round, result, droppedRepos }, detail,
    totalTokens: response.totalTokens, outputTokens: response.outputTokens, durationMs: Date.now() - start };
  const error = result.taskType !== "bug_fix" ? "当前工作台只执行缺陷修复，请核对工单类型。未启动容器。"
    : result.missingInfo.length && !waiting ? "已达到两轮追问上限，请补全缺陷描述后重新提交" : undefined;
  return { state: { round, result, answers }, entry, error };
}
