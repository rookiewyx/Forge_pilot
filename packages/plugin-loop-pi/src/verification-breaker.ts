import { createHash } from "node:crypto";
import type { VerificationResult } from "@forgepilot/core-contracts";

export function createVerificationBreaker(limit: number) {
  let previous: string | undefined;
  let repeats = 0;
  return (result: VerificationResult): boolean => {
    if (result.exitCode === 0) {
      previous = undefined;
      repeats = 0;
      return false;
    }
    const normalized = result.summary
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/^.*(?:duration_ms|# duration|\btime elapsed\b).*$/gim, "")
      .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z?\b/g, "<timestamp>")
      .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds)\b/gi, "<duration>")
      .replace(/:\d+:\d+\b/g, ":<location>")
      .replace(/\s+/g, " ").trim();
    const fingerprint = createHash("sha256").update(`${result.exitCode}: ${normalized}`).digest("hex");
    repeats = previous === fingerprint ? repeats + 1 : 1;
    previous = fingerprint;
    return repeats >= limit;
  };
}
