export function shippingFee(subtotalCents) {
  const freeShippingThreshold = 10_000;
  return subtotalCents > freeShippingThreshold ? 0 : 1_200;
}
