/**
 * Coupon specification:
 * - kind: "rate" -> `rateBps` is expressed in basis points (e.g. 1500 = 15% off)
 * - kind: "fixed" -> `amountCents` is expressed in integer cents
 */
export function isCouponActive(coupon, nowMs) {
  if (coupon.startsAtMs !== undefined && nowMs < coupon.startsAtMs) return false;
  if (coupon.expiresAtMs !== undefined && nowMs > coupon.expiresAtMs) return false;
  return true;
}

export function computeSingleCouponDiscountCents(subtotalCents, coupon) {
  if (subtotalCents <= 0) return 0;
  if (coupon.minSubtotalCents && subtotalCents < coupon.minSubtotalCents) {
    return 0;
  }
  if (coupon.kind === "rate") {
    const raw = Math.floor((subtotalCents * coupon.rateBps) / 10_000);
    const capped = coupon.maxDiscountCents !== undefined
      ? Math.min(raw, coupon.maxDiscountCents)
      : raw;
    return Math.min(subtotalCents, capped);
  }
  if (coupon.kind === "fixed") {
    return Math.min(subtotalCents, coupon.amountCents);
  }
  throw new Error(`Unsupported coupon kind: ${coupon.kind}`);
}

/**
 * Returns normalized coupon quote metadata.
 * Notice: for rate coupons, `effectiveRateBps` is returned in basis points (100 bps = 1%).
 */
export function describeCouponEffect(coupon) {
  if (coupon.kind === "rate") {
    return {
      code: coupon.code,
      mode: "basis_points",
      effectiveRateBps: coupon.rateBps,
      maxDiscountCents: coupon.maxDiscountCents ?? null,
      mutexGroup: coupon.mutexGroup ?? null,
    };
  }
  return {
    code: coupon.code,
    mode: "fixed_cents",
    fixedCents: coupon.amountCents,
    mutexGroup: coupon.mutexGroup ?? null,
  };
}
