export function exportSucceededCheckpoint(executionSummary) {
  const completed = {};
  for (const [nodeId, status] of Object.entries(executionSummary.statuses)) {
    if (status === "succeeded" && Object.hasOwn(executionSummary.outputs, nodeId)) {
      completed[nodeId] = executionSummary.outputs[nodeId];
    }
  }
  return JSON.stringify({ version: 1, completed });
}

export function parseCheckpointCompletedMap(serialized) {
  const parsed = JSON.parse(serialized);
  if (!parsed || parsed.version !== 1 || typeof parsed.completed !== "object" || parsed.completed === null) {
    throw new Error("Invalid workflow checkpoint format");
  }
  return parsed.completed;
}
