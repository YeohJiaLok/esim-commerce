import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN, TestApp } from '../support/test-app.js';

let t: TestApp;
beforeAll(async () => {
  t = await TestApp.start();
});
afterAll(async () => t?.close());
beforeEach(async () => t.reset()); // also hands pinned listings back to the engine

/** Hong Kong & Macau day passes by allowance (GB/day) and days. */
async function hk(gbs: number[], days: number[]) {
  const rows = await t.prisma.providerProduct.findMany({
    where: { destinationId: 'HK-MO', productType: 'DAILY_PACK', allowanceMb: { in: gbs.map((g) => g * 1024) }, usagePeriodDays: { in: days } },
    select: { productCode: true },
  });
  return rows.map((r) => r.productCode);
}
const longStay = () => hk([1, 2, 3], [11, 13, 14]); // durations the engine trims from Shopee

describe('building a listing by hand', () => {
  it('dry run: shows the listing, the rules, and the regrouped destination, and saves nothing', async () => {
    const codes = await longStay();
    const listingsBefore = await t.prisma.listing.count();
    const res = await t.http.post('/admin/listings/draft').set(ADMIN).send({ channel: 'SHOPEE', productCodes: codes }).expect(201);
    expect(res.body).toMatchObject({ valid: true, problems: [], listing: { skus: 9, includesDropped: 9 } });
    expect(res.body.listing.tiers.map((x: { name: string }) => x.name)).toEqual(['Data', 'Days']);
    expect(res.body.group.listingsAfter).toBe(res.body.group.listingsBefore + 1);
    expect(res.body.group.listings.filter((l: { draft: boolean }) => l.draft)).toHaveLength(1);
    expect(codes.every((c) => res.body.group.cells[c] === res.body.group.listings.find((l: { draft: boolean }) => l.draft).n)).toBe(true);
    expect(await t.prisma.listing.count()).toBe(listingsBefore);
  });

  it('creates a pinned listing; the engine regroups the rest and keeps it on every later regroup', async () => {
    const codes = await longStay();
    const res = await t.http.post('/admin/listings').set(ADMIN).send({ channel: 'SHOPEE', productCodes: codes, title: 'Hong Kong & Macau Long-Stay eSIM 1-3GB/Day, 11-14 Days' }).expect(201);
    expect(res.body).toMatchObject({ skus: 9, title: 'Hong Kong & Macau Long-Stay eSIM 1-3GB/Day, 11-14 Days' });
    const l = await t.prisma.listing.findUniqueOrThrow({ where: { id: res.body.id }, include: { variations: { where: { isActive: true } } } });
    expect(l).toMatchObject({ pinned: true, status: 'ACTIVE', createdBy: 'test-admin', externalItemId: null });
    expect(l.variations).toHaveLength(9);

    // Regrouping changes nothing, and the new listing can be published.
    expect((await t.http.post('/admin/listings/apply').set(ADMIN).send({ channel: 'SHOPEE' })).body).toMatchObject({ created: 0, archived: 0, pinned: 1 });
    expect((await t.http.post('/admin/listings/publish').set(ADMIN).send({ channel: 'SHOPEE' })).body).toMatchObject({ published: 1, pending: 0 });
    const grid = (await t.http.get('/admin/listings/grid?channel=SHOPEE').set(ADMIN)).body;
    const shown = grid.buckets.flatMap((b: { listings: { id: string }[] }) => b.listings).find((x: { id: string }) => x.id === l.id);
    expect(shown).toMatchObject({ pinned: true, manual: true, published: true, skus: 9 });
    expect(grid.totals.skus).toBe(509 + 9);
  });

  it('refuses a listing that breaks a rule, with every reason', async () => {
    const all = await hk([1, 2, 3, 100], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 30]);
    const res = await t.http.post('/admin/listings').set(ADMIN).send({ channel: 'SHOPEE', productCodes: all });
    expect(res.status).toBe(422);
    expect(res.body.details.map((d: { rule: string }) => d.rule)).toEqual(expect.arrayContaining(['maxSkusPerListing', 'maxPriceRatio']));
    expect(await t.prisma.listing.count({ where: { groupKey: { startsWith: 'manual:' }, status: 'ACTIVE' } })).toBe(0);
  });

  it('a product can be in one pinned listing only', async () => {
    const codes = await longStay();
    await t.http.post('/admin/listings').set(ADMIN).send({ channel: 'SHOPEE', productCodes: codes }).expect(201);
    const res = await t.http.post('/admin/listings').set(ADMIN).send({ channel: 'SHOPEE', productCodes: codes.slice(0, 2) });
    expect(res.status).toBe(422);
    expect(res.body.details[0].rule).toBe('pinnedElsewhere');
  });

  it('editing the SKUs hands the removed ones back to the engine; deleting archives it and regroups', async () => {
    const codes = await longStay();
    const { id } = (await t.http.post('/admin/listings').set(ADMIN).send({ channel: 'SHOPEE', productCodes: codes }).expect(201)).body;
    await t.http.put(`/admin/listings/${id}/products`).set(ADMIN).send({ productCodes: codes.slice(0, 3) }).expect(200);
    expect(await t.prisma.listingVariation.count({ where: { listingId: id, isActive: true } })).toBe(3);

    const del = await t.http.delete(`/admin/listings/${id}`).set(ADMIN).expect(200);
    expect(del.body).toMatchObject({ pinned: false, archived: true });
    expect((await t.prisma.listing.findUniqueOrThrow({ where: { id } })).status).toBe('ARCHIVED');
    expect(await t.prisma.listingVariation.count({ where: { channel: 'SHOPEE', isActive: true } })).toBe(509);
  });

  it('an engine listing can be pinned (frozen) but not deleted', async () => {
    const v = await t.sku('SHOPEE', 'ES-VN-D-2GB-5D');
    expect((await t.http.delete(`/admin/listings/${v.listingId}`).set(ADMIN)).status).toBe(409);
    await t.http.put(`/admin/listings/${v.listingId}/pinned`).set(ADMIN).send({ pinned: true }).expect(200);
    const pinned = await t.prisma.listing.findUniqueOrThrow({ where: { id: v.listingId } });
    expect(pinned.pinnedProducts.length).toBeGreaterThan(1);
    expect((await t.http.post('/admin/listings/apply').set(ADMIN).send({ channel: 'SHOPEE' })).body).toMatchObject({ created: 0, archived: 0, pinned: 1 });
    await t.http.put(`/admin/listings/${v.listingId}/pinned`).set(ADMIN).send({ pinned: false }).expect(200);
    expect((await t.prisma.listing.findUniqueOrThrow({ where: { id: v.listingId } })).status).toBe('ACTIVE'); // the engine builds the same one
  });

  it('unlists the live marketplace item of a listing the regroup replaced', async () => {
    const codes = await hk([1, 2], [1, 2, 3]); // inside the engine's first Hong Kong listing
    const before = await t.prisma.listingVariation.findFirstOrThrow({ where: { channel: 'SHOPEE', providerProduct: { productCode: codes[0] } } });
    const res = await t.http.post('/admin/listings').set(ADMIN).send({ channel: 'SHOPEE', productCodes: codes }).expect(201);
    // The engine replaced its old listing (its data range changed): archived here, and the
    // live Shopee item is unlisted by a job so the same SKU is never sold twice.
    expect(res.body.regrouped.unlisted).toBeGreaterThan(0);
    expect(await t.prisma.listing.findUniqueOrThrow({ where: { id: before.listingId } })).toMatchObject({ status: 'ARCHIVED', syncStatus: 'PENDING' });
    await t.runJobs();
    expect(await t.prisma.listing.findUniqueOrThrow({ where: { id: before.listingId } })).toMatchObject({ syncStatus: 'IN_SYNC', syncError: null });
    const old = await t.prisma.listing.findUniqueOrThrow({ where: { id: before.listingId } });
    expect(t.shopee.itemUpdates.some((u) => u.path.endsWith('unlist_item') && JSON.stringify(u.body).includes(old.externalItemId!))).toBe(true);
  });

  it('flags a live item whose SKUs a regroup changed, and clears the flag when they come back', async () => {
    const grid = (await t.http.get('/admin/listings/grid?channel=SHOPEE').set(ADMIN)).body;
    const th = grid.buckets.find((b: { destinationId: string; productType: string }) => b.destinationId === 'TH' && b.productType === 'DATA_PACK');
    const codes = th.cells.filter((c: { row: number; col: number }) => c.row <= 2 && th.cols.indexOf(c.col) >= 2 && th.cols.indexOf(c.col) <= 5).map((c: { productCode: string }) => c.productCode);
    const kept = await t.prisma.listing.findFirstOrThrow({ where: { channel: 'SHOPEE', destinationId: 'TH', productType: 'DATA_PACK', status: 'ACTIVE', groupKey: { contains: '..10GB:' } } });
    const { id } = (await t.http.post('/admin/listings').set(ADMIN).send({ channel: 'SHOPEE', productCodes: codes }).expect(201)).body;
    expect(await t.prisma.listing.findUniqueOrThrow({ where: { id: kept.id } })).toMatchObject({ status: 'ACTIVE', syncStatus: 'PENDING' });
    await t.http.delete(`/admin/listings/${id}`).set(ADMIN).expect(200);
    expect(await t.prisma.listing.findUniqueOrThrow({ where: { id: kept.id } })).toMatchObject({ status: 'ACTIVE', syncStatus: 'IN_SYNC', syncError: null });
  });
});
