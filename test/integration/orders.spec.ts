import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FulfilmentService } from '../../src/orders/fulfilment.service.js';
import { providerSign } from '../../src/provider/provider-signature.js';
import { TestApp, WEBSITE } from '../support/test-app.js';

let t: TestApp;
beforeAll(async () => {
  t = await TestApp.start();
});
afterAll(async () => t?.close());
beforeEach(async () => t.reset());

const order = (reference: string, items = [{ sku: 'ES-CN-D-1GB-4D', quantity: 2 }, { sku: 'ES-TH-P-10GB-7D', quantity: 1 }], amountPaidMyr = '69.96') => ({
  reference,
  buyer: { name: 'Aisyah', email: 'aisyah@example.com' },
  items,
  amountPaidMyr,
});

async function place(body: ReturnType<typeof order>) {
  return t.http.post('/website/orders').set(WEBSITE).send(body);
}

describe('website order -> one provider purchase per unit -> async webhook -> delivery', () => {
  it('buys exactly one eSIM per unit, stores each QR against its own unit and delivers it', async () => {
    const res = await place(order('W-1'));
    expect(res.status).toBe(201);
    expect(res.body.esims).toHaveLength(3); // 2 + 1 units
    expect(res.body.esims.every((e: { status: string }) => e.status === 'PENDING')).toBe(true);

    await t.runJobs(); // purchase jobs: provider create calls
    expect(t.provider.createCalls).toHaveLength(3);
    let units = await t.units(res.body.id);
    expect(units.every((u) => u.status === 'PURCHASING')).toBe(true);
    expect(units.every((u) => u.qrCode === null)).toBe(true); // nothing until the webhook

    await t.settle(); // webhooks eventType=1 -> ISSUED -> delivery jobs
    units = await t.units(res.body.id);
    expect(units.map((u) => u.status)).toEqual(['DELIVERED', 'DELIVERED', 'DELIVERED']);
    expect(new Set(units.map((u) => u.iccid)).size).toBe(3);
    expect(units.every((u) => u.qrCode?.startsWith('LPA:1$'))).toBe(true);
    expect(t.email.sent.map((s) => s.esim.iccid).sort()).toEqual(units.map((u) => u.iccid).sort());
    expect(t.provider.esimsBought).toBe(3);

    const view = await t.http.get('/website/orders/W-1').set(WEBSITE);
    expect(view.body.status).toBe('FULFILLED');
    expect(view.body.esims.every((e: { qrCode: string }) => e.qrCode.startsWith('LPA:1$'))).toBe(true);
  });

  it('the same order posted twice (website retry) creates one order and buys nothing extra', async () => {
    const [a, b] = await Promise.all([place(order('W-2')), place(order('W-2'))]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    await t.settle();
    expect((await place(order('W-2'))).status).toBe(200);
    await t.settle();
    expect(t.provider.esimsBought).toBe(3);
    expect(await t.prisma.esimUnit.count()).toBe(3);
  });

  it('a duplicated provider webhook neither re-delivers nor books the cost twice', async () => {
    const res = await place(order('W-3', [{ sku: 'ES-SG-P-5GB-7D', quantity: 1 }], '0.01'));
    await t.settle();
    const ack = await t.http.post('/webhooks/provider').send(t.provider.sentWebhooks[0]!);
    expect(ack.status).toBe(200);
    expect(ack.body).toEqual({ code: '0000', msg: 'success' });
    await t.provider.replay(0);
    await t.settle();
    expect(t.email.sent).toHaveLength(1);
    expect(await t.prisma.ledgerEntry.count({ where: { orderId: res.body.id, kind: 'PROVIDER_COST' } })).toBe(1);
    expect(await t.prisma.inboundEvent.count()).toBe(1);
  });

  it('retries a timed-out create with the SAME idempotency key, so the provider sells one eSIM', async () => {
    t.provider.injectFault({ kind: 'timeoutAfterAccept' }); // provider created it, we never saw the answer
    const res = await place(order('W-4', [{ sku: 'ES-VN-D-2GB-5D', quantity: 1 }], '1.00'));
    await t.settle();
    expect(t.provider.createCalls).toHaveLength(2);
    expect(t.provider.createCalls[0]!.idempotencyKey).toBe(t.provider.createCalls[1]!.idempotencyKey);
    expect(t.provider.esimsBought).toBe(1);
    const [unit] = await t.units(res.body.id);
    expect(unit!.status).toBe('DELIVERED');
    expect(unit!.attempts).toHaveLength(1);
    expect(unit!.attempts[0]!.requestCount).toBe(2);
  });

  it('after a definitive issue failure (5044 no card) it retries with a NEW key and succeeds', async () => {
    t.provider.nextIssueFails('5044');
    const res = await place(order('W-5', [{ sku: 'ES-TH-D-UNL-3D', quantity: 1 }], '1.00'));
    await t.settle();
    const [unit] = await t.units(res.body.id);
    expect(unit!.status).toBe('DELIVERED');
    expect(unit!.attempts.map((a) => a.status).sort()).toEqual(['FAILED', 'SUCCEEDED']);
    expect(new Set(unit!.attempts.map((a) => a.idempotencyKey)).size).toBe(2);
    expect(t.provider.esimsBought).toBe(1);
  });

  it('a retryable refusal of order/create itself (5044) is retried by the purchase job with a NEW key', async () => {
    // Regression: the retry used to be enqueued with the running job's own dedupe key and was coalesced away.
    t.provider.injectFault({ kind: 'business', subCode: '5044' });
    const res = await place(order('W-5b', [{ sku: 'ES-TH-D-UNL-3D', quantity: 1 }], '1.00'));
    await t.settle();
    const [unit] = await t.units(res.body.id);
    expect(unit!.status).toBe('DELIVERED');
    expect(unit!.attempts.map((a) => a.status).sort()).toEqual(['FAILED', 'SUCCEEDED']);
    expect(new Set(unit!.attempts.map((a) => a.idempotencyKey)).size).toBe(2);
    expect(t.provider.esimsBought).toBe(1);
  });

  it('a permanent provider error fails only that unit and flags the order', async () => {
    t.provider.injectFault({ kind: 'business', subCode: '4013' }); // product not on sale
    const res = await place(order('W-6', [{ sku: 'ES-CN-P-3GB-7D', quantity: 2 }], '1.00'));
    await t.settle();
    const units = await t.units(res.body.id);
    expect(units.map((u) => u.status).sort()).toEqual(['DELIVERED', 'FAILED']);
    const o = await t.prisma.order.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(o.status).toBe('PARTIALLY_FAILED');
    expect(o.needsAttention).toBe(true);
    expect(await t.prisma.ledgerEntry.count({ where: { orderId: o.id, kind: 'PROVIDER_COST' } })).toBe(1);
  });

  it('two workers racing on the same unit open only one purchase', async () => {
    const res = await place(order('W-7', [{ sku: 'ES-HKMO-P-1GB-3D', quantity: 1 }], '1.00'));
    const [unit] = await t.units(res.body.id);
    const f = t.app.get(FulfilmentService);
    await Promise.all([f.purchase(unit!.id), f.purchase(unit!.id), f.purchase(unit!.id)]);
    await t.settle();
    expect(t.provider.esimsBought).toBe(1);
    expect(await t.prisma.purchaseAttempt.count({ where: { unitId: unit!.id } })).toBe(1);
  });

  it('reconciles a purchase whose webhook never arrived by asking the provider', async () => {
    const res = await place(order('W-8', [{ sku: 'ES-SG-D-1GB-3D', quantity: 1 }], '1.00'));
    await t.runJobs();
    expect(t.provider.issueWithoutWebhooks()).toBe(1); // provider issued it, the webhook is lost
    const [unit] = await t.units(res.body.id);
    expect(unit!.status).toBe('PURCHASING');
    // The RECONCILE_PURCHASE job is scheduled 15 minutes out; run it now.
    expect(await t.prisma.job.count({ where: { type: 'RECONCILE_PURCHASE', status: 'PENDING' } })).toBe(1);
    await t.app.get(FulfilmentService).reconcile(unit!.id);
    await t.settle();
    const [after] = await t.units(res.body.id);
    expect(after!.status).toBe('DELIVERED');
    expect(after!.qrCode).toMatch(/^LPA:1\$/);
    expect(t.provider.esimsBought).toBe(1);
  });
});

describe('provider webhook endpoint', () => {
  it('rejects a bad signature', async () => {
    const body = { code: '0000', msg: 'success', data: { eventType: 1, idempotencyKey: 'x' }, sign: 'deadbeefdeadbeefdeadbeefdeadbeef' };
    const res = await t.http.post('/webhooks/provider').send(body);
    expect(res.status).toBe(401);
    expect(await t.prisma.inboundEvent.count()).toBe(0);
  });

  it('acknowledges an event for an unknown order with the exact success body, and records it as ignored', async () => {
    const body: Record<string, unknown> = {
      code: '0000', msg: 'success', timestamp: '2026-01-01T00:00:00Z',
      data: { eventType: 1, businessType: 'ESIM', idempotencyKey: '00000000-0000-4000-8000-000000000000', orderInfo: { orderNo: 'PVX', channelOrderNo: 'NOPE-1', iccid: '8999', qrCode: 'LPA:1$x$y' } },
    };
    body.sign = providerSign(body, 'test-webhook-secret');
    const res = await t.http.post('/webhooks/provider').send(body);
    expect(res.status).toBe(200);
    expect(res.text).toBe('{"code":"0000","msg":"success"}');
    await t.settle();
    expect((await t.prisma.inboundEvent.findFirstOrThrow()).status).toBe('IGNORED');
  });

  it('ignores out-of-order status events', async () => {
    const res = await place(order('W-9', [{ sku: 'ES-TH-P-1GB-3D', quantity: 1 }], '1.00'));
    await t.settle();
    const [unit] = await t.units(res.body.id);
    await t.provider.emitOrderStatus(unit!.providerOrderNo!, 'USED', new Date('2026-02-02T00:00:00Z'));
    await t.provider.emitOrderStatus(unit!.providerOrderNo!, 'INUSE', new Date('2026-02-01T00:00:00Z'));
    await t.settle();
    const [after] = await t.units(res.body.id);
    expect(after!.providerStatus).toBe('USED');
  });
});

describe('website order validation', () => {
  it('rejects unknown SKUs, a paid amount above the total, and a missing API key', async () => {
    expect((await place(order('V-1', [{ sku: 'NOPE', quantity: 1 }]))).status).toBe(422);
    expect((await place(order('V-2', [{ sku: 'ES-CN-D-1GB-4D', quantity: 1 }], '999.00'))).status).toBe(422);
    expect((await t.http.post('/website/orders').send(order('V-3'))).status).toBe(401);
    expect((await place({ ...order('V-4'), items: [] })).status).toBe(400);
  });

  it('does not sell products the website does not list (dominated product)', async () => {
    const res = await place(order('V-5', [{ sku: 'ES-CN-P-1GB-5D', quantity: 1 }], '1.00'));
    expect(res.status).toBe(422);
  });
});
