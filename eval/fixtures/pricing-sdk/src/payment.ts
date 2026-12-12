export interface PaymentQuote {
  /** Invoice amount before credit is applied. */
  totalCents: number;
  /** Credit applied to this invoice, already capped at its total. */
  creditAppliedCents: number;
}

export function makePaymentQuote(totalCents: number, availableCreditCents: number): PaymentQuote {
  return { totalCents, creditAppliedCents: Math.min(totalCents, availableCreditCents) };
}
