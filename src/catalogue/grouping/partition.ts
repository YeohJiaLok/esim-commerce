import { dec, type Decimal } from '../../common/money.js';

/**
 * Optimal rectangular partition of a 2-D product grid under listing limits.
 *
 * A (destination, type) cell is a grid: one axis is the data allowance, the other
 * the number of days. A listing is a rectangle in that grid: a contiguous run of
 * allowances x a contiguous run of durations. Contiguity is what makes a listing
 * read naturally to a buyer ("1-3GB/day, 4-12 days") and it is also what keeps the
 * price range tight, because price grows monotonically along both axes.
 *
 * We split the OUTER axis into contiguous groups and, inside each group, split the
 * INNER axis into contiguous ranges. Both splits are solved by dynamic programming,
 * so the result is the minimum number of listings for that orientation (not a
 * greedy approximation). Ties are broken, in order, by:
 *   1. fewer listings that mix product "families" (unlimited vs capped day passes
 *      are different propositions and read better apart), then
 *   2. the smaller worst price ratio, which leaves the most headroom for admin
 *      price overrides on Shopee.
 *
 * Both orientations are tried; the preferred one (allowance-outer, the shape in the
 * brief's China example) wins unless the other is strictly smaller.
 */

export interface GridItem {
  outerKey: number; // position on the outer axis (sort order)
  innerKey: number; // position on the inner axis (sort order)
  price: Decimal;
  /** Items of different families may share a listing, but we prefer not to. */
  family?: string;
}

export interface Limits {
  maxItems: number | null;
  maxPriceRatio: Decimal | null;
}

interface Cost {
  listings: number;
  mixed: number;
  worstRatio: Decimal;
}

const ZERO_COST: Cost = { listings: 0, mixed: 0, worstRatio: dec(1) };
const INFEASIBLE: Cost = { listings: Number.POSITIVE_INFINITY, mixed: 0, worstRatio: dec(Number.MAX_SAFE_INTEGER) };

function better(a: Cost, b: Cost): boolean {
  if (a.listings !== b.listings) return a.listings < b.listings;
  if (a.mixed !== b.mixed) return a.mixed < b.mixed;
  return a.worstRatio.lessThan(b.worstRatio);
}

function combine(a: Cost, b: Cost): Cost {
  return {
    listings: a.listings + b.listings,
    mixed: a.mixed + b.mixed,
    worstRatio: a.worstRatio.greaterThan(b.worstRatio) ? a.worstRatio : b.worstRatio,
  };
}

function blockCost<T extends GridItem>(items: T[], limits: Limits): Cost | null {
  if (items.length === 0) return ZERO_COST;
  if (limits.maxItems !== null && items.length > limits.maxItems) return null;
  let min = items[0]!.price;
  let max = items[0]!.price;
  for (const it of items) {
    if (it.price.lessThan(min)) min = it.price;
    if (it.price.greaterThan(max)) max = it.price;
  }
  const ratio = max.div(min);
  if (limits.maxPriceRatio !== null && ratio.greaterThan(limits.maxPriceRatio)) return null;
  const mixed = new Set(items.map((i) => i.family ?? '')).size > 1 ? 1 : 0;
  return { listings: 1, mixed, worstRatio: ratio };
}

/** Generic 1-D DP: split `keys` (sorted) into contiguous segments minimising cost. */
function segment<S>(
  keys: number[],
  segCost: (from: number, to: number) => { cost: Cost; payload: S } | null,
): { cost: Cost; segments: S[] } {
  const n = keys.length;
  const best: Cost[] = Array.from({ length: n + 1 }, () => INFEASIBLE);
  const back: { from: number; payload: S }[] = new Array(n + 1);
  best[0] = ZERO_COST;
  for (let i = 1; i <= n; i++) {
    for (let j = 0; j < i; j++) {
      if (best[j]!.listings === Number.POSITIVE_INFINITY) continue;
      const seg = segCost(j, i - 1);
      if (!seg) continue;
      const candidate = combine(best[j]!, seg.cost);
      if (better(candidate, best[i]!)) {
        best[i] = candidate;
        back[i] = { from: j, payload: seg.payload };
      }
    }
  }
  const segments: S[] = [];
  for (let i = n; i > 0; ) {
    const b = back[i];
    if (!b) return { cost: INFEASIBLE, segments: [] };
    segments.unshift(b.payload);
    i = b.from;
  }
  return { cost: best[n]!, segments };
}

function partitionOriented<T extends GridItem>(items: T[], limits: Limits): { cost: Cost; blocks: T[][] } {
  const outerKeys = [...new Set(items.map((i) => i.outerKey))].sort((a, b) => a - b);
  const innerKeys = [...new Set(items.map((i) => i.innerKey))].sort((a, b) => a - b);

  const outer = segment<T[][]>(outerKeys, (oFrom, oTo) => {
    const lo = outerKeys[oFrom]!;
    const hi = outerKeys[oTo]!;
    const group = items.filter((i) => i.outerKey >= lo && i.outerKey <= hi);
    const inner = segment<T[]>(innerKeys, (iFrom, iTo) => {
      const ilo = innerKeys[iFrom]!;
      const ihi = innerKeys[iTo]!;
      const block = group.filter((i) => i.innerKey >= ilo && i.innerKey <= ihi);
      const cost = blockCost(block, limits);
      return cost ? { cost, payload: block } : null;
    });
    if (inner.cost.listings === Number.POSITIVE_INFINITY) return null;
    return { cost: inner.cost, payload: inner.segments.filter((b) => b.length > 0) };
  });

  return { cost: outer.cost, blocks: outer.segments.flat() };
}

/**
 * Partition `items` into listing blocks. `preferred` is tried first and kept unless
 * the transposed orientation needs strictly fewer listings.
 */
export function partitionGrid<T extends GridItem>(items: T[], limits: Limits): T[][] {
  if (items.length === 0) return [];

  const preferred = partitionOriented(items, limits);
  const transposed = partitionOriented(
    items.map((i) => ({ ...i, outerKey: i.innerKey, innerKey: i.outerKey })),
    limits,
  );
  const useTransposed = better(transposed.cost, preferred.cost) && transposed.cost.listings < preferred.cost.listings;
  if (!useTransposed) return preferred.blocks;
  // Map the transposed copies back to the original objects.
  const byIdentity = new Map(items.map((i) => [`${i.outerKey}|${i.innerKey}`, i]));
  return transposed.blocks.map((b) => b.map((t) => byIdentity.get(`${t.innerKey}|${t.outerKey}`)!));
}
