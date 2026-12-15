import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

export type GroupBy = 'day' | 'channel' | 'destination';

/**
 * Report 1, profit by day x channel x destination (any subset of the three).
 *   Why: it answers the question the business lives on: after marketplace fees,
 *   refunds and what the provider gave back, which channel and which destination
 *   actually make money, and is that changing day to day? Revenue alone hides
 *   Shopee's fees and refund leakage; per-destination profit shows where to re-price.
 *   Profit is attributed to the day the ORDER was placed (later refunds and credits
 *   move that day's figure), so a day's number reflects the orders sold that day.
 *
 * Report 2, refunds by destination: refund rate, what buyers got back, what the
 *   provider credited, and how much refunding still costs us (the leakage).
 */
@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async profit(q: { from: Date; to: Date; groupBy: GroupBy[] }) {
    const cols: Record<GroupBy, Prisma.Sql> = {
      day: Prisma.sql`to_char(o."placedAt" AT TIME ZONE 'Asia/Kuala_Lumpur', 'YYYY-MM-DD')`,
      channel: Prisma.sql`o."channel"::text`,
      destination: Prisma.sql`COALESCE(e."destinationId", '-')`,
    };
    const groupBy: GroupBy[] = q.groupBy.length ? q.groupBy : ['day', 'channel'];
    const select = Prisma.join(groupBy.map((g) => Prisma.sql`${cols[g]} AS ${Prisma.raw(`"${g}"`)}`));
    const group = Prisma.join(groupBy.map((g) => cols[g]));
    const rows = await this.prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT ${select},
        COUNT(DISTINCT o."id")::int AS "orders",
        COALESCE(SUM(e."amountMyr") FILTER (WHERE e."kind" IN ('SALE','CHANNEL_ADJUSTMENT')), 0) AS "revenue",
        COALESCE(SUM(e."amountMyr") FILTER (WHERE e."kind" IN ('CHANNEL_COMMISSION','CHANNEL_SERVICE_FEE','PAYMENT_FEE')), 0) AS "channelFees",
        COALESCE(SUM(e."amountMyr") FILTER (WHERE e."kind" = 'BUYER_REFUND'), 0) AS "buyerRefunds",
        COALESCE(SUM(e."amountMyr") FILTER (WHERE e."kind" = 'PROVIDER_COST'), 0) AS "providerCost",
        COALESCE(SUM(e."amountMyr") FILTER (WHERE e."kind" = 'PROVIDER_CREDIT'), 0) AS "providerCredits",
        COALESCE(SUM(e."amountMyr"), 0) AS "profit",
        COUNT(DISTINCT o."id") FILTER (WHERE o."settlementStatus" = 'PROVISIONAL')::int AS "provisionalOrders"
      FROM "Order" o JOIN "LedgerEntry" e ON e."orderId" = o."id"
      WHERE o."placedAt" >= ${q.from} AND o."placedAt" < ${q.to}
      GROUP BY ${group}
      ORDER BY ${group}`;
    return {
      currency: 'MYR',
      groupBy,
      note: 'Provider USD amounts converted at each order\'s snapshot USD->MYR rate. provisionalOrders still use estimated channel fees.',
      rows: rows.map((r) => {
        const money = (k: string) => Number(r[k] as Prisma.Decimal).toFixed(2);
        const revenue = Number(r.revenue);
        return {
          ...Object.fromEntries(groupBy.map((g) => [g, r[g]])),
          orders: r.orders,
          revenue: money('revenue'),
          channelFees: money('channelFees'),
          buyerRefunds: money('buyerRefunds'),
          providerCost: money('providerCost'),
          providerCredits: money('providerCredits'),
          profit: money('profit'),
          marginPct: revenue ? ((Number(r.profit) / revenue) * 100).toFixed(1) : null,
          provisionalOrders: r.provisionalOrders,
        };
      }),
    };
  }

  async refunds(q: { from: Date; to: Date }) {
    const rows = await this.prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT oi."destinationId" AS "destination",
        COUNT(u."id")::int AS "unitsSold",
        COUNT(rl."id")::int AS "unitsRefunded",
        COALESCE(SUM(rl."buyerRefundMyr"), 0) AS "buyerRefundedMyr",
        COALESCE(SUM(rl."providerCreditUsd" * o."usdToMyr"), 0) AS "providerCreditedMyr",
        COUNT(rl."id") FILTER (WHERE rl."providerCreditStatus" = 'PENDING')::int AS "creditsPending"
      FROM "EsimUnit" u
      JOIN "OrderItem" oi ON oi."id" = u."orderItemId"
      JOIN "Order" o ON o."id" = u."orderId"
      LEFT JOIN "RefundLine" rl ON rl."unitId" = u."id" AND rl."status" = 'ACTIVE'
      WHERE o."placedAt" >= ${q.from} AND o."placedAt" < ${q.to}
      GROUP BY oi."destinationId" ORDER BY oi."destinationId"`;
    return {
      currency: 'MYR',
      rows: rows.map((r) => ({
        destination: r.destination,
        unitsSold: r.unitsSold,
        unitsRefunded: r.unitsRefunded,
        refundRatePct: Number(r.unitsSold) ? ((Number(r.unitsRefunded) / Number(r.unitsSold)) * 100).toFixed(1) : '0.0',
        buyerRefundedMyr: Number(r.buyerRefundedMyr).toFixed(2),
        providerCreditedMyr: Number(r.providerCreditedMyr).toFixed(2),
        refundLeakageMyr: (Number(r.buyerRefundedMyr) - Number(r.providerCreditedMyr)).toFixed(2),
        creditsPending: r.creditsPending,
      })),
    };
  }
}
