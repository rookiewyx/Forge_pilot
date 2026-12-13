import { createAssistantMessageEventStream, createModels, createProvider } from "@earendil-works/pi-ai";
import type { AssistantMessage, AssistantMessageEvent, Model, TranscriptContext } from "@earendil-works/pi-ai";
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

const transientErrorPattern = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR|socket hang up|fetch failed|Connection error|network error|Premature close|\b(429|502|503|504)\b|rate limit|overloaded|temporarily unavailable/i;

export function isTransientModelError(message: string | undefined | null): boolean {
  return Boolean(message && transientErrorPattern.test(message));
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function wrapStreamWithTransientRetry(
  baseStream: ForgeModel["stream"],
  { maxAttempts = 4, baseDelayMs = 1_500 }: { maxAttempts?: number; baseDelayMs?: number } = {},
): ForgeModel["stream"] {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error("模型重试次数必须为正整数");
  return (activeModel, context, options) => {
    const out = createAssistantMessageEventStream();
    const failure = (cause: unknown): AssistantMessageEvent => {
      const reason = options?.signal?.aborted ? "aborted" : "error";
      return { type: "error", reason, error: {
        role: "assistant", content: [], model: activeModel.id, provider: activeModel.provider, api: activeModel.api,
        stopReason: reason, errorMessage: cause instanceof Error ? cause.message : String(cause),
        usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } }, timestamp: Date.now(),
      } };
    };
    void (async () => {
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const buffered: AssistantMessageEvent[] = [];
        try {
          options?.signal?.throwIfAborted();
          const candidate = baseStream(activeModel, context, { maxRetries: 2, ...options });
          for await (const event of candidate) {
            buffered.push(event);
            if (event.type === "done" || event.type === "error") break;
          }
          const last = buffered.at(-1);
          if (last?.type !== "done" && last?.type !== "error") throw new Error("Premature close of model stream");
        } catch (cause) {
          buffered.length = 0;
          buffered.push(failure(cause));
        }
        const terminal = buffered.at(-1);
        const errorMessage = terminal?.type === "error" ? terminal.error.errorMessage : undefined;
        const canRetry = terminal?.type === "error"
          && !options?.signal?.aborted
          && attempt + 1 < maxAttempts
          && isTransientModelError(errorMessage);

        if (canRetry) {
          try {
            await abortableDelay(Math.min(baseDelayMs * (2 ** attempt), 10_000), options?.signal);
            continue;
          } catch (cause) {
            out.push(failure(cause));
            return;
          }
        }

        for (const event of buffered) {
          out.push(event);
        }
        return;
      }
    })().catch((cause) => out.push(failure(cause)));
    return out;
  };
}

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
  const resilientStream = wrapStreamWithTransientRetry(models.streamSimple.bind(models));
  ctx.set("forgeModel", { model, stream: resilientStream } satisfies ForgeModel);
}
