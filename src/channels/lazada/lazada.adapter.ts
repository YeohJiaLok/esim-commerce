import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { AppConfig } from '../../config/app-config.js';
import { dec, sum } from '../../common/money.js';
import type { LedgerKind } from '../../generated/prisma/enums.js';
import type { SettlementLine } from '../../ledger/ledger.service.js';
import type {
  DeliveryResult,
  EsimForDelivery,
  FetchedOrder,
  ListingForPublish,
  MarketplaceAdapter,
  NormalizedOrderItem,
  NormalizedRefund,
  ParsedPush,
  PriceUpdate,
  ListingUpdate,
} from '../channel.types.js';
import type { LazadaApi } from './lazada.api.js';
import { verifyLazadaPush } from './lazada.signing.js';

// ---- Lazada payload shapes (only the fields we use) ---------------------------

export interface LazadaOrder {
  order_id: number | string;
  order_number?: string;
  statuses: string[];
  created_at: string;
  updated_at: string;
  price: string;
  customer_first_name?: string;
}
export interface LazadaOrderItem {
  order_item_id: number | string;
  order_id: number | string;
  sku: string; // seller SKU
  sku_id?: number | string;
  name?: string;
  item_price: number | string;
  paid_price: number | string;
  status: string;
}
export interface LazadaReverseOrder {
  reverse_order_id: string;
  trade_order_id: string;
  request_type?: string;
  reason_text?: string;
  created_at?: number;
  reverse_order_lines: { trade_order_line_id: string; refund_amount: number | string; reverse_status: string }[];
}
export interface LazadaFinanceTxn {
  transaction_number: string;
  transaction_type?: string;
  fee_name: string;
  amount: string;
  order_no: string;
  orderItem_no?: string;
  transaction_date?: string;
}

const PAID = new Set(['pending', 'packed', 'ready_to_ship', 'shipped', 'delivered', 'confirmed']);
const REFUNDED_LINE = new Set(['REFUND_SUCCESS', 'REFUNDED']);
/** Lazada push message types: 0 = trade order status, 10 = reverse order (return/refund). */
export const LAZADA_MSG_ORDER = 0;
export const LAZADA_MSG_REVERSE = 10;

/**
 * Lazada MY adapter.
 *
 * Orders: Lazada pushes message_type 0 on every status change; we re-read the order
 * (/order/get + /order/items/get) and poll /orders/get by update time as a safety net.
 * Lazada has ONE order item per unit (quantity 3 = 3 order_item_ids); we group them
 * back into one line per SKU and keep each order_item_id on its EsimUnit, so a
 * partial refund names exactly which unit it covers.
 * Refunds: message_type 10 + /reverse/getreverseordersforseller.
 * Profit: /finance/transaction/details/get transactions for the order.
 */
export class LazadaAdapter implements MarketplaceAdapter {
  readonly channel = 'LAZADA' as const;
  readonly settlementSource = 'LAZADA_FINANCE' as const;
  private readonly logger = new Logger('LazadaAdapter');

  constructor(
    private readonly api: LazadaApi,
    private readonly config: AppConfig,
  ) {}

  verifyPush(rawBody: Buffer, headers: Record<string, string | undefined>): boolean {
    return verifyLazadaPush(this.config.env.LAZADA_APP_KEY, this.config.env.LAZADA_APP_SECRET, rawBody, headers.authorization);
  }

  parsePush(body: unknown): ParsedPush {
    const b = body as { message_type?: number; data?: Record<string, unknown> };
    const d = b.data ?? {};
    const orderId = d.trade_order_id ? String(d.trade_order_id) : null;
    if (b.message_type === LAZADA_MSG_ORDER && orderId) {
      return { eventType: 'trade_order', dedupeKey: `0:${orderId}:${String(d.order_status)}:${String(d.status_update_time)}`, events: [{ kind: 'ORDER', externalOrderId: orderId }] };
    }
    if (b.message_type === LAZADA_MSG_REVERSE && orderId && d.reverse_order_id) {
      return {
        eventType: 'reverse_order',
        dedupeKey: `10:${String(d.reverse_order_id)}:${String(d.reverse_status)}:${String(d.status_update_time)}`,
        events: [{ kind: 'REFUND', externalOrderId: orderId, externalRefundId: String(d.reverse_order_id) }],
      };
    }
    return { eventType: `type_${b.message_type ?? 'unknown'}`, dedupeKey: `x:${createHash('sha256').update(JSON.stringify(body)).digest('hex')}`, events: [] };
  }

  async fetchOrder(orderId: string): Promise<FetchedOrder> {
    const o = (await this.api.request<{ data: LazadaOrder }>('GET', '/order/get', { order_id: orderId })).data;
    const items = (await this.api.request<{ data: LazadaOrderItem[] }>('GET', '/order/items/get', { order_id: orderId })).data;
    const status = o.statuses[0] ?? 'unknown';
    const live = items.filter((i) => i.status !== 'canceled');
    return {
      paid: PAID.has(status),
      cancelled: status === 'canceled',
      order: {
        channel: 'LAZADA',
        externalOrderId: String(o.order_id),
        externalStatus: status,
        buyerName: o.customer_first_name ?? null,
        buyerEmail: null,
        placedAt: new Date(o.created_at),
        buyerPaidMyr: sum(live.map((i) => money(i.paid_price))).toFixed(2),
        items: groupUnits(live),
        raw: { order: o, items },
      },
    };
  }

  async listOrdersUpdated(from: Date, to: Date): Promise<string[]> {
    const ids: string[] = [];
    for (let offset = 0; ; offset += 100) {
      const r = await this.api.request<{ data: { count: number; orders: { order_id: number | string }[] } }>('GET', '/orders/get', {
        update_after: from.toISOString(), update_before: to.toISOString(), sort_by: 'updated_at', offset, limit: 100,
      });
      ids.push(...r.data.orders.map((o) => String(o.order_id)));
      if (r.data.orders.length < 100) break;
    }
    return [...new Set(ids)];
  }

  async listRefundsUpdated(from: Date, to: Date): Promise<NormalizedRefund[]> {
    const out: NormalizedRefund[] = [];
    for (let page = 1; ; page++) {
      const r = await this.api.request<{ result: { items: LazadaReverseOrder[]; total: number } }>('GET', '/reverse/getreverseordersforseller', {
        page_no: page, page_size: 100, modified_from: from.getTime(), modified_to: to.getTime(),
      });
      out.push(...r.result.items.map(toRefund));
      if (page * 100 >= r.result.total) break;
    }
    return out;
  }

  async fetchRefund(orderId: string, refundId: string): Promise<NormalizedRefund | null> {
    if (refundId.startsWith('cancel:')) return this.cancellationRefund(orderId);
    const r = await this.api.request<{ result: LazadaReverseOrder }>('GET', '/order/reverse/return/detail/list', { reverse_order_id: refundId });
    return r.result?.reverse_order_id ? toRefund(r.result) : null;
  }

  async cancellationRefund(orderId: string): Promise<NormalizedRefund | null> {
    const { order, cancelled } = await this.fetchOrder(orderId);
    if (!cancelled) return null;
    const items = (await this.api.request<{ data: LazadaOrderItem[] }>('GET', '/order/items/get', { order_id: orderId })).data;
    return {
      channel: 'LAZADA', externalRefundId: `cancel:${orderId}`, externalOrderId: orderId, origin: 'LAZADA_CANCELLATION', reason: 'Order cancelled',
      buyerRefundMyr: sum(items.map((i) => money(i.paid_price))).toFixed(2), scope: { kind: 'ALL' }, completed: true, requestedAt: new Date(), raw: order.raw,
    };
  }

  /** Every finance transaction of the order, classified by fee name. */
  async fetchSettlement(orderId: string): Promise<SettlementLine[] | null> {
    const r = await this.api.request<{ data: LazadaFinanceTxn[] }>('GET', '/finance/transaction/details/get', {
      trade_order_id: orderId, start_time: '2020-01-01', end_time: new Date().toISOString().slice(0, 10),
    });
    const txns = r.data ?? [];
    if (txns.length === 0) return null;
    return txns.map((t) => ({ kind: classifyFee(t.fee_name), amountMyr: money(t.amount), ref: `txn-${t.transaction_number}`, description: `Lazada finance: ${t.fee_name}` }));
  }

  /** /product/create with one SKU per variation; variation names map to our tiers. */
  async publishListing(l: ListingForPublish): Promise<{ itemId: string; modelIds: Record<string, string> }> {
    const skus = l.variations
      .map((v) => `<Sku><SellerSku>${xml(v.sellerSku)}</SellerSku><price>${v.priceMyr}</price><quantity>9999</quantity>` +
        `<${xml(tag(l.tier1Name))}>${xml(v.tier1Value)}</${xml(tag(l.tier1Name))}>` +
        (l.tier2Name ? `<${xml(tag(l.tier2Name))}>${xml(v.tier2Value)}</${xml(tag(l.tier2Name))}>` : '') + '</Sku>')
      .join('');
    const payload = `<?xml version="1.0" encoding="UTF-8"?><Request><Product><Attributes><name>${xml(l.title)}</name></Attributes><Skus>${skus}</Skus></Product></Request>`;
    const r = await this.api.request<{ data: { item_id: number; sku_list: { seller_sku: string; sku_id: number }[] } }>('POST', '/product/create', { payload });
    return { itemId: String(r.data.item_id), modelIds: Object.fromEntries(r.data.sku_list.map((s) => [s.seller_sku, String(s.sku_id)])) };
  }

  async pushPrices(itemId: string, prices: PriceUpdate[]): Promise<void> {
    const skus = prices
      .map((p) => `<Sku><ItemId>${xml(itemId)}</ItemId><SkuId>${xml(p.modelId)}</SkuId><SellerSku>${xml(p.sellerSku)}</SellerSku><Price>${p.priceMyr}</Price></Sku>`)
      .join('');
    await this.api.request('POST', '/product/price_quantity/update', {
      payload: `<?xml version="1.0" encoding="UTF-8"?><Request><Product><Skus>${skus}</Skus></Product></Request>`,
    });
  }

  async updateListing(itemId: string, u: ListingUpdate): Promise<void> {
    const skus = u.availability
      .map((a) => `<Sku><ItemId>${xml(itemId)}</ItemId><SkuId>${xml(a.modelId)}</SkuId><SellerSku>${xml(a.sellerSku)}</SellerSku><Quantity>${a.onSale ? 9999 : 0}</Quantity></Sku>`)
      .join('');
    await this.api.request('POST', '/product/update', {
      payload: `<?xml version="1.0" encoding="UTF-8"?><Request><Product><ItemId>${xml(itemId)}</ItemId><Attributes><name>${xml(u.title)}</name></Attributes></Product></Request>`,
    });
    if (skus) {
      await this.api.request('POST', '/product/price_quantity/update', {
        payload: `<?xml version="1.0" encoding="UTF-8"?><Request><Product><Skus>${skus}</Skus></Product></Request>`,
      });
    }
  }

  async unlistItem(itemId: string): Promise<void> {
    await this.api.request('POST', '/product/deactivate', {
      apiRequestBody: `<?xml version="1.0" encoding="UTF-8"?><Request><Product><ItemId>${xml(itemId)}</ItemId></Product></Request>`,
    });
  }

  async deliverEsim(orderId: string, esim: EsimForDelivery): Promise<DeliveryResult> {
    // Stub: production sends the QR through Lazada IM (seller chat) for digital goods.
    this.logger.log(`[stub] Lazada IM to buyer of ${orderId}: eSIM ${esim.iccid}`);
    return { method: 'LAZADA_CHAT', recipient: orderId, externalRef: `lazada-im:${esim.channelOrderNo}` };
  }

  /** Seller-own-fleet "delivered" for the order items (digital goods, no parcel). */
  async markFulfilled(orderId: string): Promise<void> {
    const items = (await this.api.request<{ data: LazadaOrderItem[] }>('GET', '/order/items/get', { order_id: orderId })).data;
    await this.api.request('POST', '/order/sof/delivered', { order_item_ids: JSON.stringify(items.map((i) => Number(i.order_item_id))) });
  }
}

/** One Lazada order item per unit -> one line per (SKU, price) with all unit refs. */
export function groupUnits(items: LazadaOrderItem[]): NormalizedOrderItem[] {
  const groups = new Map<string, LazadaOrderItem[]>();
  for (const i of items) {
    const key = `${i.sku}|${money(i.item_price).toFixed(2)}`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  return [...groups.values()].map((g) => ({
    externalItemId: String(g[0]!.order_item_id),
    sellerSku: g[0]!.sku,
    externalModelId: g[0]!.sku_id !== undefined ? String(g[0]!.sku_id) : undefined,
    quantity: g.length,
    unitPriceMyr: money(g[0]!.item_price).toFixed(2),
    unitRefs: g.map((i) => String(i.order_item_id)),
  }));
}

export function classifyFee(feeName: string): LedgerKind {
  const f = feeName.toLowerCase();
  if (/reversal|refund/.test(f)) return 'BUYER_REFUND';
  if (/item price/.test(f)) return 'SALE';
  if (/commission/.test(f)) return 'CHANNEL_COMMISSION';
  if (/payment fee|handling fee|transaction fee/.test(f)) return 'PAYMENT_FEE';
  if (/voucher|promotion|discount|subsidy/.test(f)) return 'CHANNEL_ADJUSTMENT';
  return 'CHANNEL_SERVICE_FEE';
}

function toRefund(r: LazadaReverseOrder): NormalizedRefund {
  return {
    channel: 'LAZADA',
    externalRefundId: r.reverse_order_id,
    externalOrderId: String(r.trade_order_id),
    origin: 'LAZADA_REVERSE',
    reason: r.reason_text ?? null,
    buyerRefundMyr: sum(r.reverse_order_lines.map((l) => money(l.refund_amount))).toFixed(2),
    scope: { kind: 'UNITS', unitRefs: r.reverse_order_lines.map((l) => String(l.trade_order_line_id)) },
    completed: r.reverse_order_lines.every((l) => REFUNDED_LINE.has(l.reverse_status)),
    requestedAt: r.created_at ? new Date(r.created_at) : new Date(),
    raw: r,
  };
}

/** Lazada sends money as strings, sometimes with thousands separators ("1,234.50"). */
function money(v: number | string) {
  return dec(String(v).replace(/,/g, ''));
}

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function tag(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]/g, '_');
}
