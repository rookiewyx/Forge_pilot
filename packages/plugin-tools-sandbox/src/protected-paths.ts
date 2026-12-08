import { posix } from "node:path";

export function isProtectedPath(path: string, patterns: readonly string[]): boolean {
  const normalized = path.toLowerCase();
  if (/(^|\/)(tests?|__tests__)(\/|$)|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|_test\.[^/]+$/.test(normalized)) return true;
  if (/(^|\/)(package\.json|package-lock\.json|\.npmrc|forgepilot\.config\.json|conftest\.py|pytest\.ini|pyproject\.toml|jest\.config\.[^/]+|vitest\.config\.[^/]+)$/.test(normalized)) return true;
  return patterns.some((pattern) => {
    const glob = pattern.toLowerCase().replace(/\/$/, "");
    return normalized === glob || normalized.startsWith(glob + "/") || posix.matchesGlob(normalized, glob);
  });
}

export function assertPatchAllowed(path: string, before: string, after: string, protectedPaths: readonly string[]): void {
  if (!before || before.length > 8_000 || after.length > 8_000 || before === after) {
    throw new Error("替换必须包含不同的原文和新文本，且各不超过 8000 字符");
  }
  if (path.split("/").some((part) => !part || part === "." || part === "..") || /[\\:\u0000-\u001f]/.test(path)) {
    throw new Error("需要合法的仓库相对路径");
  }
  if (isProtectedPath(path, protectedPaths)) {
    throw new Error("修复任务禁止修改测试和测试入口配置");
  }
}
