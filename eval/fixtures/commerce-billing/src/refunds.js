import { allocateProportionally } from "./money.js";

/**
 * Splits order-level net merchandise payment across line items, then calculates
 * the exact refundable cents for a partial line-item refund request.
 *
 * Guarantees:
 * 1. Across multiple partial refunds on the same line item, total refunded cents
 *    for that line never exceed the line's allocated net paid cents.
 * 2. When refunding the final remaining quantity of a line item, any rounding
 *    remainder on that line is settled cleanly without going negative or losing 1 cent.
 */
export function buildLinePaymentLedger(items, netMerchandiseCents) {
  const grossWeights = items.map((item) => item.unitPriceCents * item.quantity);
  const netShares = allocateProportionally(netMerchandiseCents, grossWeights);
  return items.map((item, idx) => ({
    sku: item.sku,
    totalQuantity: item.quantity,
    grossCents: grossWeights[idx],
    netPaidCents: netShares[idx],
  }));
}

export function calculatePartialRefund(ledger, priorRefunds, request) {
  const line = ledger.find((entry) => entry.sku === request.sku);
  if (!line) throw new Error(`Unknown SKU in refund request: ${request.sku}`);
  if (!Number.isInteger(request.quantity) || request.quantity <= 0) {
    throw new RangeError("Refund quantity must be a positive integer");
  }

  const priorForSku = priorRefunds.filter((r) => r.sku === request.sku);
  const alreadyRefundedQty = priorForSku.reduce((sum, r) => sum + r.quantity, 0);
  const alreadyRefundedCents = priorForSku.reduce((sum, r) => sum + r.refundCents, 0);

  const remainingQty = line.totalQuantity - alreadyRefundedQty;
  if (request.quantity > remainingQty) {
    throw new RangeError(`Refund quantity ${request.quantity} exceeds remaining quantity ${remainingQty}`);
  }

  const remainingCents = line.netPaidCents - alreadyRefundedCents;
  if (request.quantity === remainingQty) {
    return remainingCents;
  }

  const proportional = Math.floor((line.netPaidCents * (alreadyRefundedQty + request.quantity)) / line.totalQuantity)
    - alreadyRefundedCents;
  return Math.max(0, Math.min(remainingCents, proportional));
}
