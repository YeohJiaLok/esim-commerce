import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/app-config.js';
import { MockProvider } from '../../src/provider/mock-provider.js';
import { ADMIN, TestApp, WEBSITE } from '../support/test-app.js';

let t: TestApp;
beforeAll(async () => {
  t = await TestApp.start();
});
afterAll(async () => t?.close());
beforeEach(async () => t.reset());

async function place(reference: string, sku = 'ES-CN-D-1GB-4D', quantity = 1) {
  const res = await t.http
    .post('/website/orders')
    .set(WEBSITE)
    .send({ reference, buyer: { email: 'buyer@example.com' }, items: [{ sku, quantity }], amountPaidMyr: '1.00' });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

describe('provider balance circuit breaker', () => {
  it('pauses all purchasing on the first 4010, waits without burning attempts, and resumes itself after a top-up', async () => {
    t.provider.balanceUsd = '3.10';
    t.provider.injectFault({ kind: 'business', subCode: '4010' });
    const o = await place('CB-1', 'ES-CN-D-1GB-4D', 3);

    await t.runJobs();
    // One create call hit the empty account; the other two units never called the provider.
    expect(t.provider.createCalls).toHaveLength(1);
    const status = (await t.http.get('/admin/provider/status').set(ADMIN)).body;
    expect(status).toMatchObject({ purchasingPaused: true, waitingPurchases: 3 });
    expect(t.alerts.recent.filter((a) => a.code === 'PROVIDER_PURCHASING_PAUSED')).toHaveLength(1);
    const jobs = await t.prisma.job.findMany({ where: { type: 'PURCHASE_ESIM', status: 'PENDING' } });
    expect(jobs).toHaveLength(3);
    // Deferred jobs did not consume an attempt (the 4010 one used exactly one).
    expect(jobs.map((j) => j.attempts).sort()).toEqual([0, 0, 1]);
    expect((await t.units(o.id)).every((u) => u.status === 'PENDING')).toBe(true);

    // Probe while still empty: stays paused.
    expect((await t.http.post('/admin/provider/check-balance').set(ADMIN)).body).toMatchObject({ purchasingPaused: true, resumed: false });

    // Top-up: the next probe resumes and wakes every waiting purchase.
    t.provider.balanceUsd = '850.00';
    const probe = (await t.http.post('/admin/provider/check-balance').set(ADMIN)).body;
    expect(probe).toMatchObject({ resumed: true, purchasingPaused: false, balanceUsd: '850.00' });
    await t.settle();
    const units = await t.units(o.id);
    expect(units.map((u) => u.status)).toEqual(['DELIVERED', 'DELIVERED', 'DELIVERED']);
    expect(t.provider.esimsBought).toBe(3);
    expect(await t.prisma.auditLog.count({ where: { action: { in: ['provider.purchasing.pause', 'provider.purchasing.resume'] } } })).toBe(2);
  });

  it('warns once when the balance runs low, and re-arms after a top-up', async () => {
    const check = () => t.http.post('/admin/provider/check-balance').set(ADMIN).expect(201);
    t.provider.balanceUsd = '150.00';
    await check();
    await check();
    expect(t.alerts.recent.filter((a) => a.code === 'PROVIDER_LOW_BALANCE')).toHaveLength(1);
    t.provider.balanceUsd = '5000.00';
    await check();
    t.provider.balanceUsd = '120.00';
    await check();
    expect(t.alerts.recent.filter((a) => a.code === 'PROVIDER_LOW_BALANCE')).toHaveLength(2);
  });

  it('can be resumed by an admin, with the reason audited', async () => {
    await t.prisma.providerAccountState.update({ where: { id: 'provider' }, data: { purchasingPaused: true, pausedReason: 'test' } });
    const res = await t.http.post('/admin/provider/resume').set(ADMIN).send({ reason: 'topped up by finance, ticket FIN-12' });
    expect(res.body.resumed).toBe(true);
    expect(await t.prisma.auditLog.findFirst({ where: { action: 'provider.purchasing.resume' } })).toMatchObject({ actor: 'test-admin' });
  });
});

describe('margin guardrail', () => {
  // Website ES-CN-D-1GB-4D: cost USD 2.88 x 4.00 = RM 11.52; after the 2.5% gateway fee break-even is RM 11.82.
  it('refuses an override below break-even unless the loss is acknowledged, and reports it', async () => {
    const v = await t.sku('WEBSITE', 'ES-CN-D-1GB-4D');
    const refused = await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: '11.00' });
    expect(refused.status).toBe(422);
    expect(refused.body.details).toMatchObject({ breakEvenPriceMyr: '11.82', channelFeePct: '2.5' });
    expect(refused.body.message).toContain('below break-even');

    const ok = await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: '11.82' });
    expect(ok.status).toBe(200);
    expect(Number(ok.body.margin.estimatedProfitMyr)).toBeGreaterThanOrEqual(0);

    const promo = await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: '9.90', acknowledgeLoss: true });
    expect(promo.status).toBe(200);
    expect(promo.body.margin.estimatedProfitMyr).toBe('-1.87'); // 9.90 - 0.2475 fee - 11.52
    const leaks = (await t.http.get('/admin/pricing/below-break-even?channel=WEBSITE').set(ADMIN)).body;
    expect(leaks).toEqual([expect.objectContaining({ sellerSku: 'ES-CN-D-1GB-4D', priceMyr: '9.90', overridden: true })]);
    const audit = await t.prisma.auditLog.findFirst({ where: { action: 'pricing.override', entityId: v.id }, orderBy: { createdAt: 'desc' } });
    expect(audit?.after).toMatchObject({ belowBreakEven: true });
  });

  it('refuses a markup that would sell every Shopee SKU at a loss after the 14% commission', async () => {
    const before = await t.sku('SHOPEE', 'ES-CN-D-1GB-4D');
    const res = await t.http.post('/admin/pricing/rules').set(ADMIN).send({ channel: 'SHOPEE', markup: '1.1', usdToMyr: '4.00' });
    expect(res.status).toBe(422);
    expect(res.body.details.belowBreakEven[0]).toMatchObject({ channel: 'SHOPEE', count: 509 });
    // Nothing was written.
    expect((await t.sku('SHOPEE', 'ES-CN-D-1GB-4D')).priceMyr.toFixed(2)).toBe(before.priceMyr.toFixed(2));
    expect(await t.prisma.pricingRule.count({ where: { channel: 'SHOPEE' } })).toBe(0);
    // Lazada at 1.2 x (1 - 12%) = 1.056 still covers cost: accepted.
    expect((await t.http.post('/admin/pricing/rules').set(ADMIN).send({ channel: 'LAZADA', markup: '1.2', usdToMyr: '4.00' })).status).toBe(201);
  });
});

describe('provider reconciliation', () => {
  it('finds orphan, duplicate, unrecorded, missing and unbooked eSIMs once, with the money at stake', async () => {
    const good = await place('RC-1', 'ES-CN-D-1GB-4D', 3);
    await t.settle();
    t.provider.nextIssueFails('4013'); // permanent: unit given up
    const failed = await place('RC-2', 'ES-TH-P-10GB-7D', 1);
    await t.settle();
    const [a, b, c] = await t.units(good.id);
    const [d] = await t.units(failed.id);
    expect([a!.status, b!.status, c!.status, d!.status]).toEqual(['DELIVERED', 'DELIVERED', 'DELIVERED', 'FAILED']);

    t.provider.addOrphanOrder('SHP-NOT-OURS-1'); // charged, matches nothing of ours
    t.provider.addOrphanOrder(a!.channelOrderNo); // second eSIM for a delivered unit
    t.provider.addOrphanOrder(d!.channelOrderNo); // provider did issue the unit we gave up on
    await t.prisma.esimUnit.update({ where: { id: b!.id }, data: { providerOrderNo: 'PV-GHOST-1' } }); // provider has no such order
    await t.prisma.ledgerEntry.deleteMany({ where: { unitId: c!.id, kind: 'PROVIDER_COST' } }); // cost never booked

    const now = Date.now();
    const window = { from: new Date(now - 3 * 3600_000).toISOString(), to: new Date(now + 3 * 3600_000).toISOString() };
    const run = (await t.http.post('/admin/reconciliation/run').set(ADMIN).send(window)).body;
    expect(run.providerListComplete).toBe(true);
    expect(run.newIssues).toEqual({ ORPHAN_PROVIDER_ORDER: 1, DUPLICATE_ESIM: 1, UNRECORDED_ESIM: 1, MISSING_AT_PROVIDER: 1, COST_NOT_BOOKED: 1 });
    expect(t.alerts.recent.some((x) => x.code === 'RECONCILIATION_ISSUES')).toBe(true);

    const issues = (await t.http.get('/admin/reconciliation/issues?status=OPEN').set(ADMIN)).body as { id: string; kind: string; unitId: string | null; amountMyr: string }[];
    expect(issues.find((i) => i.kind === 'DUPLICATE_ESIM')).toMatchObject({ unitId: a!.id, amountMyr: '11.52' });
    expect(issues.find((i) => i.kind === 'UNRECORDED_ESIM')).toMatchObject({ unitId: d!.id });
    expect(issues.find((i) => i.kind === 'ORPHAN_PROVIDER_ORDER')!.amountMyr).toBe('11.52');

    // Overlapping re-run: nothing new.
    const again = (await t.http.post('/admin/reconciliation/run').set(ADMIN).send(window)).body;
    expect(again.newIssues).toEqual({});
    expect(again.openIssues).toBe(5);

    const resolved = await t.http.post(`/admin/reconciliation/issues/${issues[0]!.id}/resolve`).set(ADMIN).send({ note: 'provider refunded, ticket PV-991' });
    expect(resolved.body).toMatchObject({ status: 'RESOLVED', resolvedBy: 'test-admin' });
  });

  it('finds nothing when the provider and our records agree', async () => {
    await place('RC-3', 'ES-SG-P-1GB-3D', 2);
    await t.settle();
    const run = (await t.http.post('/admin/reconciliation/run').set(ADMIN).send({})).body;
    expect(run).toMatchObject({ providerOrdersScanned: 2, newIssues: {}, openIssues: 0 });
  });

  it('a restarted mock provider gets its order history back, like a real provider keeps it', async () => {
    await place('RC-4', 'ES-SG-P-1GB-3D', 2);
    await t.settle();
    const units = await t.prisma.esimUnit.findMany({ where: { iccid: { not: null } }, select: { providerOrderNo: true, iccid: true } });
    expect(units).toHaveLength(2);

    const restarted = new MockProvider(new AppConfig());
    expect(await restarted.restoreIssued(t.prisma)).toBe(2);
    expect(await restarted.restoreIssued(t.prisma)).toBe(0); // idempotent
    const { list } = await restarted.listOrders({ pageNum: 1, pageSize: 100, createdStartTime: '2000-01-01T00:00:00Z', createdEndTime: '2100-01-01T00:00:00Z' });
    expect(list.map((o) => [o.orderNo, o.cardInfo?.iccid]).sort()).toEqual(units.map((u) => [u.providerOrderNo, u.iccid]).sort());
  });
});
