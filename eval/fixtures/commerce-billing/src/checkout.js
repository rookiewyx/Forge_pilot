import { recalculateOrderPromotions } from "./promotions.js";
import { buildLinePaymentLedger } from "./refunds.js";
import { calculateTieredShipping, computeMerchandiseTaxCents } from "./tax-and-shipping.js";

export function createDraftOrder({ orderId, regionCode, items, isVipMember = false }) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("Order must contain at least one item");
  }
  const merchandiseSubtotalCents = items.reduce(
    (sum, item) => sum + item.unitPriceCents * item.quantity,
    0,
  );
  return {
    orderId,
    regionCode,
    items,
    isVipMember,
    merchandiseSubtotalCents,
    discountTotalCents: 0,
    netMerchandiseCents: merchandiseSubtotalCents,
    appliedPromoCodes: [],
    lockedMutexGroups: new Set(),
  };
}

export function settleOrderInvoice(draftOrder, coupons = [], nowMs = Date.now()) {
  const promo = recalculateOrderPromotions(draftOrder, coupons, nowMs);
  const ledger = buildLinePaymentLedger(draftOrder.items, promo.netMerchandiseCents);
  const netShares = ledger.map((entry) => entry.netPaidCents);
  const merchandiseTaxCents = computeMerchandiseTaxCents(
    draftOrder.regionCode,
    draftOrder.items,
    netShares,
  );
  const shipping = calculateTieredShipping({
    regionCode: draftOrder.regionCode,
    items: draftOrder.items,
    netMerchandiseCents: promo.netMerchandiseCents,
    merchandiseTaxCents,
    isVipMember: draftOrder.isVipMember,
  });

  const taxTotalCents = merchandiseTaxCents + shipping.shippingTaxCents;
  const payableTotalCents = promo.netMerchandiseCents + shipping.shippingFeeCents + taxTotalCents;

  return {
    orderId: draftOrder.orderId,
    regionCode: draftOrder.regionCode,
    merchandiseSubtotalCents: draftOrder.merchandiseSubtotalCents,
    discountTotalCents: promo.discountTotalCents,
    netMerchandiseCents: promo.netMerchandiseCents,
    shippingFeeCents: shipping.shippingFeeCents,
    merchandiseTaxCents,
    shippingTaxCents: shipping.shippingTaxCents,
    taxTotalCents,
    payableTotalCents,
    appliedPromoCodes: promo.appliedCodes,
    waivedBaseFee: shipping.waivedBaseFee,
    ledger,
  };
}
