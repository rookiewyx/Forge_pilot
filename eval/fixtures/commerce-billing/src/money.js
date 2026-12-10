export function assertIntegerCents(value, label = "amount") {
  if (!Number.isInteger(value)) {
    throw new TypeError(`${label} must be integer cents, received ${value}`);
  }
}

export function applyBasisPoints(amountCents, bps) {
  assertIntegerCents(amountCents, "amountCents");
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw new RangeError(`Invalid basis points: ${bps}`);
  }
  return Math.floor((amountCents * bps) / 10_000);
}

/**
 * Proportionally allocate `totalCents` across positive `weights` so that
 * every share is an integer and the sum of shares equals `totalCents` exactly.
 */
export function allocateProportionally(totalCents, weights) {
  assertIntegerCents(totalCents, "totalCents");
  if (weights.length === 0) return [];
  const weightSum = weights.reduce((sum, w) => sum + Math.max(0, w), 0);
  if (totalCents === 0 || weightSum === 0) {
    return weights.map(() => 0);
  }
  const raw = weights.map((w) => (totalCents * Math.max(0, w)) / weightSum);
  const floors = raw.map((val) => Math.floor(val));
  let remainder = totalCents - floors.reduce((sum, val) => sum + val, 0);
  const order = raw
    .map((val, index) => ({ index, frac: val - floors[index] }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index);
  for (let i = 0; i < remainder; i += 1) {
    floors[order[i % order.length].index] += 1;
  }
  return floors;
}
