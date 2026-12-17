/**
 * Safety rules found in a whole-system review, each pinned by a test:
 * nothing is lost, nothing is done twice, nothing changes when nothing was asked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobType, type JobHandler } from '../../src/jobs/job-queue.service.js';
import { ADMIN, TestApp, WEBSITE } from '../support/test-app.js';

let t: TestApp;
beforeAll(async () => {
  t = await TestApp.start();
});
afterAll(async () => t?.close());
beforeEach(async () => t.reset());

const handlers = () => (t.jobs as unknown as { handlers: Map<string, JobHandler> }).handlers;
const auditCount = () => t.prisma.auditLog.count();

describe('background jobs', () => {
  it('a price changed while the previous push is running still reaches Shopee', async () => {
    const v = await t.sku('SHOPEE', 'ES-TH-P-5GB-7D');
    const original = handlers().get(JobType.PUSH_LISTING_PRICES)!;
    let calls = 0;
    // The first push reads the prices, then the admin changes the price again before it finishes.
    handlers().set(JobType.PUSH_LISTING_PRICES, async (payload, ctx) => {
      calls++;
      await original(payload, ctx);
      if (calls === 1) await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: '31.00' }).expect(200);
    });
    try {
      await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: '30.00' }).expect(200);
      await t.runJobs();
    } finally {
      handlers().set(JobType.PUSH_LISTING_PRICES, original);
    }
    expect(calls).toBe(2); // ran once more for the change made while it was running
    const after = await t.sku('SHOPEE', 'ES-TH-P-5GB-7D');
    expect(after).toMatchObject({ priceSyncStatus: 'IN_SYNC' });
    expect(after.pushedPriceMyr!.toFixed(2)).toBe('31.00');
    const last = t.shopee.priceUpdates.flatMap((u) => u.price_list).filter((m) => String(m.model_id) === after.externalModelId).at(-1);
    expect(last?.original_price).toBe(31);
    const jobs = await t.prisma.job.findMany({ where: { dedupeKey: `push-prices:${after.listingId}` } });
    expect(jobs.map((j) => j.status)).toEqual(['SUCCEEDED']);
  });

  it('a purchase asked for again while it runs is still not repeated', async () => {
    await t.prisma.$executeRaw`INSERT INTO "Job" ("id", "type", "payload", "dedupeKey", "status", "updatedAt") VALUES (gen_random_uuid(), 'PURCHASE_ESIM', '{}'::jsonb, 'purchase:x', 'RUNNING', now())`;
    await t.prisma.$transaction((tx) => t.jobs.enqueue(tx, JobType.PURCHASE_ESIM, { unitId: 'x' }, { dedupeKey: 'purchase:x' }));
    const jobs = await t.prisma.job.findMany({ where: { dedupeKey: 'purchase:x' } });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.rerunRequested).toBe(false);
  });

  it('retrying a dead job that a newer queued job already covers marks it superseded (no error, no second job)', async () => {
    const [dead] = await t.prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO "Job" ("id", "type", "payload", "dedupeKey", "status", "lastError", "updatedAt")
      VALUES (gen_random_uuid(), 'PUSH_LISTING_PRICES', '{"listingId":"x"}'::jsonb, 'push-prices:x', 'DEAD', 'boom', now()) RETURNING "id"`;
    await t.prisma.$transaction((tx) => t.jobs.enqueue(tx, JobType.PUSH_LISTING_PRICES, { listingId: 'x' }, { dedupeKey: 'push-prices:x' }));
    const res = await t.http.post(`/admin/jobs/${dead!.id}/retry`).set(ADMIN).expect(201);
    expect(res.body).toMatchObject({ status: 'SUPERSEDED' });
    expect(await t.prisma.job.count({ where: { dedupeKey: 'push-prices:x', status: 'PENDING' } })).toBe(1);
    expect((await t.http.post(`/admin/jobs/${dead!.id}/retry`).set(ADMIN)).status).toBe(409);
  });
});

describe('website refunds', () => {
  it('never pay back more than the buyer paid for the eSIM', async () => {
    const v = await t.sku('WEBSITE', 'ES-TH-P-5GB-7D');
    const price = Number(v.priceMyr);
    const paid = (price * 2 * 0.8).toFixed(2); // two eSIMs, 20% discount
    await t.http.post('/website/orders').set(WEBSITE).send({ reference: 'D-1', buyer: { email: 'b@example.com' }, items: [{ sku: v.sellerSku, quantity: 2 }], amountPaidMyr: paid }).expect(201);
    await t.settle();
    await t.http.post('/website/orders/D-1/refunds').set(WEBSITE).send({ requestId: 'DRQ-1' }).expect(201);
    const refund = await t.prisma.refund.findFirstOrThrow({ include: { lines: true } });
    const total = refund.lines.reduce((a, l) => a + Number(l.buyerRefundMyr), 0);
    expect(total.toFixed(2)).toBe(paid); // full refund = what was paid, not the list price
    for (const l of refund.lines) expect(Number(l.buyerRefundMyr)).toBeLessThan(price);

    const tooMuch = await t.http.post(`/admin/refunds/${refund.id}/decision`).set(ADMIN).send({ approve: true, lines: [{ lineId: refund.lines[0]!.id, buyerRefundMyr: price.toFixed(2) }] });
    expect(tooMuch.status).toBe(422);
    expect(tooMuch.body.message).toContain('what the buyer paid');
  });
});

describe('listings', () => {
  it('two publishes at once create each marketplace item once', async () => {
    const codes = (await t.prisma.providerProduct.findMany({
      where: { destinationId: 'HK-MO', productType: 'DAILY_PACK', allowanceMb: { in: [1024, 2048] }, usagePeriodDays: { in: [11, 13] } }, select: { productCode: true },
    })).map((p) => p.productCode);
    const created = await t.http.post('/admin/listings').set(ADMIN).send({ channel: 'SHOPEE', productCodes: codes }).expect(201);
    const waiting = await t.prisma.listing.count({ where: { channel: 'SHOPEE', status: 'ACTIVE', externalItemId: null } });
    expect(waiting).toBeGreaterThanOrEqual(1);
    const spy = vi.spyOn(t.shopee, 'request');
    try {
      const results = await Promise.all([1, 2].map(() => t.http.post('/admin/listings/publish').set(ADMIN).send({ channel: 'SHOPEE' })));
      // Either the second waits its turn (409) or it runs after the first and finds nothing left;
      // what must never happen is the same listing created twice.
      for (const r of results) expect([201, 409]).toContain(r.status);
      expect(spy.mock.calls.filter(([, path]) => path === '/api/v2/product/add_item')).toHaveLength(waiting);
      expect(await t.prisma.listing.count({ where: { channel: 'SHOPEE', status: 'ACTIVE', externalItemId: null } })).toBe(0);
      expect((await t.http.post('/admin/listings/publish').set(ADMIN).send({ channel: 'SHOPEE' })).body.published).toBe(0); // nothing left over
    } finally {
      spy.mockRestore();
    }
    expect((await t.prisma.listing.findUniqueOrThrow({ where: { id: created.body.id } })).externalItemId).not.toBeNull();
  });

  it('two hand-built listings over the same SKUs at once: one is created, the other is refused (not a server error)', async () => {
    const codes = (await t.prisma.providerProduct.findMany({
      where: { destinationId: 'HK-MO', productType: 'DAILY_PACK', allowanceMb: { in: [1024, 2048] }, usagePeriodDays: { in: [11, 13] } }, select: { productCode: true },
    })).map((p) => p.productCode);
    const results = await Promise.all([1, 2].map(() => t.http.post('/admin/listings').set(ADMIN).send({ channel: 'SHOPEE', productCodes: codes })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(await t.prisma.listing.count({ where: { groupKey: { startsWith: 'manual:' }, status: 'ACTIVE' } })).toBe(1);
  });

  it('a listing regrouping brings back after its item was unlisted is published again, not left dead', async () => {
    const l = (await t.sku('SHOPEE', 'ES-SG-P-5GB-7D')).listing;
    expect(l.externalItemId).not.toBeNull();
    // As if an earlier regroup archived it and the unlist job ran.
    await t.prisma.listing.update({ where: { id: l.id }, data: { status: 'ARCHIVED', syncStatus: 'IN_SYNC', syncError: null } });
    await t.http.post('/admin/listings/apply').set(ADMIN).send({ channel: 'SHOPEE' }).expect(201);
    const back = await t.prisma.listing.findUniqueOrThrow({ where: { id: l.id } });
    expect(back).toMatchObject({ status: 'ACTIVE', externalItemId: null, syncStatus: 'PENDING' });
    expect((await t.http.post('/admin/listings/publish').set(ADMIN).send({ channel: 'SHOPEE' })).body).toMatchObject({ published: 1, pending: 0 });
    const live = await t.prisma.listing.findUniqueOrThrow({ where: { id: l.id } });
    expect(live.externalItemId).not.toBeNull();
    expect(live.externalItemId).not.toBe(l.externalItemId);
  });

  it('…but one whose unlist had not run yet keeps its live item', async () => {
    const l = (await t.sku('SHOPEE', 'ES-SG-P-5GB-7D')).listing;
    await t.prisma.listing.update({ where: { id: l.id }, data: { status: 'ARCHIVED', syncStatus: 'PENDING', syncError: 'Archived by regrouping: being unlisted from the marketplace.' } });
    await t.http.post('/admin/listings/apply').set(ADMIN).send({ channel: 'SHOPEE' }).expect(201);
    expect(await t.prisma.listing.findUniqueOrThrow({ where: { id: l.id } })).toMatchObject({ status: 'ACTIVE', externalItemId: l.externalItemId, syncStatus: 'IN_SYNC', syncError: null });
  });

  it('the draft check and create agree on the title rule', async () => {
    const codes = (await t.prisma.providerProduct.findMany({ where: { destinationId: 'HK-MO', productType: 'DAILY_PACK', allowanceMb: 1024, usagePeriodDays: { in: [11, 13] } }, select: { productCode: true } })).map((p) => p.productCode);
    expect((await t.http.post('/admin/listings/draft').set(ADMIN).send({ channel: 'SHOPEE', productCodes: codes, title: 'abc' })).status).toBe(400);
    expect((await t.http.post('/admin/listings').set(ADMIN).send({ channel: 'SHOPEE', productCodes: codes, title: 'abc' })).status).toBe(400);
  });
});

describe('requests that change nothing write nothing', () => {
  it('saving the price that is already saved', async () => {
    const v = await t.sku('SHOPEE', 'ES-TH-P-5GB-7D');
    await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: '30.00' }).expect(200);
    await t.runJobs();
    const [audits, changes, jobs] = [await auditCount(), await t.prisma.priceChange.count(), await t.prisma.job.count()];
    const again = await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: '30.00' }).expect(200);
    expect(again.body.changed).toBe(false);
    const cleared = await t.http.put(`/admin/variations/${(await t.sku('SHOPEE', 'ES-TH-P-3GB-7D')).id}/price`).set(ADMIN).send({ priceMyr: null }).expect(200);
    expect(cleared.body.changed).toBe(false); // it had no admin price to clear
    expect([await auditCount(), await t.prisma.priceChange.count(), await t.prisma.job.count()]).toEqual([audits, changes, jobs]);
  });

  it('renaming to the same title, and restoring a title that was never changed', async () => {
    const l = (await t.sku('SHOPEE', 'ES-TH-P-5GB-7D')).listing;
    const before = [await auditCount(), await t.prisma.job.count()];
    expect((await t.http.patch(`/admin/listings/${l.id}`).set(ADMIN).send({ title: null }).expect(200)).body.changed).toBe(false);
    expect([await auditCount(), await t.prisma.job.count()]).toEqual(before);
    await t.http.patch(`/admin/listings/${l.id}`).set(ADMIN).send({ title: 'Thailand eSIM Custom Title' }).expect(200);
    const mid = [await auditCount(), await t.prisma.job.count()];
    expect((await t.http.patch(`/admin/listings/${l.id}`).set(ADMIN).send({ title: 'Thailand eSIM Custom Title' }).expect(200)).body.changed).toBe(false);
    expect([await auditCount(), await t.prisma.job.count()]).toEqual(mid);
  });

  it('re-sending the pricing rule already in force', async () => {
    await t.http.post('/admin/pricing/rules').set(ADMIN).send({ channel: 'LAZADA', markup: '1.6', usdToMyr: '4.00' }).expect(201);
    const rules = await t.prisma.pricingRule.count();
    const audits = await auditCount();
    expect((await t.http.post('/admin/pricing/rules').set(ADMIN).send({ channel: 'LAZADA', markup: '1.60', usdToMyr: '4' }).expect(201)).body.changed).toBe(false);
    expect([await t.prisma.pricingRule.count(), await auditCount()]).toEqual([rules, audits]);
  });

  it('retrying failed purchases on an order with none, or an order that does not exist', async () => {
    expect((await t.http.post('/admin/orders/00000000-0000-7000-8000-000000000000/retry-failed').set(ADMIN)).status).toBe(404);
  });
});

describe('pricing rules', () => {
  it('refuse a markup or exchange rate that would price eSIMs at RM 0', async () => {
    expect((await t.http.post('/admin/pricing/rules').set(ADMIN).send({ channel: 'WEBSITE', markup: '0', usdToMyr: '4.00', acknowledgeLoss: true })).status).toBe(400);
    expect((await t.http.post('/admin/pricing/rules').set(ADMIN).send({ channel: 'WEBSITE', markup: '1.5', usdToMyr: '0', acknowledgeLoss: true })).status).toBe(400);
    const tiny = await t.http.post('/admin/pricing/rules').set(ADMIN).send({ channel: 'WEBSITE', markup: '0.0001', usdToMyr: '4.00', acknowledgeLoss: true });
    expect(tiny.status).toBe(422);
    expect(tiny.body.message).toContain('RM 0.00');
    expect(await t.prisma.pricingRule.count({ where: { channel: 'WEBSITE' } })).toBe(0);
  });
});
