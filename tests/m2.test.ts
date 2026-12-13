import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { Context } from "cordis";
import type { TraceEntry } from "@forgepilot/core-contracts";
import { enterpriseRetriever } from "@forgepilot/plugin-retriever-enterprise";
import { checked, command, DockerWorkspace } from "@forgepilot/plugin-tools-sandbox";
import { createApp } from "../apps/server/src/app.ts";
import { runWithDocker } from "../apps/server/src/harness.ts";
import type { TaskRun } from "../apps/server/src/harness.ts";
import { parseProjectConfig } from "../apps/server/src/project-config.ts";
import { collectReviewImpact } from "../apps/server/src/review-impact.ts";
import { buildScriptedModel } from "../eval/src/smoke-models.ts";
import { indexRepositories } from "../services/code-index-service/src/indexer.ts";
import { createCodeIndexApp } from "../services/code-index-service/src/server.ts";
import { CodeIndexStore } from "../services/code-index-service/src/store.ts";

const signal = () => AbortSignal.timeout(15_000);
async function git(path: string, ...args: string[]): Promise<string> {
  return checked(await command("git", ["-C", path, ...args], signal()), "准备测试仓库");
}
async function commit(path: string) {
  await git(path, "add", "--all");
  await git(path, "-c", "user.name=ForgePilot", "-c", "user.email=forgepilot@example.invalid",
    "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "Index test snapshot");
}
async function seed(path: string, name: string, sources: Record<string, string>): Promise<string> {
  await mkdir(path, { recursive: true });
  for (const [file, content] of Object.entries({ "package.json": JSON.stringify({ name }), ...sources })) {
    await mkdir(dirname(join(path, file)), { recursive: true });
    await writeFile(join(path, file), content);
  }
  await git(path, "init", "--quiet");
  await commit(path);
  return (await git(path, "rev-parse", "HEAD")).trim();
}

test("committed snapshots support bounded search, AST impact and authorized paginated reads", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-m2-index-"));
  const provider = join(tmp.path, "pricing");
  const consumer = join(tmp.path, "checkout");
  const privatePath = join(tmp.path, "private");
  const policyPath = "src/prices.ts";
  const priceSource = [
    "export function calculateFee(cents: number) {",
    "  return cents + 1200;",
    "}",
    "export const deliveryCurrency = 'CNY';",
    "function calculateRemote() {",
    "  return 400;",
    "}",
    "export { calculateRemote as remoteSurcharge };",
    ...Array.from({ length: 240 }, (_, i) => "// policy note " + (i + 1)),
  ].join("\n");
  const providerCommit = await seed(provider, "@demo/pricing", { [policyPath]: priceSource });
  await seed(consumer, "@demo/checkout", { "src/handler.tsx": [
    "import { calculateFee as fee } from '@demo/pricing';",
    "import * as prices from '@demo/pricing';",
    "import { calculateFee } from '@different/kit';",
    "const comment = 'fee(0)'; // prices.calculateFee(99)",
    "export const call = (price: number) => fee(price);",
    "export const viaNamespace = () => prices.calculateFee(100);",
    "export function useLocal(fee: () => number) { return fee(); }",
    "export function other() { return calculateFee(1); }",
    "const Example = () => <div>{prices.calculateFee(5)}</div>;",
  ].join("\n") });
  await seed(privatePath, "@demo/private", { "secret.js":
    "import { calculateFee } from '@demo/pricing';\nexport const privateFee = calculateFee(888);" });
  await writeFile(join(provider, policyPath), priceSource + "\n// UncommittedOnly");
  const repositories = [
    { id: "demo/pricing", path: provider },
    { id: "demo/checkout", path: consumer },
    { id: "demo/private", path: privatePath },
  ];
  const allowed = ["demo/pricing", "demo/checkout"];
  const store = new CodeIndexStore(join(tmp.path, "index.db"));
  const api = createCodeIndexApp({ store, allowedRepos: allowed, apiKey: "index-test-key" });
  const post = (url: string, payload: object, credential = "index-test-key") =>
    api.inject({ method: "POST", url, payload, headers: { authorization: "Bearer " + credential } });
  try {
    assert.ok((await indexRepositories(store, repositories)).every((result) => result.files === 2));
    assert.equal((await post("/search", { query: "calculateFee", repos: allowed }, "wrong")).statusCode, 401);
    const search = await post("/search", { query: "culateF", repos: [...allowed, "demo/private"] });
    assert.equal(search.statusCode, 200);
    const hits = search.json().hits as { repo: string; commit: string }[];
    assert.equal(new Set(hits.map((hit) => hit.repo)).size, 2);
    assert.ok(hits.every((hit) => allowed.includes(hit.repo)));
    assert.ok(hits.some((hit) => hit.repo === "demo/pricing" && hit.commit === providerCommit));
    assert.deepEqual((await post("/search", { query: "UncommittedOnly", repos: allowed })).json(), { hits: [] });
    assert.deepEqual((await post("/search", { query: "%", repos: allowed })).json(), { hits: [] });
    assert.deepEqual((await post("/search", { query: '" OR other', repos: allowed })).json(), { hits: [] });

    const impact = await post("/impact", { symbol: "calculateFee", definingRepo: "demo/pricing", repos: [...allowed, "demo/private"] });
    assert.equal(impact.statusCode, 200);
    const graph = impact.json();
    assert.deepEqual(graph.definitions.map((hit: { repo: string; line: number }) => [hit.repo, hit.line]), [["demo/pricing", 1]]);
    assert.deepEqual(graph.callers.filter((hit: { kind: string }) => hit.kind === "call")
      .map((hit: { repo: string; line: number }) => [hit.repo, hit.line]),
    [["demo/checkout", 5], ["demo/checkout", 6], ["demo/checkout", 9]]);
    assert.equal((await post("/impact", { symbol: "calculateFee", definingRepo: "demo/pricing", repos: ["demo/checkout"] })).statusCode, 403);

    const change = { repo: "demo/pricing", commit: providerCommit,
      changes: [{ filePath: policyPath, startLine: 2, endLine: 2 }], repos: allowed };
    const changes = await post("/impact", change);
    assert.equal(changes.statusCode, 200);
    assert.equal(changes.json().impacts[0].symbol, "calculateFee");
    const aliasChange = await post("/impact", { ...change, changes: [{ filePath: policyPath, startLine: 6, endLine: 6 }] });
    assert.equal(aliasChange.json().impacts[0].symbol, "remoteSurcharge");
    assert.equal((await post("/impact", { ...change, commit: "0".repeat(40) })).statusCode, 409);

    const read = { repo: "demo/pricing", filePath: policyPath, commit: providerCommit, repos: allowed };
    assert.equal((await post("/file", { ...read, repo: "demo/private", repos: ["demo/private"] })).statusCode, 403);
    assert.equal((await post("/file", { ...read, filePath: "../package.json" })).statusCode, 400);
    assert.equal((await post("/file", { ...read, startLine: 3, endLine: 2 })).statusCode, 400);
    const page = await post("/file", { ...read, startLine: 2, endLine: 3 });
    assert.equal(page.statusCode, 200);
    assert.match(page.json().text, /2 \|   return cents \+ 1200;\n3 \| \}/);
    assert.match(page.json().text, /startLine=4/);

    assert.ok((await indexRepositories(store, repositories)).every((result) => result.files === null));
    await writeFile(join(provider, policyPath), "export const revised = 'replacement';\n");
    await commit(provider);
    await indexRepositories(store, repositories.slice(0, 1));
    assert.equal((await post("/file", read)).statusCode, 404);
    assert.deepEqual((await post("/search", { query: "calculateFee", repos: ["demo/pricing"] })).json(), { hits: [] });
    assert.equal((await post("/search", { query: "replacement", repos: ["demo/pricing"] })).json().hits.length, 1);
    await assert.rejects(store.replaceRepository({ repo: "demo/pricing", commit: "b".repeat(40), packageName: "@demo/pricing" },
      (async function* () { throw new Error("index interrupted"); })()), /index interrupted/);
    assert.equal((await post("/search", { query: "replacement", repos: ["demo/pricing"] })).json().hits.length, 1);
  } finally {
    await api.close();
    store.close();
  }
});

test("review impact stays on the changed module and distinguishes insertions inside and between exports", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-m2-impact-"));
  const repo = "demo/app";
  const filePath = "src/b.ts";
  const commit = await seed(tmp.path, "@demo/app", {
    "src/a.ts": "export default function A() { return 1; }",
    [filePath]: "export default function B() {\n  return 2;\n}\nexport const price = 3;\n",
    "src/ui.ts": "import A from './a';\nimport B from './b';\nA();\nB();",
    "src/ambiguous.ts": "import App from '@demo/app';\nApp();",
  });
  const store = new CodeIndexStore(":memory:");
  const api = createCodeIndexApp({ store, allowedRepos: [repo], apiKey: "index-test" });
  const ctx = new Context();
  const auth = { userId: "u", teamId: "demo", allowedRepos: [repo], canWriteCode: true, canRunShell: true };
  const workspace = new DockerWorkspace(repo, signal());
  async function review(header: string) {
    workspace.diff = async () => header + "\n+extra();\n";
    return collectReviewImpact(ctx.forgeRetriever, workspace, commit, [filePath], auth, signal());
  }
  try {
    await indexRepositories(store, [{ id: repo, path: tmp.path }]);
    const address = await api.listen({ host: "127.0.0.1", port: 0 });
    ctx.plugin(enterpriseRetriever, { repo, searchUrl: address + "/search", apiKey: "index-test", signal: signal() });
    await ctx.start();
    const changed = (await review("@@ -2 +2 @@")).impacts!;
    assert.deepEqual(changed.map(({ symbol }) => symbol), ["default"]);
    assert.deepEqual(changed[0].definitions.map((hit) => hit.filePath), [filePath]);
    assert.deepEqual(changed[0].callers.map((hit) => [hit.filePath, hit.line]), [["src/ui.ts", 4], ["src/ui.ts", 2]]);
    const both = store.traceChanges(repo, commit, ["src/a.ts", filePath].map((filePath) =>
      ({ filePath, startLine: 1, endLine: 1 })), [repo]);
    assert.deepEqual(both?.[0].definitions.map((hit) => hit.filePath), ["src/a.ts", filePath]);
    assert.deepEqual((await review("@@ -1,0 +2 @@")).impacts, changed);
    assert.deepEqual(await review("@@ -0,0 +1 @@"), {});
    for (const header of ["@@ -3,0 +4 @@", "@@ -4,0 +5 @@"]) {
      assert.deepEqual((await review(header)).impacts, [], header);
    }
  } finally {
    await ctx.stop();
    await api.close();
    store.close();
  }
});

test("retriever rejects out-of-scope responses, pins references, and caps the HTTP body", async (t) => {
  const commit = "8".repeat(40);
  const hit = { commit, filePath: "src/rules.ts", line: 2, snippet: "policy", repo: "company/rules" };
  let oversized = false;
  const request = t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.redirect, "error");
    const body = JSON.parse(init!.body as string);
    assert.deepEqual(body.repos, ["company/app", "company/rules"]);
    if (String(url).endsWith("/impact")) {
      return Response.json({ symbol: body.symbol, definitions: [
        hit, { ...hit, repo: "company/secret" },
      ], callers: [{ ...hit, repo: "company/secret" }] });
    }
    if (oversized) return new Response("x".repeat(64_001));
    return Response.json({ repo: hit.repo, filePath: hit.filePath, commit: "9".repeat(40), text: "another revision" });
  });
  const auth = { userId: "reviewer", teamId: "demo", allowedRepos: ["company/app", "company/rules"], canWriteCode: true, canRunShell: true };
  const ctx = new Context();
  ctx.plugin(enterpriseRetriever, { repo: "company/app", searchUrl: "https://index.example.invalid/v1/search", signal: signal() });
  await ctx.start();
  try {
    await assert.rejects(ctx.forgeRetriever.readReferenceFile!("company/secret", hit.filePath, auth), /没有目标仓库/);
    assert.equal(request.mock.callCount(), 0);
    assert.deepEqual(await ctx.forgeRetriever.traceImpact!("rule", auth, "company/rules"),
      { symbol: "rule", definitions: [hit], callers: [] });
    await assert.rejects(ctx.forgeRetriever.readReferenceFile!(hit.repo, hit.filePath, auth, {}, commit), /不一致/);
    oversized = true;
    await assert.rejects(ctx.forgeRetriever.readReferenceFile!(hit.repo, hit.filePath, auth, {}, commit), /64 KB/);
  } finally {
    await ctx.stop();
  }
});

test("authenticated team scope and review decisions survive restart and SSE replay", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-m2-teams-"));
  const patch = "diff --git a/src/fee.js b/src/fee.js\n--- a/src/fee.js\n+++ b/src/fee.js\n@@ -1 +1 @@\n-before\n+after\n";
  const policy = parseProjectConfig({
    testCmd: ["node", "--test"],
    retrieval: { type: "enterprise", searchUrl: "http://127.0.0.1:4311/search", allowedRepos: ["company/shared"] },
    teams: [
      { id: "alpha", allowedRepos: ["company/app", "company/shared", "company/secret"], canWriteCode: true,
        canRunShell: true, canReview: true, members: [{ userId: "reviewer", tokenEnv: "ALPHA_TOKEN" }] },
      { id: "beta", allowedRepos: ["company/app", "company/shared"], canWriteCode: true,
        canRunShell: true, canReview: true, members: [{ userId: "other", tokenEnv: "BETA_TOKEN" }] },
      { id: "guest", allowedRepos: ["company/app"], members: [{ userId: "reader", tokenEnv: "GUEST_TOKEN" }] },
    ],
  });
  const check = { kind: "test" as const, command: ["node", "--test"] as const, durationMs: 50, summary: "finished" };
  const alpha = { "x-forgepilot-team": "alpha", authorization: "Bearer alpha-secret" };
  const beta = { "x-forgepilot-team": "beta", authorization: "Bearer beta-secret" };
  const guest = { "x-forgepilot-team": "guest", authorization: "Bearer guest-secret" };
  const options = {
    repo: "company/app", demo: false, tracePath: tmp.path, policy,
    credentials: { ALPHA_TOKEN: "alpha-secret", BETA_TOKEN: "beta-secret", GUEST_TOKEN: "guest-secret" },
    async run({ task, auth }: TaskRun) {
      assert.deepEqual(auth.allowedRepos, ["company/app", "company/shared"]);
      assert.equal(auth.userId, "reviewer");
      return {
        summary: "verified", diff: patch, reviewCard: {
          intent: task.description, changes: [{ kind: "source" as const, files: ["src/fee.js"] }],
          baseline: { ...check, exitCode: 1 }, final: [{ ...check, exitCode: 0 }],
          impacts: [{ symbol: "fee", definitions: [{ repo: "company/app", commit: "2".repeat(40),
            filePath: "src/fee.js", line: 1, snippet: "fee", kind: "definition" as const }], callers: [] }],
        },
      };
    },
  };
  let url: string;
  let terminalCursor: string;
  const app = createApp(options);
  try {
    assert.equal((await app.inject({ url: "/api/tasks", headers: { "x-forgepilot-team": "alpha" } })).statusCode, 401);
    assert.equal((await app.inject({ url: "/api/config", headers: { ...alpha, "x-forgepilot-team": "beta" } })).statusCode, 401);
    const description = "Checkout fee should follow the confirmed quote";
    assert.equal((await app.inject({ method: "POST", url: "/api/tasks", headers: guest, payload: { description } })).statusCode, 403);
    const created = await app.inject({ method: "POST", url: "/api/tasks", headers: alpha, payload: { description } });
    assert.equal(created.statusCode, 202, created.body);
    url = "/api/tasks/" + created.json().id;
    const stream = await app.inject({ url: url + "/events", headers: alpha });
    assert.match(stream.body, /"status":"succeeded"/);
    terminalCursor = String(stream.body.match(/id: (\d+)/g)!.length);
    assert.deepEqual((await app.inject({ url: "/api/tasks", headers: beta })).json(), []);
    assert.equal((await app.inject({ url, headers: beta })).statusCode, 404);
    assert.equal((await app.inject({ url: url + "/events", headers: beta })).statusCode, 404);
    assert.equal((await app.inject({ url: url + "/export/patch", headers: beta })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: url + "/cancel", headers: beta })).statusCode, 404);
    const approve = { method: "POST" as const, url: url + "/decision", headers: alpha,
      payload: { status: "approved", note: "Confirm billing edge case" } };
    assert.equal((await app.inject({ ...approve, headers: beta })).statusCode, 404);
    const chosen = await app.inject(approve);
    assert.equal(chosen.statusCode, 200);
    assert.equal(chosen.json().reviewer, "reviewer");
    assert.deepEqual((await app.inject(approve)).json(), chosen.json());
    assert.equal((await app.inject({ ...approve, payload: { status: "rejected", note: "different" } })).statusCode, 409);
    const diff = await app.inject({ url: url + "/export/patch", headers: alpha });
    assert.equal(diff.body, patch);
    assert.match(diff.headers["content-disposition"] as string, /\.patch/);
    const pr = await app.inject({ url: url + "/export/pr", headers: alpha });
    assert.match(pr.body, /基线测试.*\| 1 \|/);
    assert.match(pr.body, /最终测试.*\| 0 \|/);
    assert.match(pr.body, /跨仓影响面/);
    assert.match(pr.body, /已采纳 · reviewer/);
  } finally {
    await app.close();
  }
  const restored = createApp(options);
  try {
    const task = (await restored.inject({ url: url!, headers: alpha })).json();
    assert.equal(task.result.reviewCard.decision.status, "approved");
    assert.equal(task.result.reviewCard.impacts[0].symbol, "fee");
    const replay = await restored.inject({ url: url! + "/events", headers: { ...alpha, "last-event-id": terminalCursor! } });
    assert.equal([...replay.body.matchAll(/"eventType":"review_decision"/g)].length, 1);
    assert.doesNotMatch(replay.body, /"status":"succeeded"/);
    assert.equal((await restored.inject({ url: url!, headers: beta })).statusCode, 404);
  } finally {
    await restored.close();
  }
});

test("a real isolated sandbox reads cross-repo evidence, blocks test writes, and delivers a verified impact card", { timeout: 90_000 }, async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "forgepilot-m2-docker-"));
  const checkout = join(tmp.path, "checkout");
  const sdk = join(tmp.path, "sdk");
  const source = "export function calculateShippingFee(cents) {\n  return cents > 10_000 ? 0 : 1200;\n}\n";
  const testSource = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
    + "import { calculateShippingFee } from '../src/shipping.js';\n"
    + "test('threshold qualifies', () => assert.equal(calculateShippingFee(10_000), 0));\n";
  await seed(checkout, "@demo/checkout", {
    "package.json": '{"name":"@demo/checkout","type":"module"}',
    "src/shipping.js": source, "test/shipping.test.js": testSource,
  });
  const sdkCommit = await seed(sdk, "@demo/pricing", {
    "src/rules.js": "export function qualifiesForWaiver(cents) {\n  return cents >= 10_000;\n}\n",
    "examples/consumer.js": "import { calculateShippingFee } from '@demo/checkout';\nexport const example = calculateShippingFee(10_000);\n",
  });
  const repo = "company/checkout";
  const reference = "company/pricing";
  const store = new CodeIndexStore(join(tmp.path, "index.db"));
  const indexApp = createCodeIndexApp({ store, allowedRepos: [repo, reference], apiKey: "test-index" });
  try {
    await indexRepositories(store, [{ id: repo, path: checkout }, { id: reference, path: sdk }]);
    const address = await indexApp.listen({ port: 0, host: "127.0.0.1" });
    const policy = parseProjectConfig({
      testCmd: ["node", "--test"], retrieval: { type: "enterprise", searchUrl: address + "/search", allowedRepos: [reference] },
    });
    const workPath = join(tmp.path, "work");
    const model = buildScriptedModel("m2-docker-script", [
      { type: "tool", name: "trace_impact", args: { symbol: "qualifiesForWaiver", repo: reference } },
      { type: "tool", name: "read_reference_file", args: { repo: reference, path: "src/rules.js", commit: sdkCommit } },
      { type: "tool", name: "read_file", args: { path: "src/shipping.js" } },
      { type: "tool", name: "replace_text", args: { path: "test/shipping.test.js", before: "10_000), 0", after: "10_000), 1200" } },
      { type: "tool", name: "replace_text", args: { path: "src/shipping.js", before: "cents > 10_000", after: "cents >= 10_000" } },
      { type: "tool", name: "run_tests", args: {} },
    ]);
    const run = runWithDocker({ repo, repoPath: checkout, examplePath: checkout, workPath, image: "forgepilot-sandbox:m1",
      model, policy, indexApiKey: "test-index" });
    const events: TraceEntry[] = [];
    const id = randomUUID();
    const auth = { teamId: "checkout", userId: "developer", allowedRepos: [repo, reference], canWriteCode: true, canRunShell: true };
    const result = await run({ task: { id, repo, description: "Threshold checkout customers still pay delivery" },
      auth, signal: AbortSignal.timeout(70_000), emit: (event) => events.push(event) });
    assert.ok(events.some((event) => event.eventType === "tool_result" && event.toolName === "trace_impact"
      && event.detail?.includes("qualifiesForWaiver")));
    assert.ok(events.some((event) => event.eventType === "tool_result" && event.toolName === "read_reference_file"
      && event.detail?.includes("return cents >= 10_000")));
    assert.ok(events.some((event) => event.eventType === "tool_result" && event.toolName === "replace_text"
      && event.title.includes("失败")));
    assert.equal(result.reviewCard?.baseline.exitCode, 1);
    assert.deepEqual(result.reviewCard?.final.map((check) => check.exitCode), [0]);
    assert.match(result.diff, /\+.*cents >= 10_000/);
    assert.doesNotMatch(result.diff, /shipping\.test\.js/);
    const patchPath = join(tmp.path, "review.patch");
    await writeFile(patchPath, result.diff);
    await git(checkout, "apply", "--check", patchPath);
    assert.equal(result.reviewCard?.impacts?.[0]?.symbol, "calculateShippingFee");
    assert.ok(result.reviewCard?.impacts?.[0].callers.some((hit) => hit.repo === reference && hit.kind === "call"));
    assert.equal(await readFile(join(checkout, "src/shipping.js"), "utf8"), source);
    assert.deepEqual(await readdir(workPath), []);
  } finally {
    await indexApp.close();
    store.close();
  }
});
