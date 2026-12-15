import { dec } from '../../common/money.js';
import type { ChannelCode, ChannelPolicy } from './types.js';

/** The day-pass durations every destination except Hong Kong & Macau offers. */
export const STANDARD_DAY_PASS_DURATIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30];

/**
 * Limits from the assignment brief (Shopee MY / Lazada MY), plus our curation.
 *
 * - Shopee: 2 tiers, 50 SKUs, highest/lowest price <= 7x, title <= 120 chars.
 * - Lazada: 2 tiers, 60 SKUs, no price-range limit, title <= 255 chars.
 * - Website: our own UI, no limits (a long title is still capped for SEO sanity).
 *
 * On the marketplaces, Hong Kong & Macau day passes are trimmed to the same 15
 * durations as every other destination (see README "Dropped products"). The website
 * keeps all 30 because exact-length day passes are a real saving for the buyer and
 * the website has no SKU limit.
 */
export const CHANNEL_POLICIES: Record<ChannelCode, ChannelPolicy> = {
  SHOPEE: {
    channel: 'SHOPEE',
    maxTiers: 2,
    maxSkusPerListing: 50,
    maxPriceRatio: dec(7),
    maxTitleLength: 120,
    curation: { dropDominated: true, dayPassDurations: STANDARD_DAY_PASS_DURATIONS },
  },
  LAZADA: {
    channel: 'LAZADA',
    maxTiers: 2,
    maxSkusPerListing: 60,
    maxPriceRatio: null,
    maxTitleLength: 255,
    curation: { dropDominated: true, dayPassDurations: STANDARD_DAY_PASS_DURATIONS },
  },
  WEBSITE: {
    channel: 'WEBSITE',
    maxTiers: 2,
    maxSkusPerListing: null,
    maxPriceRatio: null,
    maxTitleLength: 255,
    curation: { dropDominated: true, dayPassDurations: null },
  },
};
