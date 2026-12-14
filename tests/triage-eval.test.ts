import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { checkCandidates, evaluateTriage, parseLabels } from "../eval/src/triage-eval.ts";

test("held-out candidates are metadata only, unreviewed, duplicate and reserved samples fail validation", async () => {
  const csv = await readFile(new URL("../docs/m3-data/js-ts-eval.csv", import.meta.url), "utf8");
  const { candidates, repositories, ids } = checkCandidates(csv);
  assert.equal(candidates, 43);
  assert.equal(repositories, 7);
  assert.throws(() => checkCandidates(csv + "\n" + csv.split(/\r?\n/)[1]));
  // Synthetic parser fixtures are never persisted as evaluation data.
  const lines = Array.from({ length: 100 }, (_, i) => JSON.stringify({ sourceId: "fixture-" + i, repo: "test",
    description: "synthetic fixture " + i, taskType: "bug_fix", reviewed: true, missingInfo: [] }));
  const body = lines.join("\n");
  assert.equal(parseLabels(body, ids).length, 100);
  assert.throws(() => parseLabels(lines.slice(1).join("\n"), ids));
  assert.throws(() => parseLabels(body.replace("true", "false"), ids));
  assert.throws(() => parseLabels(body.replace("fixture-0", "fixture-1"), ids));
  assert.throws(() => parseLabels(body.replace("fixture-0", [...ids][0]), ids));
});

test("triage evaluation keeps inference errors in the denominator and excludes labels from model input", async () => {
  const result = await evaluateTriage([0, 1, 2].map((i) => ({ sourceId: "hidden-" + i, repo: "authorized",
    description: "fixture " + i, taskType: "bug_fix", reviewed: true, missingInfo: i ? ["actualResult"] : [] })),
  { async analyze(input) {
    if (JSON.stringify(input).includes("hidden-")) throw new Error("label leakage");
    if (input.task.id === "3") throw new Error("offline");
    return { result: { taskType: "bug_fix", phenomenon: "issue", triggerCondition: "click",
      expectedResult: "success", actualResult: "", missingInfo: [], candidateRepos: [], confidence: 1 } };
  } });
  assert.equal(result.failures, 1);
  assert.equal(result.classificationAccuracy, 2 / 3);
  assert.equal(result.missingRecall, 0.5);
  assert.equal(result.missingPrecision, 0.5);
  assert.equal(result.unnecessaryQuestionRate, 1);
});
