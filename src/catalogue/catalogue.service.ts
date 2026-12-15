import { Inject, Injectable, Logger } from '@nestjs/common';
import { dec } from '../common/money.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PricingService } from '../pricing/pricing.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ESIM_PROVIDER, type EsimProvider } from '../provider/provider.types.js';
import { destinationFor } from './destinations.js';
import { normalizeProduct } from './normalize.js';
import { providerProductSchema, type ProviderProductInfo } from './provider-product.schema.js';

export interface SyncResult {
  received: number;
  created: number;
  updated: number;
  costChanged: number;
  discontinued: number;
  reactivated: number;
  variationsRepriced: number;
}

/**
 * Mirrors the provider catalogue. The provider has no change feed (§4.1), so we poll
 * /products/list and diff: new products are created, cost changes reprice every
 * channel, products that disappear are marked DISCONTINUED (never deleted: orders
 * reference them) and their variations stop being sold.
 */
@Injectable()
export class CatalogueService {
  private readonly logger = new Logger(CatalogueService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
    @Inject(ESIM_PROVIDER) private readonly provider: EsimProvider,
  ) {}

  async syncFromProvider(): Promise<SyncResult> {
    const all: unknown[] = [];
    for (let page = 1; ; page++) {
      const { total, list } = await this.provider.listProducts(page, 100);
      all.push(...list);
      if (list.length === 0 || all.length >= total) break;
    }
    return this.upsert(all.map((p) => providerProductSchema.parse(p)), { fullSnapshot: true });
  }

  async upsert(raw: ProviderProductInfo[], opts: { fullSnapshot: boolean }): Promise<SyncResult> {
    const now = new Date();
    const products = raw.map((r) => ({ raw: r, n: normalizeProduct(r) }));
    const result: SyncResult = { received: raw.length, created: 0, updated: 0, costChanged: 0, discontinued: 0, reactivated: 0, variationsRepriced: 0 };

    await this.prisma.$transaction(
      async (tx) => {
        const destinations = new Map(products.map(({ n }) => [n.destinationId, destinationFor(n.countryCodes)]));
        for (const d of destinations.values()) {
          await tx.destination.upsert({ where: { id: d.id }, create: d, update: { name: d.name, countryCodes: d.countryCodes } });
        }

        const existing = new Map((await tx.providerProduct.findMany()).map((p) => [p.productCode, p]));
        const costChangedIds: string[] = [];
        for (const { raw: r, n } of products) {
          const data = {
            destinationId: n.destinationId,
            productType: n.productType,
            name: n.name,
            countryCodes: n.countryCodes,
            netPriceUsd: dec(n.netPriceUsd),
            usagePeriodDays: n.usagePeriodDays,
            validityPeriodDays: n.validityPeriodDays,
            periodType: n.periodType,
            allowanceKind: n.allowanceKind,
            allowanceMb: n.allowanceMb,
            activeType: n.activeType,
            cardType: n.cardType,
            limitSpeed: n.limitSpeed,
            ruleDesc: n.ruleDesc,
            providerModifiedAt: n.providerModifiedAt,
            status: 'ACTIVE' as const,
            lastSyncedAt: now,
            raw: r as unknown as Prisma.InputJsonValue,
          };
          const prev = existing.get(n.productCode);
          if (!prev) {
            await tx.providerProduct.create({ data: { productCode: n.productCode, ...data } });
            result.created++;
            continue;
          }
          await tx.providerProduct.update({ where: { id: prev.id }, data });
          result.updated++;
          if (prev.status === 'DISCONTINUED') result.reactivated++;
          if (!prev.netPriceUsd.equals(data.netPriceUsd)) {
            result.costChanged++;
            costChangedIds.push(prev.id);
          }
        }

        if (opts.fullSnapshot) {
          const seen = new Set(products.map(({ n }) => n.productCode));
          const gone = [...existing.values()].filter((p) => !seen.has(p.productCode) && p.status === 'ACTIVE').map((p) => p.id);
          if (gone.length) {
            await tx.providerProduct.updateMany({ where: { id: { in: gone } }, data: { status: 'DISCONTINUED' } });
            await tx.listingVariation.updateMany({ where: { providerProductId: { in: gone } }, data: { isActive: false } });
            result.discontinued = gone.length;
          }
        }
        result.variationsRepriced = await this.pricing.repriceProducts(tx, costChangedIds);
      },
      { timeout: 120_000 },
    );

    this.logger.log(`catalogue sync: ${JSON.stringify(result)}`);
    return result;
  }
}
