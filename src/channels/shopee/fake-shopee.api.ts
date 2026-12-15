import type { AppConfig } from '../../config/app-config.js';
import type { Query, ShopeeApi } from './shopee.api.js';
import type { ShopeeOrder, ShopeeOrderIncome, ShopeeReturn } from './shopee.adapter.js';
import { shopeePushSign } from './shopee.signing.js';

/**
 * In-memory Shopee for mock mode, tests and the demo. Answers the endpoints the
 * adapter uses with Shopee-shaped JSON, and records what we sent (prices, shipments).
 * Simplification: ship_order moves an order straight to COMPLETED so the escrow
 * (settlement) is available immediately.
 */
export class FakeShopeeApi implements ShopeeApi {
  readonly orders = new Map<string, ShopeeOrder>();
  readonly returns = new Map<string, ShopeeReturn>();
  readonly escrow = new Map<string, ShopeeOrderIncome>();
  readonly priceUpdates: { item_id: number; price_list: { model_id: number; original_price: number }[] }[] = [];
  readonly shipped: string[] = [];
  readonly itemUpdates: { path: string; body: Record<string, unknown> }[] = [];
  /** model_id -> reason: update_price rejects these models (e.g. locked by a running promotion). */
  readonly priceLocks = new Map<number, string>();
  // Unique across processes (seed, demo, server, tests all publish into one database).
  private nextId = Date.now() * 1000;

  constructor(private readonly config: AppConfig) {}

  async request<T>(method: 'GET' | 'POST', path: string, query: Query = {}, body?: unknown): Promise<T> {
    const b = (body ?? {}) as Record<string, unknown>;
    switch (path) {
      case '/api/v2/order/get_order_detail':
        return { order_list: String(query.order_sn_list).split(',').map((sn) => this.orders.get(sn)).filter(Boolean) } as T;
      case '/api/v2/order/get_order_list': {
        const from = Number(query.time_from), to = Number(query.time_to);
        const list = [...this.orders.values()].filter((o) => o.update_time >= from && o.update_time <= to).map((o) => ({ order_sn: o.order_sn }));
        return { more: false, next_cursor: '', order_list: list } as T;
      }
      case '/api/v2/returns/get_return_list': {
        const from = Number(query.update_time_from), to = Number(query.update_time_to);
        return { more: false, return: [...this.returns.values()].filter((r) => r.update_time >= from && r.update_time <= to) } as T;
      }
      case '/api/v2/returns/get_return_detail':
        return (this.returns.get(String(query.return_sn)) ?? {}) as T;
      case '/api/v2/payment/get_escrow_detail':
        return { order_sn: query.order_sn, order_income: this.escrow.get(String(query.order_sn)) ?? {} } as T;
      case '/api/v2/product/add_item':
        return { item_id: this.nextId++ } as T;
      case '/api/v2/product/init_tier_variation': {
        const models = (b.model as { model_sku: string }[]).map((m) => ({ model_id: this.nextId++, model_sku: m.model_sku }));
        return { item_id: b.item_id, model: models } as T;
      }
      case '/api/v2/product/update_price': {
        const list = b.price_list as { model_id: number; original_price: number }[];
        const refused = list.filter((m) => this.priceLocks.has(m.model_id));
        const ok = list.filter((m) => !this.priceLocks.has(m.model_id));
        if (ok.length) this.priceUpdates.push({ item_id: b.item_id as number, price_list: ok });
        return { success_list: ok, failure_list: refused.map((m) => ({ model_id: m.model_id, failed_reason: this.priceLocks.get(m.model_id)! })) } as T;
      }
      case '/api/v2/product/unlist_item':
        this.itemUpdates.push({ path, body: b });
        return { failure_list: [] } as T;
      case '/api/v2/product/update_item':
      case '/api/v2/product/update_stock':
        this.itemUpdates.push({ path, body: b });
        return { item_id: b.item_id } as T;
      case '/api/v2/logistics/ship_order': {
        const o = this.orders.get(String(b.order_sn));
        if (o) {
          o.order_status = 'COMPLETED';
          o.update_time = now();
        }
        this.shipped.push(String(b.order_sn));
        return {} as T;
      }
      default:
        throw new Error(`FakeShopeeApi: ${method} ${path} not implemented`);
    }
  }

  // ---- scenario helpers ------------------------------------------------------

  addOrder(o: Omit<ShopeeOrder, 'create_time' | 'update_time'> & Partial<Pick<ShopeeOrder, 'create_time' | 'update_time'>>): ShopeeOrder {
    const order = { create_time: now(), update_time: now(), ...o };
    this.orders.set(order.order_sn, order);
    return order;
  }

  setStatus(orderSn: string, status: string): void {
    const o = this.orders.get(orderSn)!;
    o.order_status = status;
    o.update_time = now();
  }

  addReturn(r: Omit<ShopeeReturn, 'create_time' | 'update_time'>): ShopeeReturn {
    const full = { ...r, create_time: now(), update_time: now() };
    this.returns.set(r.return_sn, full);
    return full;
  }

  /** A push exactly as Shopee would send it: raw body + Authorization header. */
  orderStatusPush(orderSn: string, status: string): { raw: string; authorization: string } {
    const raw = JSON.stringify({ shop_id: Number(this.config.env.SHOPEE_SHOP_ID), code: 3, timestamp: now(), data: { ordersn: orderSn, status, update_time: now() } });
    return { raw, authorization: shopeePushSign(this.config.env.SHOPEE_PARTNER_KEY, this.config.env.SHOPEE_PUSH_URL, raw) };
  }
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}
