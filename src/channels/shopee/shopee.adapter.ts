import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { AppConfig } from '../../config/app-config.js';
import { dec, sum } from '../../common/money.js';
import { PermanentError } from '../../common/errors.js';
import type { SettlementLine } from '../../ledger/ledger.service.js';
import type {
  DeliveryResult,
  EsimForDelivery,
  FetchedOrder,
  ListingForPublish,
  MarketplaceAdapter,
  NormalizedRefund,
  ParsedPush,
  PriceUpdate,
  ListingUpdate,
} from '../channel.types.js';
import type { ShopeeApi } from './shopee.api.js';
import { verifyShopeePush } from './shopee.signing.js';

// ---- Shopee v2 payload shapes (only the fields we use) ------------------------

export interface ShopeeOrderItem {
  item_id: number;
  item_name?: string;
  item_sku?: string;
  model_id: number;
  model_sku?: string;
  model_quantity_purchased: number;
  model_original_price: number;
  model_discounted_price?: number;
}
export interface ShopeeOrder {
  order_sn: string;
  order_status: string;
  create_time: number;
  update_time: number;
  total_amount: number;
  currency?: string;
  buyer_username?: string;
  item_list: ShopeeOrderItem[];
}
export interface ShopeeReturn {
  return_sn: string;
  order_sn: string;
  status: string;
  refund_amount: number;
  reason?: string;
  create_time: number;
  update_time: number;
  item: { item_id: number; model_id: number; amount: number; variation_sku?: string; item_sku?: string }[];
}
export interface ShopeeOrderIncome {
  escrow_amount?: number;
  original_price?: number;
  seller_discount?: number;
  voucher_from_seller?: number;
  commission_fee?: number;
  service_fee?: number;
  seller_transaction_fee?: number;
  seller_return_refund?: number;
}

/** Statuses after payment in which we fulfil. IN_CANCEL waits for the buyer/seller outcome. */
const PAID = new Set(['READY_TO_SHIP', 'PROCESSED', 'SHIPPED', 'TO_CONFIRM_RECEIVE', 'COMPLETED', 'TO_RETURN']);
/** Return statuses where the buyer has been (or is being) refunded. */
const RETURN_REFUNDED = new Set(['ACCEPTED', 'REFUND_PAID']);
/** Push code for "order status update" (Shopee push mechanism). */
export const SHOPEE_PUSH_ORDER_STATUS = 3;
/** Shopee caps get_order_list / get_return_list windows at 15 days. */
const MAX_WINDOW_MS = 15 * 86_400_000;

/**
 * Shopee MY adapter (Open Platform v2).
 *
 * Orders: push code 3 tells us an order changed; we always re-read the order with
 * get_order_detail (the push is a hint, the API is the truth), and a poll over
 * get_order_list (update_time window) catches anything the push missed.
 * Returns/refunds: polled with get_return_list (ACCEPTED/REFUND_PAID); cancellations
 * come through the order status (CANCELLED).
 * Profit: v2.payment.get_escrow_detail once the order is COMPLETED.
 */
export class ShopeeAdapter implements MarketplaceAdapter {
  readonly channel = 'SHOPEE' as const;
  readonly settlementSource = 'SHOPEE_ESCROW' as const;
  private readonly logger = new Logger('ShopeeAdapter');

  constructor(
    private readonly api: ShopeeApi,
    private readonly config: AppConfig,
  ) {}

  verifyPush(rawBody: Buffer, headers: Record<string, string | undefined>): boolean {
    return verifyShopeePush(this.config.env.SHOPEE_PARTNER_KEY, this.config.env.SHOPEE_PUSH_URL, rawBody, headers.authorization);
  }

  parsePush(body: unknown): ParsedPush {
    const b = body as { code?: number; data?: { ordersn?: string; status?: string; update_time?: number } };
    if (b.code === SHOPEE_PUSH_ORDER_STATUS && b.data?.ordersn) {
      return {
        eventType: 'order_status',
        dedupeKey: `3:${b.data.ordersn}:${b.data.status ?? ''}:${b.data.update_time ?? ''}`,
        events: [{ kind: 'ORDER', externalOrderId: b.data.ordersn }],
      };
    }
    return { eventType: `code_${b.code ?? 'unknown'}`, dedupeKey: `x:${createHash('sha256').update(JSON.stringify(body)).digest('hex')}`, events: [] };
  }

  async fetchOrder(orderSn: string): Promise<FetchedOrder> {
    const r = await this.api.request<{ order_list: ShopeeOrder[] }>('GET', '/api/v2/order/get_order_detail', {
      order_sn_list: orderSn,
      response_optional_fields: 'buyer_username,item_list,total_amount',
    });
    const o = r.order_list?.[0];
    if (!o) throw new Error(`Shopee order ${orderSn} not found`);
    return {
      paid: PAID.has(o.order_status),
      cancelled: o.order_status === 'CANCELLED',
      order: {
        channel: 'SHOPEE',
        externalOrderId: o.order_sn,
        externalStatus: o.order_status,
        buyerName: o.buyer_username ?? null,
        buyerEmail: null, // Shopee does not share buyer email; eSIM goes out through Shopee chat
        placedAt: new Date(o.create_time * 1000),
        buyerPaidMyr: dec(o.total_amount).toFixed(2),
        items: o.item_list.map((i) => ({
          externalItemId: `${i.item_id}:${i.model_id}`,
          sellerSku: i.model_sku || i.item_sku || '',
          externalModelId: String(i.model_id),
          quantity: i.model_quantity_purchased,
          unitPriceMyr: dec(i.model_discounted_price ?? i.model_original_price).toFixed(2),
        })),
        raw: o,
      },
    };
  }

  async listOrdersUpdated(from: Date, to: Date): Promise<string[]> {
    const out: string[] = [];
    for (const [f, t] of windows(from, to)) {
      let cursor = '';
      for (;;) {
        const r = await this.api.request<{ more: boolean; next_cursor: string; order_list: { order_sn: string }[] }>('GET', '/api/v2/order/get_order_list', {
          time_range_field: 'update_time', time_from: secs(f), time_to: secs(t), page_size: 100, cursor,
        });
        out.push(...(r.order_list ?? []).map((o) => o.order_sn));
        if (!r.more) break;
        cursor = r.next_cursor;
      }
    }
    return [...new Set(out)];
  }

  async listRefundsUpdated(from: Date, to: Date): Promise<NormalizedRefund[]> {
    const out: NormalizedRefund[] = [];
    for (const [f, t] of windows(from, to)) {
      for (let page = 0; ; page++) {
        const r = await this.api.request<{ more: boolean; return: ShopeeReturn[] }>('GET', '/api/v2/returns/get_return_list', {
          page_no: page, page_size: 100, update_time_from: secs(f), update_time_to: secs(t),
        });
        out.push(...(r.return ?? []).map(toRefund));
        if (!r.more) break;
      }
    }
    return out;
  }

  async fetchRefund(orderSn: string, refundId: string): Promise<NormalizedRefund | null> {
    if (refundId.startsWith('cancel:')) return this.cancellationRefund(orderSn);
    const r = await this.api.request<ShopeeReturn>('GET', '/api/v2/returns/get_return_detail', { return_sn: refundId });
    return r?.return_sn ? toRefund(r) : null;
  }

  /** A cancelled paid order: Shopee refunds the buyer in full. */
  async cancellationRefund(orderSn: string): Promise<NormalizedRefund | null> {
    const { order, cancelled } = await this.fetchOrder(orderSn);
    if (!cancelled) return null;
    return {
      channel: 'SHOPEE', externalRefundId: `cancel:${orderSn}`, externalOrderId: orderSn, origin: 'SHOPEE_CANCELLATION',
      reason: 'Order cancelled', buyerRefundMyr: order.buyerPaidMyr, scope: { kind: 'ALL' }, completed: true, requestedAt: new Date(), raw: order.raw,
    };
  }

  /**
   * Escrow = what Shopee pays out for the order. We book its components and add a
   * reconciling line so the ledger always sums to escrow_amount exactly.
   */
  async fetchSettlement(orderSn: string): Promise<SettlementLine[] | null> {
    const { order } = await this.fetchOrder(orderSn);
    if (order.externalStatus !== 'COMPLETED') return null; // escrow is final only once the order completes
    const r = await this.api.request<{ order_sn: string; order_income: ShopeeOrderIncome }>('GET', '/api/v2/payment/get_escrow_detail', { order_sn: orderSn });
    const inc = r.order_income;
    if (inc?.escrow_amount === undefined) return null;
    const n = (v?: number) => dec(v ?? 0);
    const lines = ([
      { kind: 'SALE', amountMyr: n(inc.original_price), ref: 'original_price', description: 'Shopee escrow: original_price' },
      { kind: 'CHANNEL_ADJUSTMENT', amountMyr: n(inc.seller_discount).plus(n(inc.voucher_from_seller)).abs().negated(), ref: 'seller_discounts', description: 'Shopee escrow: seller_discount + voucher_from_seller' },
      { kind: 'CHANNEL_COMMISSION', amountMyr: n(inc.commission_fee).abs().negated(), ref: 'commission_fee', description: 'Shopee escrow: commission_fee' },
      { kind: 'CHANNEL_SERVICE_FEE', amountMyr: n(inc.service_fee).abs().negated(), ref: 'service_fee', description: 'Shopee escrow: service_fee' },
      { kind: 'PAYMENT_FEE', amountMyr: n(inc.seller_transaction_fee).abs().negated(), ref: 'seller_transaction_fee', description: 'Shopee escrow: seller_transaction_fee' },
      { kind: 'BUYER_REFUND', amountMyr: n(inc.seller_return_refund).abs().negated(), ref: 'seller_return_refund', description: 'Shopee escrow: seller_return_refund' },
    ] satisfies SettlementLine[]).filter((l) => !l.amountMyr.isZero()) as SettlementLine[];
    const diff = n(inc.escrow_amount).minus(sum(lines.map((l) => l.amountMyr)));
    if (!diff.isZero()) lines.push({ kind: 'CHANNEL_ADJUSTMENT', amountMyr: diff, ref: 'escrow_reconciliation', description: 'Shopee escrow: other items (reconciled to escrow_amount)' });
    return lines;
  }

  /** v2.product.add_item, then v2.product.init_tier_variation (tiers + one model per SKU). */
  async publishListing(l: ListingForPublish): Promise<{ itemId: string; modelIds: Record<string, string> }> {
    const minPrice = Math.min(...l.variations.map((v) => Number(v.priceMyr)));
    const item = await this.api.request<{ item_id: number }>('POST', '/api/v2/product/add_item', undefined, {
      item_name: l.title,
      description: `${l.title}. Digital eSIM delivered as a QR code after purchase.`,
      original_price: minPrice,
      seller_stock: [{ stock: 9999 }],
      item_sku: l.listingId,
    });
    const r = await this.api.request<{ model: { model_id: number; model_sku: string }[] }>('POST', '/api/v2/product/init_tier_variation', undefined, toShopeeTierVariation(item.item_id, l));
    return { itemId: String(item.item_id), modelIds: Object.fromEntries((r.model ?? []).map((m) => [m.model_sku, String(m.model_id)])) };
  }

  async pushPrices(itemId: string, prices: PriceUpdate[]): Promise<void> {
    // update_price accepts up to 50 models per call: one call covers a whole listing.
    const r = await this.api.request<{ failure_list?: { model_id: number; failed_reason: string }[] }>('POST', '/api/v2/product/update_price', undefined, {
      item_id: Number(itemId),
      price_list: prices.map((p) => ({ model_id: Number(p.modelId), original_price: Number(p.priceMyr) })),
    });
    // Shopee answers per model; a rejected model (in a running promotion, outside the
    // allowed price range, ...) is rejected again on every retry until someone acts.
    if (r.failure_list?.length) {
      throw new PermanentError(`Shopee refused the price of ${r.failure_list.length} model(s): ${r.failure_list.map((f) => `${f.model_id} ${f.failed_reason}`).join('; ')}`);
    }
  }

  async updateListing(itemId: string, u: ListingUpdate): Promise<void> {
    await this.api.request('POST', '/api/v2/product/update_item', undefined, { item_id: Number(itemId), item_name: u.title });
    if (u.availability.length) {
      await this.api.request('POST', '/api/v2/product/update_stock', undefined, {
        item_id: Number(itemId),
        stock_list: u.availability.map((a) => ({ model_id: Number(a.modelId), seller_stock: [{ stock: a.onSale ? 9999 : 0 }] })),
      });
    }
  }

  async unlistItem(itemId: string): Promise<void> {
    const r = await this.api.request<{ failure_list?: { item_id: number; failed_reason: string }[] }>('POST', '/api/v2/product/unlist_item', undefined, {
      item_list: [{ item_id: Number(itemId), unlist: true }],
    });
    if (r.failure_list?.length) throw new PermanentError(`Shopee refused to unlist ${itemId}: ${r.failure_list.map((f) => f.failed_reason).join('; ')}`);
  }

  async deliverEsim(orderSn: string, esim: EsimForDelivery): Promise<DeliveryResult> {
    // Stub: production sends the QR image + LPA string through Shopee seller chat.
    this.logger.log(`[stub] Shopee chat to buyer of ${orderSn}: eSIM ${esim.iccid}`);
    return { method: 'SHOPEE_CHAT', recipient: orderSn, externalRef: `shopee-chat:${esim.channelOrderNo}` };
  }

  /** Digital goods have no parcel: arrange shipment with a non-integrated "tracking number". */
  async markFulfilled(orderSn: string): Promise<void> {
    await this.api.request('POST', '/api/v2/logistics/ship_order', undefined, {
      order_sn: orderSn,
      non_integrated: { tracking_number: `ESIM-${orderSn}` },
    });
  }
}

/** Our 1-2 tiers -> Shopee tier_variation + model list with tier_index. */
export function toShopeeTierVariation(itemId: number, l: ListingForPublish) {
  const tiers = [{ name: l.tier1Name, option_list: l.tier1Options.map((option) => ({ option })) }];
  if (l.tier2Name) tiers.push({ name: l.tier2Name, option_list: l.tier2Options.map((option) => ({ option })) });
  return {
    item_id: itemId,
    tier_variation: tiers,
    model: l.variations.map((v) => ({
      tier_index: l.tier2Name ? [l.tier1Options.indexOf(v.tier1Value), l.tier2Options.indexOf(v.tier2Value)] : [l.tier1Options.indexOf(v.tier1Value)],
      original_price: Number(v.priceMyr),
      model_sku: v.sellerSku,
      seller_stock: [{ stock: 9999 }],
    })),
  };
}

function toRefund(r: ShopeeReturn): NormalizedRefund {
  return {
    channel: 'SHOPEE',
    externalRefundId: r.return_sn,
    externalOrderId: r.order_sn,
    origin: 'SHOPEE_RETURN',
    reason: r.reason ?? null,
    buyerRefundMyr: dec(r.refund_amount).toFixed(2),
    scope: { kind: 'ITEMS', items: r.item.map((i) => ({ externalItemId: `${i.item_id}:${i.model_id}`, sellerSku: i.variation_sku || i.item_sku, quantity: i.amount })) },
    completed: RETURN_REFUNDED.has(r.status),
    requestedAt: new Date(r.create_time * 1000),
    raw: r,
  };
}

function secs(d: Date): number {
  return Math.floor(d.getTime() / 1000);
}

function* windows(from: Date, to: Date): Generator<[Date, Date]> {
  for (let start = from.getTime(); start < to.getTime(); start += MAX_WINDOW_MS) {
    yield [new Date(start), new Date(Math.min(start + MAX_WINDOW_MS, to.getTime()))];
  }
}
