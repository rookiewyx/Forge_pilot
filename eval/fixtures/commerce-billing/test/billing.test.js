import assert from "node:assert/strict";
import test from "node:test";
import { createDraftOrder, settleOrderInvoice } from "../src/checkout.js";
import { calculatePartialRefund } from "../src/refunds.js";

test("settles standard domestic order with rate coupon and shipping waiver", () => {
  const draft = createDraftOrder({
    orderId: "ORD-100",
    regionCode: "CN-EAST",
    items: [
      { sku: "KB-1", unitPriceCents: 12_000, quantity: 1, category: "standard", weightGrams: 900 },
    ],
  });
  const invoice = settleOrderInvoice(draft, [
    { code: "SAVE10", kind: "rate", rateBps: 1000, minSubtotalCents: 10_000 },
  ], 1_700_000_000_000);

  assert.equal(invoice.discountTotalCents, 1_200);
  assert.equal(invoice.netMerchandiseCents, 10_800);
  assert.equal(invoice.shippingFeeCents, 0);
  assert.equal(invoice.merchandiseTaxCents, 1_404);
  assert.equal(invoice.payableTotalCents, 12_204);
});

test("settles multi-item order and partial refunds up to exact net paid share", () => {
  const draft = createDraftOrder({
    orderId: "ORD-200",
    regionCode: "US-NY",
    items: [
      { sku: "A", unitPriceCents: 1_000, quantity: 3, category: "standard", weightGrams: 500 },
    ],
  });
  const invoice = settleOrderInvoice(draft, [
    { code: "OFF100", kind: "fixed", amountCents: 100 },
  ], 1_700_000_000_000);

  assert.equal(invoice.netMerchandiseCents, 2_900);
  const r1 = calculatePartialRefund(invoice.ledger, [], { sku: "A", quantity: 1 });
  const r2 = calculatePartialRefund(invoice.ledger, [{ sku: "A", quantity: 1, refundCents: r1 }], { sku: "A", quantity: 1 });
  const r3 = calculatePartialRefund(
    invoice.ledger,
    [
      { sku: "A", quantity: 1, refundCents: r1 },
      { sku: "A", quantity: 1, refundCents: r2 },
    ],
    { sku: "A", quantity: 1 },
  );
  assert.equal(r1 + r2 + r3, 2_900);
});
