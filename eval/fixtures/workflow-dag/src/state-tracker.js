const TERMINAL_STATES = new Set(["succeeded", "failed", "skipped", "cancelled"]);

export class DagStateTracker {
  constructor(graph) {
    this.graph = graph;
    this.status = new Map();
    this.outputs = new Map();
    this.errors = new Map();
    this.satisfiedDeps = new Map();

    for (const id of graph.nodes.keys()) {
      this.status.set(id, "pending");
      this.satisfiedDeps.set(id, new Set());
    }
  }

  isTerminal(nodeId) {
    return TERMINAL_STATES.has(this.status.get(nodeId));
  }

  allSettled() {
    for (const id of this.graph.nodes.keys()) {
      if (!this.isTerminal(id)) return false;
    }
    return true;
  }

  markRunning(nodeId) {
    if (this.status.get(nodeId) !== "pending") return false;
    this.status.set(nodeId, "running");
    return true;
  }

  markSucceeded(nodeId, output) {
    if (this.isTerminal(nodeId)) return false;
    this.status.set(nodeId, "succeeded");
    this.outputs.set(nodeId, output);
    const newlyReady = [];
    for (const childId of this.graph.dependents.get(nodeId)) {
      if (this.status.get(childId) !== "pending") continue;
      const satisfied = this.satisfiedDeps.get(childId);
      satisfied.add(nodeId);
      const required = this.graph.nodes.get(childId).dependsOn.length;
      if (satisfied.size === required) {
        newlyReady.push(childId);
      }
    }
    return newlyReady;
  }

  markFailed(nodeId, error) {
    if (this.isTerminal(nodeId)) return [];
    this.status.set(nodeId, "failed");
    this.errors.set(nodeId, error instanceof Error ? error.message : String(error));
    return this.cascadeSkipDescendants(nodeId);
  }

  cascadeSkipDescendants(failedNodeId) {
    const skipped = [];
    const queue = [...this.graph.dependents.get(failedNodeId)];
    while (queue.length > 0) {
      const targetId = queue.shift();
      if (this.isTerminal(targetId)) continue;
      this.status.set(targetId, "skipped");
      skipped.push(targetId);
      for (const grandChild of this.graph.dependents.get(targetId)) {
        if (!this.isTerminal(grandChild)) {
          queue.push(grandChild);
        }
      }
    }
    return skipped;
  }

  cancelUnfinished() {
    for (const id of this.graph.nodes.keys()) {
      if (!this.isTerminal(id)) {
        this.status.set(id, "cancelled");
      }
    }
  }
}
