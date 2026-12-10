import type { TaskResult, TaskSummary, TraceEvent, VerificationCommands } from "@forgepilot/core-contracts";

export interface WorkbenchConfig {
  repo: string;
  mode: "demo" | "model";
  demoDescription: string;
  retrieval: "local" | "enterprise";
  verificationCommands: VerificationCommands;
}

export type TaskDetails = TaskSummary & { result?: TaskResult; failure?: string };
const taskPath = (id: string) => `/api/tasks/${encodeURIComponent(id)}`;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const data = await response.json();
  if (!response.ok) throw new Error(data.message ?? "请求失败，请重试");
  return data as T;
}

export const taskClient = {
  config: () => request<WorkbenchConfig>("/api/config"),
  list: () => request<TaskSummary[]>("/api/tasks"),
  get: (id: string) => request<TaskDetails>(taskPath(id)),
  submit: (description: string) => request<{ id: string }>("/api/tasks", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ description }),
  }),
  cancel: (id: string) => request<{ id: string }>(taskPath(id) + "/cancel", { method: "POST" }),
  subscribe(id: string, callbacks: {
    onEvent: (event: TraceEvent) => void;
    onReconnecting: (reconnecting: boolean) => void;
  }): () => void {
    let closed = false;
    const stream = new EventSource(taskPath(id) + "/events");
    stream.onopen = () => { if (!closed) callbacks.onReconnecting(false); };
    stream.onerror = () => { if (!closed) callbacks.onReconnecting(true); };
    stream.onmessage = (message) => { if (!closed) callbacks.onEvent(JSON.parse(message.data) as TraceEvent); };
    return () => {
      closed = true;
      stream.close();
    };
  },
};
