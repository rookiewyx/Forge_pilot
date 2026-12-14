import { z } from "zod";
import { isTaskTerminal } from "@forgepilot/core-contracts";
import type { TraceEvent } from "@forgepilot/core-contracts";
import type { FastifyInstance } from "fastify";
import type { TaskService } from "./task-service.ts";
import { reviewDecisionInput } from "./trace-store.ts";
import { renderPrDescription } from "./review-export.ts";
import { clarificationInput } from "./triage-workflow.ts";

const taskInput = z.object({ description: z.string().trim().min(5).max(4000) }).strict();
const notFound = { message: "找不到该任务" };

export function registerTaskRoutes(app: FastifyInstance, tasks: TaskService, repo: string, demoTicket?: string): void {
  app.get("/api/tasks", async (request) => tasks.list(request.forgeAuth!));

  app.post("/api/tasks", async (request, reply) => {
    const auth = request.forgeAuth!;
    if (!auth.allowedRepos.includes(repo) || !auth.canWriteCode || !auth.canRunShell) {
      return reply.code(403).send({ message: "当前身份无权执行修复" });
    }
    const parsed = taskInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: "请输入 5 至 4000 字符的缺陷描述" });
    if (demoTicket !== undefined && parsed.data.description !== demoTicket) {
      return reply.code(422).send({ message: "演示模式只执行内置运费缺陷。请使用示例描述或配置主模型。" });
    }
    const id = tasks.submit(parsed.data.description, auth);
    if (!id) return reply.code(429).send({ message: "任务等待队列已满，请稍后重试" });
    return reply.code(202).send({ id });
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id", async (request, reply) => {
    const task = tasks.get(request.params.id, request.forgeAuth!);
    if (!task) return reply.code(404).send(notFound);
    return task;
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/clarify", async (request, reply) => {
    const parsed = clarificationInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: "请填写有效的补充信息，每项限 1000 字符" });
    const { id } = request.params;
    const outcome = tasks.clarify(id, parsed.data, request.forgeAuth!);
    if (outcome === "not_found") return reply.code(404).send(notFound);
    if (outcome === "forbidden") return reply.code(403).send({ message: "请由有执行权限的原提交人在原项目中补充，并确保工单分析已启用" });
    if (outcome === "conflict") return reply.code(409).send({ message: "本轮追问已结束，请刷新任务" });
    if (outcome === "invalid") return reply.code(400).send({ message: "请只回答本轮的全部问题" });
    if (outcome === "full") return reply.code(429).send({ message: "任务等待队列已满，请稍后重试" });
    return reply.code(202).send({ id });
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/cancel", async (request, reply) => {
    const { id } = request.params;
    const auth = request.forgeAuth!;
    if (!auth.canWriteCode) return reply.code(403).send({ message: "当前身份无权取消修复" });
    if (!tasks.cancel(id, auth)) return reply.code(404).send(notFound);
    return reply.code(202).send({ id });
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/decision", async (request, reply) => {
    const parsed = reviewDecisionInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: "评审结论或评审备注无效" });
    const result = await tasks.decide(request.params.id, parsed.data, request.forgeAuth!);
    if (result.error === "not_found") return reply.code(404).send(notFound);
    if (result.error === "forbidden") return reply.code(403).send({ message: "当前身份无权提交评审" });
    if (result.error === "not_ready") return reply.code(409).send({ message: "任务尚无可提交的评审或最终验证未通过" });
    if (result.error === "conflict") return reply.code(409).send({ message: "该任务已经有评审结论" });
    return result.decision;
  });

  app.get<{ Params: { id: string; artifact: string } }>("/api/tasks/:id/export/:artifact", async (request, reply) => {
    const { id, artifact } = request.params;
    if (artifact !== "patch" && artifact !== "pr") return reply.code(404).send({ message: "找不到该导出类型" });
    const task = tasks.get(id, request.forgeAuth!);
    if (!task) return reply.code(404).send(notFound);
    if (!task.result?.reviewCard) return reply.code(409).send({ message: "任务尚无可导出的评审结果" });
    const filename = "forgepilot-" + task.id.slice(0, 8) + (artifact === "patch" ? ".patch" : "-pr.md");
    return reply.header("Content-Disposition", 'attachment; filename="' + filename + '"')
      .type(artifact === "patch" ? "text/x-diff; charset=utf-8" : "text/markdown; charset=utf-8")
      .send(artifact === "patch" ? task.result.diff : renderPrDescription(task.repo, task.result.reviewCard));
  });

  const streams = new Set<() => void>();
  app.addHook("preClose", async () => { for (const end of streams) end(); });
  app.get<{ Params: { id: string } }>("/api/tasks/:id/events", (request, reply) => {
    const stream = tasks.events(request.params.id, request.forgeAuth!);
    if (!stream) return reply.code(404).send(notFound);
    const rawCursor = Number(request.headers["last-event-id"] ?? 0);
    const cursor = Number.isSafeInteger(rawCursor) && rawCursor >= 0 ? rawCursor : 0;
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, no-transform",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders();
    const send = (event: TraceEvent) => response.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
    for (const event of stream.history) if (event.id > cursor) send(event);
    if (isTaskTerminal(stream.status)) {
      if (!response.writableEnded) response.end();
      return;
    }
    const unsubscribe = stream.subscribe((event) => {
      send(event);
      if (event.status && isTaskTerminal(event.status)) response.end();
    });
    const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15_000);
    const end = () => response.end();
    streams.add(end);
    response.once("close", () => {
      streams.delete(end);
      clearInterval(heartbeat);
      unsubscribe();
    });
  });
}
