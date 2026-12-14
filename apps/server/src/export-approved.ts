import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { AuthContext } from "@forgepilot/core-contracts";
import { approvedExample } from "@forgepilot/plugin-memory";
import { createTeamAuth, localAuth } from "./team-auth.ts";
import { loadProjectConfig } from "./project-config.ts";
import { JsonlTraceStore, reviewDecisionSchema, taskSpecSchema } from "./trace-store.ts";
import type { TraceStore } from "./trace-store.ts";
import { describeTask, restoreTriage } from "./triage-workflow.ts";

// Read only. Replaying a workbench session here could interrupt an active task.
export function* approvedRows(store: TraceStore, repo: string, auth: AuthContext) {
  if (!auth.canReview || !auth.allowedRepos.includes(repo)) throw new Error("当前身份无权导出评审样本");
  for (const id of store.taskIds().sort()) {
    const events = store.read(id);
    if (events[0]?.status !== "queued" || events.some((event, index) => event.id !== index + 1)) continue;
    const spec = taskSpecSchema.safeParse(events[0].input).data;
    const scope = spec?.access;
    if (!scope || scope.workspaceKey || spec.id !== id || spec.repo !== repo || scope.teamId !== auth.teamId ||
      !scope.repos.includes(repo) || !scope.repos.every((name) => auth.allowedRepos.includes(name))) continue;
    const last = events.findLast((event) => event.status);
    const decisions = events.filter((event) => event.eventType === "review_decision");
    if (last?.status !== "succeeded" || !last.result?.reviewCard ||
      decisions.length !== 1 || decisions[0].id <= last.id) continue;
    const decision = reviewDecisionSchema.safeParse(decisions[0].input).data;
    if (decision?.status !== "approved") continue;
    const analysis = restoreTriage(events);
    if (!analysis && events.some((event) => event.eventType === "triage_result")) continue;
    const example = approvedExample(describeTask(spec, analysis?.answers ?? {}), {
      ...last.result, reviewCard: { ...last.result.reviewCard, decision },
    });
    if (example) yield { version: 1, ...example, needsHumanReview: true };
  }
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, "../../..");
  const env = process.env;
  const policy = await loadProjectConfig(resolve(env.FORGEPILOT_CONFIG_PATH || join(root, "forgepilot.config.json")));
  const repo = policy.repoId;
  if (!repo || !env.FORGEPILOT_REPO_PATH || repo === "shipping-example") {
    throw new Error("只导出已配置 repoId 的真实项目，请核对项目配置");
  }
  const teams = createTeamAuth(policy.teams, localAuth(repo, policy), env);
  const viewer = teams.authenticate({ headers: {
    "x-forgepilot-team": env.FORGEPILOT_EXPORT_TEAM,
    authorization: env.FORGEPILOT_EXPORT_TOKEN ? "Bearer " + env.FORGEPILOT_EXPORT_TOKEN : undefined,
  } });
  if (!viewer) throw new Error("请设置有效的 FORGEPILOT_EXPORT_TEAM 和 FORGEPILOT_EXPORT_TOKEN");
  const directory = join(root, ".forgepilot", "exports");
  const store = new JsonlTraceStore(join(root, ".forgepilot", "traces"));
  const path = join(directory, "approved-" + randomUUID() + ".jsonl");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let count = 0;
  function* rows() {
    for (const row of approvedRows(store, repo!, viewer!)) {
      count++;
      yield JSON.stringify(row) + "\n";
    }
  }
  await writeFile(path, rows(), { flag: "wx", mode: 0o600 });
  console.log("已导出 " + count + " 条候选，仍需人工核对与脱敏。文件位于 " + path);
}
