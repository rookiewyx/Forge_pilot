import { useEffect, useState } from "react";
import { isTaskTerminal } from "@forgepilot/core-contracts";
import type { Clarification, ReviewDecision, TaskStatus, TaskSummary, TraceEvent } from "@forgepilot/core-contracts";
import type { TaskClient, WorkbenchConfig } from "./task-client.ts";
import { TaskRequestError } from "./task-client.ts";

const lastTaskKey = "forgepilot.lastTask";

export function useTaskSession(taskClient: TaskClient, teamId?: string) {
  const storageKey = teamId ? lastTaskKey + "." + teamId : lastTaskKey;
  const [config, setConfig] = useState<WorkbenchConfig>();
  const [id, setId] = useState(() => localStorage.getItem(storageKey) ?? "");
  const [task, setTask] = useState<Awaited<ReturnType<TaskClient["get"]>>>();
  const [reviewRevision, setReviewRevision] = useState(0);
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
  }, [taskClient]);

  useEffect(() => {
    if (!id) return;
    let disposed = false;
    let revision = 0;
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
        onError: reportError,
        onEvent(event) {
          if (disposed) return;
          setTrace((previous) => previous.some(({ id }) => id === event.id) ? previous : [...previous, event]);
          const nextStatus = event.status;
          if (!nextStatus) return;
          setStatus(nextStatus);
          setHistory((items) => items.map((item) => item.id === id ? { ...item, status: nextStatus } : item));
          const current = ++revision;
          if (nextStatus === "waiting_input" || isTaskTerminal(nextStatus)) {
            setReconnecting(false);
            setCancelling(false);
            void taskClient.get(id).then((updated) => {
              if (!disposed && current === revision) setTask(updated);
            }).catch(reportError);
            void taskClient.list().then((list) => {
              if (!disposed && current === revision) setHistory(list);
            }).catch(reportError);
          }
        },
      });
    }).catch((reason: Error) => {
      if (disposed) return;
      if (!(reason instanceof TaskRequestError) || reason.status !== 404) {
        reportError(reason);
        return;
      }
      // The browser may remember an id from an old project or a removed trace.
      localStorage.removeItem(storageKey);
      setId("");
      setTask(undefined);
      setStatus(undefined);
      setTrace([]);
    });
    return () => { disposed = true; closeStream?.(); };
  }, [id, reviewRevision, taskClient, storageKey]);

  function selectTask(taskId: string, currentStatus?: TaskStatus) {
    if (taskId === id) return;
    if (taskId) localStorage.setItem(storageKey, taskId);
    else localStorage.removeItem(storageKey);
    setError("");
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

  async function decide(input: Pick<ReviewDecision, "status" | "note">) {
    const decision = await taskClient.decide(id, input);
    setTask((previous) => {
      if (previous?.id !== id || !previous.result?.reviewCard) return previous;
      const { result } = previous;
      return { ...previous, result: { ...result, reviewCard: { ...result.reviewCard!, decision } } };
    });
    setReviewRevision((current) => current + 1);
  }

  return { config, id, task, history, status, trace, error, reconnecting, submitting, cancelling, selectTask, submit, cancel,
    clarify: (input: Clarification) => taskClient.clarify(id, input),
    decide, download: (artifact: "patch" | "pr") => taskClient.download(id, artifact) };
}
