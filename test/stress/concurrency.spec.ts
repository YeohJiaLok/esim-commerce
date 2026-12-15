import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/app-config.js';
import { MockProvider } from '../../src/provider/mock-provider.js';
import { TestApp, WEBSITE } from '../support/test-app.js';

/**
 * Exactly-once under load. Several full application instances (each with its own
 * connection pool and job worker, like separate pods) share one database and one
 * simulated provider, while we:
 *  - place every order twice, concurrently, on different instances,
 *  - make the provider time out AFTER accepting ~10% of purchases (the dangerous case:
 *    it sold the eSIM but we never heard back),
 *  - replay ~25% of the provider's webhooks (duplicates),
 *  - run all workers in parallel (SKIP LOCKED contention).
 * Then we check that the provider sold exactly one eSIM per unit, every unit was
 * delivered exactly once, and the ledger booked each cost exactly once.
 *
 * Default: 150 orders (part of `npm test`). `npm run test:stress` runs 1000.
 */
const ORDERS = Number(process.env.STRESS_ORDERS ?? 150);
const INSTANCES = Number(process.env.STRESS_INSTANCES ?? 4);
const SKUS = ['ES-CN-D-1GB-4D', 'ES-TH-P-10GB-7D', 'ES-SG-D-UNL-3D', 'ES-VN-P-5GB-15D', 'ES-HKMO-D-2GB-7D', 'ES-SG-P-1GB-3D'];

const provider = new MockProvider(new AppConfig());
let apps: TestApp[] = [];

beforeAll(async () => {
  provider.autoEmit = false;
  apps = [await TestApp.start({ provider })];
  for (let i = 1; i < INSTANCES; i++) apps.push(await TestApp.start({ provider }));
  await apps[0]!.reset();
}, 300_000);
afterAll(async () => Promise.all(apps.map((a) => a.close())));

const rand = (n: number) => Math.floor(Math.random() * n);

describe(`stress: ${ORDERS} orders x2 on ${INSTANCES} instances`, () => {
  it('buys, books and delivers exactly one eSIM per unit', async () => {
    const started = Date.now();
    const orders = Array.from({ length: ORDERS }, (_, i) => ({
      reference: `S-${i}`,
      buyer: { email: `buyer${i}@example.com` },
      items: [{ sku: SKUS[i % SKUS.length]!, quantity: 1 + (i % 3) }],
      amountPaidMyr: '1.00',
    }));
    const units = orders.reduce((a, o) => a + o.items[0]!.quantity, 0);
    for (let i = 0; i < Math.round(ORDERS / 10); i++) provider.injectFault({ kind: 'timeoutAfterAccept' });

    // Every order twice, concurrently, on two different instances (waves of 50 orders =
    // 100 requests in flight, so the test client does not exhaust its own sockets).
    const responses = [];
    for (let w = 0; w < orders.length; w += 50) {
      responses.push(
        ...(await Promise.all(
          orders.slice(w, w + 50).flatMap((o, j) => [0, 1].map((k) => apps[(w + j + k) % apps.length]!.http.post('/website/orders').set(WEBSITE).send(o))),
        )),
      );
    }
    expect(responses.filter((r) => r.status === 201)).toHaveLength(ORDERS);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(ORDERS);
    const intakeMs = Date.now() - started;

    // All workers in parallel until nothing is left; replay a quarter of the webhooks.
    let replayed = 0;
    for (let round = 0; round < 200; round++) {
      const ran = (await Promise.all(apps.map((a) => a.jobs.drain(200)))).reduce((a, b) => a + b, 0);
      const before = provider.sentWebhooks.length;
      const sent = await provider.flushWebhooks();
      for (let i = before; i < provider.sentWebhooks.length; i++) {
        if (Math.random() < 0.25) {
          await provider.replay(rand(provider.sentWebhooks.length));
          replayed++;
        }
      }
      if (ran === 0 && sent === 0) break;
    }
    const totalMs = Date.now() - started;

    const db = apps[0]!.prisma;
    const [orderCount, unitRows, costEntries, deadJobs] = await Promise.all([
      db.order.count(),
      db.esimUnit.findMany({ select: { status: true, iccid: true, channelOrderNo: true } }),
      db.ledgerEntry.count({ where: { kind: 'PROVIDER_COST' } }),
      db.job.count({ where: { status: 'DEAD' } }),
    ]);
    const deliveries = apps.flatMap((a) => a.email.sent);
    const keys = new Set(provider.createCalls.map((c) => c.idempotencyKey));

    const report = {
      orders: ORDERS,
      'order POSTs (incl. duplicates)': responses.length,
      units,
      'provider create calls (incl. retries)': provider.createCalls.length,
      'distinct idempotency keys': keys.size,
      'eSIMs the provider sold': provider.esimsBought,
      'webhooks replayed': replayed,
      'eSIMs delivered': deliveries.length,
      'provider costs booked': costEntries,
      'dead jobs': deadJobs,
      'intake (s)': (intakeMs / 1000).toFixed(1),
      'total (s)': (totalMs / 1000).toFixed(1),
    };
    console.table(report);

    expect(orderCount).toBe(ORDERS);
    expect(unitRows).toHaveLength(units);
    expect(provider.esimsBought).toBe(units); // nothing bought twice, despite timeouts after accept
    expect(keys.size).toBe(units); // timeouts were retried with the SAME key
    expect(provider.createCalls.length).toBeGreaterThan(units); // ...and those retries did happen
    expect(unitRows.every((u) => u.status === 'DELIVERED')).toBe(true);
    expect(new Set(unitRows.map((u) => u.iccid)).size).toBe(units);
    expect(deliveries).toHaveLength(units); // replayed webhooks never re-delivered
    expect(new Set(deliveries.map((d) => d.esim.channelOrderNo)).size).toBe(units);
    expect(costEntries).toBe(units); // and never booked a cost twice
    expect(deadJobs).toBe(0);
  }, 900_000);
});
