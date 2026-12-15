import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { dec, type Decimal } from '../common/money.js';
import { NotFoundError, ValidationError } from '../common/errors.js';
import { MARKETPLACE_ADAPTERS, type MarketplaceAdapters } from '../channels/channel.types.js';
import type { Channel } from '../generated/prisma/enums.js';
import { effectivePriceMyr } from '../pricing/pricing.js';
import { JobQueue, JobType } from '../jobs/job-queue.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CHANNEL_POLICIES } from './grouping/policies.js';
import { buildListingPlan, validatePlan } from './grouping/plan.js';
import type { ListingPlan, PricedProduct } from './grouping/types.js';
import type { NormalizedProduct } from './normalize.js';

/**
 * Turns the pure grouping plan into Listing / ListingVariation rows.
 *
 * applyPlan is an idempotent upsert keyed by (channel, groupKey) for listings and
 * (channel, providerProductId) for variations: re-running with an unchanged catalogue
 * changes nothing; after a catalogue change, variations move to their new listing,
 * listings no longer produced are ARCHIVED (kept for order history) and dropped
 * products are deactivated.
 */
@Injectable()
export class ListingService implements OnModuleInit {
  private readonly logger = new Logger(ListingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
    private readonly jobs: JobQueue,
    @Inject(MARKETPLACE_ADAPTERS) private readonly adapters: MarketplaceAdapters,
  ) {}

  onModuleInit(): void {
    this.jobs.register(JobType.PUSH_LISTING_PRICES, async (p) => {
      await this.pushListingPrices(String(p.listingId));
    });
  }

  /** Build (without saving) the plan for a channel from the current catalogue and prices. */
  async plan(channel: Channel): Promise<{ plan: ListingPlan; productCodes: string[] }> {
    const rule = await this.pricing.currentRule(channel);
    const products = await this.prisma.providerProduct.findMany({
      where: { status: 'ACTIVE' },
      include: { destination: true, variations: { where: { channel }, select: { priceOverrideMyr: true } } },
    });
    const priced: PricedProduct[] = products.map((p) => ({
      ...toNormalized(p),
      priceMyr: effectivePriceMyr(p.netPriceUsd, rule, p.variations[0]?.priceOverrideMyr ?? null),
    }));
    return { plan: buildListingPlan(priced, CHANNEL_POLICIES[channel]), productCodes: products.map((p) => p.productCode) };
  }

  async applyPlan(channel: Channel, actor: string) {
    const { plan, productCodes } = await this.plan(channel);
    const violations = validatePlan(plan, CHANNEL_POLICIES[channel], productCodes);
    if (violations.length) throw new ValidationError(`Listing plan for ${channel} violates channel limits`, violations);

    const products = new Map((await this.prisma.providerProduct.findMany({ select: { id: true, productCode: true } })).map((p) => [p.productCode, p.id]));
    const summary = { channel, listings: plan.listings.length, variations: 0, created: 0, archived: 0, deactivated: 0, dropped: plan.dropped.length };

    await this.prisma.$transaction(
      async (tx) => {
        const keepListingIds: string[] = [];
        const keepProductIds: string[] = [];
        // Deactivate everything first, then re-activate what the plan places. Tier slots are
        // unique among ACTIVE variations only (partial index), so variations can move
        // between listings in any order inside this transaction.
        const wasActive = new Set(
          (await tx.listingVariation.findMany({ where: { channel, isActive: true }, select: { providerProductId: true } })).map((v) => v.providerProductId),
        );
        await tx.listingVariation.updateMany({ where: { channel }, data: { isActive: false } });

        for (const l of plan.listings) {
          const listing = await tx.listing.upsert({
            where: { channel_groupKey: { channel, groupKey: l.groupKey } },
            create: {
              channel, groupKey: l.groupKey, destinationId: l.destinationId, productType: l.productType, title: l.title,
              tier1Name: l.tier1Name, tier1Options: l.tier1Options, tier2Name: l.tier2Name, tier2Options: l.tier2Options,
              status: 'ACTIVE', syncStatus: channel === 'WEBSITE' ? 'NOT_APPLICABLE' : 'PENDING',
            },
            update: {
              title: l.title, tier1Name: l.tier1Name, tier1Options: l.tier1Options, tier2Name: l.tier2Name, tier2Options: l.tier2Options, status: 'ACTIVE',
            },
          });
          keepListingIds.push(listing.id);

          for (const v of l.variations) {
            const providerProductId = products.get(v.productCode)!;
            keepProductIds.push(providerProductId);
            const existing = await tx.listingVariation.findUnique({ where: { channel_providerProductId: { channel, providerProductId } } });
            const placement = { listingId: listing.id, sellerSku: v.sellerSku, tier1Value: v.tier1Value, tier2Value: v.tier2Value, sortOrder: v.sortOrder, isActive: true };
            if (existing) {
              await tx.listingVariation.update({ where: { id: existing.id }, data: placement });
            } else {
              const created = await tx.listingVariation.create({
                data: { ...placement, channel, providerProductId, priceMyr: v.priceMyr, priceSyncStatus: channel === 'WEBSITE' ? 'NOT_APPLICABLE' : 'PENDING' },
              });
              await tx.priceChange.create({ data: { variationId: created.id, oldPriceMyr: null, newPriceMyr: v.priceMyr, reason: 'INITIAL', actor } });
              summary.created++;
            }
            summary.variations++;
          }
        }

        summary.archived = (await tx.listing.updateMany({ where: { channel, id: { notIn: keepListingIds }, status: { not: 'ARCHIVED' } }, data: { status: 'ARCHIVED' } })).count;
        const kept = new Set(keepProductIds);
        summary.deactivated = [...wasActive].filter((id) => !kept.has(id)).length;
        await tx.auditLog.create({ data: { actor, action: 'listings.applyPlan', entity: 'Channel', entityId: channel, after: summary } });
      },
      { timeout: 120_000 },
    );
    this.logger.log(`applied ${channel} plan: ${JSON.stringify(summary)}`);
    return summary;
  }

  /**
   * Create marketplace listings that do not exist there yet and store the returned
   * item/model ids (needed to push prices and to match orders by model id).
   */
  async publish(channel: 'SHOPEE' | 'LAZADA') {
    const adapter = this.adapters[channel];
    const listings = await this.prisma.listing.findMany({
      where: { channel, status: 'ACTIVE', externalItemId: null },
      include: { variations: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } } },
    });
    let published = 0;
    for (const l of listings) {
      try {
        const res = await adapter.publishListing({
          listingId: l.id, title: l.title, tier1Name: l.tier1Name, tier1Options: l.tier1Options, tier2Name: l.tier2Name, tier2Options: l.tier2Options,
          variations: l.variations.map((v) => ({ sellerSku: v.sellerSku, tier1Value: v.tier1Value, tier2Value: v.tier2Value, priceMyr: v.priceMyr.toFixed(2) })),
        });
        await this.prisma.$transaction(async (tx) => {
          await tx.listing.update({ where: { id: l.id }, data: { externalItemId: res.itemId, syncStatus: 'IN_SYNC', lastSyncedAt: new Date(), syncError: null } });
          for (const v of l.variations) {
            await tx.listingVariation.update({
              where: { id: v.id },
              data: { externalModelId: res.modelIds[v.sellerSku] ?? null, pushedPriceMyr: v.priceMyr, priceSyncStatus: 'IN_SYNC' },
            });
          }
        });
        published++;
      } catch (e) {
        await this.prisma.listing.update({ where: { id: l.id }, data: { syncStatus: 'FAILED', syncError: (e as Error).message.slice(0, 500) } });
        this.logger.warn(`publish ${channel} ${l.groupKey} failed: ${(e as Error).message}`);
      }
    }
    return { channel, published, pending: listings.length - published };
  }

  /** Job: push every not-yet-confirmed price of one listing in a single API call. */
  async pushListingPrices(listingId: string): Promise<'pushed' | 'nothing' | 'unpublished'> {
    const l = await this.prisma.listing.findUnique({ where: { id: listingId }, include: { variations: { where: { isActive: true } } } });
    if (!l) throw new NotFoundError('Listing', listingId);
    if (l.channel === 'WEBSITE') return 'nothing';
    if (!l.externalItemId) return 'unpublished'; // prices go out with the listing when it is published
    const stale = l.variations.filter((v) => v.externalModelId && (!v.pushedPriceMyr || !v.pushedPriceMyr.equals(v.priceMyr)));
    if (stale.length === 0) return 'nothing';
    try {
      await this.adapters[l.channel].pushPrices(
        l.externalItemId,
        stale.map((v) => ({ modelId: v.externalModelId!, sellerSku: v.sellerSku, priceMyr: v.priceMyr.toFixed(2) })),
      );
    } catch (e) {
      await this.prisma.listingVariation.updateMany({ where: { id: { in: stale.map((v) => v.id) } }, data: { priceSyncStatus: 'FAILED', priceSyncError: (e as Error).message.slice(0, 500) } });
      throw e;
    }
    // Only confirm the price we actually sent: a newer change made meanwhile stays PENDING.
    for (const v of stale) {
      await this.prisma.listingVariation.updateMany({
        where: { id: v.id, priceMyr: v.priceMyr },
        data: { pushedPriceMyr: v.priceMyr, priceSyncStatus: 'IN_SYNC', priceSyncError: null },
      });
    }
    return 'pushed';
  }

  async list(filter: { channel?: Channel; destinationId?: string; includeArchived?: boolean }) {
    const listings = await this.prisma.listing.findMany({
      where: {
        channel: filter.channel,
        destinationId: filter.destinationId,
        status: filter.includeArchived ? undefined : 'ACTIVE',
      },
      include: {
        variations: {
          where: { isActive: true },
          orderBy: { sortOrder: 'asc' },
          include: { providerProduct: { select: { productCode: true, netPriceUsd: true } } },
        },
      },
      orderBy: [{ channel: 'asc' }, { destinationId: 'asc' }, { productType: 'asc' }, { groupKey: 'asc' }],
    });
    return listings.map((l) => {
      const prices = l.variations.map((v) => v.priceMyr);
      const min = prices.length ? prices.reduce((a, b) => (b.lessThan(a) ? b : a)) : dec(0);
      const max = prices.length ? prices.reduce((a, b) => (b.greaterThan(a) ? b : a)) : dec(0);
      return {
        id: l.id, channel: l.channel, groupKey: l.groupKey, title: l.title, status: l.status,
        destinationId: l.destinationId, productType: l.productType,
        tiers: [{ name: l.tier1Name, options: l.tier1Options }, ...(l.tier2Name ? [{ name: l.tier2Name, options: l.tier2Options }] : [])],
        externalItemId: l.externalItemId, syncStatus: l.syncStatus,
        priceRangeMyr: { min: min.toFixed(2), max: max.toFixed(2), ratio: min.isZero() ? null : max.div(min).toFixed(2) },
        variations: l.variations.map((v) => ({
          id: v.id, sku: v.sellerSku, tier1: v.tier1Value, tier2: v.tier2Value || null,
          productCode: v.providerProduct.productCode, costUsd: v.providerProduct.netPriceUsd.toFixed(2),
          priceMyr: v.priceMyr.toFixed(2), overridden: v.priceOverrideMyr !== null,
          pushedPriceMyr: v.pushedPriceMyr?.toFixed(2) ?? null, priceSyncStatus: v.priceSyncStatus,
        })),
      };
    });
  }

  /**
   * The grouping as a picture: for each destination x type, the allowance x days grid
   * with every product placed in its listing (or marked dropped, with the reason),
   * plus price, cost and break-even per cell. Feeds the admin visualiser.
   */
  async grid(channel: Channel) {
    const { plan } = await this.plan(channel);
    const rule = await this.pricing.currentRule(channel);
    const policy = CHANNEL_POLICIES[channel];
    const products = await this.prisma.providerProduct.findMany({
      where: { status: 'ACTIVE' },
      include: { destination: true, variations: { where: { channel }, select: { priceOverrideMyr: true } } },
    });

    type Bucket = {
      destinationId: string; destinationName: string; productType: string; sortOrder: number;
      listings: { n: number; groupKey: string; title: string; skus: number; minPriceMyr: string; maxPriceMyr: string; priceRatio: string; tiers: string[] }[];
      rows: { key: number; label: string }[]; cols: number[];
      cells: Record<string, unknown>[];
    };
    const buckets = new Map<string, Bucket>();
    const bucketOf = (destinationId: string, destinationName: string, productType: string, sortOrder: number) => {
      const key = `${destinationId}:${productType}`;
      let b = buckets.get(key);
      if (!b) buckets.set(key, (b = { destinationId, destinationName, productType, sortOrder, listings: [], rows: [], cols: [], cells: [] }));
      return b;
    };
    const sortOrder = new Map(products.map((p) => [p.destinationId, p.destination.sortOrder]));

    const placed = new Map<string, { n: number; sku: string }>();
    for (const l of [...plan.listings].sort((a, b) => a.sortKey[0] - b.sortKey[0] || a.sortKey[1] - b.sortKey[1])) {
      const b = bucketOf(l.destinationId, l.destinationName, l.productType, sortOrder.get(l.destinationId) ?? 0);
      const n = b.listings.length + 1;
      b.listings.push({
        n, groupKey: l.groupKey, title: l.title, skus: l.variations.length,
        minPriceMyr: l.minPriceMyr.toFixed(2), maxPriceMyr: l.maxPriceMyr.toFixed(2), priceRatio: l.priceRatio.toFixed(2),
        tiers: [l.tier1Name, ...(l.tier2Name ? [l.tier2Name] : [])],
      });
      for (const v of l.variations) placed.set(v.productCode, { n, sku: v.sellerSku });
    }
    const dropped = new Map(plan.dropped.map((d) => [d.productCode, d.reason]));

    for (const p of products) {
      const b = bucketOf(p.destinationId, p.destination.name, p.productType, p.destination.sortOrder);
      const rowKey = p.allowanceKind === 'DAILY_UNLIMITED' || p.allowanceMb === null ? Number.MAX_SAFE_INTEGER : p.allowanceMb;
      const label = allowanceLabel(p.allowanceKind, p.allowanceMb);
      if (!b.rows.some((r) => r.key === rowKey)) b.rows.push({ key: rowKey, label });
      if (!b.cols.includes(p.usagePeriodDays)) b.cols.push(p.usagePeriodDays);
      const price = effectivePriceMyr(p.netPriceUsd, rule, p.variations[0]?.priceOverrideMyr ?? null);
      const at = placed.get(p.productCode);
      b.cells.push({
        row: rowKey, col: p.usagePeriodDays, productCode: p.productCode, label: `${label} · ${p.usagePeriodDays} ${p.usagePeriodDays === 1 ? 'day' : 'days'}`,
        listing: at?.n ?? null, sku: at?.sku ?? null, dropped: dropped.get(p.productCode) ?? null,
        priceMyr: price.toFixed(2), costUsd: p.netPriceUsd.toFixed(2), costMyr: p.netPriceUsd.times(rule.usdToMyr).toFixed(2),
        overridden: (p.variations[0]?.priceOverrideMyr ?? null) !== null,
        ...this.pricing.margin(channel, p.netPriceUsd, rule.usdToMyr, price),
      });
    }

    const out = [...buckets.values()].sort((a, b) => a.sortOrder - b.sortOrder || a.destinationName.localeCompare(b.destinationName) || a.productType.localeCompare(b.productType));
    for (const b of out) {
      b.rows.sort((x, y) => x.key - y.key);
      b.cols.sort((x, y) => x - y);
    }
    return {
      channel,
      policy: { maxTiers: policy.maxTiers, maxSkusPerListing: policy.maxSkusPerListing, maxPriceRatio: policy.maxPriceRatio?.toString() ?? null },
      pricing: { markup: rule.markup.toString(), usdToMyr: rule.usdToMyr.toString(), channelFeePct: this.pricing.feePct(channel) },
      totals: { listings: plan.listings.length, skus: plan.listings.reduce((a, l) => a + l.variations.length, 0), dropped: plan.dropped.length, products: products.length },
      buckets: out.map((b) => ({ destinationId: b.destinationId, destinationName: b.destinationName, productType: b.productType, listings: b.listings, rows: b.rows.map((r) => r.label), cols: b.cols, cells: b.cells.map((c) => ({ ...c, row: b.rows.findIndex((r) => r.key === c.row) })) })),
    };
  }
}

function allowanceLabel(kind: string, mb: number | null): string {
  if (kind === 'DAILY_UNLIMITED' || mb === null) return 'Unlimited';
  const size = mb >= 1024 ? `${+(mb / 1024).toFixed(1)}GB` : `${mb}MB`;
  return kind === 'TOTAL' ? size : `${size}/Day`;
}

function toNormalized(p: {
  productCode: string; name: string; productType: 'DAILY_PACK' | 'DATA_PACK'; destinationId: string; destination: { name: string };
  countryCodes: string[]; netPriceUsd: Decimal; usagePeriodDays: number; validityPeriodDays: number; periodType: number | null;
  allowanceKind: 'DAILY_CAPPED' | 'DAILY_UNLIMITED' | 'TOTAL'; allowanceMb: number | null; activeType: string; cardType: string | null;
  limitSpeed: string | null; ruleDesc: string | null; providerModifiedAt: Date | null;
}): NormalizedProduct {
  return {
    productCode: p.productCode, name: p.name, productType: p.productType, destinationId: p.destinationId, destinationName: p.destination.name,
    countryCodes: p.countryCodes, netPriceUsd: p.netPriceUsd.toString(), usagePeriodDays: p.usagePeriodDays, validityPeriodDays: p.validityPeriodDays,
    periodType: p.periodType, allowanceKind: p.allowanceKind, allowanceMb: p.allowanceMb, activeType: p.activeType, cardType: p.cardType,
    limitSpeed: p.limitSpeed, ruleDesc: p.ruleDesc, providerModifiedAt: p.providerModifiedAt,
  };
}
