import { Injectable, Logger } from '@nestjs/common';
import { allocate, dec, Decimal, sum, toSen } from '../common/money.js';
import { ConflictError, NotFoundError, RetryableError, ValidationError } from '../common/errors.js';
import type { NormalizedRefund } from '../channels/channel.types.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { EsimUnit, ProviderCreditStatus, UsageAtRefund } from '../generated/prisma/client.js';
import { JobQueue, JobType } from '../jobs/job-queue.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { recomputeOrderStatus } from '../orders/order-status.js';
import { PrismaService, isUniqueViolation, type Tx } from '../prisma/prisma.service.js';

type UnitForRefund = EsimUnit & {
  orderItem: { externalItemId: string | null; unitPriceMyr: Decimal; destinationId: string; sellerSku: string | null; usagePeriodDays: number; productType: string };
};

/**
 * Refunds, per eSIM unit, on every channel.
 *
 * Two money flows are always kept apart:
 *   - buyerRefundMyr: what the BUYER got back (decided by Shopee/Lazada, or by our
 *     admin for the website), posted as BUYER_REFUND;
 *   - providerCreditUsd: what the PROVIDER credited us after a manual request
 *     (no refund API), recorded later by an admin, possibly 0, posted as PROVIDER_CREDIT.
 *
 * A refunded unit becomes REFUNDED: the purchase job skips it, delivery skips it, and
 * the buyer API stops showing its QR. If its purchase was already in flight, the eSIM
 * that arrives later is stored (we need its ICCID to claim the credit) but never sent.
 *
 * Cases from the brief:
 *   1. before activation -> usageAtRefund NOT_PURCHASED / NOT_INSTALLED, full refund
 *   2. after some use     -> IN_USE, partial buyer refund, partial/zero provider credit
 *   3. partial refund     -> lines only for the refunded units; the others stay DELIVERED
 */
@Injectable()
export class RefundService {
  private readonly logger = new Logger(RefundService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly jobs: JobQueue,
  ) {}

  // ---------------------------------------------------------------------------
  //  Website: buyer asks, admin decides
  // ---------------------------------------------------------------------------

  async requestWebsiteRefund(orderId: string, input: { requestId: string; unitIds?: string[]; reason?: string }) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const existing = await tx.refund.findUnique({ where: { channel_externalRefundId: { channel: 'WEBSITE', externalRefundId: input.requestId } } });
        if (existing) return existing;
        await this.prisma.lockRow(tx, 'Order', orderId);
        const order = await tx.order.findUnique({ where: { id: orderId } });
        if (!order || order.channel !== 'WEBSITE') throw new NotFoundError('Website order', orderId);

        const units = await this.refundableUnits(tx, orderId);
        const chosen = input.unitIds ? units.filter((u) => input.unitIds!.includes(u.id)) : units;
        if (input.unitIds && chosen.length !== input.unitIds.length) {
          throw new ValidationError('Some units are unknown, not in this order, or already refunded');
        }
        if (chosen.length === 0) throw new ValidationError('Nothing left to refund on this order');

        const paid = await this.paidPerUnit(tx, orderId, order.buyerPaidMyr);
        const lines = chosen.map((u) => {
          const usage = classifyUsage(u);
          const s = suggestBuyerRefund(u, usage, new Date(), paid.get(u.id));
          return { unitId: u.id, usageAtRefund: usage, buyerRefundMyr: s.amount, providerCreditStatus: creditStatusFor(usage), note: s.rationale };
        });
        return tx.refund.create({
          data: {
            orderId,
            channel: 'WEBSITE',
            externalRefundId: input.requestId,
            origin: 'WEBSITE_BUYER',
            status: 'REQUESTED',
            reason: input.reason ?? null,
            buyerRefundTotalMyr: sum(lines.map((l) => l.buyerRefundMyr)),
            requestedAt: new Date(),
            lines: { create: lines },
          },
        });
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        // Same requestId raced, or a unit got an active refund line concurrently.
        const r = await this.prisma.refund.findUnique({ where: { channel_externalRefundId: { channel: 'WEBSITE', externalRefundId: input.requestId } } });
        if (r) return r;
        throw new ConflictError('A unit in this request is already being refunded');
      }
      throw e;
    }
  }

  /**
   * What the buyer actually paid for each unit of a website order: the amount paid spread
   * over the units by list price, as the ledger spreads the discount. With no discount it
   * is the list price.
   */
  private async paidPerUnit(tx: Tx, orderId: string, buyerPaidMyr: Decimal): Promise<Map<string, Decimal>> {
    const units = await tx.esimUnit.findMany({ where: { orderId }, include: { orderItem: { select: { unitPriceMyr: true } } }, orderBy: { channelOrderNo: 'asc' } });
    const shares = allocate(buyerPaidMyr, units.map((u) => u.orderItem.unitPriceMyr));
    return new Map(units.map((u, i) => [u.id, Decimal.min(shares[i]!, u.orderItem.unitPriceMyr)]));
  }

  /** Admin approves (optionally adjusting per-unit buyer amounts) or rejects a website refund. */
  async decide(refundId: string, input: { approve: boolean; lines?: { lineId: string; buyerRefundMyr: string }[]; note?: string }, actor: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.prisma.lockRow(tx, 'Refund', refundId);
      const refund = await tx.refund.findUnique({
        where: { id: refundId },
        include: { order: true, lines: { include: { unit: { include: { orderItem: true } } } } },
      });
      if (!refund) throw new NotFoundError('Refund', refundId);
      const target = input.approve ? 'COMPLETED' : 'REJECTED';
      if (refund.status === target) return refund; // idempotent re-submit
      if (refund.status !== 'REQUESTED') throw new ConflictError(`Refund is already ${refund.status}`);

      if (!input.approve) {
        await tx.refundLine.updateMany({ where: { refundId }, data: { status: 'VOID' } });
        await tx.refund.update({ where: { id: refundId }, data: { status: 'REJECTED', decidedAt: new Date(), decidedBy: actor } });
        for (const l of refund.lines) {
          if (l.unit.status === 'ISSUED') await this.jobs.enqueue(tx, JobType.DELIVER_ESIM, { unitId: l.unitId }, { dedupeKey: `deliver:${l.unitId}` });
        }
        await tx.auditLog.create({ data: { actor, action: 'refund.reject', entity: 'Refund', entityId: refundId, after: { note: input.note ?? null } } });
        return tx.refund.findUniqueOrThrow({ where: { id: refundId } });
      }

      // A unit's refund can never exceed what the buyer paid for it (after any discount).
      const paid = await this.paidPerUnit(tx, refund.orderId, refund.order.buyerPaidMyr);
      const overrides = new Map((input.lines ?? []).map((l) => [l.lineId, toSen(l.buyerRefundMyr)]));
      for (const [lineId, amount] of overrides) {
        const line = refund.lines.find((l) => l.id === lineId);
        if (!line) throw new ValidationError(`Line ${lineId} is not part of refund ${refundId}`);
        const max = paid.get(line.unitId) ?? line.unit.orderItem.unitPriceMyr;
        if (amount.isNegative() || amount.greaterThan(max)) {
          throw new ValidationError(`Buyer refund for ${line.unit.channelOrderNo} must be between 0 and ${max.toFixed(2)} (what the buyer paid for it)`);
        }
      }
      let total = dec(0);
      for (const l of refund.lines) {
        const amount = overrides.get(l.id) ?? l.buyerRefundMyr;
        total = total.plus(amount);
        await tx.refundLine.update({ where: { id: l.id }, data: { buyerRefundMyr: amount } });
        await this.revokeUnit(tx, l.unit);
        await this.ledger.post(tx, [{
          orderId: refund.orderId, orderItemId: l.unit.orderItemId, unitId: l.unitId, refundLineId: l.id,
          channel: 'WEBSITE', destinationId: l.unit.orderItem.destinationId, kind: 'BUYER_REFUND', source: 'WEBSITE_PAYMENT',
          sourceRef: `website-refund:${l.id}`, amount: amount.negated(), currency: 'MYR', fxRateToMyr: 1, occurredAt: new Date(),
          description: `Refund to buyer (${l.usageAtRefund})`,
        }]);
      }
      await tx.refund.update({ where: { id: refundId }, data: { status: 'COMPLETED', buyerRefundTotalMyr: total, decidedAt: new Date(), decidedBy: actor } });
      await recomputeOrderStatus(tx, refund.orderId);
      await tx.auditLog.create({ data: { actor, action: 'refund.approve', entity: 'Refund', entityId: refundId, after: { total: total.toFixed(2), note: input.note ?? null } } });
      // Payment gateway refund (stub): would be called with idempotency key = refund id.
      this.logger.log(`website refund ${refund.externalRefundId}: MYR ${total.toFixed(2)} to buyer via payment gateway (stub)`);
      return tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    });
  }

  // ---------------------------------------------------------------------------
  //  Shopee / Lazada: the marketplace has already decided and refunded the buyer
  // ---------------------------------------------------------------------------

  async recordMarketplaceRefund(n: NormalizedRefund): Promise<{ refundId: string | null; created: boolean }> {
    if (!n.completed) return { refundId: null, created: false }; // only act on money actually returned
    const order = await this.prisma.order.findUnique({ where: { channel_externalOrderId: { channel: n.channel, externalOrderId: n.externalOrderId } } });
    if (!order) {
      if (n.origin.endsWith('CANCELLATION')) return { refundId: null, created: false }; // cancelled before we ever saw it paid
      throw new RetryableError(`refund ${n.externalRefundId} for order ${n.externalOrderId} that is not ingested yet`);
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const existing = await tx.refund.findUnique({ where: { channel_externalRefundId: { channel: n.channel, externalRefundId: n.externalRefundId } } });
        if (existing) return { refundId: existing.id, created: false };
        await this.prisma.lockRow(tx, 'Order', order.id);

        const units = this.selectUnits(await this.refundableUnits(tx, order.id), n);
        const amounts = allocate(n.buyerRefundMyr, units.map((u) => u.orderItem.unitPriceMyr));
        const refund = await tx.refund.create({
          data: {
            orderId: order.id,
            channel: n.channel,
            externalRefundId: n.externalRefundId,
            origin: n.origin,
            status: 'COMPLETED',
            reason: n.reason ?? null,
            buyerRefundTotalMyr: toSen(n.buyerRefundMyr),
            requestedAt: n.requestedAt,
            decidedAt: new Date(),
            decidedBy: n.channel,
            raw: (n.raw ?? null) as Prisma.InputJsonValue,
          },
        });
        for (const [i, u] of units.entries()) {
          const usage = classifyUsage(u);
          const line = await tx.refundLine.create({
            data: { refundId: refund.id, unitId: u.id, usageAtRefund: usage, buyerRefundMyr: amounts[i]!, providerCreditStatus: creditStatusFor(usage) },
          });
          await this.revokeUnit(tx, u);
          // Estimate until the marketplace settlement (escrow / finance) replaces it.
          await this.ledger.post(tx, [{
            orderId: order.id, orderItemId: u.orderItemId, unitId: u.id, refundLineId: line.id, channel: n.channel,
            destinationId: u.orderItem.destinationId, kind: 'BUYER_REFUND', source: 'ESTIMATE', sourceRef: `est-refund:${line.id}`,
            amount: amounts[i]!.negated(), currency: 'MYR', fxRateToMyr: 1, occurredAt: n.requestedAt, description: `${n.origin} ${n.externalRefundId}`,
          }]);
        }
        if (units.length === 0) this.logger.warn(`${n.channel} refund ${n.externalRefundId}: no refundable units left on ${order.orderNumber}`);
        await recomputeOrderStatus(tx, order.id);
        await this.jobs.enqueue(tx, JobType.SYNC_SETTLEMENT, { orderId: order.id }, { dedupeKey: `settlement:${order.id}`, rerunIfRunning: true, maxAttempts: 40 });
        this.logger.log(`${n.channel} refund ${n.externalRefundId}: ${units.length} eSIM(s) revoked on ${order.orderNumber}`);
        return { refundId: refund.id, created: true };
      });
    } catch (e) {
      if (isUniqueViolation(e)) return { refundId: null, created: false };
      throw e;
    }
  }

  // ---------------------------------------------------------------------------
  //  Provider credit (manual, after asking provider support)
  // ---------------------------------------------------------------------------

  async recordProviderCredit(lineId: string, input: { amountUsd: string; ticketRef?: string; note?: string }, actor: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.prisma.lockRow(tx, 'RefundLine', lineId);
      const line = await tx.refundLine.findUnique({ where: { id: lineId }, include: { unit: { include: { order: true, orderItem: true } }, refund: true } });
      if (!line || line.status !== 'ACTIVE') throw new NotFoundError('Active refund line', lineId);
      const amount = toSen(input.amountUsd);
      if (line.providerCreditStatus === 'RECORDED') {
        if (line.providerCreditUsd?.equals(amount)) return line;
        throw new ConflictError(`Provider credit already recorded as USD ${line.providerCreditUsd?.toFixed(2)}`);
      }
      if (line.refund.status !== 'COMPLETED') throw new ConflictError('Refund is not completed yet');
      const cost = line.unit.costUsd ?? dec(0);
      if (amount.isNegative() || amount.greaterThan(cost)) throw new ValidationError(`Provider credit must be between 0 and the eSIM cost (USD ${cost.toFixed(2)})`);
      if (line.providerCreditStatus === 'NOT_REQUIRED' && amount.greaterThan(0)) throw new ValidationError('This eSIM was never bought; there is nothing to credit');

      const updated = await tx.refundLine.update({
        where: { id: lineId },
        data: { providerCreditStatus: 'RECORDED', providerCreditUsd: amount, providerTicketRef: input.ticketRef ?? null, providerCreditRecordedAt: new Date(), providerCreditRecordedBy: actor, note: input.note ?? line.note },
      });
      if (amount.greaterThan(0)) {
        await this.ledger.post(tx, [{
          orderId: line.unit.orderId, orderItemId: line.unit.orderItemId, unitId: line.unitId, refundLineId: line.id,
          channel: line.unit.order.channel, destinationId: line.unit.orderItem.destinationId, kind: 'PROVIDER_CREDIT', source: 'ADMIN',
          sourceRef: `provider-credit:${line.id}`, amount, currency: 'USD', fxRateToMyr: line.unit.order.usdToMyr, occurredAt: new Date(),
          description: `Provider credit for ${line.unit.iccid ?? line.unit.channelOrderNo}${input.ticketRef ? ` (ticket ${input.ticketRef})` : ''}`,
        }]);
      }
      await tx.auditLog.create({ data: { actor, action: 'refund.providerCredit', entity: 'RefundLine', entityId: lineId, after: { amountUsd: amount.toFixed(2), ticketRef: input.ticketRef ?? null } } });
      return updated;
    });
  }

  /** Admin work list: refunded eSIMs we still have to claim from the provider. */
  async pendingProviderCredits() {
    const lines = await this.prisma.refundLine.findMany({
      where: { status: 'ACTIVE', providerCreditStatus: 'PENDING', refund: { status: 'COMPLETED' } },
      include: { unit: { include: { order: { select: { orderNumber: true, channel: true } }, orderItem: { select: { productCode: true } } } }, refund: true },
      orderBy: { createdAt: 'asc' },
    });
    return lines.map((l) => ({
      refundLineId: l.id, orderNumber: l.unit.order.orderNumber, channel: l.unit.order.channel, refund: l.refund.externalRefundId,
      providerOrderNo: l.unit.providerOrderNo, iccid: l.unit.iccid, productCode: l.unit.orderItem.productCode,
      costUsd: l.unit.costUsd?.toFixed(2) ?? null, usageAtRefund: l.usageAtRefund, buyerRefundMyr: l.buyerRefundMyr.toFixed(2), since: l.createdAt,
    }));
  }

  // ---------------------------------------------------------------------------

  private async refundableUnits(tx: Tx, orderId: string): Promise<UnitForRefund[]> {
    const units = await tx.esimUnit.findMany({
      where: { orderId, refundLines: { none: { status: 'ACTIVE' } }, status: { notIn: ['REFUNDED', 'CANCELLED'] } },
      include: {
        orderItem: {
          include: { providerProduct: { select: { usagePeriodDays: true, productType: true } }, variation: { select: { sellerSku: true } } },
        },
      },
      orderBy: [{ orderItemId: 'asc' }, { unitNo: 'asc' }],
    });
    return units.map(({ orderItem: oi, ...u }) => ({
      ...u,
      orderItem: {
        externalItemId: oi.externalItemId,
        unitPriceMyr: oi.unitPriceMyr,
        destinationId: oi.destinationId,
        sellerSku: oi.variation?.sellerSku ?? null,
        usagePeriodDays: oi.providerProduct.usagePeriodDays,
        productType: oi.providerProduct.productType,
      },
    }));
  }

  /**
   * Which units a marketplace refund covers. A marketplace refunds "1 of item X", not
   * a particular ICCID, so we pick the unit that hurts least and recovers most:
   * not bought yet > bought but not delivered > delivered but never installed >
   * installed > in use; latest first within a rank.
   */
  private selectUnits(units: UnitForRefund[], n: NormalizedRefund): UnitForRefund[] {
    const scope = n.scope;
    if (scope.kind === 'ALL') return units;
    if (scope.kind === 'UNITS') return units.filter((u) => u.externalLineRef && scope.unitRefs.includes(u.externalLineRef));
    const picked: UnitForRefund[] = [];
    for (const want of scope.items) {
      const candidates = units
        .filter((u) => !picked.includes(u))
        .filter((u) => (want.externalItemId && u.orderItem.externalItemId === want.externalItemId) || (want.sellerSku && u.orderItem.sellerSku === want.sellerSku))
        .sort((a, b) => USAGE_RANK[classifyUsage(a)] - USAGE_RANK[classifyUsage(b)] || b.unitNo - a.unitNo);
      picked.push(...candidates.slice(0, want.quantity));
    }
    return picked;
  }

  private async revokeUnit(tx: Tx, unit: { id: string; status: string }): Promise<void> {
    await this.prisma.lockRow(tx, 'EsimUnit', unit.id);
    await tx.esimUnit.update({ where: { id: unit.id }, data: { status: 'REFUNDED', revokedAt: new Date() } });
  }
}

const USAGE_RANK: Record<UsageAtRefund, number> = {
  NOT_PURCHASED: 0, NOT_INSTALLED: 1, INSTALLED_NOT_ACTIVATED: 2, UNKNOWN: 3, IN_USE: 4, USED_UP_OR_EXPIRED: 5,
};

/** What state the eSIM was in, from provider webhooks (eventType 4/5) we have stored. */
export function classifyUsage(u: Pick<EsimUnit, 'iccid' | 'providerStatus' | 'profileState' | 'activatedAt'>): UsageAtRefund {
  if (!u.iccid) return 'NOT_PURCHASED';
  const ps = u.providerStatus ?? 'NOTACTIVE';
  if (['USED', 'EXPIRED', 'TERMINATION'].includes(ps)) return 'USED_UP_OR_EXPIRED';
  if (['ACTIVATED', 'INUSE'].includes(ps) || u.activatedAt) return 'IN_USE';
  const profile = u.profileState ?? 'Released';
  if (['Installed', 'Enabled', 'Disabled', 'Downloaded'].includes(profile)) return 'INSTALLED_NOT_ACTIVATED';
  if (ps === 'NOTACTIVE' && profile === 'Released') return 'NOT_INSTALLED';
  return 'UNKNOWN';
}

function creditStatusFor(usage: UsageAtRefund): ProviderCreditStatus {
  return usage === 'NOT_PURCHASED' ? 'NOT_REQUIRED' : 'PENDING';
}

/**
 * Website refund policy (a suggestion the admin can change before approving):
 *  - never bought / never installed / installed but not activated -> full price
 *  - day pass in use -> unused whole days, pro rata
 *  - data plan in use, used up, expired, unknown -> 0 (admin decides, e.g. from usage)
 */
/** `paidMyr`: what the buyer paid for this unit (after discounts); defaults to the list price. */
export function suggestBuyerRefund(u: UnitForRefund, usage: UsageAtRefund, now = new Date(), paidMyr?: Decimal): { amount: Decimal; rationale: string } {
  const price = paidMyr ?? u.orderItem.unitPriceMyr;
  switch (usage) {
    case 'NOT_PURCHASED':
    case 'NOT_INSTALLED':
    case 'INSTALLED_NOT_ACTIVATED':
      return { amount: price, rationale: `${usage}: full refund` };
    case 'IN_USE': {
      const days = u.orderItem.usagePeriodDays ?? 0;
      if (u.orderItem.productType === 'DAILY_PACK' && u.activatedAt && days > 0) {
        const used = Math.min(days, Math.ceil((now.getTime() - u.activatedAt.getTime()) / 86_400_000));
        const amount = toSen(price.times(days - used).div(days));
        return { amount, rationale: `IN_USE day pass: ${days - used} of ${days} days unused, pro rata` };
      }
      return { amount: dec(0), rationale: 'IN_USE data plan: admin to decide from usage' };
    }
    default:
      return { amount: dec(0), rationale: `${usage}: no refund by default` };
  }
}
