import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN, TestApp } from '../support/test-app.js';

let t: TestApp;
beforeAll(async () => {
  t = await TestApp.start();
});
afterAll(async () => t?.close());
beforeEach(async () => t.reset());

async function shopeePush(orderSn: string, status: string) {
  const { raw, authorization } = t.shopee.orderStatusPush(orderSn, status);
  return t.http.post('/webhooks/shopee').set({ authorization, 'content-type': 'application/json' }).send(raw);
}

async function shopeeOrder(orderSn: string, sku: string, qty: number) {
  const v = await t.sku('SHOPEE', sku);
  const price = Number(v.priceMyr);
  t.shopee.addOrder({
    order_sn: orderSn,
    order_status: 'READY_TO_SHIP',
    total_amount: price * qty,
    buyer_username: 'shopee_buyer',
    item_list: [{ item_id: Number(v.listing.externalItemId), model_id: Number(v.externalModelId), model_sku: sku, model_quantity_purchased: qty, model_original_price: price, model_discounted_price: price }],
  });
  return { price, variation: v };
}

describe('Shopee', () => {
  it('push -> re-read order -> ingest -> buy -> deliver -> ship -> settle from escrow', async () => {
    const { price } = await shopeeOrder('2612150001ABC', 'ES-TH-D-1GB-5D', 2);
    const res = await shopeePush('2612150001ABC', 'READY_TO_SHIP');
    expect(res.status).toBe(200);
    await t.settle();

    const order = await t.prisma.order.findUniqueOrThrow({ where: { channel_externalOrderId: { channel: 'SHOPEE', externalOrderId: '2612150001ABC' } }, include: { units: true } });
    expect(order.orderNumber).toBe('SHP-2612150001ABC');
    expect(order.units.map((u) => u.channelOrderNo).sort()).toEqual(['SHP-2612150001ABC-1', 'SHP-2612150001ABC-2']);
    expect(order.units.every((u) => u.status === 'DELIVERED')).toBe(true);
    expect(order.status).toBe('FULFILLED');
    expect(t.shopee.shipped).toEqual(['2612150001ABC']);
    expect(order.settlementStatus).toBe('PROVISIONAL');

    // Shopee releases the escrow; the settlement job replaces our estimate with it.
    const gross = price * 2;
    t.shopee.escrow.set('2612150001ABC', { escrow_amount: +(gross - 2.1 - 1.05 - 0.6).toFixed(2), original_price: gross, commission_fee: 2.1, service_fee: 1.05, seller_transaction_fee: 0.6 });
    await t.sync.syncSettlement(order.id);
    const profit = (await t.http.get(`/admin/orders/${order.id}/profit`).set(ADMIN)).body;
    expect(profit.settlementStatus).toBe('SETTLED');
    expect(profit.summary.netFromChannel).toBe((gross - 3.75).toFixed(2));
    expect(profit.entries.some((e: { source: string }) => e.source === 'ESTIMATE')).toBe(false);
    // 2 x TH 1GB/day 5 days at USD 2.92... cost from the catalogue, converted at 4.00
    const cost = order.units.reduce((s, u) => s + Number(u.costUsd) * 4, 0);
    expect(Number(profit.summary.profit)).toBeCloseTo(gross - 3.75 - cost, 2);
  });

  it('duplicate pushes and an overlapping poll ingest the order once', async () => {
    await shopeeOrder('SN-DUP', 'ES-CN-P-3GB-7D', 1);
    await shopeePush('SN-DUP', 'READY_TO_SHIP');
    await shopeePush('SN-DUP', 'READY_TO_SHIP');
    await t.sync.poll('SHOPEE');
    await t.settle();
    expect(await t.prisma.order.count()).toBe(1);
    expect(t.provider.esimsBought).toBe(1);
  });

  it('the poll alone picks up an order whose push was lost', async () => {
    await shopeeOrder('SN-POLL', 'ES-VN-D-UNL-2D', 1);
    const r = await t.sync.poll('SHOPEE');
    expect(r.orders).toBe(1);
    await t.settle();
    expect((await t.prisma.order.findFirstOrThrow()).status).toBe('FULFILLED');
  });

  it('does not buy for an UNPAID order and rejects a forged push', async () => {
    await shopeeOrder('SN-UNPAID', 'ES-SG-P-1GB-3D', 1);
    t.shopee.setStatus('SN-UNPAID', 'UNPAID');
    await shopeePush('SN-UNPAID', 'UNPAID');
    await t.settle();
    expect(await t.prisma.order.count()).toBe(0);
    const forged = await t.http.post('/webhooks/shopee').set({ authorization: 'nope', 'content-type': 'application/json' }).send('{"code":3,"data":{"ordersn":"X"}}');
    expect(forged.status).toBe(401);
  });

  it('an order with an unknown SKU is parked for ops, not retried forever', async () => {
    t.shopee.addOrder({ order_sn: 'SN-BAD', order_status: 'READY_TO_SHIP', total_amount: 10, item_list: [{ item_id: 1, model_id: 2, model_sku: 'NOT-OURS', model_quantity_purchased: 1, model_original_price: 10 }] });
    await shopeePush('SN-BAD', 'READY_TO_SHIP');
    await t.settle();
    const job = await t.prisma.job.findFirstOrThrow({ where: { type: 'PROCESS_MARKETPLACE_EVENT' } });
    expect(job.status).toBe('DEAD');
    expect(job.lastError).toContain('Unknown SHOPEE SKU');
  });
});

describe('Lazada', () => {
  async function lazadaPush(orderId: string, status: string) {
    const { raw, authorization } = t.lazada.push(0, { trade_order_id: orderId, order_status: status, status_update_time: Date.now() });
    return t.http.post('/webhooks/lazada').set({ authorization, 'content-type': 'application/json' }).send(raw);
  }

  it('maps one-order-item-per-unit to units that keep their Lazada order_item_id', async () => {
    const v = await t.sku('LAZADA', 'ES-HKMO-D-2GB-7D');
    t.lazada.addOrder('LZ-1', [{ sku: v.sellerSku, price: v.priceMyr.toFixed(2), qty: 3 }]);
    expect((await lazadaPush('LZ-1', 'pending')).status).toBe(200);
    await t.settle();
    const order = await t.prisma.order.findFirstOrThrow({ include: { items: true, units: true } });
    expect(order.items).toHaveLength(1);
    expect(order.items[0]!.quantity).toBe(3);
    const lazadaIds = t.lazada.items.get('LZ-1')!.map((i) => String(i.order_item_id)).sort();
    expect(order.units.map((u) => u.externalLineRef).sort()).toEqual(lazadaIds);
    expect(order.units.every((u) => u.status === 'DELIVERED')).toBe(true);
    expect(t.lazada.delivered.sort()).toEqual(lazadaIds);
  });

  it('settles from finance transactions', async () => {
    const v = await t.sku('LAZADA', 'ES-CN-P-10GB-7D');
    t.lazada.addOrder('LZ-2', [{ sku: v.sellerSku, price: v.priceMyr.toFixed(2), qty: 1 }]);
    await lazadaPush('LZ-2', 'pending');
    await t.settle();
    const order = await t.prisma.order.findFirstOrThrow();
    t.lazada.addFinance('LZ-2', [
      { transaction_number: 'T1', fee_name: 'Item Price Credit', amount: v.priceMyr.toFixed(2) },
      { transaction_number: 'T2', fee_name: 'Commission', amount: '-2.00' },
      { transaction_number: 'T3', fee_name: 'Payment Fee', amount: '-0.80' },
    ]);
    await t.sync.syncSettlement(order.id);
    await t.sync.syncSettlement(order.id); // re-sync is idempotent
    const profit = (await t.http.get(`/admin/orders/${order.id}/profit`).set(ADMIN)).body;
    expect(profit.summary.netFromChannel).toBe((Number(v.priceMyr) - 2.8).toFixed(2));
    expect(profit.entries.filter((e: { source: string }) => e.source === 'LAZADA_FINANCE')).toHaveLength(3);
  });
});
