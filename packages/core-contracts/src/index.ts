export * from "./triage.ts";
export * from "./memory.ts";

export interface AuthContext {
  readonly userId: string;
  readonly teamId: string;
  readonly allowedRepos: readonly string[];
  readonly canWriteCode: boolean;
  readonly canRunShell: boolean;
  readonly canReview?: boolean;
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

export interface IndexedCodeHit extends CodeHit {
  repo: string;
  commit: string;
  kind?: "definition" | "import" | "call";
}

export interface SymbolImpact {
  symbol: string;
  definitions: IndexedCodeHit[];
  callers: IndexedCodeHit[];
}

export interface IndexedChange {
  filePath: string;
  startLine: number;
  endLine: number;
  /** A zero-length Git hunk inserts between this baseline line and the next. */
  insertionAfter?: true;
}

export const maxIndexResponseBytes = 64_000;
export const maxIndexChanges = 60;
export const indexedCommitPattern = /^[a-f0-9]{40}([a-f0-9]{24})?$/i;
export const validIndexQuery = (value: string) => !!value.trim() && !/[\r\n\u0000]/.test(value);
export const isIndexFilePath = (value: string) => value.length <= 400 && !/[\\:\u0000-\u001f\u007f]/.test(value)
  && value.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");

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
  traceImpact?(symbol: string, auth: AuthContext, definingRepo?: string): Promise<SymbolImpact>;
  readReferenceFile?(targetRepo: string, path: string, auth: AuthContext, range?: ReadFileRange, commit?: string): Promise<string>;
  traceChangedImpact?(repo: string, commit: string, changes: readonly IndexedChange[], auth: AuthContext): Promise<SymbolImpact[]>;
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

export const taskStatuses = ["queued", "triaging", "waiting_input", "running", "succeeded", "failed", "cancelled", "interrupted"] as const;
export type TaskStatus = typeof taskStatuses[number];
export const isTaskTerminal = (status: TaskStatus) =>
  status === "succeeded" || status === "failed" || status === "cancelled" || status === "interrupted";

export interface VerificationEvidence extends VerificationResult {
  kind: VerificationKind;
  command: VerificationCommand;
}

export interface ReviewCard {
  intent: string;
  changes: { kind: "source" | "configuration" | "documentation" | "tests"; files: string[] }[];
  baseline: VerificationEvidence;
  final: VerificationEvidence[];
  impacts?: SymbolImpact[];
  impactNotice?: string;
  decision?: ReviewDecision;
}

export interface ReviewDecision {
  readonly status: "approved" | "rejected";
  readonly reviewer: string;
  readonly note?: string;
  readonly decidedAt: string;
}

export interface TaskResult {
  summary: string;
  diff: string;
  reviewCard?: ReviewCard;
}

export const traceEventTypes = ["status", "model_request", "model_response", "tool_call", "tool_result", "verification",
  "guardrail", "review_decision", "triage_result", "clarification", "memory_recall", "memory_write"] as const;
export type TraceEventType = typeof traceEventTypes[number];
export const guardrailKinds = ["verification_required", "file_thrash", "repeated_failure", "steps", "tokens", "timeout"] as const;

export interface TraceEntry {
  eventType: TraceEventType;
  toolSucceeded?: boolean;
  verificationKind?: VerificationKind;
  guardrailKind?: typeof guardrailKinds[number];
  reference?: { repo: string; filePath: string; hasContent: boolean };
  modelError?: boolean;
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
