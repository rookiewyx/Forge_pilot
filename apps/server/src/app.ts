import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import Fastify from "fastify";
import { z } from "zod";
import { demoDescription, isTaskTerminal } from "@forgepilot/core-contracts";
import type { AuthContext, TaskResult, TaskStatus, TaskSummary, TraceEntry, TraceEvent } from "@forgepilot/core-contracts";
import type { TaskRun } from "./harness.ts";
import type { ProjectPolicy } from "./project-config.ts";
import { JsonlTraceStore, taskSpecSchema, traceEvent } from "./trace-store.ts";
import type { TraceStore } from "./trace-store.ts";

const taskInput = z.object({ description: z.string().trim().min(5).max(4000) }).strict();
const localHost = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;

interface AppOptions {
  repo: string;
  demo: boolean;
  tracePath: string;
  webPath?: string;
  policy: ProjectPolicy;
  run: (input: TaskRun) => Promise<TaskResult>;
}

interface TaskRecord {
  task: TaskSummary;
  controller: AbortController;
  lastId: number;
  listeners: Set<(event: TraceEvent) => void>;
  result?: TaskResult;
  failure?: string;
}

export function createApp(options: AppOptions) {
  const app = Fastify({ logger: false, bodyLimit: 16_384 });
  const tasks = new Map<string, TaskRecord>();
  const running = new Set<Promise<void>>();
  const { retrieval, commands: verificationCommands } = options.policy;
  const auth: AuthContext = {
    userId: "local-operator", teamId: "local",
    allowedRepos: [...new Set([options.repo, ...(retrieval.type === "enterprise" ? retrieval.allowedRepos : [])])],
    canWriteCode: true, canRunShell: true,
  };
  const store: TraceStore = new JsonlTraceStore(options.tracePath);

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

  app.addHook("onRequest", async (request, reply) => {
    const host = request.headers.host ?? "";
    if (!localHost.test(host)) return reply.code(403).send({ message: "仅接受本机访问" });
    const origin = request.headers.origin;
    if (origin && origin !== `http://${host}`) {
      return reply.code(403).send({ message: "来源与本机工作台不匹配" });
    }
  });

  app.get("/api/config", async () => ({ repo: options.repo, mode: options.demo ? "demo" : "model",
    demoDescription, retrieval: retrieval.type, verificationCommands }));
  app.get("/api/tasks", async () => [...tasks.values()].map(({ task }) => task)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt)).slice(0, 50));

  app.post("/api/tasks", async (request, reply) => {
    const parsed = taskInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: "请输入 5 至 4000 字符的缺陷描述" });
    if (options.demo && parsed.data.description !== demoDescription) {
      return reply.code(422).send({ message: "演示模式只执行内置运费缺陷。请使用示例描述或配置主模型。" });
    }
    if (running.size >= 2) return reply.code(429).send({ message: "当前有两个任务正在运行，请稍后重试" });
    const spec = Object.freeze({ id: randomUUID(), repo: options.repo, description: parsed.data.description });
    const record: TaskRecord = {
      task: { ...spec, status: "queued", createdAt: new Date().toISOString() },
      controller: new AbortController(), lastId: 0, listeners: new Set(),
    };
    emit(record, { eventType: "status", title: "任务已提交", input: spec, detail: spec.description, status: "queued" });
    tasks.set(spec.id, record);
    const execution = Promise.resolve().then(async () => {
      try {
        emit(record, { eventType: "status", title: "开始执行", status: "running" });
        const result = await options.run({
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
        emit(record, { eventType: "status", title: cancelled ? "任务已取消" : "任务执行失败",
          detail: record.failure, status: cancelled ? "cancelled" : "failed" });
      }
    });
    running.add(execution);
    void execution.catch((error) => app.log.error(error)).finally(() => running.delete(execution));
    return reply.code(202).send({ id: spec.id });
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id", async (request, reply) => {
    const record = tasks.get(request.params.id);
    if (!record) return reply.code(404).send({ message: "找不到该任务" });
    return { ...record.task, result: record.result, failure: record.failure };
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/cancel", async (request, reply) => {
    const record = tasks.get(request.params.id);
    if (!record) return reply.code(404).send({ message: "找不到该任务" });
    if (!isTaskTerminal(record.task.status)) record.controller.abort();
    return reply.code(202).send({ id: record.task.id });
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/events", (request, reply) => {
    const record = tasks.get(request.params.id);
    if (!record) return reply.code(404).send({ message: "找不到该任务" });
    const history = store.read(record.task.id);
    const rawCursor = Number(request.headers["last-event-id"] ?? 0);
    const cursor = Number.isSafeInteger(rawCursor) && rawCursor >= 0 ? rawCursor : 0;
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders();
    const send = (event: TraceEvent) => {
      response.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
      if (event.status && isTaskTerminal(event.status)) response.end();
    };
    for (const event of history) if (event.id > cursor) send(event);
    if (isTaskTerminal(record.task.status)) {
      if (!response.writableEnded) response.end();
      return;
    }
    record.listeners.add(send);
    const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15_000);
    response.once("close", () => {
      clearInterval(heartbeat);
      record.listeners.delete(send);
    });
  });

  if (options.webPath) {
    const webPath = options.webPath;
    app.get("/", async (_request, reply) => reply
      .type("text/html; charset=utf-8").send(await readFile(join(webPath, "index.html"))));
    app.get<{ Params: { name: string } }>("/assets/:name", async (request, reply) => {
      const { name } = request.params;
      const extension = extname(name);
      if (!/^[\w.-]+\.(js|css)$/.test(name)) return reply.code(404).send();
      try {
        const asset = await readFile(join(webPath, "assets", name));
        return reply.type(extension === ".css" ? "text/css" : "text/javascript").send(asset);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return reply.code(404).send();
        throw error;
      }
    });
  }

  app.addHook("preClose", async () => {
    for (const record of tasks.values()) if (!isTaskTerminal(record.task.status)) record.controller.abort();
    await Promise.allSettled(running);
  });
  return app;
}
