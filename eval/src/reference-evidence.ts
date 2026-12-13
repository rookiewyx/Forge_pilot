import type { TraceEntry } from "@forgepilot/core-contracts";

export function referenceEvidence(events: readonly TraceEntry[], repo: string, filePath: string) {
  let referenceFound = false;
  let referenceRead = false;
  for (const event of events) {
    if (event.eventType !== "tool_result" || event.toolSucceeded === false) continue;
    if (event.toolName === "read_reference_file" && event.reference) {
      referenceRead ||= event.reference.repo === repo && event.reference.filePath === filePath && event.reference.hasContent;
      continue;
    }
    if (!event.detail) continue;
    if (event.toolName === "read_reference_file") {
      // Compatibility with traces recorded before structured reference metadata.
      const header = event.detail.split("\n", 1)[0];
      referenceRead ||= header.startsWith("[跨仓只读参考：" + repo + "@")
        && header.includes(" · " + filePath + " |") && /^\d+ \| .*\S/m.test(event.detail);
    } else if (event.toolName === "trace_impact" || event.toolName === "search_code") {
      try {
        const output = JSON.parse(event.detail);
        const hits = Array.isArray(output) ? output : output?.definitions;
        referenceFound ||= Array.isArray(hits) && hits.slice(0, 5).some((hit) => hit?.repo === repo && hit.filePath === filePath);
      } catch { /* Failed tool results contain text instead of JSON. */ }
    }
  }
  return { referenceFound, referenceRead };
}
