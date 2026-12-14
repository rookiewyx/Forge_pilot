import { randomUUID } from "node:crypto";
import { demoDescription, isTaskTerminal } from "@forgepilot/core-contracts";
import type { AuthContext, Clarification, IMemoryService, ITriageService, ReviewDecision, TaskResult,
  TaskSummary, TraceEntry, TraceEvent } from "@forgepilot/core-contracts";
import type { TaskRun } from "./harness.ts";
import { reviewDecisionSchema, taskSpecSchema, traceEvent } from "./trace-store.ts";
import type { TraceStore } from "./trace-store.ts";
import { recallExamples, rememberApproval } from "./task-memory.ts";
import { analyzeTask, describeTask, matchesQuestions, questionsFor, restoreTriage } from "./triage-workflow.ts";
import type { TriageState } from "./triage-workflow.ts";

export interface TaskServiceOptions {
  repo: string;
  workspaceKey?: string;
  auth: AuthContext;
  store: TraceStore;
  triage?: ITriageService;
  memory?: IMemoryService;
  run: (input: TaskRun) => Promise<TaskResult>;
  reportError: (error: unknown) => void;
  maxConcurrent?: number;
  maxQueued?: number;
}

interface TaskRecord {
  task: TaskSummary;
  analysis?: TriageState;
  auth?: AuthContext;
  access?: { teamId: string; userId: string; repos: readonly string[]; workspaceKey?: string };
  controller: AbortController;
  lastId: number;
  listeners: Set<(event: TraceEvent) => void>;
  result?: TaskResult;
  failure?: string;
}

export function createTaskService({
  repo, workspaceKey, auth, store, run, triage, memory, reportError, maxConcurrent = 2, maxQueued = 20,
}: TaskServiceOptions) {
  const tasks = new Map<string, TaskRecord>();
  const running = new Set<Promise<void>>();
  const queue: TaskRecord[] = [];

  function emit(record: TaskRecord, entry: TraceEntry): void {
    const event = traceEvent(record.task.id, record.lastId + 1, entry);
    store.append(event);
    record.lastId = event.id;
    if (entry.status) record.task.status = entry.status;
    for (const send of record.listeners) send(event);
  }

  function canAccess(record: TaskRecord, viewer: AuthContext): boolean {
    if (!record.access) return viewer.teamId === "local";
    if (record.access.workspaceKey && record.access.workspaceKey !== workspaceKey) return false;
    return viewer.teamId === record.access.teamId && record.access.repos.every((repo) => viewer.allowedRepos.includes(repo));
  }

  function accessible(id: string, viewer: AuthContext) {
    const record = tasks.get(id);
    return record && canAccess(record, viewer) ? record : undefined;
  }

  function canAnswer(record: TaskRecord, viewer: AuthContext) {
    return !!triage && record.task.repo === repo && record.access?.userId === viewer.userId &&
      viewer.allowedRepos.includes(repo) && viewer.canWriteCode && viewer.canRunShell;
  }

  for (const id of store.taskIds()) {
    const events = store.read(id);
    const first = events.find((event) => event.eventType === "status" && event.status === "queued");
    const last = events.findLast((event) => event.status);
    if (!first || !last?.status) continue;
    const spec = taskSpecSchema.safeParse(first.input);
    if (!spec.success && first.input && typeof first.input === "object" && "access" in first.input) continue;
    const legacyRepo = first.detail === demoDescription ? "shipping-example" : "legacy-repository";
    const task = {
      id, repo: spec.success ? spec.data.repo : legacyRepo,
      description: spec.success ? spec.data.description : first.detail ?? "历史任务",
      createdAt: first.timestamp, status: last.status,
    };
    const record: TaskRecord = {
      task, controller: new AbortController(), lastId: events.at(-1)!.id, listeners: new Set(),
      result: last.result, failure: last.status === "failed" || last.status === "interrupted" ? last.detail : undefined,
      access: spec.success ? spec.data.access : undefined,
      analysis: restoreTriage(events),
    };
    const decision = reviewDecisionSchema.safeParse(events.findLast((event) => event.eventType === "review_decision")?.input);
    if (decision.success && record.result?.reviewCard) record.result.reviewCard.decision = decision.data;
    const resumable = task.status === "waiting_input" && record.access?.repos.includes(task.repo)
      && spec.success && spec.data.id === id && last.eventType === "triage_result"
      && record.analysis?.result.taskType === "bug_fix" && record.analysis.result.missingInfo.length > 0;
    if (!isTaskTerminal(task.status) && !resumable) {
      record.failure = "服务重启时任务仍在执行，请重新提交";
      emit(record, { eventType: "status", title: "任务已中断", detail: record.failure, status: "interrupted" });
    }
    tasks.set(id, record);
  }

  function pump(): void {
    while (running.size < maxConcurrent && queue.length > 0) {
      const record = queue.shift()!;
      if (isTaskTerminal(record.task.status) || record.controller.signal.aborted) continue;
      const spec = describeTask(record.task, {});
      const taskAuth = record.auth!;
      const execution = Promise.resolve().then(async () => {
        try {
          record.controller.signal.throwIfAborted();
          if (triage) {
            emit(record, { eventType: "status", status: "triaging", title: "正在分析工单" });
            const { state, entry, error } = await analyzeTask(triage, { task: spec, auth: taskAuth,
              previous: record.analysis, signal: record.controller.signal });
            record.controller.signal.throwIfAborted();
            record.analysis = state;
            emit(record, entry);
            if (error) throw new Error(error);
            if (entry.status === "waiting_input") return;
          }
          const task = describeTask(spec, record.analysis?.answers ?? {});
          const examples = memory ? await recallExamples(memory, task, taskAuth, record.controller.signal,
            (entry) => emit(record, entry)) : undefined;
          record.controller.signal.throwIfAborted();
          emit(record, { eventType: "status", title: "开始执行", status: "running" });
          const result = await run({
            task, triage: record.analysis?.result, examples, auth: taskAuth, signal: record.controller.signal,
            emit: (event) => emit(record, event),
          });
          record.controller.signal.throwIfAborted();
          const passed = result.reviewCard?.final.every(({ exitCode }) => exitCode === 0) ?? true;
          record.result = result;
          record.failure = passed ? undefined : "一项或多项最终验证未通过";
          emit(record, { eventType: "status", title: passed ? "修复和验证已完成" : "最终验证未通过",
            status: passed ? "succeeded" : "failed", detail: record.failure, result });
        } catch (error) {
          const cancelled = record.controller.signal.aborted;
          record.failure = cancelled ? undefined : error instanceof Error ? error.message : String(error);
          if (!isTaskTerminal(record.task.status)) {
            emit(record, { eventType: "status", title: cancelled ? "任务已取消" : "任务执行失败",
              detail: record.failure, status: cancelled ? "cancelled" : "failed" });
          }
        }
      });
      running.add(execution);
      void execution.catch(reportError).finally(() => {
        running.delete(execution);
        pump();
      });
    }
  }

  return {
    list(viewer = auth) {
      return [...tasks.values()].filter((record) => canAccess(record, viewer)).map(({ task }) => task)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt)).slice(0, 50);
    },
    get(id: string, viewer = auth) {
      const record = accessible(id, viewer);
      if (!record) return;
      const pending = record.task.status === "waiting_input" && record.analysis
        ? { round: record.analysis.round, questions: questionsFor(record.analysis.result), canAnswer: canAnswer(record, viewer) }
        : undefined;
      return { ...record.task, result: record.result, failure: record.failure, pending, triage: record.analysis?.result };
    },
    submit(description: string, submitter = auth) {
      if (!submitter.allowedRepos.includes(repo) || !submitter.canWriteCode || !submitter.canRunShell) {
        throw new Error("当前身份无权执行修复");
      }
      if (running.size >= maxConcurrent && queue.length >= maxQueued) return;
      const spec = Object.freeze({ id: randomUUID(), repo, description });
      const taskAuth = Object.freeze({ ...submitter, allowedRepos: Object.freeze([...submitter.allowedRepos]) });
      const access = { teamId: taskAuth.teamId, userId: taskAuth.userId, repos: taskAuth.allowedRepos,
        ...(workspaceKey ? { workspaceKey } : {}) };
      const record: TaskRecord = {
        task: { ...spec, status: "queued", createdAt: new Date().toISOString() }, auth: taskAuth, access,
        controller: new AbortController(), lastId: 0, listeners: new Set(),
      };
      emit(record, { eventType: "status", title: "任务已提交", input: { ...spec, access },
        detail: spec.description, status: "queued" });
      tasks.set(spec.id, record);
      queue.push(record);
      pump();
      return spec.id;
    },
    clarify(id: string, input: Clarification, viewer = auth) {
      const record = accessible(id, viewer);
      if (!record) return "not_found";
      if (!canAnswer(record, viewer)) return "forbidden";
      if (record.task.status !== "waiting_input" || record.analysis?.round !== input.round) return "conflict";
      if (!matchesQuestions(record.analysis, input)) return "invalid";
      if (running.size >= maxConcurrent && queue.length >= maxQueued) return "full";
      // Persist the answer and claim the round in one event before yielding to the queue.
      emit(record, { eventType: "clarification", status: "queued", input, title: "已补充信息，重新排队",
        detail: describeTask(record.task, input.answers).description });
      record.analysis.answers = { ...record.analysis.answers, ...input.answers };
      record.auth = Object.freeze({ ...viewer, allowedRepos: Object.freeze([...record.access!.repos]) });
      queue.push(record);
      pump();
      return "accepted";
    },
    cancel(id: string, viewer = auth) {
      const record = accessible(id, viewer);
      if (!record) return false;
      if (!isTaskTerminal(record.task.status)) {
        record.controller.abort();
        const queuedIndex = queue.indexOf(record);
        if (queuedIndex !== -1 || record.task.status === "waiting_input") {
          if (queuedIndex !== -1) queue.splice(queuedIndex, 1);
          emit(record, { eventType: "status", title: "任务已取消", status: "cancelled" });
        }
      }
      return true;
    },
    async decide(id: string, input: Pick<ReviewDecision, "status" | "note">, reviewer = auth) {
      const record = accessible(id, reviewer);
      if (!record) return { error: "not_found" } as const;
      if (!(reviewer.canReview ?? reviewer.teamId === "local")) return { error: "forbidden" } as const;
      const card = record.result?.reviewCard;
      if (!card || !isTaskTerminal(record.task.status) || (input.status === "approved" && record.task.status !== "succeeded")) {
        return { error: "not_ready" } as const;
      }
      if (card.decision) {
        const { status, note, reviewer: decidedBy } = card.decision;
        return status === input.status && note === input.note && decidedBy === reviewer.userId
          ? { decision: card.decision } as const : { error: "conflict" } as const;
      }
      const decision: ReviewDecision = { ...input, reviewer: reviewer.userId, decidedAt: new Date().toISOString() };
      emit(record, { eventType: "review_decision", title: input.status === "approved" ? "评审已采纳" : "评审已驳回",
        detail: decision.reviewer + (decision.note ? " · " + decision.note : ""), input: decision });
      record.result = { ...record.result!, reviewCard: { ...card, decision } };
      if (memory && record.access && record.task.repo === repo && decision.status === "approved") {
        await rememberApproval(memory, describeTask(record.task, record.analysis?.answers ?? {}), record.result,
          record.access, (entry) => emit(record, entry));
      }
      return { decision } as const;
    },
    events(id: string, viewer = auth) {
      const record = accessible(id, viewer);
      if (!record) return;
      return {
        history: store.read(id),
        status: record.task.status,
        subscribe(send: (event: TraceEvent) => void) {
          record.listeners.add(send);
          return () => record.listeners.delete(send);
        },
      };
    },
    async close() {
      while (queue.length > 0) {
        const queued = queue.shift()!;
        queued.controller.abort();
        if (!isTaskTerminal(queued.task.status)) {
          emit(queued, { eventType: "status", title: "任务已取消", status: "cancelled" });
        }
      }
      for (const record of tasks.values()) {
        if (!isTaskTerminal(record.task.status) && record.task.status !== "waiting_input") record.controller.abort();
      }
      await Promise.allSettled(running);
    },
  };
}

export type TaskService = ReturnType<typeof createTaskService>;
