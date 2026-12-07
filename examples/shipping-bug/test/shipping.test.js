import assert from "node:assert/strict";
import test from "node:test";
import { shippingFee } from "../src/shipping.js";

test("orders just below the threshold pay shipping", () => {
  assert.equal(shippingFee(9_999), 1_200);
});

test("an order at the threshold qualifies for free shipping", () => {
  assert.equal(shippingFee(10_000), 0);
});

test("orders above the threshold qualify for free shipping", () => {
  assert.equal(shippingFee(10_001), 0);
});
