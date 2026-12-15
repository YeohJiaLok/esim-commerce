import { Injectable } from '@nestjs/common';
import { NotFoundError } from '../common/errors.js';
import type { Channel, OrderStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';

export type Audience = 'buyer' | 'admin';

/**
 * Read models for orders. The QR code / LPA string is a bearer secret: anyone with it
 * can install the eSIM. It is shown to the buyer only once DELIVERED, and NEVER for a
 * REFUNDED unit, to the buyer or to an admin.
 */
@Injectable()
export class OrdersQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async byExternal(channel: Channel, externalOrderId: string, audience: Audience) {
    const o = await this.prisma.order.findUnique({ where: { channel_externalOrderId: { channel, externalOrderId } }, select: { id: true } });
    if (!o) throw new NotFoundError('Order', externalOrderId);
    return this.view(o.id, audience);
  }

  async view(orderId: string, audience: Audience) {
    const o = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: { orderBy: { lineNo: 'asc' }, include: { variation: { select: { sellerSku: true } } } },
        units: { orderBy: [{ channelOrderNo: 'asc' }], include: { attempts: { orderBy: { attemptNo: 'asc' } }, refundLines: { where: { status: 'ACTIVE' } } } },
        refunds: { orderBy: { createdAt: 'asc' }, include: { lines: true } },
      },
    });
    if (!o) throw new NotFoundError('Order', orderId);
    const admin = audience === 'admin';
    const refundedUnits = o.units.filter((u) => u.status === 'REFUNDED').length;
    const lineOf = new Map(o.items.map((i) => [i.id, i.lineNo]));
    return {
      id: o.id,
      orderNumber: o.orderNumber,
      channel: o.channel,
      externalOrderId: o.externalOrderId,
      status: o.status,
      refundStatus: refundedUnits === 0 ? 'NONE' : refundedUnits === o.units.length ? 'FULL' : 'PARTIAL',
      placedAt: o.placedAt,
      buyerPaidMyr: o.buyerPaidMyr.toFixed(2),
      ...(admin ? { externalStatus: o.externalStatus, needsAttention: o.needsAttention, attentionReason: o.attentionReason, settlementStatus: o.settlementStatus, usdToMyr: o.usdToMyr.toString() } : {}),
      items: o.items.map((i) => ({
        lineNo: i.lineNo, sku: i.variation?.sellerSku ?? null, productName: i.productName, quantity: i.quantity, unitPriceMyr: i.unitPriceMyr.toFixed(2),
        ...(admin ? { productCode: i.productCode, unitCostUsd: i.unitCostUsd.toFixed(2) } : {}),
      })),
      esims: o.units.map((u) => {
        const showQr = u.status !== 'REFUNDED' && (u.status === 'DELIVERED' || (admin && u.status === 'ISSUED'));
        return {
          id: u.id,
          lineNo: lineOf.get(u.orderItemId),
          channelOrderNo: u.channelOrderNo,
          status: u.status,
          iccid: u.status === 'REFUNDED' && !admin ? null : u.iccid,
          qrCode: showQr ? u.qrCode : null,
          deliveredAt: u.deliveredAt,
          ...(admin
            ? {
                providerOrderNo: u.providerOrderNo, providerStatus: u.providerStatus, profileState: u.profileState, costUsd: u.costUsd?.toFixed(2) ?? null,
                failure: u.failureCode ? `${u.failureCode}: ${u.failureMessage}` : null, revokedAt: u.revokedAt,
                attempts: u.attempts.map((a) => ({ attemptNo: a.attemptNo, idempotencyKey: a.idempotencyKey, status: a.status, requestCount: a.requestCount, providerOrderNo: a.providerOrderNo, error: a.errorCode })),
              }
            : {}),
        };
      }),
      refunds: o.refunds.map((r) => ({
        id: r.id, externalRefundId: r.externalRefundId, origin: r.origin, status: r.status, reason: r.reason, buyerRefundTotalMyr: r.buyerRefundTotalMyr.toFixed(2),
        lines: r.lines.map((l) => ({
          id: l.id, unitId: l.unitId, status: l.status, usageAtRefund: l.usageAtRefund, buyerRefundMyr: l.buyerRefundMyr.toFixed(2),
          ...(admin ? { providerCreditStatus: l.providerCreditStatus, providerCreditUsd: l.providerCreditUsd?.toFixed(2) ?? null, providerTicketRef: l.providerTicketRef, note: l.note } : {}),
        })),
      })),
    };
  }

  async list(q: { channel?: Channel; status?: OrderStatus; needsAttention?: boolean; take: number; cursor?: string }) {
    const rows = await this.prisma.order.findMany({
      where: { channel: q.channel, status: q.status, needsAttention: q.needsAttention },
      orderBy: { id: 'desc' }, // uuid v7: time-ordered
      take: q.take + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      select: { id: true, orderNumber: true, channel: true, status: true, buyerPaidMyr: true, placedAt: true, needsAttention: true, attentionReason: true, settlementStatus: true },
    });
    const page = rows.slice(0, q.take);
    return { data: page.map((r) => ({ ...r, buyerPaidMyr: r.buyerPaidMyr.toFixed(2) })), nextCursor: rows.length > q.take ? page.at(-1)!.id : null };
  }
}
