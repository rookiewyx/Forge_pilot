import assert from "node:assert/strict";
import test from "node:test";
import { Command } from "../src/command.js";

test("parses standard short, long, inline, and negated boolean options", () => {
  const program = new Command("deploy")
    .option("-p, --port <number>", "server port", (v) => Number(v), 8080)
    .option("--no-cache", "disable cache")
    .option("-t, --tag <tags...>", "image tags");

  program.parse(["service-a", "--port=9090", "--no-cache", "-t", "v1", "v2"]);
  assert.deepEqual(program.opts(), {
    port: 9090,
    cache: false,
    tag: ["v1", "v2"],
  });
  assert.deepEqual(program.args, ["service-a"]);
});
