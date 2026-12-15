import { Injectable, Logger } from '@nestjs/common';
import { dec, sum } from '../common/money.js';
import { ValidationError } from '../common/errors.js';
import type { NormalizedOrder } from '../channels/channel.types.js';
import type { Channel, Prisma } from '../generated/prisma/client.js';
import { JobQueue, JobType } from '../jobs/job-queue.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import { PrismaService, isUniqueViolation } from '../prisma/prisma.service.js';

const PREFIX: Record<Channel, string> = { WEBSITE: 'WEB', SHOPEE: 'SHP', LAZADA: 'LZD' };

/**
 * Turns a paid channel order into Order -> OrderItem -> EsimUnit rows and queues one
 * provider purchase per unit, all in one transaction.
 *
 * Exactly-once: (channel, externalOrderId) is unique. A duplicate push, a poll that
 * overlaps a push, or the website retrying its POST all land on the existing order.
 * Two concurrent first deliveries race on the unique index; the loser reads the winner.
 */
@Injectable()
export class OrderIngestionService {
  private readonly logger = new Logger(OrderIngestionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobQueue,
    private readonly ledger: LedgerService,
    private readonly pricing: PricingService,
  ) {}

  async ingest(n: NormalizedOrder): Promise<{ orderId: string; created: boolean }> {
    const existing = await this.prisma.order.findUnique({ where: { channel_externalOrderId: { channel: n.channel, externalOrderId: n.externalOrderId } } });
    if (existing) {
      if (existing.externalStatus !== n.externalStatus) {
        await this.prisma.order.update({ where: { id: existing.id }, data: { externalStatus: n.externalStatus } });
      }
      return { orderId: existing.id, created: false };
    }
    if (n.items.length === 0) throw new ValidationError(`Order ${n.externalOrderId} has no items`);

    const resolved = await Promise.all(n.items.map((i) => this.resolveItem(n.channel, i.sellerSku, i.externalModelId)));
    const rule = await this.pricing.currentRule(n.channel);
    const orderNumber = `${PREFIX[n.channel]}-${n.externalOrderId}`.replace(/[^A-Za-z0-9-]/g, '').slice(0, 80);
    const subtotal = sum(n.items.map((i) => dec(i.unitPriceMyr).times(i.quantity)));

    try {
      return await this.prisma.$transaction(async (tx) => {
        const order = await tx.order.create({
          data: {
            orderNumber,
            channel: n.channel,
            externalOrderId: n.externalOrderId,
            externalStatus: n.externalStatus,
            buyerName: n.buyerName ?? null,
            buyerEmail: n.buyerEmail ?? null,
            itemsSubtotalMyr: subtotal,
            buyerPaidMyr: dec(n.buyerPaidMyr),
            usdToMyr: rule.usdToMyr,
            placedAt: n.placedAt,
            raw: (n.raw ?? null) as Prisma.InputJsonValue,
          },
        });

        let unitSeq = 0;
        const items = [];
        for (const [idx, item] of n.items.entries()) {
          const v = resolved[idx]!;
          const orderItem = await tx.orderItem.create({
            data: {
              orderId: order.id,
              lineNo: idx + 1,
              externalItemId: item.externalItemId,
              variationId: v.id,
              providerProductId: v.providerProduct.id,
              productCode: v.providerProduct.productCode,
              productName: v.providerProduct.name,
              destinationId: v.providerProduct.destinationId,
              quantity: item.quantity,
              unitPriceMyr: dec(item.unitPriceMyr),
              unitCostUsd: v.providerProduct.netPriceUsd,
            },
          });
          items.push(orderItem);
          for (let u = 1; u <= item.quantity; u++) {
            unitSeq++;
            const unit = await tx.esimUnit.create({
              data: {
                orderId: order.id,
                orderItemId: orderItem.id,
                unitNo: u,
                channelOrderNo: `${orderNumber}-${unitSeq}`,
                externalLineRef: item.unitRefs?.[u - 1] ?? null,
              },
            });
            await this.jobs.enqueue(tx, JobType.PURCHASE_ESIM, { unitId: unit.id }, { dedupeKey: `purchase:${unit.id}` });
          }
        }
        await this.ledger.postOrderOpening(tx, { ...order, items });
        this.logger.log(`order ${orderNumber}: ${items.length} item(s), ${unitSeq} eSIM(s) queued`);
        return { orderId: order.id, created: true };
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      const winner = await this.prisma.order.findUniqueOrThrow({ where: { channel_externalOrderId: { channel: n.channel, externalOrderId: n.externalOrderId } } });
      return { orderId: winner.id, created: false };
    }
  }

  /** SKU -> variation on that channel; falls back to the marketplace model id. */
  private async resolveItem(channel: Channel, sellerSku: string, externalModelId?: string) {
    const include = { providerProduct: true } as const;
    const v =
      (sellerSku ? await this.prisma.listingVariation.findUnique({ where: { channel_sellerSku: { channel, sellerSku } }, include }) : null) ??
      (externalModelId ? await this.prisma.listingVariation.findUnique({ where: { channel_externalModelId: { channel, externalModelId } }, include }) : null);
    if (!v) throw new ValidationError(`Unknown ${channel} SKU "${sellerSku}"${externalModelId ? ` / model ${externalModelId}` : ''}`);
    if (v.providerProduct.status !== 'ACTIVE') throw new ValidationError(`SKU ${sellerSku} maps to discontinued product ${v.providerProduct.productCode}`);
    return v;
  }
}
