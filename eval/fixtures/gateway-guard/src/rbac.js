/**
 * Resolves effective permissions for `roleId` across multiple parent role inheritance.
 * Handles diamond inheritance and cyclic role graphs safely without infinite recursion.
 * Explicit `deny` rules on any ancestor or self remove permissions from the final set.
 */
export function resolveRolePermissions(roleDefinitions, roleId) {
  const allowed = new Set();
  const denied = new Set();
  const visited = new Set();

  function visit(currentId) {
    if (visited.has(currentId)) return;
    visited.add(currentId);
    const def = roleDefinitions[currentId];
    if (!def) return;

    for (const parentId of def.inherits ?? []) {
      visit(parentId);
    }
    for (const perm of def.allow ?? []) {
      allowed.add(perm);
    }
    for (const perm of def.deny ?? []) {
      denied.add(perm);
    }
  }

  visit(roleId);
  for (const blocked of denied) {
    allowed.delete(blocked);
  }
  return [...allowed].sort();
}
