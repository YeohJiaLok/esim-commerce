import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConsoleController } from '../../src/api/ops.controller.js';
import type { AppConfig } from '../../src/config/app-config.js';
import { ADMIN, TestApp, WEBSITE } from '../support/test-app.js';

let t: TestApp;
beforeAll(async () => {
  t = await TestApp.start();
  await t.reset();
});
afterAll(async () => t?.close());

interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
}

describe('API documentation', () => {
  it('documents every route the server actually registers (cannot drift)', async () => {
    const doc = (await t.http.get('/docs/openapi.json').expect(200)).body as { paths: Record<string, Record<string, unknown>> };
    const express = t.app.getHttpAdapter().getInstance() as { router: { stack: Layer[] } };
    const registered = express.router.stack
      .filter((l) => l.route && !l.route.path.includes('*')) // Nest's own not-found catch-all
      .flatMap((l) => Object.keys(l.route!.methods).map((m) => `${m.toUpperCase()} ${l.route!.path.replace(/:(\w+)/g, '{$1}')}`))
      .filter((r) => !['GET /docs', 'GET /docs/assets/{file}', 'GET /console'].includes(r)); // HTML pages, hidden on purpose
    const documented = Object.entries(doc.paths).flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${path}`));
    expect(registered.length).toBeGreaterThan(35);
    expect(documented.sort()).toEqual([...new Set(registered)].sort());
  });

  it('takes request schemas from the validation schemas', async () => {
    const doc = (await t.http.get('/docs/openapi.json')).body;
    const placeOrder = doc.paths['/website/orders'].post;
    expect(placeOrder.security).toEqual([{ websiteKey: [] }]);
    const body = placeOrder.requestBody.content['application/json'].schema;
    expect(body.required).toEqual(expect.arrayContaining(['reference', 'buyer', 'items', 'amountPaidMyr']));
    expect(body.properties.items.items.properties.quantity).toMatchObject({ type: 'integer', minimum: 1, maximum: 20 });
    const override = doc.paths['/admin/variations/{id}/price'].put;
    expect(override.requestBody.content['application/json'].schema.properties).toHaveProperty('acknowledgeLoss');
    expect(doc.paths['/admin/marketplaces/{channel}/poll'].post.parameters[0].schema.enum).toEqual(['SHOPEE', 'LAZADA']);
  });

  it('serves the interactive reference without any CDN', async () => {
    const page = await t.http.get('/docs').expect(200);
    expect(page.text).toContain('/docs/assets/swagger-ui-bundle.js');
    await t.http.get('/docs/assets/swagger-ui-bundle.js').expect(200);
    await t.http.get('/docs/assets/..%2Fpackage.json').expect(404);
  });
});

describe('console and grouping grid', () => {
  it('places every product in exactly one listing cell or marks it dropped, with break-even per cell', async () => {
    const g = (await t.http.get('/admin/listings/grid?channel=SHOPEE').set(ADMIN).expect(200)).body;
    expect(g.totals).toEqual({ listings: 34, skus: 509, dropped: 61, products: 570 });
    const cells = g.buckets.flatMap((b: { cells: unknown[] }) => b.cells) as { listing: number | null; dropped: string | null; productCode: string; priceMyr: string; breakEvenPriceMyr: string }[];
    expect(cells).toHaveLength(570);
    expect(new Set(cells.map((c) => c.productCode)).size).toBe(570);
    expect(cells.every((c) => (c.listing === null) !== (c.dropped === null))).toBe(true);
    expect(cells.filter((c) => c.dropped?.includes('dominated'))).toHaveLength(1);
    expect(cells.filter((c) => c.listing).every((c) => Number(c.priceMyr) >= Number(c.breakEvenPriceMyr))).toBe(true);
    const cnDay = g.buckets.find((b: { destinationId: string; productType: string }) => b.destinationId === 'CN' && b.productType === 'DAILY_PACK');
    expect(cnDay.rows).toEqual(['1GB/Day', '2GB/Day', '3GB/Day', 'Unlimited']);
    expect(cnDay.listings).toHaveLength(5);
  });

  it('serves the console page with a restrictive content security policy and no secrets', async () => {
    const page = await t.http.get('/console').expect(200);
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");
    expect(page.text).toContain('Listing grouping');
    expect(page.text).not.toContain('test-admin-key');
    expect(page.text).not.toContain('<meta name="dev-admin-key"');
  });

  it('embeds the admin key only in local development, so the console connects on open', () => {
    const page = (NODE_ENV: string) =>
      new ConsoleController({ env: { NODE_ENV, ADMIN_API_KEY: 'k"<key>' } } as unknown as AppConfig).render('<html><head><title>x</title></head></html>');
    expect(page('development')).toContain('<meta name="dev-admin-key" content="k&#34;&#60;key&#62;">');
    expect(page('production')).not.toContain('dev-admin-key');
    expect(page('test')).not.toContain('dev-admin-key');
  });
});

describe('metrics', () => {
  it('exposes queue, purchase, webhook and safeguard metrics in Prometheus format', async () => {
    await t.http
      .post('/website/orders')
      .set(WEBSITE)
      .send({ reference: 'M-1', buyer: { email: 'm@example.com' }, items: [{ sku: 'ES-CN-D-1GB-4D', quantity: 1 }], amountPaidMyr: '17.28' })
      .expect(201);
    await t.settle();
    await t.http.post('/webhooks/provider').send({ code: '0000', sign: 'forged' }).expect(401);
    await t.http.post('/admin/provider/check-balance').set(ADMIN).expect(201);

    const res = await t.http.get('/metrics').expect(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.text).toContain('esim_provider_create_calls_total{outcome="accepted"} 1');
    expect(res.text).toContain('esim_webhooks_total{source="PROVIDER",result="bad_signature"} 1');
    expect(res.text).toMatch(/esim_job_runs_total\{type="PURCHASE_ESIM",result="succeeded"\} 1/);
    expect(res.text).toContain('esim_order_to_esim_seconds_count 1');
    expect(res.text).toContain('esim_provider_purchasing_paused 0');
    expect(res.text).toContain('esim_provider_balance_usd 10000');
    expect(res.text).toContain('esim_reconciliation_open_issues 0');
    expect(res.text).toMatch(/esim_job_oldest_due_seconds \d/);
  });
});
