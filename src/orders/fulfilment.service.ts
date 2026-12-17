import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AppConfig } from '../config/app-config.js';
import { NotFoundError, RetryableError } from '../common/errors.js';
import { JobQueue, JobType } from '../jobs/job-queue.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { PrismaService, isUniqueViolation } from '../prisma/prisma.service.js';
import { ESIM_PROVIDER, ProviderError, type EsimProvider } from '../provider/provider.types.js';
import { MetricsService } from '../observability/metrics.service.js';
import { ProviderAccountService } from '../safeguards/provider-account.service.js';
import { recomputeOrderStatus } from './order-status.js';

export interface IssuedEsim {
  orderNo: string;
  iccid: string;
  qrCode: string;
  imsi?: string;
  msisdn?: string;
  latestActivationTime?: string;
}

export type ApplyResult = 'ISSUED' | 'DUPLICATE' | 'ISSUED_AFTER_REFUND' | 'EXTRA_ESIM' | 'UNKNOWN_ORDER';

const RECONCILE_AFTER_MS = 15 * 60_000;

/**
 * Buys eSIMs from the provider: one provider order per EsimUnit.
 *
 * The no-duplicate guarantees, from the outside in:
 *  1. Order (channel, externalOrderId) is unique -> one set of units per order.
 *  2. One PURCHASE_ESIM job per unit (dedupe key) and the job re-checks unit status
 *     under a row lock before doing anything.
 *  3. The purchase intent (PurchaseAttempt + its idempotencyKey) is COMMITTED before
 *     the HTTP call. A timeout or crash is retried with the same key, which the
 *     provider uses to return the same order instead of selling a second eSIM.
 *  4. A partial unique index allows only one live (non-FAILED) attempt per unit, so
 *     even two racing workers cannot open two purchases.
 *  5. Webhook handling is keyed by idempotencyKey/ICCID and is a no-op the second time.
 * Network I/O never happens inside a DB transaction (no locks held across the wire).
 */
@Injectable()
export class FulfilmentService implements OnModuleInit {
  private readonly logger = new Logger(FulfilmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobQueue,
    private readonly ledger: LedgerService,
    private readonly config: AppConfig,
    private readonly account: ProviderAccountService,
    private readonly metrics: MetricsService,
    @Inject(ESIM_PROVIDER) private readonly provider: EsimProvider,
  ) {}

  onModuleInit(): void {
    this.jobs.register(JobType.PURCHASE_ESIM, (p) => this.purchase(String(p.unitId)));
    this.jobs.register(JobType.RECONCILE_PURCHASE, (p) => this.reconcile(String(p.unitId)));
  }

  async purchase(unitId: string): Promise<void> {
    // Circuit breaker: while the provider account is empty, wait instead of failing.
    await this.account.assertPurchasingAllowed();
    const intent = await this.openIntent(unitId);
    if (!intent) return;

    try {
      const { orderNo } = await this.provider.createOrder({
        productCode: intent.productCode,
        channelOrderNo: intent.channelOrderNo,
        idempotencyKey: intent.idempotencyKey,
      });
      this.metrics.providerCreates.inc({ outcome: 'accepted' });
      await this.markAccepted(intent.attemptId, unitId, orderNo);
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e; // unknown failure: retry, same key
      this.metrics.providerCreates.inc({ outcome: e.kind === 'business' ? 'refused' : e.kind === 'stillProcessing' ? 'still_processing' : 'transient' });
      if (e.kind === 'transient' || e.kind === 'auth') {
        throw new RetryableError(`provider create failed transiently, will resend key ${intent.idempotencyKey}: ${e.message}`);
      }
      if (e.kind === 'stillProcessing') {
        await this.markAccepted(intent.attemptId, unitId, null);
        return;
      }
      const { retryInMs } = await this.failAttempt({ attemptId: intent.attemptId }, e.subCode ?? e.code ?? 'UNKNOWN', e.message, e.retryLater, { inPurchaseJob: true });
      // This job is the unit's purchase job: reschedule it rather than enqueue a twin
      // (the twin would be coalesced away by the dedupe key of this very job).
      if (retryInMs !== null) throw new RetryableError(`provider refused (${e.subCode ?? e.code}); new attempt with a new key`, retryInMs);
    }
  }

  /** Phase 1 (short transaction): decide whether to call the provider and with which key. */
  private async openIntent(unitId: string) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.prisma.lockRow(tx, 'EsimUnit', unitId);
        const unit = await tx.esimUnit.findUnique({
          where: { id: unitId },
          include: { orderItem: true, attempts: { orderBy: { attemptNo: 'asc' } } },
        });
        if (!unit || (unit.status !== 'PENDING' && unit.status !== 'PURCHASING')) return null;

        let attempt = unit.attempts.find((a) => a.status !== 'FAILED');
        if (attempt && attempt.status !== 'CREATED') return null; // accepted: the webhook will finish it
        if (!attempt) {
          const attemptNo = unit.attempts.length + 1;
          if (attemptsSinceReset(unit) + 1 > this.config.env.PURCHASE_MAX_ATTEMPTS) {
            await tx.esimUnit.update({ where: { id: unitId }, data: { status: 'FAILED', failureMessage: 'max purchase attempts reached' } });
            await tx.order.update({ where: { id: unit.orderId }, data: { needsAttention: true, attentionReason: 'eSIM purchase gave up after max attempts' } });
            await recomputeOrderStatus(tx, unit.orderId);
            return null;
          }
          attempt = await tx.purchaseAttempt.create({ data: { unitId, attemptNo, idempotencyKey: randomUUID() } });
        }
        await tx.purchaseAttempt.update({ where: { id: attempt.id }, data: { requestCount: { increment: 1 } } });
        if (unit.status === 'PENDING') {
          await tx.esimUnit.update({ where: { id: unitId }, data: { status: 'PURCHASING' } });
          await recomputeOrderStatus(tx, unit.orderId);
        }
        return {
          attemptId: attempt.id,
          idempotencyKey: attempt.idempotencyKey,
          productCode: unit.orderItem.productCode,
          channelOrderNo: unit.channelOrderNo,
        };
      });
    } catch (e) {
      if (isUniqueViolation(e)) return null; // another worker opened the live attempt first
      throw e;
    }
  }

  private async markAccepted(attemptId: string, unitId: string, orderNo: string | null): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // The webhook may already have arrived and marked the attempt SUCCEEDED: only move CREATED.
      await tx.purchaseAttempt.updateMany({ where: { id: attemptId, status: 'CREATED' }, data: { status: 'ACCEPTED', providerOrderNo: orderNo } });
      // Safety net if the provider's webhook never reaches us.
      await this.jobs.enqueue(tx, JobType.RECONCILE_PURCHASE, { unitId }, { dedupeKey: `reconcile:${attemptId}`, runAt: new Date(Date.now() + RECONCILE_AFTER_MS), maxAttempts: 20 });
    });
  }

  /**
   * Provider issued the eSIM (webhook eventType=1 success, or found by reconciliation).
   * Idempotent: the same ICCID for the same unit is a no-op.
   */
  async applyIssued(ref: { idempotencyKey?: string; channelOrderNo?: string }, esim: IssuedEsim): Promise<ApplyResult> {
    return this.prisma.$transaction(async (tx) => {
      const attempt = ref.idempotencyKey ? await tx.purchaseAttempt.findUnique({ where: { idempotencyKey: ref.idempotencyKey } }) : null;
      const unitId =
        attempt?.unitId ??
        (ref.channelOrderNo ? (await tx.esimUnit.findUnique({ where: { channelOrderNo: ref.channelOrderNo }, select: { id: true } }))?.id : undefined);
      if (!unitId) return 'UNKNOWN_ORDER';

      await this.prisma.lockRow(tx, 'EsimUnit', unitId);
      const unit = await tx.esimUnit.findUniqueOrThrow({
        where: { id: unitId },
        include: { order: true, orderItem: true, attempts: true, refundLines: { where: { status: 'ACTIVE' } } },
      });

      if (unit.iccid === esim.iccid) return 'DUPLICATE';

      const otherLive = unit.attempts.find((a) => a.id !== attempt?.id && a.status !== 'FAILED');
      if (unit.iccid || (attempt?.status === 'FAILED' && otherLive)) {
        // A second eSIM for one unit. Cannot happen with a well-behaved provider; if it
        // does, we were charged for it: book the cost and flag it for a provider refund.
        await this.ledger.post(tx, [this.costEntry(unit, `provider-cost:extra:${esim.iccid}`, `Extra eSIM ${esim.iccid} (to be refunded by provider)`)]);
        await tx.order.update({ where: { id: unit.orderId }, data: { needsAttention: true, attentionReason: `Provider issued an extra eSIM ${esim.iccid} for ${unit.channelOrderNo}; ask provider to refund it` } });
        this.logger.error(`extra eSIM ${esim.iccid} for unit ${unit.id}`);
        return 'EXTRA_ESIM';
      }

      if (attempt) {
        await tx.purchaseAttempt.update({ where: { id: attempt.id }, data: { status: 'SUCCEEDED', providerOrderNo: esim.orderNo, completedAt: new Date() } });
      }
      const refunded = unit.status === 'REFUNDED' || unit.status === 'CANCELLED';
      await tx.esimUnit.update({
        where: { id: unit.id },
        data: {
          status: refunded ? unit.status : 'ISSUED',
          providerOrderNo: esim.orderNo,
          iccid: esim.iccid,
          qrCode: esim.qrCode,
          imsi: esim.imsi ?? null,
          msisdn: esim.msisdn ?? null,
          latestActivationAt: esim.latestActivationTime ? new Date(esim.latestActivationTime) : null,
          issuedAt: new Date(),
          costUsd: unit.orderItem.unitCostUsd,
          failureCode: null,
          failureMessage: null,
        },
      });
      await this.ledger.post(tx, [this.costEntry(unit, `provider-cost:${unit.id}`, `eSIM ${esim.iccid}`)]);

      if (refunded) {
        // Refunded while the purchase was in flight: never deliver, and we now have
        // something to claim back from the provider.
        await tx.refundLine.updateMany({
          where: { unitId: unit.id, status: 'ACTIVE', providerCreditStatus: 'NOT_REQUIRED' },
          data: { providerCreditStatus: 'PENDING', usageAtRefund: 'NOT_INSTALLED' },
        });
        await tx.order.update({ where: { id: unit.orderId }, data: { needsAttention: true, attentionReason: `eSIM ${esim.iccid} issued after refund; request provider credit` } });
        await recomputeOrderStatus(tx, unit.orderId);
        return 'ISSUED_AFTER_REFUND';
      }
      await this.jobs.enqueue(tx, JobType.DELIVER_ESIM, { unitId: unit.id }, { dedupeKey: `deliver:${unit.id}` });
      await recomputeOrderStatus(tx, unit.orderId);
      this.metrics.orderToEsimSeconds.observe((Date.now() - unit.createdAt.getTime()) / 1000);
      return 'ISSUED';
    });
  }

  /**
   * A purchase attempt definitively failed (create returned a business error, or the
   * webhook reported an issue failure). Retry with a NEW key if the failure is
   * temporary on the provider side, otherwise give the unit up.
   */
  async failAttempt(
    ref: { attemptId?: string; idempotencyKey?: string },
    code: string,
    message: string,
    retryLater: boolean,
    opts: { inPurchaseJob?: boolean } = {},
  ): Promise<{ retryInMs: number | null }> {
    return this.prisma.$transaction(async (tx) => {
      const attempt = ref.attemptId
        ? await tx.purchaseAttempt.findUnique({ where: { id: ref.attemptId } })
        : await tx.purchaseAttempt.findUnique({ where: { idempotencyKey: ref.idempotencyKey ?? '' } });
      if (!attempt) return { retryInMs: null };
      await this.prisma.lockRow(tx, 'EsimUnit', attempt.unitId);
      const fresh = await tx.purchaseAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      if (fresh.status === 'FAILED' || fresh.status === 'SUCCEEDED') return { retryInMs: null }; // already handled

      await tx.purchaseAttempt.update({ where: { id: attempt.id }, data: { status: 'FAILED', errorCode: code, errorMessage: message.slice(0, 500), completedAt: new Date() } });
      const unit = await tx.esimUnit.findUniqueOrThrow({ where: { id: attempt.unitId }, include: { attempts: true } });

      if (unit.status !== 'PURCHASING' && unit.status !== 'PENDING') return { retryInMs: null }; // refunded meanwhile: nothing more to do

      const canRetry = retryLater && attemptsSinceReset(unit) < this.config.env.PURCHASE_MAX_ATTEMPTS;
      await tx.esimUnit.update({
        where: { id: unit.id },
        data: { status: canRetry ? 'PENDING' : 'FAILED', failureCode: code, failureMessage: message.slice(0, 500) },
      });
      const delay = Math.min(60_000 * attempt.attemptNo ** 2, 30 * 60_000);
      if (canRetry && !opts.inPurchaseJob) {
        await this.jobs.enqueue(tx, JobType.PURCHASE_ESIM, { unitId: unit.id }, { dedupeKey: `purchase:${unit.id}`, runAt: new Date(Date.now() + delay) });
      }
      if (!canRetry || code === '4010') {
        await tx.order.update({
          where: { id: unit.orderId },
          data: { needsAttention: true, attentionReason: code === '4010' ? 'Provider balance too low: top up the provider account' : `eSIM could not be issued (provider ${code}: ${message})`.slice(0, 500) },
        });
      }
      if (code === '4010') await this.account.pause(tx, `provider balance too low (4010) while buying ${unit.channelOrderNo}`);
      await recomputeOrderStatus(tx, unit.orderId);
      this.logger.warn(`purchase attempt ${attempt.attemptNo} for ${unit.channelOrderNo} failed (${code}); ${canRetry ? 'retrying with a new key' : 'giving up'}`);
      return { retryInMs: canRetry ? delay : null };
    });
  }

  /** Webhook never came: ask the provider directly. */
  async reconcile(unitId: string): Promise<void> {
    const unit = await this.prisma.esimUnit.findUnique({ where: { id: unitId }, include: { attempts: true } });
    if (!unit || unit.status !== 'PURCHASING') return;
    const live = unit.attempts.find((a) => a.status === 'ACCEPTED' || a.status === 'CREATED');
    if (!live) return;
    const orders = await this.provider.findOrders({ channelOrderNo: unit.channelOrderNo });
    const issued = orders.find((o) => o.qrCode && o.cardInfo?.iccid && (!live.providerOrderNo || o.orderNo === live.providerOrderNo));
    if (!issued) throw new RetryableError(`provider has not issued ${unit.channelOrderNo} yet`, 10 * 60_000);
    await this.applyIssued(
      { idempotencyKey: live.idempotencyKey },
      { orderNo: issued.orderNo, iccid: issued.cardInfo!.iccid!, qrCode: issued.qrCode!, imsi: issued.cardInfo?.imsi, msisdn: issued.cardInfo?.msisdn, latestActivationTime: issued.latestActivationTime },
    );
  }

  /** Admin: put FAILED units of an order back in the queue (e.g. after a balance top-up). */
  async retryFailed(orderId: string, actor: string): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      if (!(await tx.order.findUnique({ where: { id: orderId }, select: { id: true } }))) throw new NotFoundError('Order', orderId);
      const units = await tx.esimUnit.findMany({ where: { orderId, status: 'FAILED' } });
      if (units.length === 0) return 0; // nothing to retry: change nothing
      for (const u of units) {
        await tx.esimUnit.update({ where: { id: u.id }, data: { status: 'PENDING', retryResetAt: new Date() } });
        await this.jobs.enqueue(tx, JobType.PURCHASE_ESIM, { unitId: u.id }, { dedupeKey: `purchase:${u.id}` });
      }
      await tx.order.update({ where: { id: orderId }, data: { needsAttention: false, attentionReason: null } });
      await tx.auditLog.create({ data: { actor, action: 'order.retryFailed', entity: 'Order', entityId: orderId, after: { units: units.length } } });
      await recomputeOrderStatus(tx, orderId);
      return units.length;
    });
  }

  private costEntry(
    unit: { id: string; orderId: string; orderItemId: string; order: { channel: 'WEBSITE' | 'SHOPEE' | 'LAZADA'; usdToMyr: { toString(): string } }; orderItem: { unitCostUsd: { negated(): unknown; toString(): string }; destinationId: string } },
    sourceRef: string,
    description: string,
  ) {
    return {
      orderId: unit.orderId,
      orderItemId: unit.orderItemId,
      unitId: unit.id,
      channel: unit.order.channel,
      destinationId: unit.orderItem.destinationId,
      kind: 'PROVIDER_COST' as const,
      source: 'PROVIDER' as const,
      sourceRef,
      amount: `-${unit.orderItem.unitCostUsd.toString()}`,
      currency: 'USD' as const,
      fxRateToMyr: unit.order.usdToMyr.toString(),
      occurredAt: new Date(),
      description,
    };
  }
}

function attemptsSinceReset(unit: { retryResetAt: Date | null; attempts: { createdAt: Date }[] }): number {
  return unit.attempts.filter((a) => !unit.retryResetAt || a.createdAt > unit.retryResetAt).length;
}
