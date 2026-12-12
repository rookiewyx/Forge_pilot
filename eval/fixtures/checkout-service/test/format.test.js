import test from "node:test";
import assert from "node:assert/strict";
import { amountToCollect, deliveryLine, refundableAmount } from "../src/format.ts";

test("standard checkout without shipping, credits, or promotions", () => {
  assert.equal(deliveryLine({ baseCents: 0, remoteCents: 0, deliveryTotalCents: 0 }), 0);
  assert.equal(amountToCollect({ totalCents: 4600, creditAppliedCents: 0 }), 4600);
  assert.equal(refundableAmount({ listGoodsCents: 4600, refundableGoodsCents: 4600 }), 4600);
});
