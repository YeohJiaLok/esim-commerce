import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { RetryableError } from '../common/errors.js';
import { MARKETPLACE_ADAPTERS, type MarketplaceAdapters } from '../channels/channel.types.js';
import { JobQueue, JobType } from '../jobs/job-queue.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { EmailNotifier } from './notifier.js';
import { recomputeOrderStatus } from './order-status.js';

/**
 * Sends an ISSUED eSIM to the buyer: email for website orders, the marketplace's own
 * channel for Shopee/Lazada (stubbed in their adapters).
 *
 * A refunded unit is never delivered: the unit is re-checked under lock right before
 * sending and right after. Delivery is at-least-once (a crash between "sent" and
 * "marked DELIVERED" re-sends the SAME QR, never a new eSIM).
 */
@Injectable()
export class DeliveryService implements OnModuleInit {
  private readonly logger = new Logger(DeliveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobQueue,
    private readonly email: EmailNotifier,
    @Inject(MARKETPLACE_ADAPTERS) private readonly adapters: MarketplaceAdapters,
  ) {}

  onModuleInit(): void {
    this.jobs.register(JobType.DELIVER_ESIM, (p) => this.deliver(String(p.unitId)));
    this.jobs.register(JobType.FULFIL_CHANNEL_ORDER, (p) => this.fulfilChannelOrder(String(p.orderId)));
  }

  async deliver(unitId: string): Promise<void> {
    const unit = await this.prisma.esimUnit.findUnique({
      where: { id: unitId },
      include: { order: true, orderItem: true, refundLines: { where: { status: 'ACTIVE' } } },
    });
    if (!unit || unit.status !== 'ISSUED' || !unit.qrCode || !unit.iccid) return;
    if (unit.refundLines.length > 0) return; // refund pending: hold; re-queued if the refund is rejected

    const esim = { channelOrderNo: unit.channelOrderNo, iccid: unit.iccid, qrCode: unit.qrCode, productName: unit.orderItem.productName };
    let result;
    try {
      if (unit.order.channel === 'WEBSITE') {
        if (!unit.order.buyerEmail) throw new Error('website order without buyer email');
        result = await this.email.sendEsim(unit.order.buyerEmail, esim);
      } else {
        result = await this.adapters[unit.order.channel].deliverEsim(unit.order.externalOrderId, esim);
      }
    } catch (e) {
      await this.prisma.esimDelivery.create({ data: { unitId, method: unit.order.channel, status: 'FAILED', error: (e as Error).message.slice(0, 500) } });
      throw new RetryableError(`delivery of ${unit.channelOrderNo} failed: ${(e as Error).message}`);
    }

    await this.prisma.$transaction(async (tx) => {
      await this.prisma.lockRow(tx, 'EsimUnit', unitId);
      await tx.esimDelivery.create({
        data: { unitId, method: result.method, recipient: result.recipient ?? null, externalRef: result.externalRef ?? null, status: 'SENT' },
      });
      const moved = await tx.esimUnit.updateMany({ where: { id: unitId, status: 'ISSUED' }, data: { status: 'DELIVERED', deliveredAt: new Date() } });
      if (moved.count === 0) {
        this.logger.warn(`unit ${unit.channelOrderNo} changed state while being delivered (refunded?)`);
        return;
      }
      const status = await recomputeOrderStatus(tx, unit.orderId);
      if (status === 'FULFILLED' && unit.order.channel !== 'WEBSITE') {
        await this.jobs.enqueue(tx, JobType.FULFIL_CHANNEL_ORDER, { orderId: unit.orderId }, { dedupeKey: `fulfil:${unit.orderId}` });
      }
    });
  }

  /** Tell the marketplace the order is fulfilled, then start looking for its settlement. */
  async fulfilChannelOrder(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    if (order.channel === 'WEBSITE') return;
    await this.adapters[order.channel].markFulfilled(order.externalOrderId);
    await this.prisma.$transaction((tx) =>
      this.jobs.enqueue(tx, JobType.SYNC_SETTLEMENT, { orderId }, { dedupeKey: `settlement:${orderId}`, rerunIfRunning: true, maxAttempts: 40 }),
    );
  }
}
