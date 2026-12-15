import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN, TestApp, WEBSITE } from '../support/test-app.js';

let t: TestApp;
beforeAll(async () => {
  t = await TestApp.start();
});
afterAll(async () => t?.close());
beforeEach(async () => t.reset());

async function websiteOrder(reference: string, sku: string, quantity: number) {
  const v = await t.sku('WEBSITE', sku);
  const res = await t.http.post('/website/orders').set(WEBSITE).send({
    reference, buyer: { email: 'buyer@example.com' }, items: [{ sku, quantity }], amountPaidMyr: v.priceMyr.times(quantity).toFixed(2),
  });
  expect(res.status).toBe(201);
  return { orderId: res.body.id as string, price: Number(v.priceMyr) };
}

const profitOf = async (orderId: string) => (await t.http.get(`/admin/orders/${orderId}/profit`).set(ADMIN)).body.summary;

describe('case 1: refund before activation (website)', () => {
  it('suggests a full refund, revokes the eSIM, hides its QR, and records a full provider credit', async () => {
    const { orderId, price } = await websiteOrder('R-1', 'ES-TH-P-5GB-7D', 1);
    await t.settle();
    const [unit] = await t.units(orderId);
    expect(unit!.status).toBe('DELIVERED');

    const req = await t.http.post('/website/orders/R-1/refunds').set(WEBSITE).send({ requestId: 'RQ-1', reason: 'Trip cancelled' });
    expect(req.status).toBe(201);
    const refund = await t.prisma.refund.findFirstOrThrow({ include: { lines: true } });
    expect(refund.status).toBe('REQUESTED');
    expect(refund.lines[0]!.usageAtRefund).toBe('NOT_INSTALLED');
    expect(Number(refund.lines[0]!.buyerRefundMyr)).toBe(price);

    // same request again: idempotent
    expect((await t.http.post('/website/orders/R-1/refunds').set(WEBSITE).send({ requestId: 'RQ-1' })).status).toBe(201);
    expect(await t.prisma.refund.count()).toBe(1);

    await t.http.post(`/admin/refunds/${refund.id}/decision`).set(ADMIN).send({ approve: true }).expect(201);
    const view = (await t.http.get('/website/orders/R-1').set(WEBSITE)).body;
    expect(view.refundStatus).toBe('FULL');
    expect(view.esims[0]).toMatchObject({ status: 'REFUNDED', qrCode: null, iccid: null });

    const pending = (await t.http.get('/admin/refunds/provider-credits/pending').set(ADMIN)).body;
    expect(pending).toHaveLength(1);
    await t.http.post(`/admin/refund-lines/${refund.lines[0]!.id}/provider-credit`).set(ADMIN).send({ amountUsd: unit!.costUsd!.toFixed(2), ticketRef: 'PRV-881' }).expect(201);

    const p = await profitOf(orderId);
    expect(p.buyerRefunds).toBe((-price).toFixed(2));
    expect(p.providerCredits).toBe((Number(unit!.costUsd) * 4).toFixed(2));
    // Fully refunded and fully credited: only the gateway fee is lost.
    expect(Number(p.profit)).toBeCloseTo(Number(p.channelFees), 2);
  });

  it('refund requested before the eSIM is bought: nothing is ever delivered or claimed', async () => {
    const { orderId } = await websiteOrder('R-2', 'ES-CN-D-2GB-3D', 1);
    await t.http.post('/website/orders/R-2/refunds').set(WEBSITE).send({ requestId: 'RQ-2' }).expect(201);
    const refund = await t.prisma.refund.findFirstOrThrow({ include: { lines: true } });
    expect(refund.lines[0]!.usageAtRefund).toBe('NOT_PURCHASED');
    await t.http.post(`/admin/refunds/${refund.id}/decision`).set(ADMIN).send({ approve: true }).expect(201);
    await t.settle();
    const [unit] = await t.units(orderId);
    expect(unit!.status).toBe('REFUNDED');
    expect(t.provider.createCalls).toHaveLength(0);
    expect(t.email.sent).toHaveLength(0);
    expect((await t.prisma.refundLine.findFirstOrThrow()).providerCreditStatus).toBe('NOT_REQUIRED');
  });

  it('refund lands while the purchase is in flight: the late eSIM is kept for the claim but never delivered', async () => {
    const { orderId } = await websiteOrder('R-3', 'ES-SG-D-3GB-2D', 1);
    await t.runJobs(); // create sent, webhook not yet received
    await t.http.post('/website/orders/R-3/refunds').set(WEBSITE).send({ requestId: 'RQ-3' }).expect(201);
    const refund = await t.prisma.refund.findFirstOrThrow();
    await t.http.post(`/admin/refunds/${refund.id}/decision`).set(ADMIN).send({ approve: true }).expect(201);
    await t.settle(); // now the eSIM arrives
    const [unit] = await t.units(orderId);
    expect(unit!.status).toBe('REFUNDED');
    expect(unit!.iccid).not.toBeNull();
    expect(t.email.sent).toHaveLength(0);
    const line = await t.prisma.refundLine.findFirstOrThrow();
    expect(line.providerCreditStatus).toBe('PENDING');
    expect((await t.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).needsAttention).toBe(true);
  });

  it('a rejected refund releases the held delivery', async () => {
    const { orderId } = await websiteOrder('R-4', 'ES-VN-P-3GB-5D', 1);
    await t.runJobs();
    await t.http.post('/website/orders/R-4/refunds').set(WEBSITE).send({ requestId: 'RQ-4' }).expect(201);
    await t.settle(); // issued, but delivery held by the pending refund
    expect((await t.units(orderId))[0]!.status).toBe('ISSUED');
    const refund = await t.prisma.refund.findFirstOrThrow();
    await t.http.post(`/admin/refunds/${refund.id}/decision`).set(ADMIN).send({ approve: false }).expect(201);
    await t.settle();
    expect((await t.units(orderId))[0]!.status).toBe('DELIVERED');
  });
});

describe('case 2: refund after a few days of use (Shopee return)', () => {
  it('keeps the buyer refund (Shopee decided) and the partial provider credit (admin recorded) apart', async () => {
    const v = await t.sku('SHOPEE', 'ES-TH-D-1GB-7D');
    const price = Number(v.priceMyr);
    t.shopee.addOrder({
      order_sn: 'SN-USED', order_status: 'READY_TO_SHIP', total_amount: price,
      item_list: [{ item_id: Number(v.listing.externalItemId), model_id: Number(v.externalModelId), model_sku: v.sellerSku, model_quantity_purchased: 1, model_original_price: price }],
    });
    await t.sync.syncOrder('SHOPEE', 'SN-USED');
    await t.settle();
    const order = await t.prisma.order.findFirstOrThrow({ include: { units: true } });
    const unit = order.units[0]!;
    await t.provider.emitProfileState(unit.iccid!, 'Enabled');
    await t.provider.emitOrderStatus(unit.providerOrderNo!, 'INUSE');
    await t.settle();

    t.shopee.addReturn({
      return_sn: 'RET-1', order_sn: 'SN-USED', status: 'ACCEPTED', refund_amount: 20, reason: 'Slow data',
      item: [{ item_id: Number(v.listing.externalItemId), model_id: Number(v.externalModelId), amount: 1, variation_sku: v.sellerSku }],
    });
    await t.sync.poll('SHOPEE');
    await t.settle();
    await t.sync.poll('SHOPEE'); // seen again: idempotent
    await t.settle();

    const refund = await t.prisma.refund.findFirstOrThrow({ include: { lines: true } });
    expect(await t.prisma.refund.count()).toBe(1);
    expect(refund).toMatchObject({ origin: 'SHOPEE_RETURN', status: 'COMPLETED' });
    expect(refund.lines[0]).toMatchObject({ usageAtRefund: 'IN_USE', providerCreditStatus: 'PENDING' });
    expect(refund.lines[0]!.buyerRefundMyr.toFixed(2)).toBe('20.00');

    await t.http.post(`/admin/refund-lines/${refund.lines[0]!.id}/provider-credit`).set(ADMIN).send({ amountUsd: '1.00', ticketRef: 'PRV-2' }).expect(201);
    // Recording a different amount later is refused; the same amount is idempotent.
    await t.http.post(`/admin/refund-lines/${refund.lines[0]!.id}/provider-credit`).set(ADMIN).send({ amountUsd: '2.00' }).expect(409);
    await t.http.post(`/admin/refund-lines/${refund.lines[0]!.id}/provider-credit`).set(ADMIN).send({ amountUsd: '1.00' }).expect(201);

    const p = await profitOf(order.id);
    expect(p.buyerRefunds).toBe('-20.00');
    expect(p.providerCredits).toBe('4.00'); // USD 1.00 at the order's 4.00 rate
  });

  it('a provider credit above the eSIM cost is rejected', async () => {
    const { orderId } = await websiteOrder('R-5', 'ES-CN-P-1GB-3D', 1);
    await t.settle();
    await t.http.post('/website/orders/R-5/refunds').set(WEBSITE).send({ requestId: 'RQ-5' }).expect(201);
    const refund = await t.prisma.refund.findFirstOrThrow({ include: { lines: true } });
    await t.http.post(`/admin/refunds/${refund.id}/decision`).set(ADMIN).send({ approve: true }).expect(201);
    await t.http.post(`/admin/refund-lines/${refund.lines[0]!.id}/provider-credit`).set(ADMIN).send({ amountUsd: '99.00' }).expect(422);
    expect(orderId).toBeTruthy();
  });
});

describe('case 3: partial refund (Lazada, 1 of 3 eSIMs)', () => {
  it('refunds only the named unit; the other two stay delivered and visible', async () => {
    const v = await t.sku('LAZADA', 'ES-VN-D-1GB-5D');
    t.lazada.addOrder('LZ-P', [{ sku: v.sellerSku, price: v.priceMyr.toFixed(2), qty: 3 }]);
    await t.sync.syncOrder('LAZADA', 'LZ-P');
    await t.settle();
    const lineIds = t.lazada.items.get('LZ-P')!.map((i) => String(i.order_item_id));
    t.lazada.addReverse({
      reverse_order_id: 'REV-1', trade_order_id: 'LZ-P',
      reverse_order_lines: [{ trade_order_line_id: lineIds[1]!, refund_amount: v.priceMyr.toFixed(2), reverse_status: 'REFUND_SUCCESS' }],
    });
    const { raw, authorization } = t.lazada.push(10, { trade_order_id: 'LZ-P', reverse_order_id: 'REV-1', reverse_status: 'REFUND_SUCCESS', status_update_time: 1 });
    await t.http.post('/webhooks/lazada').set({ authorization, 'content-type': 'application/json' }).send(raw).expect(200);
    await t.settle();

    const units = await t.prisma.esimUnit.findMany({ orderBy: { channelOrderNo: 'asc' } });
    const refunded = units.filter((u) => u.status === 'REFUNDED');
    expect(refunded).toHaveLength(1);
    expect(refunded[0]!.externalLineRef).toBe(lineIds[1]);
    expect(units.filter((u) => u.status === 'DELIVERED')).toHaveLength(2);

    const order = await t.prisma.order.findFirstOrThrow();
    const view = (await t.http.get(`/admin/orders/${order.id}`).set(ADMIN)).body;
    expect(view.status).toBe('FULFILLED');
    expect(view.refundStatus).toBe('PARTIAL');
    expect(view.esims.filter((e: { qrCode: string | null }) => e.qrCode)).toHaveLength(2);
  });

  it('a Shopee partial return picks the unit that was never installed', async () => {
    const v = await t.sku('SHOPEE', 'ES-SG-P-3GB-5D');
    const price = Number(v.priceMyr);
    t.shopee.addOrder({
      order_sn: 'SN-P3', order_status: 'READY_TO_SHIP', total_amount: price * 3,
      item_list: [{ item_id: Number(v.listing.externalItemId), model_id: Number(v.externalModelId), model_sku: v.sellerSku, model_quantity_purchased: 3, model_original_price: price }],
    });
    await t.sync.syncOrder('SHOPEE', 'SN-P3');
    await t.settle();
    const units = await t.prisma.esimUnit.findMany({ orderBy: { channelOrderNo: 'asc' } });
    // Units 1 and 3 are in use; unit 2 was never installed.
    for (const u of [units[0]!, units[2]!]) await t.provider.emitOrderStatus(u.providerOrderNo!, 'INUSE');
    await t.settle();
    t.shopee.addReturn({
      return_sn: 'RET-P3', order_sn: 'SN-P3', status: 'REFUND_PAID', refund_amount: price,
      item: [{ item_id: Number(v.listing.externalItemId), model_id: Number(v.externalModelId), amount: 1, variation_sku: v.sellerSku }],
    });
    await t.sync.syncRefund('SHOPEE', 'SN-P3', 'RET-P3');
    const after = await t.prisma.esimUnit.findMany({ orderBy: { channelOrderNo: 'asc' } });
    expect(after.map((u) => u.status)).toEqual(['DELIVERED', 'REFUNDED', 'DELIVERED']);
    expect((await t.prisma.refundLine.findFirstOrThrow()).usageAtRefund).toBe('NOT_INSTALLED');
  });
});

describe('marketplace cancellation', () => {
  it('a Shopee order cancelled after payment refunds every unit', async () => {
    const v = await t.sku('SHOPEE', 'ES-HKMO-P-5GB-7D');
    t.shopee.addOrder({
      order_sn: 'SN-C', order_status: 'READY_TO_SHIP', total_amount: Number(v.priceMyr) * 2,
      item_list: [{ item_id: Number(v.listing.externalItemId), model_id: Number(v.externalModelId), model_sku: v.sellerSku, model_quantity_purchased: 2, model_original_price: Number(v.priceMyr) }],
    });
    await t.sync.syncOrder('SHOPEE', 'SN-C');
    t.shopee.setStatus('SN-C', 'CANCELLED');
    await t.sync.syncOrder('SHOPEE', 'SN-C');
    await t.settle();
    const units = await t.prisma.esimUnit.findMany();
    expect(units.every((u) => u.status === 'REFUNDED')).toBe(true);
    expect(t.provider.esimsBought).toBe(0);
    expect((await t.prisma.order.findFirstOrThrow()).status).toBe('CANCELLED');
  });
});
