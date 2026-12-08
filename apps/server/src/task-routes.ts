import { z } from "zod";
import { demoDescription, isTaskTerminal } from "@forgepilot/core-contracts";
import type { TraceEvent } from "@forgepilot/core-contracts";
import type { FastifyInstance } from "fastify";
import type { TaskService } from "./task-service.ts";

const taskInput = z.object({ description: z.string().trim().min(5).max(4000) }).strict();
const notFound = { message: "找不到该任务" };

export function registerTaskRoutes(app: FastifyInstance, tasks: TaskService, demo: boolean): void {
  app.get("/api/tasks", async () => tasks.list());

  app.post("/api/tasks", async (request, reply) => {
    const parsed = taskInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: "请输入 5 至 4000 字符的缺陷描述" });
    if (demo && parsed.data.description !== demoDescription) {
      return reply.code(422).send({ message: "演示模式只执行内置运费缺陷。请使用示例描述或配置主模型。" });
    }
    const id = tasks.submit(parsed.data.description);
    if (!id) return reply.code(429).send({ message: "当前有两个任务正在运行，请稍后重试" });
    return reply.code(202).send({ id });
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id", async (request, reply) => {
    const task = tasks.get(request.params.id);
    if (!task) return reply.code(404).send(notFound);
    return task;
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/cancel", async (request, reply) => {
    const { id } = request.params;
    if (!tasks.cancel(id)) return reply.code(404).send(notFound);
    return reply.code(202).send({ id });
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/events", (request, reply) => {
    const stream = tasks.events(request.params.id);
    if (!stream) return reply.code(404).send(notFound);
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
    for (const event of stream.history) if (event.id > cursor) send(event);
    if (isTaskTerminal(stream.status)) {
      if (!response.writableEnded) response.end();
      return;
    }
    const unsubscribe = stream.subscribe(send);
    const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15_000);
    response.once("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });
}
