export interface DeliveryQuote {
  baseCents: number;
  remoteCents: number;
  /** Final delivery line. Includes the base and remote surcharge. */
  deliveryTotalCents: number;
}

export function makeDeliveryQuote(baseCents: number, remoteCents: number): DeliveryQuote {
  return { baseCents, remoteCents, deliveryTotalCents: baseCents + remoteCents };
}
