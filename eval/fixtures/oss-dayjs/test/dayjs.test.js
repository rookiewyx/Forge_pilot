import assert from "node:assert/strict";
import test from "node:test";
import { dayjs } from "../src/dayjs.js";

test("formats, adds days, and computes integer day/month differences", () => {
  const start = dayjs("2026-03-10T00:00:00.000Z");
  assert.equal(start.add(5, "day").formatIsoDate(), "2026-03-15");
  assert.equal(dayjs("2026-06-10T00:00:00.000Z").diff(start, "month"), 3);
});
