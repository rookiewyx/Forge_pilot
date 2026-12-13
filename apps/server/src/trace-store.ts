import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { guardrailKinds, indexedCommitPattern } from "@forgepilot/core-contracts";
import type { TraceEntry, TraceEvent } from "@forgepilot/core-contracts";

const id = z.uuid();
const status = z.enum(["queued", "running", "succeeded", "failed", "cancelled", "interrupted"]);
const eventType = z.enum(["status", "model_request", "model_response", "tool_call", "tool_result", "verification", "guardrail", "review_decision"]);
const evidence = z.object({
  kind: z.enum(["build", "test", "lint"]),
  command: z.tuple([z.string()]).rest(z.string()),
  exitCode: z.number().int(),
  durationMs: z.number().int().nonnegative(),
  summary: z.string(),
});
const indexedHit = z.object({
  repo: z.string(), commit: z.string().regex(indexedCommitPattern), filePath: z.string(),
  line: z.number().int().positive(), snippet: z.string(), kind: z.enum(["definition", "import", "call"]).optional(),
});
export const reviewDecisionInput = z.strictObject({
  status: z.enum(["approved", "rejected"]), note: z.string().trim().max(2000).optional(),
});
export const reviewDecisionSchema = reviewDecisionInput.extend({ reviewer: z.string(), decidedAt: z.iso.datetime() });
const result = z.object({
  summary: z.string(),
  diff: z.string(),
  reviewCard: z.object({
    intent: z.string(),
    changes: z.array(z.object({
      kind: z.enum(["source", "configuration", "documentation", "tests"]),
      files: z.array(z.string()),
    })),
    baseline: evidence,
    final: z.array(evidence).min(1),
    impacts: z.array(z.object({ symbol: z.string(), definitions: z.array(indexedHit), callers: z.array(indexedHit) })).optional(),
    impactNotice: z.string().optional(),
    decision: reviewDecisionSchema.optional(),
  }).optional(),
});
export const taskAccessSchema = z.object({ teamId: z.string(), userId: z.string(), repos: z.array(z.string()) });
export const taskSpecSchema = z.object({ id, repo: z.string(), description: z.string(), access: taskAccessSchema.optional() });

const sequence = z.number().int().positive();
const fields = { id: sequence, title: z.string(), detail: z.string().optional(), status: status.optional() };
export const traceEventV1Schema = z.object({
  ...fields,
  schemaVersion: z.literal(1),
  taskId: id,
  timestamp: z.iso.datetime(),
  step: sequence.nullable(),
  eventType,
  toolSucceeded: z.boolean().optional(),
  verificationKind: evidence.shape.kind.optional(),
  guardrailKind: z.enum(guardrailKinds).optional(),
  reference: z.object({ repo: z.string(), filePath: z.string(), hasContent: z.boolean() }).optional(),
  modelError: z.boolean().optional(),
  toolName: z.string().nullable(),
  input: z.json(),
  outputTokens: z.number().int().nonnegative().nullable(),
  totalTokens: z.number().int().nonnegative().nullable(),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  result: result.optional(),
});
const legacy = z.object({ ...fields, kind: eventType, time: z.iso.datetime() });

export interface TraceStore {
  taskIds(): string[];
  read(taskId: string): TraceEvent[];
  append(event: TraceEvent): void;
}

export function traceEvent(taskId: string, id: number, entry: TraceEntry): TraceEvent {
  return {
    ...entry, schemaVersion: 1, id, taskId, timestamp: new Date().toISOString(),
    step: entry.step ?? null, toolName: entry.toolName ?? null, input: entry.input ?? null,
    outputTokens: entry.outputTokens ?? null, totalTokens: entry.totalTokens ?? null,
    exitCode: entry.exitCode ?? null, durationMs: entry.durationMs ?? null,
  };
}

export class JsonlTraceStore implements TraceStore {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  private path(taskId: string) {
    return join(this.directory, id.parse(taskId) + ".jsonl");
  }

  taskIds(): string[] {
    return readdirSync(this.directory, { withFileTypes: true })
      .filter((file) => file.isFile() && file.name.endsWith(".jsonl") && id.safeParse(file.name.slice(0, -6)).success)
      .map((file) => file.name.slice(0, -6));
  }

  read(taskId: string): TraceEvent[] {
    let contents: string;
    try {
      contents = readFileSync(this.path(taskId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const events: TraceEvent[] = [];
    for (const line of contents.split("\n")) {
      if (!line.trim()) continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      const current = traceEventV1Schema.safeParse(row);
      if (current.success) {
        if (current.data.taskId === taskId && current.data.id > (events.at(-1)?.id ?? 0)) events.push(current.data);
        continue;
      }
      const old = legacy.safeParse(row);
      if (!old.success || old.data.id <= (events.at(-1)?.id ?? 0)) continue;
      const { time, kind, ...entry } = old.data;
      const exitCode = kind === "verification" ? entry.title.match(/退出码 (\d+)$/)?.[1] : undefined;
      events.push({
        ...traceEvent(taskId, entry.id, { ...entry, eventType: kind,
          exitCode: exitCode === undefined ? null : Number(exitCode) }),
        timestamp: time,
      });
    }
    return events;
  }

  append(event: TraceEvent): void {
    const encoded = JSON.stringify(traceEventV1Schema.parse(event));
    const file = openSync(this.path(event.taskId), "a+", 0o600);
    try {
      const size = fstatSync(file).size;
      const lastByte = Buffer.alloc(1);
      if (size) readSync(file, lastByte, 0, 1, size - 1);
      const prefix = size && lastByte[0] !== 10 ? "\n" : "";
      appendFileSync(file, prefix + encoded + "\n");
    } finally {
      closeSync(file);
    }
  }
}
