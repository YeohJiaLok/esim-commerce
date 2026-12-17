import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AppConfig } from '../config/app-config.js';
import { DomainError, PermanentError, RetryableError } from '../common/errors.js';
import type { Prisma } from '../generated/prisma/client.js';
import { JobQueue, JobType } from '../jobs/job-queue.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { OrderIngestionService } from '../orders/order-ingestion.service.js';
import { PrismaService, isUniqueViolation } from '../prisma/prisma.service.js';
import { RefundService } from '../refunds/refund.service.js';
import { MARKETPLACE_ADAPTERS, type MarketplaceAdapters, type NormalizedRefund } from './channel.types.js';

type Marketplace = 'SHOPEE' | 'LAZADA';
const POLL_INTERVAL_MS = 5 * 60_000;
/** Re-read a little of the previous window: pushes and polls may overlap, ingestion is idempotent. */
const POLL_OVERLAP_MS = 10 * 60_000;
const SETTLEMENT_RETRY_MS = 6 * 3600_000;

/**
 * Marketplace -> our system. Push AND poll, on purpose:
 *  - push (webhook) gives low latency: the buyer gets the eSIM within seconds;
 *  - poll (every 5 min, overlapping windows) is the safety net for pushes that were
 *    lost, rejected during a deploy, or never sent (Shopee returns have no push we rely on).
 * Both paths end in the same idempotent operations (ingest order / record refund), so
 * receiving something twice is harmless. A push is only a hint: we always re-read
 * the order/refund from the API before acting.
 */
@Injectable()
export class ChannelSyncService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ChannelSyncService.name);
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobQueue,
    private readonly ingestion: OrderIngestionService,
    private readonly refunds: RefundService,
    private readonly ledger: LedgerService,
    private readonly config: AppConfig,
    @Inject(MARKETPLACE_ADAPTERS) private readonly adapters: MarketplaceAdapters,
  ) {}

  onModuleInit(): void {
    this.jobs.register(JobType.PROCESS_MARKETPLACE_EVENT, (p) => this.processEvent(String(p.eventId)));
    this.jobs.register(JobType.SYNC_MARKETPLACE_ORDER, async (p) => void (await this.syncOrder(p.channel as Marketplace, String(p.externalOrderId))));
    this.jobs.register(JobType.SYNC_MARKETPLACE_REFUND, (p) =>
      this.syncRefund(p.channel as Marketplace, String(p.externalOrderId), String(p.externalRefundId)),
    );
    this.jobs.register(JobType.SYNC_SETTLEMENT, (p) => this.syncSettlement(String(p.orderId)));
  }

  onApplicationBootstrap(): void {
    if (!this.config.env.MARKETPLACE_POLL_ENABLED || !this.config.env.JOB_WORKER_ENABLED) return;
    this.timer = setInterval(() => void this.pollAll().catch((e) => this.logger.error(`poll failed: ${(e as Error).message}`)), POLL_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // ---- push ---------------------------------------------------------------

  /** Verify, store once, enqueue. Returns false on a bad signature. */
  async receivePush(channel: Marketplace, rawBody: Buffer, headers: Record<string, string | undefined>): Promise<boolean> {
    const adapter = this.adapters[channel];
    if (!adapter.verifyPush(rawBody, headers)) {
      this.logger.warn(`${channel} push with invalid signature rejected`);
      return false;
    }
    const body = JSON.parse(rawBody.toString('utf8')) as unknown;
    const parsed = adapter.parsePush(body);
    try {
      await this.prisma.$transaction(async (tx) => {
        const event = await tx.inboundEvent.create({
          data: { source: channel, eventType: parsed.eventType, dedupeKey: parsed.dedupeKey, payload: body as Prisma.InputJsonValue, status: parsed.events.length ? 'RECEIVED' : 'IGNORED' },
        });
        if (parsed.events.length) await this.jobs.enqueue(tx, JobType.PROCESS_MARKETPLACE_EVENT, { eventId: event.id }, { dedupeKey: `mp-event:${event.id}` });
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e; // duplicate push: already stored
    }
    return true;
  }

  async processEvent(eventId: string): Promise<void> {
    const event = await this.prisma.inboundEvent.findUnique({ where: { id: eventId } });
    if (!event || (event.status !== 'RECEIVED' && event.status !== 'FAILED')) return;
    const channel = event.source as Marketplace;
    try {
      for (const e of this.adapters[channel].parsePush(event.payload).events) {
        if (e.kind === 'ORDER') await this.syncOrder(channel, e.externalOrderId);
        else await this.syncRefund(channel, e.externalOrderId, e.externalRefundId);
      }
      await this.prisma.inboundEvent.update({ where: { id: eventId }, data: { status: 'PROCESSED', processedAt: new Date(), error: null } });
    } catch (e) {
      await this.prisma.inboundEvent.update({ where: { id: eventId }, data: { status: 'FAILED', error: (e as Error).message.slice(0, 1000) } });
      throw asJobError(e);
    }
  }

  // ---- the two idempotent operations -----------------------------------------

  /** Re-read the order and act on its current status. */
  async syncOrder(channel: Marketplace, externalOrderId: string): Promise<'ingested' | 'exists' | 'cancelled' | 'unpaid'> {
    const adapter = this.adapters[channel];
    const fetched = await adapter.fetchOrder(externalOrderId).catch((e) => {
      throw asJobError(e);
    });
    if (fetched.cancelled) {
      const refund = await adapter.fetchRefund(externalOrderId, `cancel:${externalOrderId}`);
      if (refund) await this.refunds.recordMarketplaceRefund(refund);
      return 'cancelled';
    }
    if (!fetched.paid) {
      await this.prisma.order.updateMany({ where: { channel, externalOrderId }, data: { externalStatus: fetched.order.externalStatus } });
      return 'unpaid';
    }
    const r = await this.ingestion.ingest(fetched.order).catch((e) => {
      throw asJobError(e);
    });
    return r.created ? 'ingested' : 'exists';
  }

  async syncRefund(channel: Marketplace, externalOrderId: string, externalRefundId: string, known?: NormalizedRefund): Promise<void> {
    const refund = known ?? (await this.adapters[channel].fetchRefund(externalOrderId, externalRefundId));
    if (!refund) return;
    await this.refunds.recordMarketplaceRefund(refund);
  }

  // ---- poll ---------------------------------------------------------------

  async pollAll(): Promise<void> {
    // One poller across all instances: transaction-scoped advisory lock.
    await this.prisma.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(424242) AS locked`;
        if (!row?.locked) return;
        for (const channel of ['SHOPEE', 'LAZADA'] as const) await this.poll(channel);
      },
      { timeout: POLL_INTERVAL_MS },
    );
  }

  async poll(channel: Marketplace, now = new Date()): Promise<{ orders: number; refunds: number }> {
    const adapter = this.adapters[channel];
    const cursor = await this.prisma.syncCursor.findUnique({ where: { channel_resource: { channel, resource: 'orders' } } });
    const from = new Date((cursor?.cursorAt.getTime() ?? now.getTime() - 86_400_000) - POLL_OVERLAP_MS);

    const orderIds = await adapter.listOrdersUpdated(from, now);
    const refunds = await adapter.listRefundsUpdated(from, now);
    await this.prisma.$transaction(async (tx) => {
      for (const id of orderIds) {
        await this.jobs.enqueue(tx, JobType.SYNC_MARKETPLACE_ORDER, { channel, externalOrderId: id }, { dedupeKey: `mp-order:${channel}:${id}`, rerunIfRunning: true });
      }
      for (const r of refunds.filter((x) => x.completed)) {
        await this.jobs.enqueue(
          tx,
          JobType.SYNC_MARKETPLACE_REFUND,
          { channel, externalOrderId: r.externalOrderId, externalRefundId: r.externalRefundId },
          { dedupeKey: `mp-refund:${channel}:${r.externalRefundId}` },
        );
      }
      await tx.syncCursor.upsert({
        where: { channel_resource: { channel, resource: 'orders' } },
        create: { channel, resource: 'orders', cursorAt: now },
        update: { cursorAt: now },
      });
    });
    return { orders: orderIds.length, refunds: refunds.length };
  }

  // ---- settlement ---------------------------------------------------------

  /** Replace estimated revenue/fees with the marketplace's own figures. */
  async syncSettlement(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
    if (order.channel === 'WEBSITE') return;
    const adapter = this.adapters[order.channel];
    const lines = await adapter.fetchSettlement(order.externalOrderId);
    if (!lines) throw new RetryableError(`${order.orderNumber}: settlement not available yet`, SETTLEMENT_RETRY_MS);
    await this.prisma.$transaction((tx) => this.ledger.replaceSettlement(tx, order, adapter.settlementSource, lines, new Date()));
    this.logger.log(`${order.orderNumber}: settled from ${adapter.settlementSource} (${lines.length} lines)`);
  }
}

/** Validation problems (unknown SKU ...) will not fix themselves: park the job for ops. */
function asJobError(e: unknown): Error {
  if (e instanceof DomainError && e.httpStatus === 422) return new PermanentError(e.message);
  return e as Error;
}
