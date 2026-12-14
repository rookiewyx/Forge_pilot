import type { AuthContext, TaskResult, TaskSpec } from "./index.ts";

export interface IEmbeddingProvider {
  readonly id: string;
  readonly dimensions: number;
  embed(text: string, signal: AbortSignal): Promise<readonly number[]>;
}

export interface MemoryExample {
  taskId: string;
  description: string;
  files: string[];
}

export interface IMemoryService {
  remember(input: {
    task: TaskSpec;
    teamId: string;
    repos: readonly string[];
    result: TaskResult;
    signal: AbortSignal;
  }): Promise<"stored" | "skipped">;
  recall(input: {
    task: TaskSpec;
    auth: AuthContext;
    signal: AbortSignal;
  }): Promise<MemoryExample[]>;
}
