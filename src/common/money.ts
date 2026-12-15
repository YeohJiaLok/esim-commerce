import { Prisma } from '../generated/prisma/client.js';

/**
 * All money is handled as Decimal (Prisma's decimal.js). Floats never touch prices.
 */
export const Decimal = Prisma.Decimal;
export type Decimal = Prisma.Decimal;
export type DecimalInput = Prisma.Decimal | number | string;

export const dec = (v: DecimalInput): Decimal => new Decimal(v);

/** Round to sen (2 dp), half-up, the way a buyer would expect a price to round. */
export const toSen = (v: DecimalInput): Decimal => dec(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

export const sum = (values: DecimalInput[]): Decimal =>
  values.reduce<Decimal>((acc, v) => acc.plus(v), dec(0));

/**
 * Split `total` across `weights` so the parts add up to `total` exactly (largest
 * remainder method at `dp` decimals). Used to spread order-level fees and refunds
 * over items without losing or inventing a sen.
 */
export function allocate(total: DecimalInput, weights: DecimalInput[], dp = 2): Decimal[] {
  const t = dec(total);
  if (weights.length === 0) return [];
  const w = weights.map(dec);
  const wSum = sum(w);
  if (wSum.isZero()) {
    const equal = w.map(() => dec(1));
    return allocate(t, equal, dp);
  }
  const unit = dec(10).pow(-dp);
  const raw = w.map((x) => t.times(x).div(wSum));
  const floored = raw.map((x) => x.toDecimalPlaces(dp, Decimal.ROUND_DOWN));
  let remainder = t.minus(sum(floored));
  const order = raw
    .map((x, i) => ({ i, frac: x.minus(floored[i]!).abs() }))
    .sort((a, b) => b.frac.comparedTo(a.frac) || a.i - b.i);
  const step = remainder.isNegative() ? unit.negated() : unit;
  for (let k = 0; !remainder.isZero() && k < order.length * 2; k++) {
    const idx = order[k % order.length]!.i;
    floored[idx] = floored[idx]!.plus(step);
    remainder = remainder.minus(step);
  }
  return floored;
}
