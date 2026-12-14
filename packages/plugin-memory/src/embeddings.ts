import { createHash } from "node:crypto";
import type { IEmbeddingProvider } from "@forgepilot/core-contracts";
import { z } from "zod";

const dimensions = 1536;

// Deterministic lexical baseline for offline use. No weights, server or network.
export const localEmbedding: IEmbeddingProvider = {
  id: "local-ngram-v1", dimensions,
  async embed(text, signal) {
    signal.throwIfAborted();
    const counts = new Array<number>(dimensions).fill(0);
    const parts = text.normalize("NFKC").toLowerCase().match(/[a-z0-9_]+|[\p{Script=Han}]+/gu) ?? [];
    const add = (key: string) => {
      const digest = createHash("sha256").update(key).digest();
      counts[digest.readUInt32LE() % dimensions]++;
    };
    for (const part of parts) {
      add(part);
      if (/\p{Script=Han}/u.test(part)) {
        const chars = [...part];
        for (let i = 1; i < chars.length; i++) add(chars[i - 1] + chars[i]);
      }
    }
    return counts;
  },
};

export function openAIEmbedding(options: {
  baseURL: string; apiKey: string; model?: string;
}): IEmbeddingProvider {
  const url = new URL(options.baseURL);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
    url.username || url.password || url.search || url.hash || !options.apiKey.trim()) {
    throw new Error("请设置独立的向量 API 密钥以及不含凭据的 HTTPS 服务地址");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/embeddings";
  const model = options.model?.trim() || "text-embedding-3-small";
  const namespace = createHash("sha256").update(url.href + "\n" + model).digest("hex");
  const schema = z.object({ data: z.tuple([z.object({ embedding: z.array(z.number()).length(dimensions) })]) });
  return {
    id: "openai-compatible-v1-" + namespace, dimensions,
    async embed(input, signal) {
      const response = await fetch(url, { method: "POST", signal, redirect: "error",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + options.apiKey },
        body: JSON.stringify({ model, input, encoding_format: "float" }) });
      if (!response.ok) throw new Error("向量服务不可用");
      const parsed = schema.safeParse(await response.json());
      if (!parsed.success) throw new Error("向量服务应返回单个 1536 维向量");
      return parsed.data.data[0].embedding;
    },
  };
}

export async function normalized(provider: IEmbeddingProvider, text: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const vector = await provider.embed(text, signal);
  signal.throwIfAborted();
  if (vector.length !== provider.dimensions || vector.some((value) => !Number.isFinite(value))) {
    throw new Error("向量维数或数值无效");
  }
  const length = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!length || !Number.isFinite(length)) throw new Error("向量长度无效");
  return vector.map((value) => value / length);
}
