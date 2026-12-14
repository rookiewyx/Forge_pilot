import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import Fastify from "fastify";
import { demoDescription } from "@forgepilot/core-contracts";
import type { IMemoryService, ITriageService, TaskResult } from "@forgepilot/core-contracts";
import type { TaskRun } from "./harness.ts";
import type { ProjectPolicy } from "./project-config.ts";
import { registerTaskRoutes } from "./task-routes.ts";
import { createTaskService } from "./task-service.ts";
import { JsonlTraceStore } from "./trace-store.ts";
import { createTeamAuth, localAuth } from "./team-auth.ts";

const localHost = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;

interface AppOptions {
  repo: string;
  demo: boolean;
  demoTicket?: string;
  workspaceKey?: string;
  triage?: ITriageService;
  memory?: IMemoryService;
  remoteEmbedding?: boolean;
  tracePath: string;
  webPath?: string;
  policy: ProjectPolicy;
  run: (input: TaskRun) => Promise<TaskResult>;
  credentials?: NodeJS.ProcessEnv;
}

export function createApp(options: AppOptions) {
  const app = Fastify({ logger: false, bodyLimit: 16_384 });
  const { retrieval, commands: verificationCommands } = options.policy;
  const ticket = options.demoTicket ?? demoDescription;
  const auth = localAuth(options.repo, options.policy);
  const teamAuth = createTeamAuth(options.policy.teams, auth, options.credentials ?? process.env);
  const tasks = createTaskService({
    repo: options.repo,
    workspaceKey: options.workspaceKey,
    auth,
    store: new JsonlTraceStore(options.tracePath),
    triage: options.triage,
    memory: options.memory,
    run: options.run,
    reportError: (error) => app.log.error(error),
  });

  app.addHook("onRequest", async (request, reply) => {
    const host = request.headers.host ?? "";
    if (!localHost.test(host)) return reply.code(403).send({ message: "仅接受本机访问" });
    const origin = request.headers.origin;
    if (origin && origin !== `http://${host}`) {
      return reply.code(403).send({ message: "来源与本机工作台不匹配" });
    }
  });

  app.get("/api/teams", async () => ({ teams: teamAuth.options }));
  app.register(async (api) => {
    api.decorateRequest("forgeAuth", null);
    api.addHook("onRequest", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      request.forgeAuth = teamAuth.authenticate(request);
      if (!request.forgeAuth) return reply.code(401).send({ message: "请使用有效团队凭据登录" });
    });
    api.get("/api/config", async (request) => {
      const current = request.forgeAuth!;
      const canAccessRepo = current.allowedRepos.includes(options.repo);
      return { repo: canAccessRepo ? options.repo : "", mode: options.demo ? "demo" : "model", demoDescription: ticket,
        retrieval: retrieval.type, verificationCommands: canAccessRepo ? verificationCommands : undefined, triageEnabled: !!options.triage,
        memory: !options.memory ? "off" : options.remoteEmbedding ? "remote" : "local",
        permissions: !teamAuth.options.length ? undefined : { canRunTask: canAccessRepo && current.canWriteCode && current.canRunShell,
          canReview: current.canReview, userId: current.userId, teamId: current.teamId } };
    });
    registerTaskRoutes(api, tasks, options.repo, options.demo ? ticket : undefined);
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

  app.addHook("preClose", () => tasks.close());
  return app;
}
