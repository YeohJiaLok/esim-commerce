import 'reflect-metadata';
import { resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { CatalogueService } from '../../src/catalogue/catalogue.service.js';
import { loadCatalogueFile } from '../../src/catalogue/catalogue-file.js';
import { ListingService } from '../../src/catalogue/listing.service.js';
import { ChannelSyncService } from '../../src/channels/channel-sync.service.js';
import { FakeLazadaApi } from '../../src/channels/lazada/fake-lazada.api.js';
import { FakeShopeeApi } from '../../src/channels/shopee/fake-shopee.api.js';
import { JobQueue } from '../../src/jobs/job-queue.service.js';
import { EmailNotifier } from '../../src/orders/notifier.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { MockProvider } from '../../src/provider/mock-provider.js';
import { OpsAlerts } from '../../src/safeguards/ops-alerts.js';

export const ADMIN = { 'x-api-key': 'test-admin-key', 'x-actor': 'test-admin' };
export const WEBSITE = { 'x-api-key': 'test-website-key' };

const ORDER_TABLES = [
  'LedgerEntry', 'RefundLine', 'Refund', 'EsimDelivery', 'PurchaseAttempt', 'EsimUnit', 'OrderItem', '"Order"',
  'InboundEvent', 'Job', 'SyncCursor', 'AuditLog', 'ReconciliationIssue', 'OpsAlert',
];

/**
 * The real application (all modules, real Postgres) with the in-process provider and
 * marketplace fakes. The job worker is off: tests call `settle()` to run queued jobs
 * and deliver provider webhooks until everything is quiet, so each step is explicit.
 */
export class TestApp {
  private constructor(
    readonly app: INestApplication,
    readonly prisma: PrismaService,
    readonly jobs: JobQueue,
    readonly provider: MockProvider,
    readonly shopee: FakeShopeeApi,
    readonly lazada: FakeLazadaApi,
    readonly email: EmailNotifier,
    readonly sync: ChannelSyncService,
  ) {}

  /** `provider`: share one simulated provider between several app instances (stress test). */
  static async start(opts: { provider?: MockProvider } = {}): Promise<TestApp> {
    const builder = Test.createTestingModule({ imports: [AppModule] });
    if (opts.provider) builder.overrideProvider(MockProvider).useValue(opts.provider);
    const moduleRef = await builder.compile();
    const app = moduleRef.createNestApplication({ rawBody: true, logger: false });
    await app.init();
    const t = new TestApp(
      app, app.get(PrismaService), app.get(JobQueue), app.get(MockProvider), app.get(FakeShopeeApi), app.get(FakeLazadaApi), app.get(EmailNotifier), app.get(ChannelSyncService),
    );
    t.provider.autoEmit = false;
    await t.seedCatalogueOnce();
    return t;
  }

  get alerts(): OpsAlerts {
    return this.app.get(OpsAlerts);
  }

  get http() {
    return request(this.app.getHttpServer());
  }

  /** Catalogue + listings are seeded once per database; listings published to the fakes each run. */
  private async seedCatalogueOnce(): Promise<void> {
    if ((await this.prisma.pricingRule.count()) === 0) {
      await this.prisma.pricingRule.create({ data: { channel: null, markup: '1.5', usdToMyr: '4.00', createdBy: 'test', effectiveFrom: new Date(0) } });
    }
    if ((await this.prisma.providerProduct.count()) === 0) {
      const { raw } = loadCatalogueFile(resolve('data/provider-products.json'));
      await this.app.get(CatalogueService).upsert(raw, { fullSnapshot: true });
    }
    const listings = this.app.get(ListingService);
    if ((await this.prisma.listing.count()) === 0) {
      for (const ch of ['WEBSITE', 'SHOPEE', 'LAZADA'] as const) await listings.applyPlan(ch, 'test');
      for (const ch of ['SHOPEE', 'LAZADA'] as const) await listings.publish(ch);
    }
  }

  /** Wipe orders, refunds, jobs and events; restore default prices. */
  async reset(): Promise<void> {
    await this.prisma.$executeRawUnsafe(`TRUNCATE ${ORDER_TABLES.map((t) => (t.startsWith('"') ? t : `"${t}"`)).join(', ')} CASCADE`);
    await this.prisma.$executeRawUnsafe(`DELETE FROM "PricingRule" WHERE "createdBy" <> 'test'`);
    await this.prisma.$executeRawUnsafe(`DELETE FROM "PriceChange" WHERE "reason" <> 'INITIAL'`);
    await this.prisma.$executeRawUnsafe(`
      UPDATE "ListingVariation" v SET "priceOverrideMyr" = NULL, "delistedAt" = NULL, "delistedBy" = NULL, "priceSyncError" = NULL,
        "priceSyncStatus" = CASE WHEN v."priceSyncStatus" = 'FAILED' THEN 'IN_SYNC'::"SyncStatus" ELSE v."priceSyncStatus" END,
        "priceMyr" = round(p."netPriceUsd" * 1.5 * 4.00, 2),
        "pushedPriceMyr" = CASE WHEN v.channel = 'WEBSITE' THEN NULL ELSE round(p."netPriceUsd" * 1.5 * 4.00, 2) END
      FROM "ProviderProduct" p WHERE p.id = v."providerProductId"`);
    await this.prisma.$executeRawUnsafe(`
      UPDATE "ProviderAccountState" SET "purchasingPaused" = false, "pausedReason" = NULL, "pausedAt" = NULL, "resumedAt" = NULL,
        "lastBalanceUsd" = NULL, "balanceCheckedAt" = NULL, "lowBalanceAlerted" = false, "lastReconciledAt" = NULL`);
    await this.prisma.$executeRawUnsafe(`UPDATE "Listing" SET "titleOverride" = NULL`);
    // Hand-built (pinned) listings: give their products back to the engine's plan.
    const pinned = await this.prisma.listing.findMany({ where: { pinned: true }, select: { channel: true }, distinct: ['channel'] });
    if (pinned.length) {
      await this.prisma.listing.updateMany({ where: { pinned: true }, data: { pinned: false, pinnedProducts: [] } });
      for (const { channel } of pinned) await this.app.get(ListingService).applyPlan(channel, 'test');
    }
    await this.prisma.$executeRawUnsafe(`UPDATE "Listing" SET "syncStatus" = 'IN_SYNC', "syncError" = NULL WHERE "externalItemId" IS NOT NULL AND "status" = 'ACTIVE'`);
    await this.alerts.flush();
    await this.prisma.$executeRawUnsafe(`TRUNCATE "OpsAlert"`);
    this.provider.reset();
    this.alerts.recent.length = 0;
    this.email.sent.length = 0;
    this.shopee.orders.clear();
    this.shopee.returns.clear();
    this.shopee.escrow.clear();
    this.shopee.priceUpdates.length = 0;
    this.shopee.priceLocks.clear();
    this.shopee.itemUpdates.length = 0;
    this.lazada.orders.clear();
    this.lazada.items.clear();
    this.lazada.reverses.clear();
    this.lazada.finance.clear();
    this.lazada.pricePayloads.length = 0;
    this.lazada.productUpdates.length = 0;
  }

  /** Run jobs and deliver provider webhooks until nothing is left to do. */
  async settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const ran = await this.jobs.drain();
      const sent = await this.provider.flushWebhooks();
      if (ran === 0 && sent === 0) return;
    }
    throw new Error('settle(): system did not become idle');
  }

  /** Run queued jobs only (provider webhooks stay queued). */
  async runJobs(): Promise<number> {
    return this.jobs.drain();
  }

  async sku(channel: 'WEBSITE' | 'SHOPEE' | 'LAZADA', sellerSku: string) {
    return this.prisma.listingVariation.findUniqueOrThrow({ where: { channel_sellerSku: { channel, sellerSku } }, include: { listing: true } });
  }

  async units(orderId: string) {
    return this.prisma.esimUnit.findMany({ where: { orderId }, orderBy: { channelOrderNo: 'asc' }, include: { attempts: true } });
  }

  async close(): Promise<void> {
    await this.app.close();
  }
}
