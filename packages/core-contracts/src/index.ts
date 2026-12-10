export interface AuthContext {
  readonly userId: string;
  readonly teamId: string;
  readonly allowedRepos: readonly string[];
  readonly canWriteCode: boolean;
  readonly canRunShell: boolean;
}

export interface TaskSpec {
  readonly id: string;
  readonly repo: string;
  readonly description: string;
}

export interface ExecutionBudget {
  readonly maxSteps: number;
  readonly maxTokens: number;
  readonly repeatedFailureLimit: number;
  readonly signal: AbortSignal;
}

export interface CodeHit {
  repo?: string;
  commit?: string;
  filePath: string;
  line: number;
  snippet: string;
}

export interface VerificationResult {
  exitCode: number;
  summary: string;
  durationMs: number;
}

export type VerificationKind = "build" | "test" | "lint";
export type VerificationCommand = readonly [string, ...string[]];
export type VerificationCommands = Readonly<Partial<Record<VerificationKind, VerificationCommand>>>
  & { readonly test: VerificationCommand };

export interface ReadFileRange {
  readonly startLine?: number;
  readonly endLine?: number;
}

export interface IRetrieverService {
  searchCode(repo: string, query: string, auth: AuthContext): Promise<CodeHit[]>;
}

export interface IToolExecutorService {
  readonly verificationKinds?: readonly VerificationKind[];
  listFiles?(repo: string, auth: AuthContext, directory?: string): Promise<string[]>;
  readFile(repo: string, path: string, auth: AuthContext, range?: ReadFileRange): Promise<string>;
  applyPatch(repo: string, path: string, before: string, after: string, auth: AuthContext): Promise<void>;
  runVerification(repo: string, auth: AuthContext, kind?: VerificationKind): Promise<VerificationResult>;
}

export interface IModelAdapter<TModel, TStream> {
  readonly model: TModel;
  readonly stream: TStream;
}

export interface IAgentLoopService {
  run(input: {
    task: TaskSpec;
    auth: AuthContext;
    budget: ExecutionBudget;
    onEvent: (event: TraceEntry) => void;
  }): Promise<string>;
}

export type TaskStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
export const isTaskTerminal = (status: TaskStatus) => status !== "queued" && status !== "running";

export interface VerificationEvidence extends VerificationResult {
  kind: VerificationKind;
  command: VerificationCommand;
}

export interface ReviewCard {
  intent: string;
  changes: { kind: "source" | "configuration" | "documentation" | "tests"; files: string[] }[];
  baseline: VerificationEvidence;
  final: VerificationEvidence[];
}

export interface TaskResult {
  summary: string;
  diff: string;
  reviewCard?: ReviewCard;
}

export type TraceEventType = "status" | "model_request" | "model_response" | "tool_call" | "tool_result" | "verification" | "guardrail";

export interface TraceEntry {
  eventType: TraceEventType;
  title: string;
  detail?: string;
  status?: TaskStatus;
  step?: number | null;
  toolName?: string | null;
  input?: unknown;
  outputTokens?: number | null;
  totalTokens?: number | null;
  exitCode?: number | null;
  durationMs?: number | null;
  result?: TaskResult;
}

export interface TraceEvent extends TraceEntry {
  schemaVersion: 1;
  id: number;
  taskId: string;
  timestamp: string;
  step: number | null;
  toolName: string | null;
  input: unknown;
  outputTokens: number | null;
  totalTokens: number | null;
  exitCode: number | null;
  durationMs: number | null;
}

export interface TaskSummary extends TaskSpec {
  status: TaskStatus;
  createdAt: string;
}

export const demoDescription = "满 100 元应免运费，但订单金额刚好为 100 元时仍被收取 12 元。请恢复免运费规则并运行回归测试。";

export function requireAllowedRepo(auth: AuthContext, repo: string): void {
  if (!auth.allowedRepos.includes(repo)) {
    throw new Error("当前任务没有目标仓库的访问权限");
  }
}

export function requireRepo(auth: AuthContext, workspaceRepo: string, repo: string): void {
  requireAllowedRepo(auth, repo);
  if (repo !== workspaceRepo) {
    throw new Error("当前任务没有目标仓库的访问权限");
  }
}
