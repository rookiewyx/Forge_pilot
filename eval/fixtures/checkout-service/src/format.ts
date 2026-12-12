import type { DeliveryQuote, PaymentQuote, RefundQuote, ReservationQuote } from "@forgepilot-demo/pricing-sdk";

export function deliveryLine(quote: DeliveryQuote): number {
  return quote.deliveryTotalCents;
}

export function amountToCollect(quote: PaymentQuote): number {
  return quote.totalCents - quote.creditAppliedCents;
}

export function reservationUntil(quote: ReservationQuote): string {
  return new Date(quote.validUntil * 1000).toISOString();
}

export function refundableAmount(quote: RefundQuote): number {
  return quote.refundableGoodsCents;
}
