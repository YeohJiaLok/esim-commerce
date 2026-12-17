import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { dec, type Decimal } from '../common/money.js';
import { NotFoundError, ValidationError } from '../common/errors.js';
import { MARKETPLACE_ADAPTERS, type MarketplaceAdapters } from '../channels/channel.types.js';
import type { Channel } from '../generated/prisma/enums.js';
import { effectivePriceMyr } from '../pricing/pricing.js';
import { JobQueue, JobType } from '../jobs/job-queue.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import { randomUUID } from 'node:crypto';
import { ConflictError } from '../common/errors.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { CHANNEL_POLICIES } from './grouping/policies.js';
import { buildListingPlan, checkManualListing, validatePlan } from './grouping/plan.js';
import type { ListingPlan, PinnedGroup, PlannedListing, PricedProduct } from './grouping/types.js';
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
    this.jobs.register(JobType.PUSH_LISTING_DETAILS, async (p) => {
      await this.pushListingDetails(String(p.listingId));
    });
    this.jobs.register(JobType.UNLIST_LISTING, async (p) => {
      await this.unlist(String(p.listingId));
    });
  }

  /**
   * Build (without saving) the plan for a channel from the current catalogue, prices
   * and pinned listings. `pins` replaces the saved pins (used for dry runs).
   */
  async plan(channel: Channel, db: Tx | PrismaService = this.prisma, pins?: PinnedGroup[]): Promise<{ plan: ListingPlan; productCodes: string[]; priced: PricedProduct[] }> {
    const rule = await this.pricing.currentRule(channel, db);
    const products = await db.providerProduct.findMany({
      where: { status: 'ACTIVE' },
      include: { destination: true, variations: { where: { channel }, select: { priceOverrideMyr: true } } },
    });
    const priced: PricedProduct[] = products.map((p) => ({
      ...toNormalized(p),
      priceMyr: effectivePriceMyr(p.netPriceUsd, rule, p.variations[0]?.priceOverrideMyr ?? null),
    }));
    const pinned = pins ?? (await this.savedPins(channel, db));
    return { plan: buildListingPlan(priced, CHANNEL_POLICIES[channel], pinned), productCodes: products.map((p) => p.productCode), priced };
  }

  private async savedPins(channel: Channel, db: Tx | PrismaService, except?: string) {
    const rows = await db.listing.findMany({
      where: { channel, pinned: true, status: 'ACTIVE', ...(except ? { id: { not: except } } : {}) },
      select: { id: true, groupKey: true, title: true, titleOverride: true, pinnedProducts: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => ({ groupKey: r.groupKey, productCodes: r.pinnedProducts, id: r.id, title: r.titleOverride ?? r.title }));
  }

  async applyPlan(channel: Channel, actor: string) {
    return this.prisma.$transaction(async (tx) => {
      await lockChannel(tx, channel);
      return this.applyPlanIn(tx, channel, actor);
    }, { timeout: 120_000 });
  }

  /** Apply the plan inside the caller's transaction (so pin changes and regrouping commit together). */
  private async applyPlanIn(tx: Tx, channel: Channel, actor: string) {
    const { plan, productCodes } = await this.plan(channel, tx);
    const violations = validatePlan(plan, CHANNEL_POLICIES[channel], productCodes);
    if (violations.length) throw new ValidationError(`Listing plan for ${channel} violates channel limits`, violations);

    const products = new Map((await tx.providerProduct.findMany({ select: { id: true, productCode: true } })).map((p) => [p.productCode, p.id]));
    const summary = { channel, listings: plan.listings.length, pinned: plan.listings.filter((l) => l.pinned).length, variations: 0, created: 0, archived: 0, deactivated: 0, dropped: plan.dropped.length, reshapedOnMarketplace: 0, unlisted: 0 };

    const keepListingIds: string[] = [];
    const keepProductIds: string[] = [];
    // Deactivate everything first, then re-activate what the plan places. Tier slots are
    // unique among ACTIVE variations only (partial index), so variations can move
    // between listings in any order inside this transaction.
    const before = await tx.listingVariation.findMany({ where: { channel, isActive: true }, select: { providerProductId: true, listingId: true, sellerSku: true } });
    const wasActive = new Set(before.map((v) => v.providerProductId));
    await tx.listingVariation.updateMany({ where: { channel }, data: { isActive: false } });

    for (const l of plan.listings) {
      // A listing regrouping archived earlier can come back (same group key). If its
      // marketplace item was already unlisted, it has to be published again; if the unlist
      // had not run yet, the item is still live and simply stays.
      const prior = await tx.listing.findUnique({ where: { channel_groupKey: { channel, groupKey: l.groupKey } }, select: { status: true, externalItemId: true, syncError: true } });
      const revived = prior?.status === 'ARCHIVED' && prior.externalItemId
        ? prior.syncError === UNLISTING
          ? { syncStatus: 'IN_SYNC' as const, syncError: null }
          : { externalItemId: null, publishedSkus: [], syncStatus: 'PENDING' as const, syncError: null }
        : {};
      const listing = await tx.listing.upsert({
        where: { channel_groupKey: { channel, groupKey: l.groupKey } },
        create: {
          channel, groupKey: l.groupKey, destinationId: l.destinationId, productType: l.productType, title: l.title,
          tier1Name: l.tier1Name, tier1Options: l.tier1Options, tier2Name: l.tier2Name, tier2Options: l.tier2Options,
          status: 'ACTIVE', syncStatus: channel === 'WEBSITE' ? 'NOT_APPLICABLE' : 'PENDING',
        },
        update: {
          title: l.title, tier1Name: l.tier1Name, tier1Options: l.tier1Options, tier2Name: l.tier2Name, tier2Options: l.tier2Options, status: 'ACTIVE',
          ...revived,
        },
      });
      keepListingIds.push(listing.id);
      // A live marketplace item whose SKUs differ from what it was published with no
      // longer matches what we sell: flag it for an update (and clear the flag once a
      // later regroup puts it back).
      if (listing.externalItemId && listing.publishedSkus.length) {
        const same = [...listing.publishedSkus].sort().join(',') === l.variations.map((v) => v.sellerSku).sort().join(',');
        if (!same) {
          await tx.listing.update({ where: { id: listing.id }, data: { syncStatus: 'PENDING', syncError: RESHAPED } });
          summary.reshapedOnMarketplace++;
        } else if (listing.syncError === RESHAPED) {
          await tx.listing.update({ where: { id: listing.id }, data: { syncStatus: 'IN_SYNC', syncError: null } });
        }
      }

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

    // An archived listing that is live on a marketplace would keep selling there: unlist it.
    const liveArchived = await tx.listing.findMany({ where: { channel, id: { notIn: keepListingIds }, status: { not: 'ARCHIVED' }, externalItemId: { not: null } }, select: { id: true } });
    for (const { id } of liveArchived) {
      await tx.listing.update({ where: { id }, data: { syncStatus: 'PENDING', syncError: UNLISTING } });
      await this.jobs.enqueue(tx, JobType.UNLIST_LISTING, { listingId: id }, { dedupeKey: `unlist:${id}`, rerunIfRunning: true });
    }
    summary.unlisted = liveArchived.length;
    summary.archived = (await tx.listing.updateMany({ where: { channel, id: { notIn: keepListingIds }, status: { not: 'ARCHIVED' } }, data: { status: 'ARCHIVED' } })).count;
    const kept = new Set(keepProductIds);
    summary.deactivated = [...wasActive].filter((id) => !kept.has(id)).length;
    await tx.auditLog.create({ data: { actor, action: 'listings.applyPlan', entity: 'Channel', entityId: channel, after: summary } });
    this.logger.log(`applied ${channel} plan: ${JSON.stringify(summary)}`);
    return summary;
  }

  // ---- listings built by hand (pinned) ------------------------------------------------

  /**
   * Dry run of a hand-built listing: the listing it would be (tiers, title, prices),
   * every rule it breaks, and how the engine would regroup the rest of its
   * destination. Nothing is saved. `listingId` = editing that pinned listing.
   */
  async draft(channel: Channel, productCodes: string[], opts: { title?: string | null; listingId?: string } = {}) {
    const others = await this.savedPins(channel, this.prisma, opts.listingId);
    const { plan, priced } = await this.plan(channel, this.prisma, [...others, { groupKey: DRAFT_KEY, productCodes }]);
    const byCode = new Map(priced.map((p) => [p.productCode, p]));
    const unknown = productCodes.filter((c) => !byCode.has(c));
    const picked = productCodes.map((c) => byCode.get(c)).filter((p): p is PricedProduct => p !== undefined);
    const pinnedElsewhere = new Map(others.flatMap((o) => o.productCodes.map((c) => [c, o.title] as const)));
    const { listing, problems } = checkManualListing(picked, CHANNEL_POLICIES[channel], { title: opts.title, pinnedElsewhere });
    if (unknown.length) problems.unshift({ rule: 'unknown', message: `${unknown.length} product(s) are not in the active catalogue.` });

    const first = picked[0];
    const inBucket = (l: PlannedListing) => first && l.destinationId === first.destinationId && l.productType === first.productType;
    const before = (await this.plan(channel)).plan.listings.filter(inBucket);
    const after = plan.listings.filter(inBucket).sort(bySortKey);
    const cells: Record<string, number | null> = {};
    after.forEach((l, i) => l.variations.forEach((v) => (cells[v.productCode] = i + 1)));
    return {
      channel, valid: problems.length === 0, problems,
      listing: listing && {
        title: opts.title?.trim() || listing.title, generatedTitle: listing.title, skus: listing.variations.length,
        tiers: [{ name: listing.tier1Name, options: listing.tier1Options }, ...(listing.tier2Name ? [{ name: listing.tier2Name, options: listing.tier2Options }] : [])],
        minPriceMyr: listing.minPriceMyr.toFixed(2), maxPriceMyr: listing.maxPriceMyr.toFixed(2), priceRatio: listing.priceRatio.toFixed(2),
        includesDropped: picked.filter((p) => !before.some((l) => l.variations.some((v) => v.productCode === p.productCode))).length,
      },
      group: first ? {
        listingsBefore: before.length, listingsAfter: after.length,
        listings: after.map((l, i) => ({ n: i + 1, title: l.groupKey === DRAFT_KEY ? (opts.title?.trim() || l.title) : l.title, skus: l.variations.length, draft: l.groupKey === DRAFT_KEY, pinned: !!l.pinned, priceRatio: l.priceRatio.toFixed(2) })),
        cells,
        dropped: plan.dropped.filter((d) => byCode.get(d.productCode)?.destinationId === first.destinationId && byCode.get(d.productCode)?.productType === first.productType).length,
      } : null,
    };
  }

  /** Build a listing by hand. It is pinned; the rest of its destination is regrouped in the same transaction. */
  async createManual(channel: Channel, productCodes: string[], title: string | null, actor: string) {
    return this.prisma.$transaction(async (tx) => {
      await lockChannel(tx, channel);
      const listing = await this.checkPins(tx, channel, productCodes, title);
      const created = await tx.listing.create({
        data: {
          channel, groupKey: `manual:${randomUUID().slice(0, 8)}`, destinationId: listing.destinationId, productType: listing.productType,
          title: listing.title, titleOverride: title?.trim() || null, tier1Name: listing.tier1Name, tier1Options: listing.tier1Options,
          tier2Name: listing.tier2Name, tier2Options: listing.tier2Options, status: 'ACTIVE', syncStatus: channel === 'WEBSITE' ? 'NOT_APPLICABLE' : 'PENDING',
          pinned: true, pinnedProducts: productCodes, createdBy: actor,
        },
      });
      const regrouped = await this.applyPlanIn(tx, channel, actor);
      await tx.auditLog.create({ data: { actor, action: 'listing.create', entity: 'Listing', entityId: created.id, after: { channel, productCodes, title: title ?? listing.title } } });
      return { id: created.id, groupKey: created.groupKey, title: created.titleOverride ?? created.title, skus: productCodes.length, regrouped };
    }, { timeout: 120_000 });
  }

  /** Change which products a pinned listing holds; the engine regroups what it lets go. */
  async setPinnedProducts(listingId: string, productCodes: string[], actor: string) {
    return this.prisma.$transaction(async (tx) => {
      await lockListingChannel(tx, listingId);
      const l = await tx.listing.findUnique({ where: { id: listingId } });
      if (!l) throw new NotFoundError('Listing', listingId);
      if (l.status !== 'ACTIVE') throw new ConflictError('This listing is archived.');
      if (!l.pinned) throw new ConflictError('Only a pinned listing has hand-picked SKUs. Pin it first.');
      await this.checkPins(tx, l.channel, productCodes, l.titleOverride, listingId);
      await tx.listing.update({ where: { id: l.id }, data: { pinnedProducts: productCodes } });
      const regrouped = await this.applyPlanIn(tx, l.channel, actor);
      await tx.auditLog.create({ data: { actor, action: 'listing.products', entity: 'Listing', entityId: l.id, before: { productCodes: l.pinnedProducts }, after: { productCodes } } });
      return { id: l.id, skus: productCodes.length, regrouped };
    }, { timeout: 120_000 });
  }

  /** Freeze an engine listing as it is now, or hand a pinned one back to the engine. */
  async setPinned(listingId: string, pinned: boolean, actor: string) {
    return this.prisma.$transaction(async (tx) => {
      await lockListingChannel(tx, listingId);
      const l = await tx.listing.findUnique({ where: { id: listingId }, include: { variations: { where: { isActive: true }, include: { providerProduct: { select: { productCode: true } } } } } });
      if (!l) throw new NotFoundError('Listing', listingId);
      if (l.status !== 'ACTIVE') throw new ConflictError('This listing is archived.');
      if (l.pinned === pinned) return { id: l.id, pinned, changed: false, archived: false };
      await tx.listing.update({ where: { id: l.id }, data: pinned ? { pinned: true, pinnedProducts: l.variations.map((v) => v.providerProduct.productCode) } : { pinned: false, pinnedProducts: [] } });
      const regrouped = pinned ? null : await this.applyPlanIn(tx, l.channel, actor);
      const after = await tx.listing.findUniqueOrThrow({ where: { id: l.id }, select: { status: true } });
      await tx.auditLog.create({ data: { actor, action: pinned ? 'listing.pin' : 'listing.unpin', entity: 'Listing', entityId: l.id } });
      return { id: l.id, pinned, changed: true, archived: after.status === 'ARCHIVED', regrouped };
    }, { timeout: 120_000 });
  }

  /** Delete a hand-built listing: archived (orders keep pointing at it), its products go back to the engine. */
  async deleteManual(listingId: string, actor: string) {
    const l = await this.prisma.listing.findUnique({ where: { id: listingId } });
    if (!l) throw new NotFoundError('Listing', listingId);
    if (!l.groupKey.startsWith('manual:')) throw new ConflictError('The engine built this listing, so it would come back on the next regroup. Pin it to keep it as it is, or regroup.');
    return this.setPinned(listingId, false, actor);
  }

  private async checkPins(tx: Tx, channel: Channel, productCodes: string[], title: string | null, except?: string): Promise<PlannedListing> {
    const others = await this.savedPins(channel, tx, except);
    const { priced } = await this.plan(channel, tx, []);
    const byCode = new Map(priced.map((p) => [p.productCode, p]));
    const unknown = productCodes.filter((c) => !byCode.has(c));
    if (unknown.length) throw new ValidationError(`Not in the active catalogue: ${unknown.join(', ')}`);
    const pinnedElsewhere = new Map(others.flatMap((o) => o.productCodes.map((c) => [c, o.title] as const)));
    const { listing, problems } = checkManualListing(productCodes.map((c) => byCode.get(c)!), CHANNEL_POLICIES[channel], { title, pinnedElsewhere });
    if (problems.length || !listing) throw new ValidationError(problems.map((p) => p.message).join(' '), problems);
    return listing;
  }

  /**
   * Create marketplace listings that do not exist there yet and store the returned
   * item/model ids (needed to push prices and to match orders by model id).
   */
  async publish(channel: 'SHOPEE' | 'LAZADA') {
    // One publish per channel at a time: two at once would both see a listing without an
    // item id and create it on the marketplace twice. The lock lives as long as this
    // transaction; the work itself writes through the normal client.
    return this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext(${`publish:${channel}`})) AS locked`;
      if (!row?.locked) throw new ConflictError(`Listings are already being published to ${channel}. Try again in a moment.`);
      return this.publishUnlocked(channel);
    }, { timeout: 15 * 60_000, maxWait: 10_000 });
  }

  private async publishUnlocked(channel: 'SHOPEE' | 'LAZADA') {
    const adapter = this.adapters[channel];
    const listings = await this.prisma.listing.findMany({
      where: { channel, status: 'ACTIVE', externalItemId: null },
      include: { variations: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } } },
    });
    let published = 0;
    for (const l of listings) {
      try {
        const res = await adapter.publishListing({
          listingId: l.id, title: l.titleOverride ?? l.title, tier1Name: l.tier1Name, tier1Options: l.tier1Options, tier2Name: l.tier2Name, tier2Options: l.tier2Options,
          variations: l.variations.map((v) => ({ sellerSku: v.sellerSku, tier1Value: v.tier1Value, tier2Value: v.tier2Value, priceMyr: v.priceMyr.toFixed(2) })),
        });
        await this.prisma.$transaction(async (tx) => {
          await tx.listing.update({ where: { id: l.id }, data: { externalItemId: res.itemId, syncStatus: 'IN_SYNC', lastSyncedAt: new Date(), syncError: null, publishedSkus: l.variations.map((v) => v.sellerSku) } });
          for (const v of l.variations) {
            await tx.listingVariation.update({
              where: { id: v.id },
              data: { externalModelId: res.modelIds[v.sellerSku] ?? null, pushedPriceMyr: v.priceMyr, priceSyncStatus: 'IN_SYNC' },
            });
          }
        });
        published++;
        if (l.titleOverride || l.variations.some((v) => v.delistedAt)) {
          await this.jobs.enqueue(this.prisma, JobType.PUSH_LISTING_DETAILS, { listingId: l.id }, { dedupeKey: `push-details:${l.id}`, rerunIfRunning: true });
        }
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

  // ---- admin edits ----------------------------------------------------------

  /**
   * What applying the plan now would change, without changing anything: listings
   * created / archived, SKUs added / moved / taken off sale.
   */
  async preview(channel: Channel) {
    const { plan, productCodes } = await this.plan(channel);
    const violations = validatePlan(plan, CHANNEL_POLICIES[channel], productCodes);
    const current = await this.prisma.listing.findMany({
      where: { channel, status: 'ACTIVE' },
      select: { groupKey: true, title: true, titleOverride: true, variations: { where: { isActive: true }, select: { sellerSku: true, tier1Value: true, tier2Value: true } } },
    });
    const byKey = new Map(current.map((l) => [l.groupKey, l]));
    const planned = new Set(plan.listings.map((l) => l.groupKey));
    const where = new Map(current.flatMap((l) => l.variations.map((v) => [v.sellerSku, `${l.groupKey}|${v.tier1Value}|${v.tier2Value}`] as const)));
    let added = 0, moved = 0, unchanged = 0;
    const newListings: { groupKey: string; title: string; skus: number }[] = [];
    const changedListings: { groupKey: string; title: string; skus: number }[] = [];
    for (const l of plan.listings) {
      let changed = !byKey.has(l.groupKey);
      for (const v of l.variations) {
        const was = where.get(v.sellerSku);
        if (!was) { added++; changed = true; }
        else if (was !== `${l.groupKey}|${v.tier1Value}|${v.tier2Value ?? ''}`) { moved++; changed = true; }
        else unchanged++;
      }
      const row = { groupKey: l.groupKey, title: byKey.get(l.groupKey)?.titleOverride ?? l.title, skus: l.variations.length };
      if (!byKey.has(l.groupKey)) newListings.push(row);
      else if (changed || byKey.get(l.groupKey)!.variations.length !== l.variations.length) changedListings.push(row);
    }
    const plannedSkus = new Set(plan.listings.flatMap((l) => l.variations.map((v) => v.sellerSku)));
    const archived = current.filter((l) => !planned.has(l.groupKey)).map((l) => ({ groupKey: l.groupKey, title: l.titleOverride ?? l.title, skus: l.variations.length }));
    const removed = [...where.keys()].filter((sku) => !plannedSkus.has(sku)).length;
    return {
      channel, valid: violations.length === 0, violations,
      listings: { planned: plan.listings.length, current: current.length, new: newListings, changed: changedListings, archived },
      skus: { planned: plannedSkus.size, added, moved, removed, unchanged },
      dropped: plan.dropped.length,
    };
  }

  /** Admin title for a listing (null restores the generated one). Kept across regrouping. */
  async rename(listingId: string, title: string | null, actor: string) {
    const l = await this.prisma.listing.findUnique({ where: { id: listingId } });
    if (!l) throw new NotFoundError('Listing', listingId);
    const next = title?.trim() || null;
    const limit = l.channel === 'SHOPEE' ? 120 : 255;
    if (next && next.length > limit) throw new ValidationError(`${l.channel} titles are at most ${limit} characters (this one has ${next.length})`);
    if (l.status !== 'ACTIVE') throw new ConflictError('This listing is archived.');
    // Nothing to change: no audit row, no marketplace push.
    if (next === l.titleOverride) return { id: l.id, title: next ?? l.title, generatedTitle: l.title, renamed: next !== null, changed: false };
    await this.prisma.$transaction(async (tx) => {
      await tx.listing.update({ where: { id: l.id }, data: { titleOverride: next } });
      await tx.auditLog.create({ data: { actor, action: 'listing.rename', entity: 'Listing', entityId: l.id, before: { title: l.titleOverride ?? l.title }, after: { title: next ?? l.title } } });
      if (l.channel !== 'WEBSITE' && l.externalItemId) {
        await this.jobs.enqueue(tx, JobType.PUSH_LISTING_DETAILS, { listingId: l.id }, { dedupeKey: `push-details:${l.id}`, rerunIfRunning: true });
      }
    });
    return { id: l.id, title: next ?? l.title, generatedTitle: l.title, renamed: next !== null, changed: true };
  }

  /**
   * Stop or resume selling one SKU on its channel. The SKU keeps its slot in the
   * listing (so the marketplace item keeps its structure); a marketplace gets stock 0
   * for it, the website refuses it at checkout.
   */
  async setSelling(variationId: string, selling: boolean, actor: string, reason?: string) {
    const v = await this.prisma.listingVariation.findUnique({ where: { id: variationId }, include: { listing: true } });
    if (!v) throw new NotFoundError('Variation', variationId);
    if (!v.isActive || v.listing.status !== 'ACTIVE') throw new ConflictError(`${v.sellerSku} is not in an active listing.`);
    if ((v.delistedAt === null) === selling) return { id: v.id, sellerSku: v.sellerSku, selling, changed: false };
    await this.prisma.$transaction(async (tx) => {
      await tx.listingVariation.update({ where: { id: v.id }, data: selling ? { delistedAt: null, delistedBy: null } : { delistedAt: new Date(), delistedBy: actor } });
      await tx.auditLog.create({ data: { actor, action: selling ? 'variation.resume' : 'variation.stop', entity: 'ListingVariation', entityId: v.id, after: { sellerSku: v.sellerSku, reason: reason ?? null } } });
      if (v.channel !== 'WEBSITE' && v.listing.externalItemId) {
        await this.jobs.enqueue(tx, JobType.PUSH_LISTING_DETAILS, { listingId: v.listingId }, { dedupeKey: `push-details:${v.listingId}`, rerunIfRunning: true });
      }
    });
    return { id: v.id, sellerSku: v.sellerSku, selling, changed: true };
  }

  /** Job: take an archived listing's item off the marketplace. A listing in use again is left alone. */
  async unlist(listingId: string): Promise<'unlisted' | 'skipped'> {
    const l = await this.prisma.listing.findUnique({ where: { id: listingId } });
    if (!l || l.status !== 'ARCHIVED' || !l.externalItemId || l.channel === 'WEBSITE') return 'skipped';
    await this.adapters[l.channel].unlistItem(l.externalItemId);
    await this.prisma.listing.update({ where: { id: l.id }, data: { syncStatus: 'IN_SYNC', syncError: null, lastSyncedAt: new Date() } });
    this.logger.log(`unlisted ${l.channel} item ${l.externalItemId} (${l.groupKey})`);
    return 'unlisted';
  }

  /** Job: send a published listing's title and which SKUs are on sale. Idempotent. */
  async pushListingDetails(listingId: string): Promise<'pushed' | 'nothing' | 'unpublished'> {
    const l = await this.prisma.listing.findUnique({ where: { id: listingId }, include: { variations: { where: { isActive: true } } } });
    if (!l) throw new NotFoundError('Listing', listingId);
    if (l.channel === 'WEBSITE') return 'nothing';
    if (!l.externalItemId) return 'unpublished';
    await this.adapters[l.channel].updateListing(l.externalItemId, {
      title: l.titleOverride ?? l.title,
      availability: l.variations.filter((v) => v.externalModelId).map((v) => ({ modelId: v.externalModelId!, sellerSku: v.sellerSku, onSale: v.delistedAt === null })),
    });
    await this.prisma.listing.update({ where: { id: l.id }, data: { lastSyncedAt: new Date() } });
    return 'pushed';
  }

  async list(filter: { channel?: Channel; destinationId?: string; includeArchived?: boolean; onSaleOnly?: boolean }) {
    const listings = await this.prisma.listing.findMany({
      where: {
        channel: filter.channel,
        destinationId: filter.destinationId,
        status: filter.includeArchived ? undefined : 'ACTIVE',
      },
      include: {
        variations: {
          where: { isActive: true, ...(filter.onSaleOnly ? { delistedAt: null } : {}) },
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
        id: l.id, channel: l.channel, groupKey: l.groupKey, title: l.titleOverride ?? l.title, generatedTitle: l.title, status: l.status,
        destinationId: l.destinationId, productType: l.productType,
        tiers: [{ name: l.tier1Name, options: l.tier1Options }, ...(l.tier2Name ? [{ name: l.tier2Name, options: l.tier2Options }] : [])],
        externalItemId: l.externalItemId, syncStatus: l.syncStatus,
        priceRangeMyr: { min: min.toFixed(2), max: max.toFixed(2), ratio: min.isZero() ? null : max.div(min).toFixed(2) },
        variations: l.variations.map((v) => ({
          id: v.id, sku: v.sellerSku, tier1: v.tier1Value, tier2: v.tier2Value || null,
          productCode: v.providerProduct.productCode, costUsd: v.providerProduct.netPriceUsd.toFixed(2),
          priceMyr: v.priceMyr.toFixed(2), overridden: v.priceOverrideMyr !== null, onSale: v.delistedAt === null,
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
      include: { destination: true, variations: { where: { channel }, select: { id: true, priceOverrideMyr: true, delistedAt: true, priceSyncStatus: true, priceSyncError: true } } },
    });
    const saved = new Map(
      (await this.prisma.listing.findMany({ where: { channel, status: 'ACTIVE' }, select: { id: true, groupKey: true, titleOverride: true, externalItemId: true, syncStatus: true, syncError: true, createdBy: true } })).map((l) => [l.groupKey, l]),
    );

    type Bucket = {
      destinationId: string; destinationName: string; productType: string; sortOrder: number;
      listings: { n: number; id: string | null; groupKey: string; title: string; generatedTitle: string; renamed: boolean; published: boolean; syncStatus: string | null; syncError: string | null; pinned: boolean; manual: boolean; createdBy: string | null; skus: number; minPriceMyr: string; maxPriceMyr: string; priceRatio: string; tiers: string[] }[];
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
        n, id: saved.get(l.groupKey)?.id ?? null, groupKey: l.groupKey, title: saved.get(l.groupKey)?.titleOverride ?? l.title, generatedTitle: l.title,
        renamed: !!saved.get(l.groupKey)?.titleOverride, published: !!saved.get(l.groupKey)?.externalItemId, syncStatus: saved.get(l.groupKey)?.syncStatus ?? null,
        syncError: saved.get(l.groupKey)?.syncError ?? null, pinned: !!l.pinned, manual: l.groupKey.startsWith('manual:'), createdBy: saved.get(l.groupKey)?.createdBy ?? null,
        skus: l.variations.length,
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
        variationId: p.variations[0]?.id ?? null, onSale: !p.variations[0]?.delistedAt,
        rulePriceMyr: this.pricing.defaultPrice(p.netPriceUsd, rule).toFixed(2),
        priceSync: p.variations[0]?.priceSyncStatus ?? null, priceSyncError: p.variations[0]?.priceSyncError ?? null,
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

const DRAFT_KEY = 'draft';
const RESHAPED = 'SKUs changed by regrouping since it was published: update the item’s variations on the marketplace.';
const bySortKey = (a: PlannedListing, b: PlannedListing) => a.sortKey[0] - b.sortKey[0] || a.sortKey[1] - b.sortKey[1];

/** Serialise everything that regroups one channel's listings (apply, create, edit, pin, unpin). */
async function lockChannel(tx: Tx, channel: Channel): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`listings:${channel}`}))`;
}
async function lockListingChannel(tx: Tx, listingId: string): Promise<void> {
  const l = await tx.listing.findUnique({ where: { id: listingId }, select: { channel: true } });
  if (l) await lockChannel(tx, l.channel);
}

/** syncError of an archived listing whose marketplace item is waiting to be unlisted. */
const UNLISTING = 'Archived by regrouping: being unlisted from the marketplace.';
