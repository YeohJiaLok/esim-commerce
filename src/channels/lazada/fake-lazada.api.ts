import type { AppConfig } from '../../config/app-config.js';
import type { LazadaApi, Params } from './lazada.api.js';
import type { LazadaFinanceTxn, LazadaOrder, LazadaOrderItem, LazadaReverseOrder } from './lazada.adapter.js';
import { lazadaPushSign } from './lazada.signing.js';

/** In-memory Lazada for mock mode, tests and the demo. */
export class FakeLazadaApi implements LazadaApi {
  readonly orders = new Map<string, LazadaOrder>();
  readonly items = new Map<string, LazadaOrderItem[]>();
  readonly reverses = new Map<string, LazadaReverseOrder>();
  readonly finance = new Map<string, LazadaFinanceTxn[]>();
  readonly pricePayloads: string[] = [];
  readonly productUpdates: string[] = [];
  readonly delivered: string[] = [];
  // Unique across processes (seed, demo, server, tests all publish into one database).
  private nextId = Date.now() * 1000;

  constructor(private readonly config: AppConfig) {}

  async request<T>(method: 'GET' | 'POST', apiPath: string, params: Params = {}): Promise<T> {
    const ok = <X>(x: X) => ({ code: '0', request_id: 'fake', ...x }) as T;
    switch (apiPath) {
      case '/order/get':
        return ok({ data: this.orders.get(String(params.order_id)) });
      case '/order/items/get':
        return ok({ data: this.items.get(String(params.order_id)) ?? [] });
      case '/orders/get': {
        const after = new Date(String(params.update_after)).getTime();
        const before = new Date(String(params.update_before)).getTime();
        const orders = [...this.orders.values()].filter((o) => {
          const t = new Date(o.updated_at).getTime();
          return t >= after && t <= before;
        });
        return ok({ data: { count: orders.length, orders } });
      }
      case '/reverse/getreverseordersforseller':
        return ok({ result: { items: [...this.reverses.values()], total: this.reverses.size } });
      case '/order/reverse/return/detail/list':
        return ok({ result: this.reverses.get(String(params.reverse_order_id)) });
      case '/finance/transaction/details/get':
        return ok({ data: this.finance.get(String(params.trade_order_id)) ?? [] });
      case '/product/create': {
        const skus = [...String(params.payload).matchAll(/<SellerSku>([^<]+)<\/SellerSku>/g)].map((m) => m[1]!);
        return ok({ data: { item_id: this.nextId++, sku_list: skus.map((s) => ({ seller_sku: s, sku_id: this.nextId++ })) } });
      }
      case '/product/deactivate':
        this.productUpdates.push(String(params.apiRequestBody));
        return ok({});
      case '/product/update':
        this.productUpdates.push(String(params.payload));
        return ok({});
      case '/product/price_quantity/update':
        this.pricePayloads.push(String(params.payload));
        return ok({});
      case '/order/sof/delivered': {
        const ids = JSON.parse(String(params.order_item_ids)) as number[];
        for (const [orderId, items] of this.items) {
          if (items.some((i) => ids.includes(Number(i.order_item_id)))) this.setStatus(orderId, 'delivered');
        }
        this.delivered.push(...ids.map(String));
        return ok({});
      }
      default:
        throw new Error(`FakeLazadaApi: ${method} ${apiPath} not implemented`);
    }
  }

  // ---- scenario helpers ------------------------------------------------------

  /** Create an order; `lines` quantities are expanded to one order item per unit, as Lazada does. */
  addOrder(orderId: string, lines: { sku: string; price: string; qty: number }[], status = 'pending'): LazadaOrder {
    const now = new Date().toISOString();
    const items: LazadaOrderItem[] = lines.flatMap((l) =>
      Array.from({ length: l.qty }, () => ({ order_item_id: this.nextId++, order_id: orderId, sku: l.sku, item_price: l.price, paid_price: l.price, status })),
    );
    const total = lines.reduce((s, l) => s + Number(l.price) * l.qty, 0);
    const order: LazadaOrder = { order_id: orderId, statuses: [status], created_at: now, updated_at: now, price: total.toFixed(2), customer_first_name: 'Lazada Buyer' };
    this.orders.set(orderId, order);
    this.items.set(orderId, items);
    return order;
  }

  setStatus(orderId: string, status: string): void {
    const o = this.orders.get(orderId)!;
    o.statuses = [status];
    o.updated_at = new Date().toISOString();
    for (const i of this.items.get(orderId) ?? []) i.status = status;
  }

  addReverse(r: LazadaReverseOrder): void {
    this.reverses.set(r.reverse_order_id, r);
  }

  addFinance(orderId: string, txns: Omit<LazadaFinanceTxn, 'order_no'>[]): void {
    this.finance.set(orderId, txns.map((t) => ({ ...t, order_no: orderId })));
  }

  push(messageType: number, data: Record<string, unknown>): { raw: string; authorization: string } {
    const raw = JSON.stringify({ seller_id: '1001', message_type: messageType, data, timestamp: Date.now(), site: 'lazada_my' });
    return { raw, authorization: lazadaPushSign(this.config.env.LAZADA_APP_KEY, this.config.env.LAZADA_APP_SECRET, raw) };
  }
}
