import { dec, Decimal, toSen, type DecimalInput } from '../common/money.js';

export interface PricingParams {
  markup: DecimalInput;
  usdToMyr: DecimalInput;
}

/** Default selling price in MYR: cost(USD) x markup x FX, rounded half-up to sen. */
export function defaultPriceMyr(netPriceUsd: DecimalInput, p: PricingParams): Decimal {
  return toSen(dec(netPriceUsd).times(p.markup).times(p.usdToMyr));
}

/** Effective price: an admin override always wins over the rule price. */
export function effectivePriceMyr(
  netPriceUsd: DecimalInput,
  p: PricingParams,
  overrideMyr: DecimalInput | null | undefined,
): Decimal {
  return overrideMyr !== null && overrideMyr !== undefined ? toSen(overrideMyr) : defaultPriceMyr(netPriceUsd, p);
}

/** max/min of a set of prices (1 for a single price). */
export function priceRatio(prices: DecimalInput[]): Decimal {
  if (prices.length === 0) return dec(1);
  const d = prices.map(dec);
  const max = d.reduce((a, b) => (b.greaterThan(a) ? b : a));
  const min = d.reduce((a, b) => (b.lessThan(a) ? b : a));
  return max.div(min);
}

/**
 * Lowest price that still covers the eSIM's cost after the channel's fees (and the
 * required minimum margin): price x (1 - fee% - margin%) >= cost(USD) x FX.
 * Rounded UP to the sen so the returned price itself is never a loss.
 */
export function breakEvenPriceMyr(netPriceUsd: DecimalInput, usdToMyr: DecimalInput, feePct: DecimalInput, minMarginPct: DecimalInput = 0): Decimal {
  const keep = dec(1).minus(dec(feePct).plus(minMarginPct).div(100));
  if (keep.lessThanOrEqualTo(0)) throw new RangeError('fees + margin must be below 100%');
  return dec(netPriceUsd).times(usdToMyr).div(keep).toDecimalPlaces(2, Decimal.ROUND_UP);
}

/** Estimated profit of one sale at `priceMyr`: what the channel pays out minus the cost. */
export function estimatedUnitProfitMyr(priceMyr: DecimalInput, netPriceUsd: DecimalInput, usdToMyr: DecimalInput, feePct: DecimalInput): Decimal {
  const price = dec(priceMyr);
  return toSen(price.minus(price.times(feePct).div(100)).minus(dec(netPriceUsd).times(usdToMyr)));
}
