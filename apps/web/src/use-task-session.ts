import { useEffect, useState } from "react";
import { isTaskTerminal } from "@forgepilot/core-contracts";
import type { TaskStatus, TaskSummary, TraceEvent } from "@forgepilot/core-contracts";
import { taskClient } from "./task-client.ts";
import type { WorkbenchConfig } from "./task-client.ts";

const lastTaskKey = "forgepilot.lastTask";

export function useTaskSession() {
  const [config, setConfig] = useState<WorkbenchConfig>();
  const [id, setId] = useState(() => localStorage.getItem(lastTaskKey) ?? "");
  const [task, setTask] = useState<Awaited<ReturnType<typeof taskClient.get>>>();
  const [history, setHistory] = useState<TaskSummary[]>([]);
  const [status, setStatus] = useState<TaskStatus>();
  const [trace, setTrace] = useState<TraceEvent[]>([]);
  const [error, setError] = useState("");
  const [reconnecting, setReconnecting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const loadHistory = () => taskClient.list().then(setHistory);
  useEffect(() => {
    void taskClient.config().then(setConfig).catch((reason: Error) => setError(reason.message));
    void loadHistory().catch((reason: Error) => setError(reason.message));
  }, []);

  useEffect(() => {
    if (!id) return;
    let disposed = false;
    let closeStream: (() => void) | undefined;
    const reportError = (reason: Error) => { if (!disposed) setError(reason.message); };
    void taskClient.get(id).then((record) => {
      if (disposed) return;
      setTask(record);
      setStatus(record.status);
      closeStream = taskClient.subscribe(id, {
        onReconnecting(value) {
          if (!disposed) setReconnecting(value);
        },
        onEvent(event) {
          if (disposed) return;
          setTrace((previous) => previous.some(({ id }) => id === event.id) ? previous : [...previous, event]);
          if (event.status) setStatus(event.status);
          if (event.status && isTaskTerminal(event.status)) {
            closeStream?.();
            setReconnecting(false);
            setCancelling(false);
            void taskClient.get(id).then((updated) => { if (!disposed) setTask(updated); }).catch(reportError);
            void loadHistory().catch(reportError);
          }
        },
      });
    }).catch((reason: Error) => {
      if (disposed) return;
      localStorage.removeItem(lastTaskKey);
      setId("");
      setStatus(undefined);
      reportError(reason);
    });
    return () => { disposed = true; closeStream?.(); };
  }, [id]);

  function selectTask(taskId: string, currentStatus?: TaskStatus) {
    if (taskId === id) return;
    if (taskId) localStorage.setItem(lastTaskKey, taskId);
    else localStorage.removeItem(lastTaskKey);
    setTrace([]);
    setTask(undefined);
    setReconnecting(false);
    setCancelling(false);
    setStatus(currentStatus);
    setId(taskId);
  }

  async function submit(description: string) {
    setSubmitting(true);
    setError("");
    try {
      const created = await taskClient.submit(description);
      selectTask(created.id, "queued");
      await loadHistory();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  async function cancel() {
    setCancelling(true);
    setError("");
    try {
      await taskClient.cancel(id);
    } catch (reason) {
      setCancelling(false);
      setError((reason as Error).message);
    }
  }

  return { config, id, task, history, status, trace, error, reconnecting, submitting, cancelling, selectTask, submit, cancel };
}
