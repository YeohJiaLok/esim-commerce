import fc from 'fast-check';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogueFile } from '../../src/catalogue/catalogue-file.js';
import { partitionGrid, type GridItem } from '../../src/catalogue/grouping/partition.js';
import { CHANNEL_POLICIES } from '../../src/catalogue/grouping/policies.js';
import { buildListingPlan, validatePlan } from '../../src/catalogue/grouping/plan.js';
import type { PricedProduct } from '../../src/catalogue/grouping/types.js';
import { allocate, dec, sum, toSen } from '../../src/common/money.js';
import { breakEvenPriceMyr, defaultPriceMyr, estimatedUnitProfitMyr, priceRatio } from '../../src/pricing/pricing.js';
import { providerSign, verifyProviderSignature } from '../../src/provider/provider-signature.js';

/**
 * Property-based tests: instead of a handful of hand-picked examples, fast-check
 * generates hundreds of random inputs and shrinks any failure to a minimal case.
 */

const { products } = loadCatalogueFile(resolve('data/provider-products.json'));

describe('grouping engine on random grids', () => {
  const gridArb = fc
    .record({
      rows: fc.integer({ min: 1, max: 6 }),
      cols: fc.integer({ min: 1, max: 16 }),
      maxItems: fc.option(fc.integer({ min: 1, max: 60 }), { nil: null }),
      maxRatio: fc.option(fc.double({ min: 1, max: 12, noNaN: true }), { nil: null }),
      seed: fc.array(fc.double({ min: 0.5, max: 400, noNaN: true }), { minLength: 96, maxLength: 96 }),
      holes: fc.array(fc.boolean(), { minLength: 96, maxLength: 96 }),
    })
    .map(({ rows, cols, maxItems, maxRatio, seed, holes }) => {
      const items: GridItem[] = [];
      for (let o = 0; o < rows; o++)
        for (let i = 0; i < cols; i++) {
          const k = o * 16 + i;
          if (holes[k] && k % 4 === 0 && items.length > 0) continue; // sparse grids too
          items.push({ outerKey: o, innerKey: i, price: dec(seed[k]!.toFixed(2)) });
        }
      return { items, limits: { maxItems, maxPriceRatio: maxRatio === null ? null : dec(maxRatio.toFixed(3)) } };
    });

  it('always returns a partition of rectangular blocks within every limit', () => {
    fc.assert(
      fc.property(gridArb, ({ items, limits }) => {
        const blocks = partitionGrid(items, limits);
        // Partition: every item exactly once.
        expect(blocks.flat()).toHaveLength(items.length);
        expect(new Set(blocks.flat()).size).toBe(items.length);
        for (const b of blocks) {
          if (limits.maxItems !== null) expect(b.length).toBeLessThanOrEqual(limits.maxItems);
          if (limits.maxPriceRatio) expect(priceRatio(b.map((x) => x.price)).lessThanOrEqualTo(limits.maxPriceRatio)).toBe(true);
          // Rectangle: every item inside the block's bounding box belongs to the block.
          const [o0, o1] = [Math.min(...b.map((x) => x.outerKey)), Math.max(...b.map((x) => x.outerKey))];
          const [i0, i1] = [Math.min(...b.map((x) => x.innerKey)), Math.max(...b.map((x) => x.innerKey))];
          const inside = items.filter((x) => x.outerKey >= o0 && x.outerKey <= o1 && x.innerKey >= i0 && x.innerKey <= i1);
          expect(inside.every((x) => b.includes(x))).toBe(true);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('is deterministic', () => {
    fc.assert(
      fc.property(gridArb, ({ items, limits }) => {
        // Same partition regardless of input order (order inside a block is irrelevant).
        const key = (bs: GridItem[][]) => bs.map((b) => b.map((x) => `${x.outerKey}:${x.innerKey}`).sort().join(',')).sort().join('|');
        expect(key(partitionGrid(items, limits))).toBe(key(partitionGrid([...items].reverse(), limits)));
      }),
      { numRuns: 100 },
    );
  });
});

describe('listing plans for catalogues the provider might send tomorrow', () => {
  // Random cost changes (x0.2 .. x5 per product), random discontinued products and
  // random admin overrides: every channel's plan must still satisfy every limit.
  const catalogueArb = fc.record({
    factors: fc.array(fc.double({ min: 0.2, max: 5, noNaN: true }), { minLength: products.length, maxLength: products.length }),
    removed: fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: products.length, maxLength: products.length }),
    removeRate: fc.double({ min: 0, max: 0.3, noNaN: true }),
  });

  it.each(['SHOPEE', 'LAZADA', 'WEBSITE'] as const)('%s: valid for any cost shock', (channel) => {
    fc.assert(
      fc.property(catalogueArb, ({ factors, removed, removeRate }) => {
        const priced: PricedProduct[] = products
          .map((p, i) => ({ p, i }))
          .filter(({ i }) => removed[i]! >= removeRate)
          .map(({ p, i }) => {
            const cost = dec(p.netPriceUsd).times(factors[i]!.toFixed(3)).toDecimalPlaces(2).toString();
            return { ...p, netPriceUsd: Number(cost) > 0 ? cost : '0.01', priceMyr: defaultPriceMyr(Number(cost) > 0 ? cost : '0.01', { markup: '1.5', usdToMyr: '4.00' }) };
          });
        const plan = buildListingPlan(priced, CHANNEL_POLICIES[channel]);
        expect(validatePlan(plan, CHANNEL_POLICIES[channel], priced.map((p) => p.productCode))).toEqual([]);
      }),
      { numRuns: 40 },
    );
  });
});

describe('money', () => {
  const sen = fc.integer({ min: -10_000_000, max: 10_000_000 }).map((n) => dec(n).div(100));
  const weights = fc.array(fc.integer({ min: 0, max: 1_000_000 }).map((n) => dec(n).div(100)), { minLength: 1, maxLength: 30 });

  it('allocate() never loses or invents a sen, and each share is within one sen of exact', () => {
    fc.assert(
      fc.property(sen, weights, (total, w) => {
        const shares = allocate(total, w);
        expect(sum(shares).equals(total)).toBe(true);
        expect(shares.every((s) => s.decimalPlaces() <= 2)).toBe(true);
        const wSum = sum(w);
        if (!wSum.isZero()) {
          shares.forEach((s, i) => expect(s.minus(total.times(w[i]!).div(wSum)).abs().lessThan('0.01')).toBe(true));
        }
      }),
      { numRuns: 500 },
    );
  });

  it('the break-even price never loses money and is the lowest such price', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 50_000 }).map((n) => dec(n).div(100)), // cost USD
        fc.integer({ min: 300, max: 500 }).map((n) => dec(n).div(100)), // USD->MYR
        fc.integer({ min: 0, max: 400 }).map((n) => dec(n).div(10)), // fee %
        (cost, fx, fee) => {
          const be = breakEvenPriceMyr(cost, fx, fee);
          expect(estimatedUnitProfitMyr(be, cost, fx, fee).greaterThanOrEqualTo(0)).toBe(true);
          // One sen less loses money (before rounding to sen, exactly).
          const less = be.minus('0.01');
          const exactProfit = less.minus(less.times(fee).div(100)).minus(cost.times(fx));
          expect(exactProfit.lessThan(0)).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });

  it('the default price is the brief formula rounded half-up to the sen', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), (c) => {
        const cost = dec(c).div(100);
        expect(defaultPriceMyr(cost, { markup: '1.5', usdToMyr: '4.00' }).equals(toSen(cost.times(6)))).toBe(true);
      }),
    );
  });
});

describe('provider webhook signature', () => {
  const leaf = fc.oneof(fc.string({ minLength: 1, maxLength: 12 }), fc.integer());
  const key = fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9]{0,8}$/).filter((k) => k !== 'sign');
  const body = fc.dictionary(key, fc.oneof(leaf, fc.dictionary(key, leaf, { maxKeys: 4 }), fc.array(fc.dictionary(key, leaf, { minKeys: 1, maxKeys: 3 }), { minLength: 1, maxLength: 3 })), { minKeys: 1, maxKeys: 6 });

  function leaves(v: unknown, path: (string | number)[] = []): (string | number)[][] {
    if (Array.isArray(v)) return v.flatMap((x, i) => leaves(x, [...path, i]));
    if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => leaves(x, [...path, k]));
    return [path];
  }

  it.each(['indexed', 'json'] as const)('%s mode: a signed body verifies, and changing any value breaks it', (mode) => {
    fc.assert(
      fc.property(body, fc.nat(), (b, pick) => {
        const signed = { ...b, sign: providerSign(b, 'secret-123', mode) };
        expect(verifyProviderSignature(signed, 'secret-123', mode)).toBe(true);
        expect(verifyProviderSignature(signed, 'other-secret', mode)).toBe(false);
        const paths = leaves(b);
        fc.pre(paths.length > 0);
        const path = paths[pick % paths.length]!;
        const tampered = structuredClone(signed) as Record<string | number, unknown>;
        let node = tampered;
        for (const p of path.slice(0, -1)) node = node[p] as Record<string | number, unknown>;
        const last = path.at(-1)!;
        node[last] = `${String(node[last])}x`;
        expect(verifyProviderSignature(tampered, 'secret-123', mode)).toBe(false);
      }),
      { numRuns: 300 },
    );
  });
});
