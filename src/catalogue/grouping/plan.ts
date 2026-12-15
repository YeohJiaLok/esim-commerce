import { createHash } from 'node:crypto';

import { priceRatio } from '../../pricing/pricing.js';
import { allowanceLabel, allowanceRank, daysLabel, type ProductType } from '../normalize.js';
import { curate } from './curation.js';
import { partitionGrid, type GridItem } from './partition.js';
import type {
  ChannelPolicy,
  ListingPlan,
  PinnedGroup,
  PlannedListing,
  PlannedVariation,
  PricedProduct,
  Violation,
} from './types.js';

/**
 * Build the listing plan for one channel:
 *   1. curate (drop products the channel will not sell, with reasons)
 *   2. bucket by destination x product type (the brief's grouping key)
 *   3. partition each bucket into rectangles that satisfy the channel's limits
 *   4. turn each rectangle into a listing with tiers, title, SKUs and prices
 *
 * Pinned groups (listings an admin built or froze) are taken out first: their
 * products become exactly those listings, even ones curation would drop, and the
 * engine partitions only what is left. Curation still looks at the whole catalogue,
 * so pinning a product never changes which of the others count as dominated.
 *
 * Pure and deterministic: the same catalogue, prices, pins and policy always produce
 * the same plan, with the same groupKeys, so applying it is an idempotent upsert.
 */
export function buildListingPlan(products: PricedProduct[], policy: ChannelPolicy, pinned: PinnedGroup[] = []): ListingPlan {
  const curated = curate(products, policy.curation);
  const skus = assignSellerSkus(products);
  const byCode = new Map(products.map((p) => [p.productCode, p]));
  const taken = new Set<string>();
  const pinnedListings: PlannedListing[] = [];
  for (const g of pinned) {
    const members = g.productCodes.filter((c) => !taken.has(c)).map((c) => byCode.get(c)).filter((p): p is PricedProduct => p !== undefined);
    members.forEach((p) => taken.add(p.productCode));
    if (members.length) pinnedListings.push({ ...buildListing(members, policy, skus), groupKey: g.groupKey, pinned: true });
  }
  const kept = curated.kept.filter((p) => !taken.has(p.productCode));
  const dropped = curated.dropped.filter((d) => !taken.has(d.productCode));

  const buckets = new Map<string, PricedProduct[]>();
  for (const p of kept) {
    const key = `${p.destinationId}|${p.productType}`;
    const list = buckets.get(key) ?? [];
    list.push(p);
    buckets.set(key, list);
  }

  const listings: PlannedListing[] = [...pinnedListings];
  for (const bucket of [...buckets.values()]) {
    const allowanceAxis = [...new Set(bucket.map(allowanceRank))].sort((a, b) => a - b);
    const dayAxis = [...new Set(bucket.map((p) => p.usagePeriodDays))].sort((a, b) => a - b);
    const items = bucket.map((p) => ({
      outerKey: allowanceAxis.indexOf(allowanceRank(p)),
      innerKey: dayAxis.indexOf(p.usagePeriodDays),
      price: p.priceMyr,
      family: allowanceFamily(p),
      product: p,
    })) satisfies (GridItem & { product: PricedProduct })[];

    const blocks = partitionGrid(items, {
      maxItems: policy.maxSkusPerListing,
      maxPriceRatio: policy.maxPriceRatio,
    });
    for (const block of blocks) {
      listings.push(buildListing(block.map((b) => b.product), policy, skus));
    }
  }

  listings.sort(compareListings);
  return { channel: policy.channel, listings, dropped: dropped.sort((a, b) => a.productCode.localeCompare(b.productCode)) };
}

/** Check a plan (or a live listing after a price override) against a policy. */
export function validateListing(
  l: Pick<PlannedListing, 'groupKey' | 'variations' | 'title' | 'tier2Name'>,
  policy: ChannelPolicy,
): Violation[] {
  const v: Violation[] = [];
  const tiers = l.tier2Name ? 2 : 1;
  if (tiers > policy.maxTiers) v.push({ groupKey: l.groupKey, rule: 'maxTiers', detail: `${tiers} tiers > ${policy.maxTiers}` });
  if (policy.maxSkusPerListing !== null && l.variations.length > policy.maxSkusPerListing) {
    v.push({ groupKey: l.groupKey, rule: 'maxSkusPerListing', detail: `${l.variations.length} SKUs > ${policy.maxSkusPerListing}` });
  }
  if (policy.maxPriceRatio !== null) {
    const ratio = priceRatio(l.variations.map((x) => x.priceMyr));
    if (ratio.greaterThan(policy.maxPriceRatio)) {
      v.push({ groupKey: l.groupKey, rule: 'maxPriceRatio', detail: `price ratio ${ratio.toFixed(2)} > ${policy.maxPriceRatio.toString()}` });
    }
  }
  if (l.title.length > policy.maxTitleLength) {
    v.push({ groupKey: l.groupKey, rule: 'maxTitleLength', detail: `${l.title.length} chars > ${policy.maxTitleLength}` });
  }
  const combos = new Set(l.variations.map((x) => `${x.tier1Value}|${x.tier2Value}`));
  if (combos.size !== l.variations.length) v.push({ groupKey: l.groupKey, rule: 'uniqueTiers', detail: 'duplicate tier combination' });
  return v;
}

/**
 * Rules for a listing an admin builds by hand, in words an admin can act on. On top of
 * the channel's limits: one destination and type, no product twice, and no product
 * another pinned listing already holds.
 */
export function checkManualListing(
  products: PricedProduct[],
  policy: ChannelPolicy,
  opts: { title?: string | null; pinnedElsewhere?: Map<string, string>; minSkus?: number } = {},
): { listing: PlannedListing | null; problems: { rule: string; message: string }[] } {
  const problems: { rule: string; message: string }[] = [];
  const minSkus = opts.minSkus ?? 1;
  if (products.length < minSkus) problems.push({ rule: 'minSkus', message: `Pick at least ${minSkus} SKU${minSkus > 1 ? 's' : ''}.` });
  if (new Set(products.map((p) => p.productCode)).size !== products.length) problems.push({ rule: 'duplicate', message: 'A product is picked twice.' });
  const groups = new Set(products.map((p) => `${p.destinationId}|${p.productType}`));
  if (groups.size > 1) problems.push({ rule: 'oneGroup', message: 'A listing holds one destination and one plan type (day pass or data plan).' });
  for (const p of products) {
    const holder = opts.pinnedElsewhere?.get(p.productCode);
    if (holder) problems.push({ rule: 'pinnedElsewhere', message: `${allowanceLabel(p)} ${daysLabel(p.usagePeriodDays)} is already in the pinned listing “${holder}”.` });
  }
  if (products.length === 0 || groups.size > 1) return { listing: null, problems };

  const listing = buildListing(products, policy, assignSellerSkus(products));
  const title = opts.title?.trim() || listing.title;
  for (const v of validateListing({ ...listing, title }, policy)) {
    const message =
      v.rule === 'maxSkusPerListing' ? `${listing.variations.length} SKUs: ${policy.channel === 'SHOPEE' ? 'Shopee' : policy.channel === 'LAZADA' ? 'Lazada' : 'this channel'} allows at most ${policy.maxSkusPerListing} per listing.`
      : v.rule === 'maxPriceRatio' ? `The highest price is ${listing.priceRatio.toFixed(2)}× the lowest; the limit is ${policy.maxPriceRatio!.toString()}×. Drop the cheapest or the dearest SKUs.`
      : v.rule === 'maxTitleLength' ? `The title has ${title.length} characters; the limit is ${policy.maxTitleLength}.`
      : v.rule === 'maxTiers' ? `This channel allows ${policy.maxTiers} variation tier(s).`
      : v.detail;
    problems.push({ rule: v.rule, message });
  }
  return { listing, problems };
}

export function validatePlan(plan: ListingPlan, policy: ChannelPolicy, allProductCodes: string[]): Violation[] {
  const violations = plan.listings.flatMap((l) => validateListing(l, policy));
  // Every product is either listed exactly once or dropped with a reason.
  const seen = new Map<string, number>();
  for (const l of plan.listings) for (const v of l.variations) seen.set(v.productCode, (seen.get(v.productCode) ?? 0) + 1);
  for (const d of plan.dropped) seen.set(d.productCode, (seen.get(d.productCode) ?? 0) + 1);
  for (const code of allProductCodes) {
    const n = seen.get(code) ?? 0;
    if (n !== 1) violations.push({ groupKey: '-', rule: 'coverage', detail: `${code} appears ${n} times (listed + dropped)` });
  }
  return violations;
}

// ---------------------------------------------------------------------------

/**
 * Day passes with no cap, or a cap no traveller will hit in a day (>= 50GB/day, e.g.
 * Hong Kong's "100GB/Day"), are "unlimited-class"; the partitioner prefers not to
 * mix them with capped passes in one listing. We still DISPLAY "100GB/Day": calling
 * a capped plan "Unlimited" would misdescribe it to the buyer.
 */
export const UNLIMITED_CLASS_MB_PER_DAY = 50 * 1024;
function allowanceFamily(p: PricedProduct): string {
  if (p.productType !== 'DAILY_PACK') return 'total';
  return p.allowanceMb === null || p.allowanceMb >= UNLIMITED_CLASS_MB_PER_DAY ? 'unlimited' : 'capped';
}

const TYPE_LABEL: Record<ProductType, string> = { DAILY_PACK: 'Day Pass', DATA_PACK: 'Data Plan' };

/**
 * Turn a set of products (one destination and type) into a listing: tiers, title,
 * seller SKUs, prices. Used for engine rectangles and for listings an admin builds.
 */
export function buildListing(products: PricedProduct[], policy: ChannelPolicy, skus: Map<string, string>): PlannedListing {
  const first = products[0]!;
  const byAllowance = [...new Map(products.map((p) => [allowanceRank(p), p])).values()].sort(
    (a, b) => allowanceRank(a) - allowanceRank(b),
  );
  const days = [...new Set(products.map((p) => p.usagePeriodDays))].sort((a, b) => a - b);
  const dataOptions = byAllowance.map(allowanceLabel);
  const dayOptions = days.map(daysLabel);

  // Tier 1 = Data, Tier 2 = Days. A listing with a single allowance (e.g. Unlimited)
  // only needs one tier; the allowance goes into the title instead.
  const singleAllowance = dataOptions.length === 1;
  const tier1Name = singleAllowance ? 'Days' : 'Data';
  const tier2Name = singleAllowance ? null : 'Days';

  const variations: PlannedVariation[] = [...products]
    .sort((a, b) => allowanceRank(a) - allowanceRank(b) || a.usagePeriodDays - b.usagePeriodDays)
    .map((p, i) => ({
      productCode: p.productCode,
      sellerSku: skus.get(p.productCode)!,
      tier1Value: singleAllowance ? daysLabel(p.usagePeriodDays) : allowanceLabel(p),
      tier2Value: singleAllowance ? '' : daysLabel(p.usagePeriodDays),
      priceMyr: p.priceMyr,
      sortOrder: i,
    }));

  const prices = variations.map((v) => v.priceMyr);
  const min = prices.reduce((a, b) => (b.lessThan(a) ? b : a));
  const max = prices.reduce((a, b) => (b.greaterThan(a) ? b : a));

  const dataPart =
    first.productType === 'DAILY_PACK'
      ? singleAllowance
        ? dataOptions[0] === 'Unlimited' ? 'Unlimited Data' : dataOptions[0]!
        : `${byAllowance.map((p) => allowanceLabel(p).replace('/Day', '')).join('/')} per Day`
      : rangeLabel(dataOptions);
  const daysPart = days.length === 1 ? daysLabel(days[0]!) : `${days[0]}-${days[days.length - 1]} Days`;
  const title = truncate(
    `${first.destinationName} eSIM ${TYPE_LABEL[first.productType]} ${dataPart}, ${daysPart}`,
    policy.maxTitleLength,
  );

  const groupKey = [
    first.destinationId,
    first.productType,
    `${dataOptions[0]}..${dataOptions[dataOptions.length - 1]}`,
    `${days[0]}..${days[days.length - 1]}`,
  ].join(':');

  return {
    channel: policy.channel,
    groupKey,
    destinationId: first.destinationId,
    destinationName: first.destinationName,
    productType: first.productType,
    title,
    tier1Name,
    tier1Options: singleAllowance ? dayOptions : dataOptions,
    tier2Name,
    tier2Options: singleAllowance ? [] : dayOptions,
    variations,
    minPriceMyr: min,
    maxPriceMyr: max,
    priceRatio: max.div(min).toDecimalPlaces(2),
    sortKey: [allowanceRank(byAllowance[0]!), days[0]!],
  };
}

function rangeLabel(options: string[]): string {
  return options.length === 1 ? options[0]! : `${options[0]}-${options[options.length - 1]}`;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 3).trimEnd()}...`;
}

function compareListings(a: PlannedListing, b: PlannedListing): number {
  return (
    a.destinationId.localeCompare(b.destinationId) ||
    a.productType.localeCompare(b.productType) ||
    a.sortKey[0] - b.sortKey[0] ||
    a.sortKey[1] - b.sortKey[1] ||
    a.groupKey.localeCompare(b.groupKey)
  );
}

/**
 * Our seller SKU, identical on every channel, e.g. ES-CN-D-1GB-4D, ES-HKMO-P-10GB-7D,
 * ES-TH-D-UNL-30D. Marketplace orders are matched back to products by this code, so
 * it must be stable and must avoid characters marketplaces reject (the provider's
 * productCode contains "/"). If the provider ever ships two products with the same
 * attributes, the later one gets a short hash of its productCode as a suffix.
 */
export function assignSellerSkus(products: PricedProduct[]): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set<string>();
  for (const p of [...products].sort((a, b) => a.productCode.localeCompare(b.productCode))) {
    const dest = p.destinationId.replace(/-/g, '');
    const type = p.productType === 'DAILY_PACK' ? 'D' : 'P';
    const alloc = allowanceLabel(p).replace('/Day', '').replace('Unlimited', 'UNL');
    let sku = `ES-${dest}-${type}-${alloc}-${p.usagePeriodDays}D`;
    if (taken.has(sku)) sku = `${sku}-${createHash('sha1').update(p.productCode).digest('hex').slice(0, 6).toUpperCase()}`;
    taken.add(sku);
    out.set(p.productCode, sku);
  }
  return out;
}

