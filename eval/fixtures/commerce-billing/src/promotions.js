import { computeSingleCouponDiscountCents, describeCouponEffect, isCouponActive } from "./coupons.js";

/**
 * Evaluates and updates promotion state on a mutable draft order.
 * Must clear stale promotion tags/discounts from earlier recalculations
 * and enforce `mutexGroup` exclusivity (keeping earliest valid coupon in a mutex group).
 */
export function recalculateOrderPromotions(draftOrder, coupons, nowMs) {
  draftOrder.appliedPromoCodes = [];
  draftOrder.lockedMutexGroups = new Set();

  let remainingSubtotal = draftOrder.merchandiseSubtotalCents;
  let totalDiscountCents = 0;

  for (const coupon of coupons) {
    if (!isCouponActive(coupon, nowMs)) continue;
    if (coupon.minSubtotalCents && draftOrder.merchandiseSubtotalCents < coupon.minSubtotalCents) {
      continue;
    }
    if (coupon.mutexGroup && draftOrder.lockedMutexGroups.has(coupon.mutexGroup)) {
      continue;
    }
    const effect = describeCouponEffect(coupon);
    let stepDiscount = 0;
    if (effect.mode === "basis_points") {
      const raw = Math.floor((remainingSubtotal * effect.effectiveRateBps) / 10_000);
      stepDiscount = effect.maxDiscountCents !== null ? Math.min(raw, effect.maxDiscountCents) : raw;
    } else {
      stepDiscount = computeSingleCouponDiscountCents(remainingSubtotal, coupon);
    }
    stepDiscount = Math.min(remainingSubtotal, stepDiscount);
    if (stepDiscount <= 0) continue;

    remainingSubtotal -= stepDiscount;
    totalDiscountCents += stepDiscount;
    draftOrder.appliedPromoCodes.push(coupon.code);
    if (coupon.mutexGroup) {
      draftOrder.lockedMutexGroups.add(coupon.mutexGroup);
    }
  }

  draftOrder.discountTotalCents = totalDiscountCents;
  draftOrder.netMerchandiseCents = Math.max(0, draftOrder.merchandiseSubtotalCents - totalDiscountCents);
  return {
    appliedCodes: [...draftOrder.appliedPromoCodes],
    discountTotalCents: totalDiscountCents,
    netMerchandiseCents: draftOrder.netMerchandiseCents,
  };
}
