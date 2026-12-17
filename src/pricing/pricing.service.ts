import { Injectable } from '@nestjs/common';
import { AppConfig } from '../config/app-config.js';
import { dec, Decimal, toSen } from '../common/money.js';
import { NotFoundError, ValidationError } from '../common/errors.js';
import { CHANNEL_POLICIES } from '../catalogue/grouping/policies.js';
import type { Channel, PriceChangeReason } from '../generated/prisma/enums.js';
import { JobQueue, JobType } from '../jobs/job-queue.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { OpsAlerts } from '../safeguards/ops-alerts.js';
import { breakEvenPriceMyr, defaultPriceMyr, effectivePriceMyr, estimatedUnitProfitMyr, priceRatio, type PricingParams } from './pricing.js';

export interface PricingRuleView {
  id: string | null;
  channel: Channel | null;
  markup: Decimal;
  usdToMyr: Decimal;
}

interface VariationPrice {
  id: string;
  listingId: string;
  channel: Channel;
  priceMyr: Decimal;
  priceOverrideMyr: Decimal | null;
  netPriceUsd: Decimal;
}

export interface MarginInfo {
  breakEvenPriceMyr: string;
  estimatedProfitMyr: string;
  channelFeePct: string;
}

const CHANNEL_NAMES: Record<Channel, string> = { WEBSITE: 'the website', SHOPEE: 'Shopee MY', LAZADA: 'Lazada MY' };

/**
 * Prices per variation per channel.
 *
 *   effective price = admin override ?? round_half_up(cost USD x markup x USD->MYR)
 *
 * The effective price is materialised on ListingVariation.priceMyr. Every change:
 *   - is checked against the channel's listing limits (Shopee: max/min <= 7x),
 *   - is written to PriceChange (history) and AuditLog (who),
 *   - for Shopee/Lazada, enqueues one PUSH_LISTING_PRICES job per listing in the same
 *     transaction, so a committed price is always pushed eventually,
 *   - is checked against break-even (cost x FX, after the channel's fees): a price that
 *     would lose money on every sale is refused unless the admin explicitly
 *     acknowledges the loss (e.g. a deliberate promotion), and that is audited.
 */
@Injectable()
export class PricingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobQueue,
    private readonly config: AppConfig,
    private readonly alerts: OpsAlerts,
  ) {}

  /** Channel fee used for break-even: marketplace commission estimate or the website gateway fee. */
  feePct(channel: Channel): string {
    const e = this.config.env;
    return channel === 'SHOPEE' ? e.SHOPEE_ESTIMATED_FEE_PCT : channel === 'LAZADA' ? e.LAZADA_ESTIMATED_FEE_PCT : e.WEBSITE_GATEWAY_FEE_PCT;
  }

  margin(channel: Channel, netPriceUsd: Decimal, usdToMyr: Decimal, priceMyr: Decimal): MarginInfo {
    const fee = this.feePct(channel);
    return {
      breakEvenPriceMyr: breakEvenPriceMyr(netPriceUsd, usdToMyr, fee, this.config.env.MIN_MARGIN_PCT).toFixed(2),
      estimatedProfitMyr: estimatedUnitProfitMyr(priceMyr, netPriceUsd, usdToMyr, fee).toFixed(2),
      channelFeePct: fee,
    };
  }

  /** Active variations currently priced below break-even (the pricing leak report). */
  async belowBreakEven(channel?: Channel) {
    const out = [];
    for (const ch of channel ? [channel] : (['WEBSITE', 'SHOPEE', 'LAZADA'] as Channel[])) {
      const rule = await this.currentRule(ch);
      const rows = await this.prisma.listingVariation.findMany({
        where: { channel: ch, isActive: true, delistedAt: null },
        include: { providerProduct: { select: { netPriceUsd: true, productCode: true } }, listing: { select: { title: true, titleOverride: true } } },
      });
      for (const r of rows) {
        const m = this.margin(ch, r.providerProduct.netPriceUsd, rule.usdToMyr, r.priceMyr);
        if (r.priceMyr.lessThan(m.breakEvenPriceMyr)) {
          out.push({ variationId: r.id, channel: ch, sellerSku: r.sellerSku, listing: r.listing.titleOverride ?? r.listing.title, priceMyr: r.priceMyr.toFixed(2), overridden: r.priceOverrideMyr !== null, ...m });
        }
      }
    }
    return out;
  }

  /** Latest channel-specific rule, else latest global rule, else env defaults. */
  async currentRule(channel: Channel, db: Tx | PrismaService = this.prisma): Promise<PricingRuleView> {
    const rule =
      (await db.pricingRule.findFirst({ where: { channel, effectiveFrom: { lte: new Date() } }, orderBy: { effectiveFrom: 'desc' } })) ??
      (await db.pricingRule.findFirst({ where: { channel: null, effectiveFrom: { lte: new Date() } }, orderBy: { effectiveFrom: 'desc' } }));
    if (rule) return { id: rule.id, channel: rule.channel, markup: rule.markup, usdToMyr: rule.usdToMyr };
    return { id: null, channel: null, markup: dec(this.config.env.DEFAULT_MARKUP), usdToMyr: dec(this.config.env.DEFAULT_USD_TO_MYR) };
  }

  async listRules() {
    return this.prisma.pricingRule.findMany({ orderBy: { effectiveFrom: 'desc' }, take: 50 });
  }

  /** Add a pricing rule (global or per channel) and reprice every non-overridden variation it affects. */
  async setRule(input: { channel: Channel | null; markup: string; usdToMyr: string; acknowledgeLoss?: boolean }, actor: string) {
    if (!dec(input.markup).greaterThan(0) || !dec(input.usdToMyr).greaterThan(0)) throw new ValidationError('Markup and exchange rate must be greater than 0');
    return this.prisma.$transaction(
      async (tx) => {
        // Re-sending the rule already in force changes nothing: no new rule row, no audit entry.
        const latest = await tx.pricingRule.findFirst({ where: { channel: input.channel, effectiveFrom: { lte: new Date() } }, orderBy: { effectiveFrom: 'desc' } });
        if (latest && latest.markup.equals(dec(input.markup)) && latest.usdToMyr.equals(dec(input.usdToMyr))) return { rule: latest, variationsRepriced: 0, changed: false };
        const rule = await tx.pricingRule.create({
          data: { channel: input.channel, markup: dec(input.markup), usdToMyr: dec(input.usdToMyr), createdBy: actor },
        });
        const channels: Channel[] = input.channel ? [input.channel] : ['WEBSITE', 'SHOPEE', 'LAZADA'];
        let changed = 0;
        const losing: { channel: Channel; count: number; examples: unknown[] }[] = [];
        for (const ch of channels) {
          const params = await this.currentRule(ch, tx);
          const vars = await this.loadVariations(tx, { channel: ch, isActive: true });
          const belowCost = vars
            .filter((v) => v.priceOverrideMyr === null)
            .map((v) => ({ v, price: defaultPriceMyr(v.netPriceUsd, params), m: breakEvenPriceMyr(v.netPriceUsd, params.usdToMyr, this.feePct(ch), this.config.env.MIN_MARGIN_PCT) }))
            .filter((x) => x.price.lessThan(x.m));
          const free = vars.filter((v) => v.priceOverrideMyr === null && !defaultPriceMyr(v.netPriceUsd, params).greaterThan(0));
          if (free.length) throw new ValidationError(`This rule would price ${free.length} SKUs at RM 0.00 on ${ch}. Use a larger markup or exchange rate.`);
          if (belowCost.length) {
            losing.push({ channel: ch, count: belowCost.length, examples: belowCost.slice(0, 3).map((x) => ({ variationId: x.v.id, priceMyr: x.price.toFixed(2), breakEvenPriceMyr: x.m.toFixed(2) })) });
          }
          changed += await this.applyPrices(tx, await this.loadVariations(tx, { channel: ch }), (v) => effectivePriceMyr(v.netPriceUsd, params, v.priceOverrideMyr), 'RULE_CHANGE', actor);
        }
        if (losing.length && !input.acknowledgeLoss) {
          throw new ValidationError(
            `This rule would price ${losing.reduce((a, l) => a + l.count, 0)} SKUs below break-even after channel fees. Resend with "acknowledgeLoss": true if that is intended.`,
            { belowBreakEven: losing, minMarginPct: this.config.env.MIN_MARGIN_PCT },
          );
        }
        await tx.auditLog.create({ data: { actor, action: 'pricing.rule.create', entity: 'PricingRule', entityId: rule.id, after: { ...input, belowBreakEven: losing.map((l) => ({ channel: l.channel, count: l.count })) } } });
        return { rule, variationsRepriced: changed, changed: true };
      },
      { timeout: 60_000 },
    );
  }

  /** Admin price for one variation on its channel; null clears the override. */
  async setOverride(variationId: string, priceMyr: string | null, actor: string, opts: { acknowledgeLoss?: boolean } = {}) {
    return this.prisma.$transaction(async (tx) => {
      const [v] = await this.loadVariations(tx, { id: variationId });
      if (!v) throw new NotFoundError('Variation', variationId);
      const override = priceMyr === null ? null : toSen(priceMyr);
      if (override !== null && override.lessThanOrEqualTo(0)) throw new ValidationError('Price must be positive');
      const params = await this.currentRule(v.channel, tx);
      // Same as what is saved: nothing to record, nothing to push.
      const same = override === null ? v.priceOverrideMyr === null : v.priceOverrideMyr !== null && v.priceOverrideMyr.equals(override);
      if (same) {
        const current = await tx.listingVariation.findUniqueOrThrow({ where: { id: variationId } });
        return { ...current, changed: false, margin: this.margin(v.channel, v.netPriceUsd, params.usdToMyr, current.priceMyr) };
      }
      const margin = override === null ? null : this.margin(v.channel, v.netPriceUsd, params.usdToMyr, override);
      const belowBreakEven = margin !== null && override!.lessThan(margin.breakEvenPriceMyr);
      if (belowBreakEven && !opts.acknowledgeLoss) {
        throw new ValidationError(
          `RM ${override!.toFixed(2)} is below break-even (RM ${margin.breakEvenPriceMyr}) after ${margin.channelFeePct}% channel fees: every sale would lose RM ${dec(margin.estimatedProfitMyr).abs().toFixed(2)}. Resend with "acknowledgeLoss": true if that is intended.`,
          margin,
        );
      }
      await tx.listingVariation.update({ where: { id: v.id }, data: { priceOverrideMyr: override } });
      const changed = await this.applyPrices(
        tx,
        [{ ...v, priceOverrideMyr: override }],
        (x) => effectivePriceMyr(x.netPriceUsd, params, x.priceOverrideMyr),
        override === null ? 'OVERRIDE_CLEARED' : 'ADMIN_OVERRIDE',
        actor,
      );
      await tx.auditLog.create({
        data: { actor, action: 'pricing.override', entity: 'ListingVariation', entityId: v.id, before: { priceOverrideMyr: v.priceOverrideMyr?.toString() ?? null }, after: { priceOverrideMyr: override?.toString() ?? null, belowBreakEven } },
      });
      const updated = await tx.listingVariation.findUniqueOrThrow({ where: { id: variationId } });
      return { ...updated, changed: changed > 0, margin: this.margin(v.channel, v.netPriceUsd, params.usdToMyr, updated.priceMyr) };
    });
  }

  /** Provider cost changed (catalogue sync): reprice those products on every channel. */
  async repriceProducts(tx: Tx, providerProductIds: string[], actor = 'catalogue-sync'): Promise<number> {
    if (providerProductIds.length === 0) return 0;
    let changed = 0;
    for (const ch of ['WEBSITE', 'SHOPEE', 'LAZADA'] as Channel[]) {
      const params = await this.currentRule(ch, tx);
      const vars = await this.loadVariations(tx, { channel: ch, providerProductId: { in: providerProductIds } });
      changed += await this.applyPrices(tx, vars, (v) => effectivePriceMyr(v.netPriceUsd, params, v.priceOverrideMyr), 'COST_CHANGE', actor);
      // An admin override does not follow cost: a provider price rise can turn it into a loss.
      const stranded = vars.filter((v) => v.priceOverrideMyr !== null && v.priceOverrideMyr.lessThan(breakEvenPriceMyr(v.netPriceUsd, params.usdToMyr, this.feePct(ch), this.config.env.MIN_MARGIN_PCT)));
      if (stranded.length) {
        this.alerts.raise('warn', 'OVERRIDE_BELOW_COST', `${stranded.length} admin price(s) on ${CHANNEL_NAMES[ch]} now below break-even after a provider cost rise. Reprice or accept the loss.`, stranded.map((v) => v.id));
      }
    }
    return changed;
  }

  defaultPrice(netPriceUsd: Decimal, params: PricingParams): Decimal {
    return defaultPriceMyr(netPriceUsd, params);
  }

  // ---------------------------------------------------------------------------

  private async loadVariations(tx: Tx, where: Record<string, unknown>): Promise<VariationPrice[]> {
    const rows = await tx.listingVariation.findMany({ where, include: { providerProduct: { select: { netPriceUsd: true } } } });
    return rows.map((r) => ({
      id: r.id,
      listingId: r.listingId,
      channel: r.channel,
      priceMyr: r.priceMyr,
      priceOverrideMyr: r.priceOverrideMyr,
      netPriceUsd: r.providerProduct.netPriceUsd,
    }));
  }

  /**
   * Write new prices, after checking every touched listing still satisfies its
   * channel's price-range limit. All or nothing.
   */
  private async applyPrices(
    tx: Tx,
    vars: VariationPrice[],
    priceOf: (v: VariationPrice) => Decimal,
    reason: PriceChangeReason,
    actor: string,
  ): Promise<number> {
    const changes = vars.map((v) => ({ v, next: priceOf(v) })).filter((c) => !c.next.equals(c.v.priceMyr));
    if (changes.length === 0) return 0;

    const listingIds = [...new Set(changes.map((c) => c.v.listingId))];
    await this.assertListingLimits(tx, listingIds, new Map(changes.map((c) => [c.v.id, c.next])));

    for (const { v, next } of changes) {
      const marketplace = v.channel !== 'WEBSITE';
      await tx.listingVariation.update({
        where: { id: v.id },
        data: { priceMyr: next, ...(marketplace ? { priceSyncStatus: 'PENDING' as const } : {}) },
      });
      await tx.priceChange.create({ data: { variationId: v.id, oldPriceMyr: v.priceMyr, newPriceMyr: next, reason, actor } });
    }
    const pushListings = [...new Set(changes.filter((c) => c.v.channel !== 'WEBSITE').map((c) => c.v.listingId))];
    for (const listingId of pushListings) {
      await this.jobs.enqueue(tx, JobType.PUSH_LISTING_PRICES, { listingId }, { dedupeKey: `push-prices:${listingId}`, rerunIfRunning: true });
    }
    return changes.length;
  }

  private async assertListingLimits(tx: Tx, listingIds: string[], pending: Map<string, Decimal>): Promise<void> {
    const listings = await tx.listing.findMany({
      where: { id: { in: listingIds } },
      include: { variations: { where: { isActive: true }, select: { id: true, priceMyr: true } } },
    });
    const problems = [];
    for (const l of listings) {
      const limit = CHANNEL_POLICIES[l.channel].maxPriceRatio;
      if (!limit) continue;
      const prices = l.variations.map((v) => pending.get(v.id) ?? v.priceMyr);
      const ratio = priceRatio(prices);
      if (ratio.greaterThan(limit)) {
        const others = l.variations.filter((v) => pending.has(v.id) === false).map((v) => v.priceMyr);
        const min = others.length ? others.reduce((a, b) => (b.lessThan(a) ? b : a)) : null;
        const max = others.length ? others.reduce((a, b) => (b.greaterThan(a) ? b : a)) : null;
        problems.push({
          listingId: l.id,
          listing: l.title,
          ratio: ratio.toFixed(2),
          limit: limit.toString(),
          allowedPriceRangeMyr: min && max ? [max.div(limit).toDecimalPlaces(2, Decimal.ROUND_UP).toFixed(2), min.times(limit).toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed(2)] : null,
        });
      }
    }
    if (problems.length) {
      throw new ValidationError(`Price change would break the ${listings[0]?.channel} price-range limit`, problems);
    }
  }
}
