import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import Fastify from "fastify";
import { z } from "zod";
import { demoDescription } from "@forgepilot/core-contracts";
import type { AuthContext, TaskSpec, TaskStatus, TraceEntry, TraceEvent } from "@forgepilot/core-contracts";
import type { TaskResult, TaskRun } from "./harness.ts";

const terminal = new Set<TaskStatus>(["succeeded", "failed", "cancelled"]);
const taskInput = z.object({ description: z.string().trim().min(5).max(4000) }).strict();
const localHost = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;

interface AppOptions {
  repo: string;
  demo: boolean;
  tracePath: string;
  webPath?: string;
  run: (input: TaskRun) => Promise<TaskResult>;
}

interface TaskRecord {
  spec: TaskSpec;
  controller: AbortController;
  status: TaskStatus;
  trace: TraceEvent[];
  listeners: Set<(event: TraceEvent) => void>;
  result?: TaskResult;
  failure?: string;
}

export function createApp(options: AppOptions) {
  const app = Fastify({ logger: false, bodyLimit: 16_384 });
  const tasks = new Map<string, TaskRecord>();
  const running = new Set<Promise<void>>();
  const auth: AuthContext = {
    userId: "local-operator", teamId: "local", allowedRepos: [options.repo],
    canWriteCode: true, canRunShell: true,
  };
  mkdirSync(options.tracePath, { recursive: true, mode: 0o700 });

  function emit(record: TaskRecord, entry: TraceEntry): void {
    const event = { ...entry, id: record.trace.length + 1, time: new Date().toISOString() };
    appendFileSync(join(options.tracePath, record.spec.id + ".jsonl"), JSON.stringify(event) + "\n", { mode: 0o600 });
    record.trace.push(event);
    if (entry.status) record.status = entry.status;
    for (const send of record.listeners) send(event);
  }

  app.addHook("onRequest", async (request, reply) => {
    const host = request.headers.host ?? "";
    if (!localHost.test(host)) return reply.code(403).send({ message: "仅接受本机访问" });
    const origin = request.headers.origin;
    if (origin && origin !== `http://${host}`) {
      return reply.code(403).send({ message: "来源与本机工作台不匹配" });
    }
  });

  app.get("/api/config", async () => ({ repo: options.repo, mode: options.demo ? "demo" : "model", demoDescription }));

  app.post("/api/tasks", async (request, reply) => {
    const parsed = taskInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: "请输入 5 至 4000 字符的缺陷描述" });
    if (options.demo && parsed.data.description !== demoDescription) {
      return reply.code(422).send({ message: "演示模式只执行内置运费缺陷。请使用示例描述或配置主模型。" });
    }
    if (running.size >= 2) return reply.code(429).send({ message: "当前有两个任务正在运行，请稍后重试" });
    const spec = Object.freeze({ id: randomUUID(), repo: options.repo, description: parsed.data.description });
    const record: TaskRecord = {
      spec, status: "queued", controller: new AbortController(), trace: [], listeners: new Set(),
    };
    emit(record, { kind: "status", title: "任务已提交", detail: spec.description, status: "queued" });
    tasks.set(spec.id, record);
    const execution = Promise.resolve().then(async () => {
      try {
        emit(record, { kind: "status", title: "开始执行", status: "running" });
        record.result = await options.run({
          task: spec, auth, signal: record.controller.signal, emit: (event) => emit(record, event),
        });
        record.controller.signal.throwIfAborted();
        emit(record, { kind: "status", title: "修复和测试已完成", status: "succeeded" });
      } catch (error) {
        const cancelled = record.controller.signal.aborted;
        record.failure = cancelled ? undefined : error instanceof Error ? error.message : String(error);
        emit(record, { kind: "status", title: cancelled ? "任务已取消" : "任务执行失败",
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
    return { ...record.spec, status: record.status, result: record.status === "succeeded" ? record.result : undefined,
      failure: record.failure };
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/cancel", async (request, reply) => {
    const record = tasks.get(request.params.id);
    if (!record) return reply.code(404).send({ message: "找不到该任务" });
    if (!terminal.has(record.status)) record.controller.abort();
    return reply.code(202).send({ id: record.spec.id });
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/events", (request, reply) => {
    const record = tasks.get(request.params.id);
    if (!record) return reply.code(404).send({ message: "找不到该任务" });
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
      if (event.status && terminal.has(event.status)) response.end();
    };
    for (const event of record.trace) if (event.id > cursor) send(event);
    if (terminal.has(record.status)) {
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
    for (const record of tasks.values()) if (!terminal.has(record.status)) record.controller.abort();
    await Promise.allSettled(running);
  });
  return app;
}
