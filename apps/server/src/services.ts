import { Context } from "cordis";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { modelAdapter } from "@forgepilot/plugin-llm-adapter";
import type { ModelConfig } from "@forgepilot/plugin-llm-adapter";
import { piTriage } from "@forgepilot/plugin-triage";
import { memoryPlugin, localEmbedding, openAIEmbedding, openPostgres, openSQLite } from "@forgepilot/plugin-memory";

// Process-scoped plugins run before any repository checkout or Docker session exists.
export async function startServices(env: NodeJS.ProcessEnv, model: ModelConfig | null, dataPath?: string, repoId?: string) {
  const mode = env.FORGEPILOT_TRIAGE_MODE ?? (model ? "pi" : "off");
  if (!["off", "pi"].includes(mode) || (mode === "pi" && !model)) {
    throw new Error("工单分析模式应为 off 或 pi，启用 pi 时请配置主模型");
  }
  const context = new Context();
  const backend = env.FORGEPILOT_MEMORY_BACKEND ?? "off";
  const provider = env.FORGEPILOT_EMBEDDING_PROVIDER ?? "local";
  if (!["off", "sqlite", "postgres"].includes(backend) || !["local", "openai"].includes(provider)) {
    throw new Error("请检查记忆存储和向量服务配置");
  }
  try {
    if (mode === "pi") {
      context.plugin(modelAdapter, { config: model });
      context.plugin(piTriage);
    }
    if (backend !== "off") {
      if (!repoId || !dataPath || !model) throw new Error("启用记忆需要真实模型，自定义仓库还需配置唯一的 repoId");
      if (backend === "postgres" && !env.FORGEPILOT_DATABASE_URL) throw new Error("请配置 FORGEPILOT_DATABASE_URL");
      const embedding = provider === "local" ? localEmbedding : openAIEmbedding({
        baseURL: env.FORGEPILOT_EMBEDDING_BASE_URL ?? "", apiKey: env.FORGEPILOT_EMBEDDING_API_KEY ?? "",
        model: env.FORGEPILOT_EMBEDDING_MODEL,
      });
      await mkdir(dataPath, { recursive: true, mode: 0o700 });
      const store = backend === "postgres" ? await openPostgres(env.FORGEPILOT_DATABASE_URL!)
        : await openSQLite(join(dataPath, "memory.sqlite"));
      context.plugin(memoryPlugin, { store, embedding });
    }
    await context.start();
    if (mode === "pi" && !context.forgeTriage) throw new Error("工单分析插件未启动");
    if (backend !== "off" && !context.forgeMemory) throw new Error("记忆插件未启动");
    return {
      triage: mode === "pi" ? context.forgeTriage : undefined,
      memory: backend === "off" ? undefined : context.forgeMemory,
      stop: () => context.stop(),
    };
  } catch (error) {
    await context.stop();
    throw error;
  }
}
