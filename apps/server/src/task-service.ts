import { randomUUID } from "node:crypto";
import { demoDescription, isTaskTerminal } from "@forgepilot/core-contracts";
import type { AuthContext, TaskResult, TaskSummary, TraceEntry, TraceEvent } from "@forgepilot/core-contracts";
import type { TaskRun } from "./harness.ts";
import { taskSpecSchema, traceEvent } from "./trace-store.ts";
import type { TraceStore } from "./trace-store.ts";

export interface TaskServiceOptions {
  repo: string;
  auth: AuthContext;
  store: TraceStore;
  run: (input: TaskRun) => Promise<TaskResult>;
  reportError: (error: unknown) => void;
  maxConcurrent?: number;
  maxQueued?: number;
}

interface TaskRecord {
  task: TaskSummary;
  controller: AbortController;
  lastId: number;
  listeners: Set<(event: TraceEvent) => void>;
  result?: TaskResult;
  failure?: string;
}

export function createTaskService({
  repo, auth, store, run, reportError, maxConcurrent = 2, maxQueued = 20,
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

  for (const id of store.taskIds()) {
    const events = store.read(id);
    const first = events.find((event) => event.status === "queued");
    const last = events.findLast((event) => event.status);
    if (!first || !last?.status) continue;
    const spec = taskSpecSchema.safeParse(first.input);
    const legacyRepo = first.detail === demoDescription ? "shipping-example" : "legacy-repository";
    const task = {
      id, repo: spec.success ? spec.data.repo : legacyRepo,
      description: spec.success ? spec.data.description : first.detail ?? "历史任务",
      createdAt: first.timestamp, status: last.status,
    };
    const record: TaskRecord = {
      task, controller: new AbortController(), lastId: events.at(-1)!.id, listeners: new Set(),
      result: last.result, failure: last.status === "failed" || last.status === "interrupted" ? last.detail : undefined,
    };
    if (!isTaskTerminal(task.status)) {
      record.failure = "服务重启时任务仍在执行，请重新提交";
      emit(record, { eventType: "status", title: "任务已中断", detail: record.failure, status: "interrupted" });
    }
    tasks.set(id, record);
  }

  function pump(): void {
    while (running.size < maxConcurrent && queue.length > 0) {
      const record = queue.shift()!;
      if (isTaskTerminal(record.task.status) || record.controller.signal.aborted) continue;
      const spec = Object.freeze({
        id: record.task.id,
        repo: record.task.repo,
        description: record.task.description,
      });
      const execution = Promise.resolve().then(async () => {
        try {
          record.controller.signal.throwIfAborted();
          emit(record, { eventType: "status", title: "开始执行", status: "running" });
          const result = await run({
            task: spec, auth, signal: record.controller.signal, emit: (event) => emit(record, event),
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
    list() {
      return [...tasks.values()].map(({ task }) => task)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt)).slice(0, 50);
    },
    get(id: string) {
      const record = tasks.get(id);
      return record && { ...record.task, result: record.result, failure: record.failure };
    },
    submit(description: string) {
      if (running.size >= maxConcurrent && queue.length >= maxQueued) return;
      const spec = Object.freeze({ id: randomUUID(), repo, description });
      const record: TaskRecord = {
        task: { ...spec, status: "queued", createdAt: new Date().toISOString() },
        controller: new AbortController(), lastId: 0, listeners: new Set(),
      };
      emit(record, { eventType: "status", title: "任务已提交", input: spec, detail: spec.description, status: "queued" });
      tasks.set(spec.id, record);
      queue.push(record);
      pump();
      return spec.id;
    },
    cancel(id: string) {
      const record = tasks.get(id);
      if (!record) return false;
      if (!isTaskTerminal(record.task.status)) {
        record.controller.abort();
        const queuedIndex = queue.indexOf(record);
        if (queuedIndex !== -1) {
          queue.splice(queuedIndex, 1);
          emit(record, { eventType: "status", title: "任务已取消", status: "cancelled" });
        }
      }
      return true;
    },
    events(id: string) {
      const record = tasks.get(id);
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
      for (const record of tasks.values()) if (!isTaskTerminal(record.task.status)) record.controller.abort();
      await Promise.allSettled(running);
    },
  };
}

export type TaskService = ReturnType<typeof createTaskService>;
