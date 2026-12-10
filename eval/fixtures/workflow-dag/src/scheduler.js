import { runWithExponentialRetry } from "./retry.js";
import { DagStateTracker } from "./state-tracker.js";
import { buildDagGraph } from "./topology.js";

export async function executeWorkflowDag(nodeSpecs, {
  signal,
  initialCompleted = null,
  onEvent = () => {},
} = {}) {
  const graph = buildDagGraph(nodeSpecs);
  const tracker = new DagStateTracker(graph);
  const readyQueue = [];

  if (initialCompleted) {
    for (const [nodeId, savedOutput] of Object.entries(initialCompleted)) {
      if (graph.nodes.has(nodeId)) {
        tracker.markSucceeded(nodeId, savedOutput);
      }
    }
  }

  for (const [id, spec] of graph.nodes) {
    if (tracker.status.get(id) !== "pending") continue;
    const allParentsDone = spec.dependsOn.every((depId) => tracker.status.get(depId) === "succeeded");
    if (allParentsDone) {
      for (const depId of spec.dependsOn) {
        tracker.satisfiedDeps.get(id).add(depId);
      }
      readyQueue.push(id);
    }
  }

  const inFlight = new Set();

  const onAbort = () => {
    tracker.cancelUnfinished();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    if (signal?.aborted) {
      tracker.cancelUnfinished();
    }

    while (!tracker.allSettled() && (readyQueue.length > 0 || inFlight.size > 0)) {
      while (!signal?.aborted && readyQueue.length > 0) {
        const nodeId = readyQueue.shift();
        if (!tracker.markRunning(nodeId)) continue;
        const spec = graph.nodes.get(nodeId);
        const upstreamInputs = {};
        for (const depId of spec.dependsOn) {
          upstreamInputs[depId] = tracker.outputs.get(depId);
        }
        onEvent({ type: "node_start", nodeId });

        const job = runWithExponentialRetry(
          (attempt) => spec.run(upstreamInputs, { attempt, signal }),
          { maxRetries: spec.maxRetries ?? 0, baseDelayMs: spec.retryDelayMs ?? 5, signal },
        )
          .then((output) => {
            if (signal?.aborted && tracker.isTerminal(nodeId)) return;
            const unlocked = tracker.markSucceeded(nodeId, output);
            onEvent({ type: "node_succeeded", nodeId, output });
            if (Array.isArray(unlocked)) {
              readyQueue.push(...unlocked);
            }
          })
          .catch((error) => {
            if (signal?.aborted) {
              tracker.cancelUnfinished();
              return;
            }
            const skipped = tracker.markFailed(nodeId, error);
            onEvent({ type: "node_failed", nodeId, skipped });
          })
          .finally(() => {
            inFlight.delete(job);
          });

        inFlight.add(job);
      }

      if (inFlight.size > 0) {
        await Promise.race(inFlight);
      } else {
        break;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }

  return {
    statuses: Object.fromEntries(tracker.status),
    outputs: Object.fromEntries(tracker.outputs),
    errors: Object.fromEntries(tracker.errors),
  };
}
