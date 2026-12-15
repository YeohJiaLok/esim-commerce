import type { Decimal } from '../../common/money.js';
import type { NormalizedProduct, ProductType } from '../normalize.js';

export type ChannelCode = 'WEBSITE' | 'SHOPEE' | 'LAZADA';

/** Platform limits + our own curation choices for one channel. Pure data. */
export interface ChannelPolicy {
  channel: ChannelCode;
  /** Max variation tiers per listing (both marketplaces: 2). */
  maxTiers: 1 | 2;
  /** Max SKUs (variations) per listing; null = unlimited. */
  maxSkusPerListing: number | null;
  /** Max (highest price / lowest price) inside one listing; null = unlimited. */
  maxPriceRatio: Decimal | null;
  /** Max listing title length accepted by the platform. */
  maxTitleLength: number;
  curation: CurationRules;
}

export interface CurationRules {
  /**
   * Drop products that another product of the same destination and type beats on
   * every axis (at least as much data, at least as many days, no higher cost).
   * No informed buyer would pick them; showing them looks like a pricing error.
   */
  dropDominated: boolean;
  /**
   * Day-pass durations to offer, or null for all. Lets a channel trim long tails
   * (e.g. Hong Kong's 30 durations) without touching the others.
   */
  dayPassDurations: number[] | null;
}

/** A product as the grouping engine sees it: normalised + priced for one channel. */
export interface PricedProduct extends NormalizedProduct {
  /** Selling price on this channel in MYR (effective: override or rule price). */
  priceMyr: Decimal;
}

export interface DroppedProduct {
  productCode: string;
  reason: string;
}

export interface PlannedVariation {
  productCode: string;
  sellerSku: string;
  tier1Value: string;
  tier2Value: string; // "" for single-tier listings
  priceMyr: Decimal;
  sortOrder: number;
}

export interface PlannedListing {
  channel: ChannelCode;
  groupKey: string;
  destinationId: string;
  destinationName: string;
  productType: ProductType;
  title: string;
  tier1Name: string;
  tier1Options: string[];
  tier2Name: string | null;
  tier2Options: string[];
  variations: PlannedVariation[];
  minPriceMyr: Decimal;
  maxPriceMyr: Decimal;
  priceRatio: Decimal;
  /** [smallest allowance rank, shortest duration]: orders listings along both axes. */
  sortKey: [number, number];
  /** Kept as an admin pinned it; the engine did not choose it. */
  pinned?: boolean;
}

/** An admin's listing: these products stay together, whatever the engine would do. */
export interface PinnedGroup {
  groupKey: string;
  productCodes: string[];
}

export interface ListingPlan {
  channel: ChannelCode;
  listings: PlannedListing[];
  dropped: DroppedProduct[];
}

export interface Violation {
  groupKey: string;
  rule: string;
  detail: string;
}
