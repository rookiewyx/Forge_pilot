import type { Clarification, PendingInput, ReviewDecision, TaskResult, TaskSummary, TraceEvent, VerificationCommands } from "@forgepilot/core-contracts";
import { isTaskTerminal } from "@forgepilot/core-contracts";

export interface WorkbenchConfig {
  repo: string;
  mode: "demo" | "model";
  demoDescription: string;
  triageEnabled: boolean;
  memory: "off" | "local" | "remote";
  retrieval: "local" | "enterprise";
  verificationCommands?: VerificationCommands;
  permissions?: { canRunTask: boolean; canReview: boolean; userId: string; teamId: string };
}

export interface TeamCredentials { teamId: string; token: string }
export interface TeamOption { id: string; label: string }
export type TaskDetails = TaskSummary & { result?: TaskResult; failure?: string; pending?: PendingInput };
const taskPath = (id: string) => "/api/tasks/" + encodeURIComponent(id);

export class TaskRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function checked(response: Response): Promise<Response> {
  if (response.ok) return response;
  const error = await response.json().catch(() => null) as { message?: string } | null;
  throw new TaskRequestError(response.status, error?.message ?? "请求失败，请重试");
}

export async function listTeamOptions(): Promise<TeamOption[]> {
  const response = await checked(await fetch("/api/teams"));
  return (await response.json() as { teams: TeamOption[] }).teams;
}

export function createTaskClient(credentials?: TeamCredentials) {
  function headers(initial?: HeadersInit): Headers {
    const values = new Headers(initial);
    if (credentials) {
      values.set("X-ForgePilot-Team", credentials.teamId);
      values.set("Authorization", "Bearer " + credentials.token);
    }
    return values;
  }
  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await checked(await fetch(path, { ...init, headers: headers(init?.headers) }));
    return await response.json() as T;
  }
  return {
    config: () => request<WorkbenchConfig>("/api/config"),
    list: () => request<TaskSummary[]>("/api/tasks"),
    get: (id: string) => request<TaskDetails>(taskPath(id)),
    submit: (description: string) => request<{ id: string }>("/api/tasks", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ description }),
    }),
    cancel: (id: string) => request<{ id: string }>(taskPath(id) + "/cancel", { method: "POST" }),
    clarify: (id: string, input: Clarification) => request<{ id: string }>(taskPath(id) + "/clarify", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    }),
    decide: (id: string, decision: Pick<ReviewDecision, "status" | "note">) => request<ReviewDecision>(
      taskPath(id) + "/decision",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(decision) },
    ),
    async download(id: string, artifact: "patch" | "pr") {
      const response = await checked(await fetch(taskPath(id) + "/export/" + artifact, { headers: headers() }));
      const objectUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = "forgepilot-" + id.slice(0, 8) + (artifact === "patch" ? ".patch" : "-pr.md");
      link.click();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
    },
    subscribe(id: string, callbacks: {
      onEvent: (event: TraceEvent) => void;
      onReconnecting: (reconnecting: boolean) => void;
      onError: (error: Error) => void;
    }): () => void {
      const controller = new AbortController();
      const signal = controller.signal;
      let cursor = 0;
      let terminal = false;
      async function connect(): Promise<void> {
        while (!signal.aborted) {
          try {
            const response = await fetch(taskPath(id) + "/events", {
              headers: headers({ Accept: "text/event-stream", "Last-Event-ID": String(cursor) }), signal,
            });
            if (response.status >= 400 && response.status < 500) {
              await checked(response).catch(callbacks.onError);
              return;
            }
            await checked(response);
            if (!response.body) throw new Error("执行轨迹没有响应内容");
            callbacks.onReconnecting(false);
            let pending = "";
            const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                pending += value;
                let separator: number;
                while ((separator = pending.indexOf("\n\n")) !== -1) {
                  const message = pending.slice(0, separator);
                  pending = pending.slice(separator + 2);
                  const line = message.split("\n").find((field) => field.startsWith("data: "));
                  if (!line) continue;
                  const event = JSON.parse(line.slice(6)) as TraceEvent;
                  if (event.id <= cursor) continue;
                  cursor = event.id;
                  if (event.status && isTaskTerminal(event.status)) terminal = true;
                  callbacks.onEvent(event);
                }
              }
            } finally {
              await reader.cancel().catch(() => {});
              reader.releaseLock();
            }
            if (terminal) return;
          } catch {
            if (signal.aborted || terminal) return;
          }
          callbacks.onReconnecting(true);
          await new Promise((ready) => setTimeout(ready, 1_000));
        }
      }
      void connect();
      return () => controller.abort();
    },
  };
}

export type TaskClient = ReturnType<typeof createTaskClient>;
