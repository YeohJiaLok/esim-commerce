import type { Channel, LedgerSource, RefundOrigin } from '../generated/prisma/enums.js';
import type { SettlementLine } from '../ledger/ledger.service.js';

/**
 * Channel-neutral shapes. Each marketplace adapter maps its own API payloads into
 * these, so order ingestion, refunds and profit are written once for all channels.
 */
export interface NormalizedOrderItem {
  /** Marketplace line id (Shopee "<item_id>:<model_id>", Lazada first order_item_id). */
  externalItemId: string;
  sellerSku: string;
  externalModelId?: string;
  quantity: number;
  unitPriceMyr: string;
  /** Per-unit marketplace references (Lazada: one order_item_id per unit). */
  unitRefs?: string[];
}

export interface NormalizedOrder {
  channel: Channel;
  externalOrderId: string;
  externalStatus: string;
  buyerName?: string | null;
  buyerEmail?: string | null;
  placedAt: Date;
  buyerPaidMyr: string;
  items: NormalizedOrderItem[];
  raw?: unknown;
}

export type RefundScope =
  | { kind: 'ALL' }
  | { kind: 'ITEMS'; items: { sellerSku?: string; externalItemId?: string; quantity: number }[] }
  | { kind: 'UNITS'; unitRefs: string[] };

export interface NormalizedRefund {
  channel: Channel;
  externalRefundId: string;
  externalOrderId: string;
  origin: RefundOrigin;
  reason?: string | null;
  /** What the marketplace refunded the buyer for this case. */
  buyerRefundMyr: string;
  scope: RefundScope;
  /** Only completed (money returned to buyer) refunds revoke eSIMs. */
  completed: boolean;
  requestedAt: Date;
  raw?: unknown;
}

export type MarketplaceEvent =
  | { kind: 'ORDER'; externalOrderId: string }
  | { kind: 'REFUND'; externalOrderId: string; externalRefundId: string };

export interface ParsedPush {
  /** Stable identity of this push, for de-duplication. */
  dedupeKey: string;
  eventType: string;
  events: MarketplaceEvent[];
}

export interface FetchedOrder {
  order: NormalizedOrder;
  paid: boolean;
  cancelled: boolean;
}

export interface ListingForPublish {
  listingId: string;
  title: string;
  tier1Name: string;
  tier1Options: string[];
  tier2Name: string | null;
  tier2Options: string[];
  variations: { sellerSku: string; tier1Value: string; tier2Value: string; priceMyr: string }[];
}

export interface PriceUpdate {
  modelId: string;
  sellerSku: string;
  priceMyr: string;
}

export interface DeliveryResult {
  method: string;
  recipient?: string | null;
  externalRef?: string | null;
}

export interface EsimForDelivery {
  channelOrderNo: string;
  iccid: string;
  qrCode: string;
  productName: string;
}

/** Everything the system needs from a marketplace. */
export interface ListingUpdate {
  title: string;
  availability: { modelId: string; sellerSku: string; onSale: boolean }[];
}

export interface MarketplaceAdapter {
  readonly channel: 'SHOPEE' | 'LAZADA';
  readonly settlementSource: LedgerSource;
  verifyPush(rawBody: Buffer, headers: Record<string, string | undefined>): boolean;
  parsePush(body: unknown): ParsedPush;
  fetchOrder(externalOrderId: string): Promise<FetchedOrder>;
  listOrdersUpdated(from: Date, to: Date): Promise<string[]>;
  listRefundsUpdated(from: Date, to: Date): Promise<NormalizedRefund[]>;
  fetchRefund(externalOrderId: string, externalRefundId: string): Promise<NormalizedRefund | null>;
  /** null = not settled yet (try again later). */
  fetchSettlement(externalOrderId: string): Promise<SettlementLine[] | null>;
  publishListing(listing: ListingForPublish): Promise<{ itemId: string; modelIds: Record<string, string> }>;
  pushPrices(itemId: string, prices: PriceUpdate[]): Promise<void>;
  /** Title and which SKUs are on sale (stock 0 takes a SKU off sale without changing the item's tiers). */
  updateListing(itemId: string, update: ListingUpdate): Promise<void>;
  /** Take an item off the marketplace (we archived the listing). */
  unlistItem(itemId: string): Promise<void>;
  deliverEsim(externalOrderId: string, esim: EsimForDelivery): Promise<DeliveryResult>;
  markFulfilled(externalOrderId: string): Promise<void>;
}

export const MARKETPLACE_ADAPTERS = Symbol('MARKETPLACE_ADAPTERS');
export type MarketplaceAdapters = Record<'SHOPEE' | 'LAZADA', MarketplaceAdapter>;
