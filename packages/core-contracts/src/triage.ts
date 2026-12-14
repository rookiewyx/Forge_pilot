import type { TaskSpec } from "./index.ts";

export const triageFields = ["triggerCondition", "actualResult", "expectedResult"] as const;
export type TriageField = typeof triageFields[number];
export type TriageAnswers = Partial<Record<TriageField, string>>;
export const clarificationLabels = {
  triggerCondition: "触发条件", actualResult: "实际结果", expectedResult: "预期结果",
} as const;
export const taskTypes = ["bug_fix", "code_qa", "refactor", "pr_review", "feature", "other"] as const;

export interface TriageResult extends Record<TriageField, string> {
  taskType: typeof taskTypes[number];
  phenomenon: string;
  missingInfo: TriageField[];
  candidateRepos: string[];
  confidence: number;
}

export interface Clarification {
  round: number;
  answers: TriageAnswers;
}

export interface PendingInput {
  round: number;
  questions: { field: TriageField; question: string }[];
  canAnswer: boolean;
}

export interface ITriageService {
  analyze(input: {
    task: TaskSpec;
    answers: TriageAnswers;
    allowedRepos: readonly string[];
    signal: AbortSignal;
  }): Promise<{ result: TriageResult; totalTokens?: number; outputTokens?: number }>;
}
