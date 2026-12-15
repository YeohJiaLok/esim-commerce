import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ListingService } from '../../src/catalogue/listing.service.js';
import { ADMIN, TestApp, WEBSITE } from '../support/test-app.js';

let t: TestApp;
beforeAll(async () => {
  t = await TestApp.start();
});
afterAll(async () => t?.close());
beforeEach(async () => t.reset());

describe('listings in the database', () => {
  it('match the grouping plan and re-applying it changes nothing', async () => {
    expect(await t.prisma.listing.count({ where: { channel: 'SHOPEE', status: 'ACTIVE' } })).toBe(34);
    expect(await t.prisma.listing.count({ where: { channel: 'LAZADA', status: 'ACTIVE' } })).toBe(10);
    expect(await t.prisma.listingVariation.count({ where: { channel: 'WEBSITE', isActive: true } })).toBe(569);
    const r = await t.app.get(ListingService).applyPlan('SHOPEE', 'test');
    expect(r).toMatchObject({ listings: 34, created: 0, archived: 0, deactivated: 0 });
  });
});

describe('admin prices', () => {
  it('an override is pushed to Shopee in one update_price call for the listing', async () => {
    const v = await t.sku('SHOPEE', 'ES-CN-D-1GB-5D');
    const res = await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: '25.90' });
    expect(res.status).toBe(200);
    expect(res.body.priceMyr).toBe('25.9');
    await t.runJobs();
    expect(t.shopee.priceUpdates).toEqual([{ item_id: Number(v.listing.externalItemId), price_list: [{ model_id: Number(v.externalModelId), original_price: 25.9 }] }]);
    const after = await t.sku('SHOPEE', 'ES-CN-D-1GB-5D');
    expect(after.priceSyncStatus).toBe('IN_SYNC');
    expect(after.pushedPriceMyr!.toFixed(2)).toBe('25.90');
    // The website price is independent.
    expect((await t.sku('WEBSITE', 'ES-CN-D-1GB-5D')).priceMyr.toFixed(2)).toBe(v.priceMyr.toFixed(2));
  });

  it('an override that would break Shopee\'s 7x price range is refused, with the allowed range', async () => {
    const v = await t.sku('SHOPEE', 'ES-CN-D-1GB-4D');
    // Listing range is 17.28 - 92.88; RM 500 would make it 28x.
    const res = await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: '500.00' });
    expect(res.status).toBe(422);
    expect(res.body.details[0].allowedPriceRangeMyr).toHaveLength(2);
    expect((await t.sku('SHOPEE', 'ES-CN-D-1GB-4D')).priceMyr.toFixed(2)).toBe(v.priceMyr.toFixed(2));
    // Lazada has no range limit: the same price is accepted there.
    const lz = await t.sku('LAZADA', 'ES-CN-D-1GB-4D');
    expect((await t.http.put(`/admin/variations/${lz.id}/price`).set(ADMIN).send({ priceMyr: '500.00' })).status).toBe(200);
  });

  it('clearing an override returns to the rule price', async () => {
    const v = await t.sku('WEBSITE', 'ES-TH-P-1GB-3D');
    await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: '9.99' }).expect(200);
    const res = await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: null }).expect(200);
    expect(res.body.priceMyr).toBe(v.priceMyr.toString());
    expect(await t.prisma.priceChange.count({ where: { variationId: v.id, reason: { in: ['ADMIN_OVERRIDE', 'OVERRIDE_CLEARED'] } } })).toBe(2);
  });

  it('a channel pricing rule reprices only that channel and keeps overrides', async () => {
    const lz = await t.sku('LAZADA', 'ES-SG-P-1GB-3D');
    const web = await t.sku('WEBSITE', 'ES-SG-P-1GB-3D');
    const res = await t.http.post('/admin/pricing/rules').set(ADMIN).send({ channel: 'LAZADA', markup: '1.6', usdToMyr: '4.00' });
    expect(res.status).toBe(201);
    const lzAfter = await t.sku('LAZADA', 'ES-SG-P-1GB-3D');
    expect(Number(lzAfter.priceMyr)).toBeGreaterThan(Number(lz.priceMyr));
    expect((await t.sku('WEBSITE', 'ES-SG-P-1GB-3D')).priceMyr.equals(web.priceMyr)).toBe(true);
    expect(await t.prisma.job.count({ where: { type: 'PUSH_LISTING_PRICES' } })).toBe(10); // one per Lazada listing
  });
});

describe('reports', () => {
  it('profit by channel x destination sums the ledger; refund report shows leakage', async () => {
    const v = await t.sku('WEBSITE', 'ES-CN-P-5GB-7D');
    for (const ref of ['RP-1', 'RP-2']) {
      await t.http.post('/website/orders').set(WEBSITE).send({ reference: ref, buyer: { email: 'b@example.com' }, items: [{ sku: v.sellerSku, quantity: 1 }], amountPaidMyr: v.priceMyr.toFixed(2) }).expect(201);
    }
    await t.settle();
    await t.http.post('/website/orders/RP-2/refunds').set(WEBSITE).send({ requestId: 'RQ-RP' }).expect(201);
    const refund = await t.prisma.refund.findFirstOrThrow();
    await t.http.post(`/admin/refunds/${refund.id}/decision`).set(ADMIN).send({ approve: true }).expect(201);

    const report = (await t.http.get('/admin/reports/profit?groupBy=channel,destination').set(ADMIN)).body;
    expect(report.rows).toHaveLength(1);
    const row = report.rows[0];
    expect(row).toMatchObject({ channel: 'WEBSITE', destination: 'CN', orders: 2 });
    const ledgerSum = (await t.prisma.ledgerEntry.aggregate({ _sum: { amountMyr: true } }))._sum.amountMyr!;
    expect(row.profit).toBe(ledgerSum.toFixed(2));

    const refunds = (await t.http.get('/admin/reports/refunds').set(ADMIN)).body;
    expect(refunds.rows[0]).toMatchObject({ destination: 'CN', unitsSold: 2, unitsRefunded: 1, refundRatePct: '50.0', creditsPending: 1 });
  });
});

describe('wiring', () => {
  it('every job type has a registered handler', async () => {
    const { JobType } = await import('../../src/jobs/job-queue.service.js');
    const handlers = (t.jobs as unknown as { handlers: Map<string, unknown> }).handlers;
    expect(Object.values(JobType).filter((type) => !handlers.has(type))).toEqual([]);
  });
});
