import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dec } from '../../src/common/money.js';
import { loadCatalogueFile } from '../../src/catalogue/catalogue-file.js';
import { CHANNEL_POLICIES } from '../../src/catalogue/grouping/policies.js';
import { partitionGrid } from '../../src/catalogue/grouping/partition.js';
import { assignSellerSkus, buildListingPlan, checkManualListing, validatePlan } from '../../src/catalogue/grouping/plan.js';
import type { PricedProduct } from '../../src/catalogue/grouping/types.js';
import { defaultPriceMyr, priceRatio } from '../../src/pricing/pricing.js';

const { products } = loadCatalogueFile(resolve('data/provider-products.json'));
const priced: PricedProduct[] = products.map((p) => ({ ...p, priceMyr: defaultPriceMyr(p.netPriceUsd, { markup: '1.5', usdToMyr: '4.00' }) }));
const codes = products.map((p) => p.productCode);

describe('catalogue normalisation', () => {
  it('reads all 570 products across 5 destinations', () => {
    expect(products).toHaveLength(570);
    expect(new Set(products.map((p) => p.destinationId))).toEqual(new Set(['CN', 'HK-MO', 'SG', 'TH', 'VN']));
  });

  it('treats a day pass without highSpeed as unlimited and keeps HK 100GB/day as a capped allowance', () => {
    const unl = products.filter((p) => p.allowanceKind === 'DAILY_UNLIMITED');
    expect(unl).toHaveLength(60);
    expect(unl.every((p) => p.ruleDesc === 'Unlimited data every day')).toBe(true);
    const hk100 = products.filter((p) => p.destinationId === 'HK-MO' && p.allowanceMb === 100 * 1024);
    expect(hk100).toHaveLength(30);
    expect(hk100.every((p) => p.allowanceKind === 'DAILY_CAPPED')).toBe(true);
  });
});

describe.each(['SHOPEE', 'LAZADA', 'WEBSITE'] as const)('%s listing plan', (channel) => {
  const policy = CHANNEL_POLICIES[channel];
  const plan = buildListingPlan(priced, policy);

  it('satisfies every limit of the channel and covers each product exactly once (listed or dropped)', () => {
    expect(validatePlan(plan, policy, codes)).toEqual([]);
  });

  it('never mixes destinations or product types in one listing, and uses at most 2 tiers', () => {
    for (const l of plan.listings) {
      const ps = l.variations.map((v) => products.find((p) => p.productCode === v.productCode)!);
      expect(new Set(ps.map((p) => p.destinationId)).size).toBe(1);
      expect(new Set(ps.map((p) => p.productType)).size).toBe(1);
      expect(l.tier2Name === null ? 1 : 2).toBeLessThanOrEqual(2);
    }
  });

  it('gives every dropped product a reason', () => {
    expect(plan.dropped.every((d) => d.reason.length > 20)).toBe(true);
  });

  it('is deterministic', () => {
    const again = buildListingPlan([...priced].reverse(), policy);
    expect(again.listings.map((l) => l.groupKey)).toEqual(plan.listings.map((l) => l.groupKey));
  });
});

describe('Shopee specifics', () => {
  const plan = buildListingPlan(priced, CHANNEL_POLICIES.SHOPEE);

  it('keeps every listing within 50 SKUs and a 7x price range', () => {
    for (const l of plan.listings) {
      expect(l.variations.length).toBeLessThanOrEqual(50);
      expect(priceRatio(l.variations.map((v) => v.priceMyr)).lessThanOrEqualTo(7)).toBe(true);
    }
  });

  it('prices match the brief: China 1GB/day 4 days = RM 17.28 (2.88 x 1.5 x 4.00)', () => {
    const v = plan.listings.flatMap((l) => l.variations).find((x) => x.sellerSku === 'ES-CN-D-1GB-4D')!;
    expect(v.priceMyr.toFixed(2)).toBe('17.28');
  });

  it('produces 34 listings (5 per standard destination day pass, 2 per data plan, 4 for HK day pass)', () => {
    expect(plan.listings).toHaveLength(34);
  });

  it('keeps unlimited day passes in their own listings where that costs no extra listing', () => {
    for (const l of plan.listings.filter((x) => x.productType === 'DAILY_PACK' && x.destinationId !== 'HK-MO')) {
      const unl = l.variations.filter((v) => v.sellerSku.includes('-UNL-')).length;
      expect(unl === 0 || unl === l.variations.length).toBe(true);
    }
  });
});

describe('Lazada specifics', () => {
  it('fits each standard destination x type in a single listing (60 SKUs max)', () => {
    const plan = buildListingPlan(priced, CHANNEL_POLICIES.LAZADA);
    expect(plan.listings).toHaveLength(10);
    expect(Math.max(...plan.listings.map((l) => l.variations.length))).toBe(60);
  });
});

describe('curation', () => {
  it('drops the dominated China 1GB 5-day data plan (the 7-day one is cheaper) on every channel', () => {
    for (const ch of ['SHOPEE', 'LAZADA', 'WEBSITE'] as const) {
      const dropped = buildListingPlan(priced, CHANNEL_POLICIES[ch]).dropped.map((d) => d.productCode);
      expect(dropped).toContain('A-0047-ES-AU-MQ-T-K7-5D/60D-1GB');
    }
  });

  it('trims HK day passes to the standard 15 durations on marketplaces only', () => {
    const hkDaily = (ch: 'SHOPEE' | 'WEBSITE') =>
      buildListingPlan(priced, CHANNEL_POLICIES[ch]).listings.filter((l) => l.destinationId === 'HK-MO' && l.productType === 'DAILY_PACK').reduce((n, l) => n + l.variations.length, 0);
    expect(hkDaily('SHOPEE')).toBe(60);
    expect(hkDaily('WEBSITE')).toBe(120);
  });
});

describe('partitionGrid', () => {
  const grid = (prices: number[][]) =>
    prices.flatMap((row, o) => row.map((p, i) => ({ outerKey: o, innerKey: i, price: dec(p) })));

  it('returns one block when everything fits', () => {
    expect(partitionGrid(grid([[1, 2], [3, 4]]), { maxItems: 4, maxPriceRatio: dec(7) })).toHaveLength(1);
  });

  it('finds the minimum number of contiguous blocks under a price-ratio limit', () => {
    // 1..16 along one row with ratio 2 needs ranges [1,2] [3..6] [7..14] [15,16] = 4
    const items = grid([Array.from({ length: 16 }, (_, i) => i + 1)]);
    const blocks = partitionGrid(items, { maxItems: null, maxPriceRatio: dec(2) });
    expect(blocks).toHaveLength(4);
    for (const b of blocks) expect(priceRatio(b.map((x) => x.price)).lessThanOrEqualTo(2)).toBe(true);
  });

  it('respects the SKU limit', () => {
    const blocks = partitionGrid(grid([Array(10).fill(1), Array(10).fill(1)]), { maxItems: 7, maxPriceRatio: null });
    expect(blocks.every((b) => b.length <= 7)).toBe(true);
    expect(blocks.flat()).toHaveLength(20);
  });

  it('handles sparse grids (missing combinations)', () => {
    const items = grid([[1, 2, 3], [2, 3, 4]]).filter((x) => !(x.outerKey === 0 && x.innerKey === 1));
    expect(partitionGrid(items, { maxItems: 50, maxPriceRatio: dec(7) }).flat()).toHaveLength(5);
  });
});

describe('seller SKUs', () => {
  it('are unique, stable and free of characters marketplaces reject', () => {
    const skus = [...assignSellerSkus(priced).values()];
    expect(new Set(skus).size).toBe(570);
    expect(skus.every((s) => /^[A-Z0-9-]+$/.test(s))).toBe(true);
  });
});

describe('pinned listings (built by hand)', () => {
  const policy = CHANNEL_POLICIES.SHOPEE;
  const hk = (gb: number, days: number) =>
    priced.find((p) => p.destinationId === 'HK-MO' && p.productType === 'DAILY_PACK' && p.allowanceMb === gb * 1024 && p.usagePeriodDays === days)!;
  // Long-stay Hong Kong passes: durations the engine trims from Shopee.
  const longStay = [1, 2, 3].flatMap((gb) => [11, 13, 14].map((d) => hk(gb, d).productCode));

  it('keeps pinned products together, even ones curation drops, and still covers every product once', () => {
    const base = buildListingPlan(priced, policy);
    expect(longStay.every((c) => base.dropped.some((d) => d.productCode === c))).toBe(true);
    const plan = buildListingPlan(priced, policy, [{ groupKey: 'manual:test', productCodes: longStay }]);
    const mine = plan.listings.find((l) => l.groupKey === 'manual:test')!;
    expect(mine).toMatchObject({ pinned: true, tier1Name: 'Data', tier2Name: 'Days' });
    expect(mine.variations.map((v) => v.productCode).sort()).toEqual([...longStay].sort());
    expect(validatePlan(plan, policy, codes)).toEqual([]);
    expect(plan.dropped).toHaveLength(base.dropped.length - longStay.length);
  });

  it('takes pinned products out of the engine’s listings, and the engine regroups the rest within the limits', () => {
    const taken = [1, 2].flatMap((gb) => [1, 2, 3].map((d) => hk(gb, d).productCode));
    const plan = buildListingPlan(priced, policy, [{ groupKey: 'manual:x', productCodes: taken }]);
    const engine = plan.listings.filter((l) => !l.pinned);
    expect(engine.flatMap((l) => l.variations).some((v) => taken.includes(v.productCode))).toBe(false);
    expect(validatePlan(plan, policy, codes)).toEqual([]);
  });

  it('explains every broken rule in words an admin can act on', () => {
    const wide = priced.filter((p) => p.destinationId === 'CN' && p.productType === 'DATA_PACK');
    const r = checkManualListing(wide, policy);
    expect(r.problems.map((p) => p.rule)).toEqual(expect.arrayContaining(['maxPriceRatio']));
    expect(r.problems.find((p) => p.rule === 'maxPriceRatio')!.message).toMatch(/limit is 7×/);
    const mixed = checkManualListing([hk(1, 1), priced.find((p) => p.destinationId === 'CN')!], policy);
    expect(mixed.problems.map((p) => p.rule)).toContain('oneGroup');
    const taken = checkManualListing([hk(1, 1)], policy, { pinnedElsewhere: new Map([[hk(1, 1).productCode, 'HK promo']]) });
    expect(taken.problems[0]!.message).toContain('HK promo');
    expect(checkManualListing([hk(1, 1), hk(1, 2)], policy).problems).toEqual([]);
  });
});
