import { Injectable } from '@nestjs/common';
import { AppConfig } from '../config/app-config.js';
import { allocate, dec, Decimal, sum, type DecimalInput } from '../common/money.js';
import type { Channel, LedgerKind, LedgerSource } from '../generated/prisma/enums.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';

export interface LedgerPost {
  orderId: string;
  orderItemId?: string | null;
  unitId?: string | null;
  refundLineId?: string | null;
  channel: Channel;
  destinationId?: string | null;
  kind: LedgerKind;
  source: LedgerSource;
  sourceRef: string;
  amount: DecimalInput;
  currency: 'MYR' | 'USD';
  fxRateToMyr: DecimalInput;
  occurredAt: Date;
  description?: string;
}

/** One order-level money line from a channel settlement (signed, MYR). */
export interface SettlementLine {
  kind: LedgerKind;
  amountMyr: DecimalInput;
  ref: string;
  description: string;
}

interface OrderForLedger {
  id: string;
  channel: Channel;
  placedAt: Date;
  buyerPaidMyr: Decimal;
  itemsSubtotalMyr: Decimal;
  items: { id: string; lineNo: number; destinationId: string; quantity: number; unitPriceMyr: Decimal }[];
}

const NON_CHANNEL_KINDS: LedgerKind[] = ['PROVIDER_COST', 'PROVIDER_CREDIT'];

/**
 * Append-only money ledger. Profit of an order = SUM(amountMyr) of its entries.
 *
 * Idempotency: `sourceRef` is unique; posting the same money twice is a no-op
 * (createMany skipDuplicates), so webhook replays and job retries are harmless.
 *
 * Channel money starts as ESTIMATE rows and is REPLACED (in one transaction) by the
 * channel's settlement: Shopee escrow detail or Lazada finance transactions. Order-
 * level amounts are spread over items by item value (largest remainder, so the sen
 * add up exactly), which makes profit by destination/product exact as well.
 */
@Injectable()
export class LedgerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  async post(tx: Tx, entries: LedgerPost[]): Promise<void> {
    if (entries.length === 0) return;
    await tx.ledgerEntry.createMany({
      skipDuplicates: true,
      data: entries.map((e) => {
        const amount = dec(e.amount);
        return {
          orderId: e.orderId,
          orderItemId: e.orderItemId ?? null,
          unitId: e.unitId ?? null,
          refundLineId: e.refundLineId ?? null,
          channel: e.channel,
          destinationId: e.destinationId ?? null,
          kind: e.kind,
          source: e.source,
          sourceRef: e.sourceRef,
          amount,
          currency: e.currency,
          fxRateToMyr: dec(e.fxRateToMyr),
          amountMyr: amount.times(e.fxRateToMyr).toDecimalPlaces(4),
          occurredAt: e.occurredAt,
          description: e.description ?? null,
        };
      }),
    });
  }

  /** Revenue and fees known when the order arrives. */
  async postOrderOpening(tx: Tx, order: OrderForLedger): Promise<void> {
    const website = order.channel === 'WEBSITE';
    const source: LedgerSource = website ? 'WEBSITE_PAYMENT' : 'ESTIMATE';
    const prefix = website ? `web:${order.id}` : `est:${order.id}`;
    const lines: SettlementLine[] = [{ kind: 'SALE', amountMyr: order.itemsSubtotalMyr, ref: 'sale', description: 'Item revenue' }];

    if (website) {
      const discount = order.buyerPaidMyr.minus(order.itemsSubtotalMyr);
      if (!discount.isZero()) lines.push({ kind: 'CHANNEL_ADJUSTMENT', amountMyr: discount, ref: 'discount', description: 'Website discount' });
      const fee = order.buyerPaidMyr.times(this.config.env.WEBSITE_GATEWAY_FEE_PCT).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      lines.push({ kind: 'PAYMENT_FEE', amountMyr: fee.negated(), ref: 'gateway-fee', description: `Payment gateway ${this.config.env.WEBSITE_GATEWAY_FEE_PCT}%` });
    } else {
      const pct = order.channel === 'SHOPEE' ? this.config.env.SHOPEE_ESTIMATED_FEE_PCT : this.config.env.LAZADA_ESTIMATED_FEE_PCT;
      const fee = order.itemsSubtotalMyr.times(pct).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      lines.push({ kind: 'CHANNEL_COMMISSION', amountMyr: fee.negated(), ref: 'fees', description: `Estimated ${order.channel} fees ${pct}% (until settlement)` });
    }
    await this.post(tx, this.allocateLines(order, lines, source, prefix, order.placedAt));
  }

  /**
   * Replace estimates (and any previous settlement from the same source) with the
   * channel's settlement. Provider cost/credit rows are never touched.
   */
  async replaceSettlement(tx: Tx, order: OrderForLedger, source: LedgerSource, lines: SettlementLine[], settledAt: Date): Promise<void> {
    await tx.ledgerEntry.deleteMany({
      where: { orderId: order.id, source: { in: ['ESTIMATE', source] }, kind: { notIn: NON_CHANNEL_KINDS } },
    });
    await this.post(tx, this.allocateLines(order, lines, source, `${source.toLowerCase()}:${order.id}`, settledAt));
    await tx.order.update({ where: { id: order.id }, data: { settlementStatus: 'SETTLED', settledAt } });
  }

  /** Spread order-level lines over items in proportion to item value. */
  private allocateLines(order: OrderForLedger, lines: SettlementLine[], source: LedgerSource, prefix: string, at: Date): LedgerPost[] {
    const weights = order.items.map((i) => i.unitPriceMyr.times(i.quantity));
    return lines.flatMap((line) =>
      allocate(line.amountMyr, weights).map((amount, idx) => {
        const item = order.items[idx]!;
        return {
          orderId: order.id,
          orderItemId: item.id,
          channel: order.channel,
          destinationId: item.destinationId,
          kind: line.kind,
          source,
          sourceRef: `${prefix}:${line.ref}:${item.lineNo}`,
          amount,
          currency: 'MYR' as const,
          fxRateToMyr: 1,
          occurredAt: at,
          description: line.description,
        };
      }),
    );
  }

  async orderProfit(orderId: string) {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { ledger: { orderBy: [{ occurredAt: 'asc' }, { sourceRef: 'asc' }] } },
    });
    const byKind = new Map<LedgerKind, Decimal>();
    for (const e of order.ledger) byKind.set(e.kind, (byKind.get(e.kind) ?? dec(0)).plus(e.amountMyr));
    const k = (kind: LedgerKind) => (byKind.get(kind) ?? dec(0)).toDecimalPlaces(2);
    const revenue = k('SALE').plus(k('CHANNEL_ADJUSTMENT'));
    const channelFees = k('CHANNEL_COMMISSION').plus(k('CHANNEL_SERVICE_FEE')).plus(k('PAYMENT_FEE'));
    const profit = sum(order.ledger.map((e) => e.amountMyr)).toDecimalPlaces(2);
    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      channel: order.channel,
      currency: 'MYR',
      usdToMyr: order.usdToMyr.toString(),
      settlementStatus: order.settlementStatus,
      summary: {
        revenue: revenue.toFixed(2),
        channelFees: channelFees.toFixed(2),
        buyerRefunds: k('BUYER_REFUND').toFixed(2),
        netFromChannel: revenue.plus(channelFees).plus(k('BUYER_REFUND')).toFixed(2),
        providerCost: k('PROVIDER_COST').toFixed(2),
        providerCredits: k('PROVIDER_CREDIT').toFixed(2),
        profit: profit.toFixed(2),
        marginPct: revenue.isZero() ? null : profit.div(revenue).times(100).toFixed(1),
      },
      entries: order.ledger.map((e) => ({
        kind: e.kind,
        source: e.source,
        sourceRef: e.sourceRef,
        amount: `${e.amount.toFixed(2)} ${e.currency}`,
        fxRateToMyr: e.fxRateToMyr.toString(),
        amountMyr: e.amountMyr.toFixed(2),
        description: e.description,
        occurredAt: e.occurredAt,
      })),
    };
  }
}
