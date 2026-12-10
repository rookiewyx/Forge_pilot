export function buildDagGraph(nodeSpecs) {
  const nodes = new Map();
  const dependents = new Map();
  const inDegree = new Map();

  for (const spec of nodeSpecs) {
    if (nodes.has(spec.id)) {
      throw new Error(`Duplicate node id: ${spec.id}`);
    }
    const deps = [...new Set(spec.dependsOn ?? [])];
    nodes.set(spec.id, { ...spec, dependsOn: deps });
    dependents.set(spec.id, []);
    inDegree.set(spec.id, deps.length);
  }

  for (const [id, spec] of nodes) {
    for (const depId of spec.dependsOn) {
      if (!nodes.has(depId)) {
        throw new Error(`Node ${id} depends on unknown node ${depId}`);
      }
      dependents.get(depId).push(id);
    }
  }

  // Kahn's algorithm cycle check
  const tempDegree = new Map(inDegree);
  const queue = [];
  for (const [id, deg] of tempDegree) {
    if (deg === 0) queue.push(id);
  }
  let visitedCount = 0;
  while (queue.length > 0) {
    const current = queue.shift();
    visitedCount += 1;
    for (const childId of dependents.get(current)) {
      const next = tempDegree.get(childId) - 1;
      tempDegree.set(childId, next);
      if (next === 0) queue.push(childId);
    }
  }
  if (visitedCount !== nodes.size) {
    throw new Error("Cycle detected in workflow DAG");
  }

  return { nodes, dependents, inDegree };
}
