import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checked, command } from "@forgepilot/plugin-tools-sandbox";
import { loadBenchmarkTasks } from "./dataset.ts";
import { groups, readEvidence } from "./evidence.ts";
import { runIdSchema } from "./manifest.ts";
import { assessRelease, publicResults } from "./release.ts";
import { generateAblationMarkdownReport } from "./report.ts";

const { values } = parseArgs({ options: {
  "run-id": { type: "string" }, baseline: { type: "string" },
  initial: { type: "boolean", default: false }, "save-report": { type: "boolean", default: false },
  "verify-image": { type: "boolean", default: false },
} });
const root = resolve(import.meta.dirname, "..");
const runId = runIdSchema.parse(values["run-id"]);
const directory = join(root, "results", runId);
const gateFile = join(directory, "gate.json");
try {
  if (values.initial === (values.baseline !== undefined)) throw new Error("首轮用 --initial，后续用 --baseline <运行 ID>，二选一");
  const tasks = await loadBenchmarkTasks();
  const candidate = readEvidence(directory, runId, tasks, true);
  if (values["verify-image"]) {
    const signal = AbortSignal.timeout(30_000);
    const image = process.env.FORGEPILOT_SANDBOX_IMAGE || "forgepilot-sandbox:m1";
    const id = checked(await command("docker", ["image", "inspect", "--format", "{{.Id}}", image], signal), "无法读取运行镜像").trim();
    if (id !== candidate.manifest.imageId) throw new Error("当前沙箱镜像 ID 与评测镜像不同");
    const worker = checked(await command("docker", ["run", "--rm", "--pull=never", "--network=none",
      "--read-only", "--cap-drop=ALL", "--user=1000:1000", "--entrypoint=cat", id, "/opt/forgepilot/worker.mjs"],
      signal, undefined, "file"), "无法校验镜像内的 Worker");
    if (worker !== readFileSync(join(root, "../docker/sandbox-worker.mjs"), "utf8")) {
      throw new Error("镜像内的 Worker 与当前源码不符，请重建镜像并重新评测");
    }
  }
  const prior = values.initial ? null : runIdSchema.parse(values.baseline);
  const baseline = prior ? readEvidence(join(root, "results", prior), prior, tasks, false) : null;
  const release = assessRelease(candidate, tasks, baseline);
  const json = JSON.stringify(publicResults(candidate, release), null, 2) + "\n";
  const markdown = generateAblationMarkdownReport({ runId, tasks, groups, ...candidate, release });
  writeFileSync(gateFile, json);
  writeFileSync(join(directory, "report.md"), markdown);
  if (values["save-report"]) {
    const reports = join(root, "reports");
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(reports, runId + ".md"), markdown);
    writeFileSync(join(reports, runId + ".json"), json);
  }
  console.log("评测门禁 " + release.decision + " · " + runId);
  for (const check of release.checks) {
    console.log((check.pass ? "[通过] " : "[阻断] ") + check.name + " · " + check.value.toFixed(4) + " / " + check.threshold);
  }
  if (release.decision !== "PASS") process.exitCode = 1;
} catch (error) {
  const reason = error instanceof Error ? error.message : "无法核实运行证据";
  if (existsSync(directory)) writeFileSync(gateFile, JSON.stringify({ runId, decision: "BLOCK", reason }, null, 2) + "\n");
  console.error("评测门禁 BLOCK · " + reason);
  process.exitCode = 1;
}
