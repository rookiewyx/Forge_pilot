import { createAssistantMessageEventStream, createModels, createProvider } from "@earendil-works/pi-ai";
import type { AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { demoDescription } from "@forgepilot/core-contracts";
import type { IModelAdapter } from "@forgepilot/core-contracts";
import type { Context } from "cordis";

type ModelRuntime = ReturnType<typeof createModels>;
export type ForgeModel = IModelAdapter<Model<"openai-completions">, ModelRuntime["streamSimple"]>;
export interface ModelConfig { id: string; baseURL: string; apiKey?: string }

declare module "cordis" {
  interface Context { forgeModel: ForgeModel }
}

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function demoStream(model: Parameters<ForgeModel["stream"]>[0], context: TranscriptContext) {
  const user = context.messages.find((message) => message.role === "user");
  const content = user?.content;
  const text = typeof content === "string" ? content : content?.filter((item) => item.type === "text")
    .map((item) => item.text).join("");
  if (text !== demoDescription) throw new Error("示例模型只处理内置运费缺陷");
  const completed = context.messages.filter((message) => message.role === "toolResult").length;
  const calls = [
    ["search_code", { query: "freeShippingThreshold" }],
    ["read_file", { path: "src/shipping.js" }],
    ["replace_text", {
      path: "src/shipping.js",
      before: "subtotalCents > freeShippingThreshold",
      after: "subtotalCents >= freeShippingThreshold",
    }],
    ["run_tests", {}],
  ] as const;
  const call = calls[completed];
  const message: AssistantMessage = {
    role: "assistant",
    content: call
      ? [{ type: "toolCall", id: `demo-${completed}`, name: call[0], arguments: call[1] }]
      : [{ type: "text", text: "已调整免运费阈值比较符，并调用回归测试。" }],
    api: model.api, provider: model.provider, model: model.id,
    stopReason: call ? "toolUse" : "stop",
    usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
    timestamp: Date.now(),
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "start", partial: message });
  stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
  return stream;
}

export function modelAdapter(ctx: Context, { config }: { config: ModelConfig | null }): void {
  const baseUrl = config?.baseURL ?? "http://127.0.0.1";
  const isOfficialOpenAI = /(^|\.)api\.openai\.com$/i.test(new URL(baseUrl).hostname);
  const model: ForgeModel["model"] = {
    id: config?.id ?? "shipping-demo",
    name: config?.id ?? "运费缺陷演示",
    provider: "forgepilot",
    api: "openai-completions",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost,
    contextWindow: 65_536,
    maxTokens: 4_096,
    ...(isOfficialOpenAI ? {} : {
      compat: { supportsStore: false, maxTokensField: "max_tokens" },
    }),
  };
  if (!config) {
    ctx.set("forgeModel", { model, stream: demoStream } satisfies ForgeModel);
    return;
  }
  const models = createModels();
  models.setProvider(createProvider({
    id: model.provider,
    models: [model],
    auth: { apiKey: { name: "ForgePilot", resolve: async () => ({
      auth: { apiKey: config.apiKey || "forgepilot" },
    }) } },
    api: openAICompletionsApi(),
  }));
  ctx.set("forgeModel", { model, stream: models.streamSimple.bind(models) } satisfies ForgeModel);
}
