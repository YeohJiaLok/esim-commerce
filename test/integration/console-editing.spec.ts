import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CatalogueService } from '../../src/catalogue/catalogue.service.js';
import type { ProviderProductInfo } from '../../src/catalogue/provider-product.schema.js';
import { ADMIN, TestApp, WEBSITE } from '../support/test-app.js';

let t: TestApp;
beforeAll(async () => {
  t = await TestApp.start();
});
afterAll(async () => t?.close());
beforeEach(async () => t.reset());

describe('a marketplace that refuses a price', () => {
  it('parks the push as a DEAD job with an alert; an admin retries it once the cause is gone', async () => {
    const v = await t.sku('SHOPEE', 'ES-CN-D-1GB-5D');
    t.shopee.priceLocks.set(Number(v.externalModelId), 'Model is in an ongoing Flash Sale; price cannot be changed until it ends');
    await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: v.priceMyr.plus(2).toFixed(2) }).expect(200);
    await t.runJobs();

    const problems = (await t.http.get('/admin/jobs/problems').set(ADMIN).expect(200)).body;
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ type: 'PUSH_LISTING_PRICES', status: 'DEAD', attempts: 1 }); // permanent: no pointless retries
    expect(problems[0].lastError).toContain('Flash Sale');
    expect((await t.sku('SHOPEE', 'ES-CN-D-1GB-5D')).priceSyncStatus).toBe('FAILED');
    const alerts = (await t.http.get('/admin/alerts').set(ADMIN).expect(200)).body;
    expect(alerts.map((a: { code: string }) => a.code)).toContain('JOB_DEAD');

    t.shopee.priceLocks.clear(); // the promotion ended
    await t.http.post(`/admin/jobs/${problems[0].id}/retry`).set(ADMIN).expect(201);
    await t.runJobs();
    expect((await t.sku('SHOPEE', 'ES-CN-D-1GB-5D')).priceSyncStatus).toBe('IN_SYNC');
    expect((await t.http.get('/admin/jobs/problems').set(ADMIN)).body).toHaveLength(0);
    // Only a DEAD job can be retried, so a double click does nothing.
    expect((await t.http.post(`/admin/jobs/${problems[0].id}/retry`).set(ADMIN)).status).toBe(409);
  });
});

describe('alerts', () => {
  it('are stored, so the console sees alerts raised by any process', async () => {
    await t.prisma.opsAlert.create({ data: { level: 'warn', code: 'PROVIDER_LOW_BALANCE', message: 'raised by a worker process' } });
    const res = await t.http.get('/admin/alerts').set(ADMIN).expect(200);
    expect(res.body[0]).toMatchObject({ code: 'PROVIDER_LOW_BALANCE', message: 'raised by a worker process' });
  });

  it('a provider cost rise that strands an admin override is reported and listed below break-even', async () => {
    const catalogue = t.app.get(CatalogueService);
    const v = await t.sku('SHOPEE', 'ES-TH-P-10GB-7D');
    const product = await t.prisma.providerProduct.findUniqueOrThrow({ where: { id: v.providerProductId } });
    const raw = product.raw as unknown as ProviderProductInfo;
    await t.http.put(`/admin/variations/${v.id}/price`).set(ADMIN).send({ priceMyr: v.priceMyr.toFixed(2) }).expect(200);
    try {
      await catalogue.upsert([{ ...raw, netPrice: (Number(raw.netPrice) * 1.4).toFixed(2) } as ProviderProductInfo], { fullSnapshot: false });
      const below = (await t.http.get('/admin/pricing/below-break-even?channel=SHOPEE').set(ADMIN).expect(200)).body;
      expect(below.map((b: { sellerSku: string }) => b.sellerSku)).toEqual(['ES-TH-P-10GB-7D']);
      expect(below[0].overridden).toBe(true);
      const alerts = (await t.http.get('/admin/alerts').set(ADMIN)).body;
      expect(alerts.map((a: { code: string }) => a.code)).toContain('OVERRIDE_BELOW_COST');
    } finally {
      await catalogue.upsert([raw], { fullSnapshot: false });
    }
  });
});

describe('listing editing', () => {
  it('a renamed listing keeps its title across regrouping and the title reaches Shopee', async () => {
    const v = await t.sku('SHOPEE', 'ES-VN-D-2GB-5D');
    const title = 'Vietnam eSIM Daily Data | Instant QR | Viettel & Vinaphone';
    const res = await t.http.patch(`/admin/listings/${v.listingId}`).set(ADMIN).send({ title }).expect(200);
    expect(res.body).toMatchObject({ title, renamed: true });
    await t.runJobs();
    expect(t.shopee.itemUpdates.find((u) => u.path.endsWith('update_item'))?.body).toMatchObject({ item_id: Number(v.listing.externalItemId), item_name: title });

    await t.http.post('/admin/listings/apply').set(ADMIN).send({ channel: 'SHOPEE' }).expect(201);
    const grid = (await t.http.get('/admin/listings/grid?channel=SHOPEE').set(ADMIN)).body;
    const listing = grid.buckets.flatMap((b: { listings: { id: string }[] }) => b.listings).find((l: { id: string }) => l.id === v.listingId);
    expect(listing).toMatchObject({ title, renamed: true });

    const back = await t.http.patch(`/admin/listings/${v.listingId}`).set(ADMIN).send({ title: null }).expect(200);
    expect(back.body).toMatchObject({ title: v.listing.title, renamed: false });
    expect((await t.http.patch(`/admin/listings/${v.listingId}`).set(ADMIN).send({ title: 'x'.repeat(130) })).status).toBe(422); // Shopee: 120 max
  });

  it('a stopped SKU keeps its slot, goes to stock 0 on Shopee, and the website refuses it until resumed', async () => {
    const shp = await t.sku('SHOPEE', 'ES-TH-P-10GB-7D');
    await t.http.put(`/admin/variations/${shp.id}/on-sale`).set(ADMIN).send({ onSale: false, reason: 'Provider network outage' }).expect(200);
    await t.runJobs();
    const stock = t.shopee.itemUpdates.find((u) => u.path.endsWith('update_stock'))!.body as { stock_list: { model_id: number; seller_stock: { stock: number }[] }[] };
    expect(stock.stock_list.find((s) => s.model_id === Number(shp.externalModelId))!.seller_stock[0]!.stock).toBe(0);
    expect(stock.stock_list.filter((s) => s.seller_stock[0]!.stock > 0).length).toBe(stock.stock_list.length - 1);
    expect((await t.sku('SHOPEE', 'ES-TH-P-10GB-7D')).isActive).toBe(true);

    const web = await t.sku('WEBSITE', 'ES-TH-P-10GB-7D');
    await t.http.put(`/admin/variations/${web.id}/on-sale`).set(ADMIN).send({ onSale: false }).expect(200);
    const order = { reference: 'W-STOP', buyer: { email: 'a@example.com' }, items: [{ sku: 'ES-TH-P-10GB-7D', quantity: 1 }], amountPaidMyr: web.priceMyr.toFixed(2) };
    expect((await t.http.post('/website/orders').set(WEBSITE).send(order)).status).toBe(422);
    const shop = (await t.http.get('/website/listings').set(WEBSITE)).body as { variations: { sku: string }[] }[];
    expect(shop.flatMap((l) => l.variations).some((x) => x.sku === 'ES-TH-P-10GB-7D')).toBe(false);

    await t.http.put(`/admin/variations/${web.id}/on-sale`).set(ADMIN).send({ onSale: true }).expect(200);
    expect((await t.http.post('/website/orders').set(WEBSITE).send(order)).status).toBe(201);
  });

  it('preview of an unchanged catalogue changes nothing', async () => {
    const p = (await t.http.get('/admin/listings/preview?channel=SHOPEE').set(ADMIN).expect(200)).body;
    expect(p).toMatchObject({ valid: true, listings: { planned: 34, current: 34, new: [], changed: [], archived: [] }, skus: { added: 0, moved: 0, removed: 0, unchanged: 509 } });
  });
});
