import { applyBasisPoints } from "./money.js";

/**
 * Multi-region tax & tiered shipping policy catalog.
 * Kept in a single declarative policy module used by warehouse & checkout services.
 */
export const REGION_TAX_RULES = Object.freeze({
  "CN-EAST": {
    regionCode: "CN-EAST",
    displayName: "East China Standard Zone",
    standardVatBps: 1300,
    reducedFoodVatBps: 900,
    digitalServiceVatBps: 600,
    zeroRatedBooks: true,
    shippingTaxable: false,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 1200,
    heavyStepKg: 3,
    heavyExtraPerKgCents: 400,
    freeShippingThresholdCents: 9900,
  },
  "CN-NORTH": {
    regionCode: "CN-NORTH",
    displayName: "North China Standard Zone",
    standardVatBps: 1300,
    reducedFoodVatBps: 900,
    digitalServiceVatBps: 600,
    zeroRatedBooks: true,
    shippingTaxable: false,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 1200,
    heavyStepKg: 3,
    heavyExtraPerKgCents: 450,
    freeShippingThresholdCents: 9900,
  },
  "CN-SOUTH": {
    regionCode: "CN-SOUTH",
    displayName: "South China Standard Zone",
    standardVatBps: 1300,
    reducedFoodVatBps: 900,
    digitalServiceVatBps: 600,
    zeroRatedBooks: true,
    shippingTaxable: false,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 1000,
    heavyStepKg: 4,
    heavyExtraPerKgCents: 350,
    freeShippingThresholdCents: 8800,
  },
  "CN-WEST": {
    regionCode: "CN-WEST",
    displayName: "West China Extended Zone",
    standardVatBps: 1300,
    reducedFoodVatBps: 900,
    digitalServiceVatBps: 600,
    zeroRatedBooks: true,
    shippingTaxable: false,
    remoteSurchargeCents: 800,
    baseCarrierFeeCents: 1800,
    heavyStepKg: 2,
    heavyExtraPerKgCents: 600,
    freeShippingThresholdCents: 15900,
  },
  "CN-REMOTE": {
    regionCode: "CN-REMOTE",
    displayName: "Highland & Island Remote Zone",
    standardVatBps: 1300,
    reducedFoodVatBps: 900,
    digitalServiceVatBps: 600,
    zeroRatedBooks: true,
    shippingTaxable: false,
    remoteSurchargeCents: 1500,
    baseCarrierFeeCents: 2500,
    heavyStepKg: 2,
    heavyExtraPerKgCents: 800,
    freeShippingThresholdCents: 25000,
  },
  "US-CA": {
    regionCode: "US-CA",
    displayName: "United States - California",
    standardVatBps: 825,
    reducedFoodVatBps: 0,
    digitalServiceVatBps: 0,
    zeroRatedBooks: false,
    shippingTaxable: false,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 799,
    heavyStepKg: 5,
    heavyExtraPerKgCents: 250,
    freeShippingThresholdCents: 7500,
  },
  "US-NY": {
    regionCode: "US-NY",
    displayName: "United States - New York",
    standardVatBps: 888,
    reducedFoodVatBps: 0,
    digitalServiceVatBps: 888,
    zeroRatedBooks: false,
    shippingTaxable: true,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 899,
    heavyStepKg: 5,
    heavyExtraPerKgCents: 275,
    freeShippingThresholdCents: 7500,
  },
  "US-TX": {
    regionCode: "US-TX",
    displayName: "United States - Texas",
    standardVatBps: 625,
    reducedFoodVatBps: 0,
    digitalServiceVatBps: 625,
    zeroRatedBooks: false,
    shippingTaxable: true,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 749,
    heavyStepKg: 5,
    heavyExtraPerKgCents: 220,
    freeShippingThresholdCents: 6500,
  },
  "EU-DE": {
    regionCode: "EU-DE",
    displayName: "European Union - Germany",
    standardVatBps: 1900,
    reducedFoodVatBps: 700,
    digitalServiceVatBps: 1900,
    zeroRatedBooks: false,
    shippingTaxable: true,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 590,
    heavyStepKg: 4,
    heavyExtraPerKgCents: 200,
    freeShippingThresholdCents: 5000,
  },
  "EU-FR": {
    regionCode: "EU-FR",
    displayName: "European Union - France",
    standardVatBps: 2000,
    reducedFoodVatBps: 550,
    digitalServiceVatBps: 2000,
    zeroRatedBooks: false,
    shippingTaxable: true,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 620,
    heavyStepKg: 4,
    heavyExtraPerKgCents: 210,
    freeShippingThresholdCents: 5500,
  },
  "EU-NL": {
    regionCode: "EU-NL",
    displayName: "European Union - Netherlands",
    standardVatBps: 2100,
    reducedFoodVatBps: 900,
    digitalServiceVatBps: 2100,
    zeroRatedBooks: false,
    shippingTaxable: true,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 550,
    heavyStepKg: 4,
    heavyExtraPerKgCents: 190,
    freeShippingThresholdCents: 5000,
  },
  "UK-STD": {
    regionCode: "UK-STD",
    displayName: "United Kingdom Mainland",
    standardVatBps: 2000,
    reducedFoodVatBps: 0,
    digitalServiceVatBps: 2000,
    zeroRatedBooks: true,
    shippingTaxable: true,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 499,
    heavyStepKg: 4,
    heavyExtraPerKgCents: 180,
    freeShippingThresholdCents: 4500,
  },
  "JP-MAIN": {
    regionCode: "JP-MAIN",
    displayName: "Japan Honshu / Kyushu / Shikoku",
    standardVatBps: 1000,
    reducedFoodVatBps: 800,
    digitalServiceVatBps: 1000,
    zeroRatedBooks: false,
    shippingTaxable: true,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 600,
    heavyStepKg: 3,
    heavyExtraPerKgCents: 250,
    freeShippingThresholdCents: 6000,
  },
  "JP-ISLAND": {
    regionCode: "JP-ISLAND",
    displayName: "Japan Okinawa & Remote Islands",
    standardVatBps: 1000,
    reducedFoodVatBps: 800,
    digitalServiceVatBps: 1000,
    zeroRatedBooks: false,
    shippingTaxable: true,
    remoteSurchargeCents: 900,
    baseCarrierFeeCents: 1100,
    heavyStepKg: 2,
    heavyExtraPerKgCents: 400,
    freeShippingThresholdCents: 12000,
  },
  "SG-STD": {
    regionCode: "SG-STD",
    displayName: "Singapore Domestic",
    standardVatBps: 900,
    reducedFoodVatBps: 900,
    digitalServiceVatBps: 900,
    zeroRatedBooks: false,
    shippingTaxable: true,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 399,
    heavyStepKg: 5,
    heavyExtraPerKgCents: 150,
    freeShippingThresholdCents: 4000,
  },
  "AU-METRO": {
    regionCode: "AU-METRO",
    displayName: "Australia Metro Areas",
    standardVatBps: 1000,
    reducedFoodVatBps: 0,
    digitalServiceVatBps: 1000,
    zeroRatedBooks: false,
    shippingTaxable: true,
    remoteSurchargeCents: 0,
    baseCarrierFeeCents: 895,
    heavyStepKg: 5,
    heavyExtraPerKgCents: 310,
    freeShippingThresholdCents: 9900,
  },
});

export function getRegionPolicy(regionCode) {
  const rule = REGION_TAX_RULES[regionCode];
  if (!rule) {
    throw new Error(`Unsupported billing region code: ${regionCode}`);
  }
  return rule;
}

export function resolveCategoryTaxBps(rule, category) {
  switch (category) {
    case "food":
      return rule.reducedFoodVatBps;
    case "digital":
      return rule.digitalServiceVatBps;
    case "book":
      return rule.zeroRatedBooks ? 0 : rule.standardVatBps;
    case "gift":
      return 0;
    default:
      return rule.standardVatBps;
  }
}

/**
 * Computes item-level tax across allocated net item shares.
 */
export function computeMerchandiseTaxCents(regionCode, items, allocatedNetShares) {
  const rule = getRegionPolicy(regionCode);
  let taxTotal = 0;
  for (let i = 0; i < items.length; i += 1) {
    const share = allocatedNetShares[i] ?? 0;
    if (share <= 0) continue;
    const bps = resolveCategoryTaxBps(rule, items[i].category);
    taxTotal += applyBasisPoints(share, bps);
  }
  return taxTotal;
}

/**
 * Computes physical weight in kilograms across shippable items.
 * Pure digital items do not contribute physical carrier weight.
 */
export function computeShippableWeightKg(items) {
  let grams = 0;
  for (const item of items) {
    if (item.category === "digital") continue;
    grams += Math.max(0, item.weightGrams ?? 0) * item.quantity;
  }
  return grams / 1000;
}

export function hasPhysicalItems(items) {
  return items.some((item) => item.category !== "digital");
}

export function isPureComplimentaryGiftOrder(items) {
  return items.length > 0 && items.every((item) => item.isComplimentaryGift === true && item.unitPriceCents === 0);
}

/**
 * Calculates tiered carrier shipping fee and any shipping VAT/sales tax.
 *
 * Rules:
 * 1. Orders with only digital items or pure complimentary gift replacement orders
 *    incur 0 carrier fee and 0 remote surcharge.
 * 2. Free-shipping eligibility is evaluated against `netMerchandiseCents` (post-discount
 *    subtotal, BEFORE merchandise tax is added). Qualifying orders waive `baseCarrierFeeCents`
 *    and heavy-weight extra fees, EXCEPT `remoteSurchargeCents` which still applies unless VIP.
 * 3. When `rule.shippingTaxable` is true, shipping tax uses `rule.standardVatBps`.
 */
export function calculateTieredShipping({
  regionCode,
  items,
  netMerchandiseCents,
  merchandiseTaxCents,
  isVipMember = false,
}) {
  void merchandiseTaxCents;
  if (!hasPhysicalItems(items) || isPureComplimentaryGiftOrder(items)) {
    return { shippingFeeCents: 0, shippingTaxCents: 0, waivedBaseFee: true };
  }

  const rule = getRegionPolicy(regionCode);
  const weightKg = computeShippableWeightKg(items);
  const extraKg = Math.max(0, Math.ceil(weightKg - rule.heavyStepKg));
  const heavyFeeCents = extraKg * rule.heavyExtraPerKgCents;

  const qualifiesFreeBase = isVipMember || netMerchandiseCents >= rule.freeShippingThresholdCents;
  const baseAndWeight = qualifiesFreeBase ? 0 : rule.baseCarrierFeeCents + heavyFeeCents;
  const remoteFee = isVipMember ? 0 : rule.remoteSurchargeCents;
  const shippingFeeCents = baseAndWeight + remoteFee;

  const shippingTaxCents = rule.shippingTaxable && shippingFeeCents > 0
    ? applyBasisPoints(shippingFeeCents, rule.standardVatBps)
    : 0;

  return {
    shippingFeeCents,
    shippingTaxCents,
    waivedBaseFee: qualifiesFreeBase,
  };
}
