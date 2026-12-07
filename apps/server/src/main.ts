import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createApp } from "./app.ts";
import { runWithDocker } from "./harness.ts";
import type { ProjectConfig } from "./harness.ts";
import { loadProjectConfig } from "./project-config.ts";

const root = resolve(import.meta.dirname, "../../..");
const env = process.env;
const baseURL = env.FORGEPILOT_MODEL_BASE_URL;
const modelId = env.FORGEPILOT_MODEL_ID;
const repoPath = env.FORGEPILOT_REPO_PATH;
if (Boolean(baseURL) !== Boolean(modelId) || (repoPath && !modelId)) {
  throw new Error("请同时配置 FORGEPILOT_MODEL_BASE_URL 和 FORGEPILOT_MODEL_ID。自定义仓库需要真实模型。");
}
if (baseURL && !["http:", "https:"].includes(new URL(baseURL).protocol)) {
  throw new Error("模型地址应使用 HTTP 或 HTTPS");
}
const policy = await loadProjectConfig(resolve(env.FORGEPILOT_CONFIG_PATH || join(root, "forgepilot.config.json")));
const project: ProjectConfig = {
  repo: repoPath ? policy.repoId ?? "local-repository" : "shipping-example",
  repoPath: repoPath ? resolve(repoPath) : undefined,
  examplePath: join(root, "examples", "shipping-bug"),
  workPath: join(root, ".forgepilot", "work"),
  image: env.FORGEPILOT_SANDBOX_IMAGE || "forgepilot-sandbox:m1",
  model: baseURL && modelId ? { id: modelId, baseURL, apiKey: env.FORGEPILOT_MODEL_API_KEY } : null,
  policy,
  indexApiKey: env.FORGEPILOT_INDEX_API_KEY,
};
const webPath = join(root, "apps", "web", "dist");
await access(join(webPath, "index.html")).catch(() => { throw new Error("请先运行 npm run build"); });
const app = createApp({
  repo: project.repo, webPath, demo: !project.model,
  policy: project.policy,
  tracePath: join(root, ".forgepilot", "traces"), run: runWithDocker(project),
});
const address = await app.listen({ port: Number(env.FORGEPILOT_PORT || 4310), host: "127.0.0.1" });
console.log(`ForgePilot · ${address}`);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close().catch((error) => { console.error(error); process.exitCode = 1; }));
}
