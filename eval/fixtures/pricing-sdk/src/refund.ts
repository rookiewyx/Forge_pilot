export interface RefundQuote {
  listGoodsCents: number;
  /** Paid goods amount eligible for refund after discount and non-returnable items. */
  refundableGoodsCents: number;
}

export function makeRefundQuote(listGoodsCents: number, discountCents: number, nonReturnableCents: number): RefundQuote {
  return { listGoodsCents, refundableGoodsCents: Math.max(0, listGoodsCents - discountCents - nonReturnableCents) };
}
