import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { NotFoundError } from '../common/errors.js';
import { dec, toSen } from '../common/money.js';
import { AppConfig } from '../config/app-config.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { ReconciliationKind, ReconciliationStatus } from '../generated/prisma/enums.js';
import { JobQueue, JobType } from '../jobs/job-queue.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ESIM_PROVIDER, providerTime, type EsimProvider, type ProviderOrderInfo } from '../provider/provider.types.js';
import { OpsAlerts } from './ops-alerts.js';

const PAGE_SIZE = 100;
const MAX_PAGES = 500;
const SCHEDULE_EVERY_MS = 24 * 3600_000;
/** Provider createdTime and our issuedAt differ by seconds to minutes: keep away from the window edges. */
const EDGE_MARGIN_MS = 60 * 60_000;

interface NewIssue {
  kind: ReconciliationKind;
  reference: string;
  providerOrderNo?: string | null;
  channelOrderNo?: string | null;
  unitId?: string | null;
  orderId?: string | null;
  amountMyr?: string | null;
  details: Prisma.InputJsonValue;
}

export interface ReconciliationResult {
  window: { from: string; to: string };
  providerOrdersScanned: number;
  providerListComplete: boolean;
  newIssues: Partial<Record<ReconciliationKind, number>>;
  openIssues: number;
}

/**
 * Daily three-way check between the provider's records, our eSIM units and our ledger.
 * The webhook + per-unit reconciliation already make purchases exactly-once in normal
 * operation; this job is the independent audit that catches what slipped through
 * anyway (a bug, a manual purchase on the provider portal, a lost webhook for an order
 * we had given up on) before it shows up as unexplained spend on the provider invoice.
 *
 * Every finding is a ReconciliationIssue with the money at stake. Detection is
 * idempotent (unique kind+reference), so overlapping windows never double-report.
 */
@Injectable()
export class ReconciliationService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ReconciliationService.name);
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobQueue,
    private readonly config: AppConfig,
    private readonly pricing: PricingService,
    private readonly alerts: OpsAlerts,
    @Inject(ESIM_PROVIDER) private readonly provider: EsimProvider,
  ) {}

  onModuleInit(): void {
    this.jobs.register(JobType.RECONCILE_PROVIDER_ORDERS, async (p) => {
      await this.run(p.from && p.to ? { from: new Date(String(p.from)), to: new Date(String(p.to)) } : undefined);
    });
  }

  onApplicationBootstrap(): void {
    if (!this.config.env.JOB_WORKER_ENABLED) return;
    this.timer = setInterval(() => void this.scheduleIfDue().catch((e) => this.logger.error(`reconciliation scheduling failed: ${(e as Error).message}`)), 60 * 60_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async run(window?: { from: Date; to: Date }): Promise<ReconciliationResult> {
    const to = window?.to ?? new Date();
    const from = window?.from ?? new Date(to.getTime() - this.config.env.RECONCILE_LOOKBACK_HOURS * 3600_000);
    const { orders, complete } = await this.fetchProviderOrders(from, to);

    const issues: NewIssue[] = [
      ...(await this.compareWithUnits(orders)),
      ...(complete ? await this.findMissingAtProvider(orders, from, to) : []),
      ...(await this.findCostNotBooked()),
      ...(await this.findStaleCredits()),
    ];

    const newIssues: Partial<Record<ReconciliationKind, number>> = {};
    for (const issue of issues) {
      const { count } = await this.prisma.reconciliationIssue.createMany({ data: [issue], skipDuplicates: true });
      if (count) newIssues[issue.kind] = (newIssues[issue.kind] ?? 0) + 1;
    }
    await this.prisma.providerAccountState.upsert({ where: { id: 'provider' }, create: { id: 'provider', lastReconciledAt: new Date() }, update: { lastReconciledAt: new Date() } });

    const found = Object.values(newIssues).reduce((a, b) => a + b, 0);
    if (found) this.alerts.raise('error', 'RECONCILIATION_ISSUES', `Provider reconciliation found ${found} new discrepancies`, newIssues);
    if (!complete) this.alerts.raise('warn', 'RECONCILIATION_INCOMPLETE', 'Provider order list was not fully read; MISSING_AT_PROVIDER check skipped');
    return {
      window: { from: from.toISOString(), to: to.toISOString() },
      providerOrdersScanned: orders.length,
      providerListComplete: complete,
      newIssues,
      openIssues: await this.prisma.reconciliationIssue.count({ where: { status: 'OPEN' } }),
    };
  }

  async list(status?: ReconciliationStatus) {
    return this.prisma.reconciliationIssue.findMany({
      where: status ? { status } : {},
      orderBy: [{ status: 'asc' }, { amountMyr: { sort: 'desc', nulls: 'last' } }, { detectedAt: 'desc' }],
      take: 200,
    });
  }

  async resolve(id: string, actor: string, note: string) {
    const issue = await this.prisma.reconciliationIssue.findUnique({ where: { id } });
    if (!issue) throw new NotFoundError('ReconciliationIssue', id);
    if (issue.status === 'RESOLVED') return issue;
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.reconciliationIssue.update({ where: { id }, data: { status: 'RESOLVED', resolvedAt: new Date(), resolvedBy: actor, resolutionNote: note } });
      await tx.auditLog.create({ data: { actor, action: 'reconciliation.resolve', entity: 'ReconciliationIssue', entityId: id, after: { note } } });
      return updated;
    });
  }

  // ---------------------------------------------------------------------------

  private async scheduleIfDue(): Promise<void> {
    const s = await this.prisma.providerAccountState.findUnique({ where: { id: 'provider' } });
    if (s?.lastReconciledAt && Date.now() - s.lastReconciledAt.getTime() < SCHEDULE_EVERY_MS) return;
    await this.prisma.$transaction((tx) => this.jobs.enqueue(tx, JobType.RECONCILE_PROVIDER_ORDERS, {}, { dedupeKey: 'provider-reconciliation' }));
  }

  private async fetchProviderOrders(from: Date, to: Date): Promise<{ orders: ProviderOrderInfo[]; complete: boolean }> {
    const orders: ProviderOrderInfo[] = [];
    let total = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await this.provider.listOrders({ pageNum: page, pageSize: PAGE_SIZE, createdStartTime: providerTime(from), createdEndTime: providerTime(to) });
      total = res.total;
      orders.push(...res.list);
      if (res.list.length < PAGE_SIZE || orders.length >= total) break;
    }
    // De-duplicate in case the list shifted between pages.
    const unique = [...new Map(orders.map((o) => [o.orderNo, o])).values()];
    return { orders: unique, complete: unique.length >= total };
  }

  /** Every eSIM the provider charged us for must be the eSIM of exactly one of our units. */
  private async compareWithUnits(orders: ProviderOrderInfo[]): Promise<NewIssue[]> {
    const charged = orders.filter((o) => o.cardInfo?.iccid);
    if (charged.length === 0) return [];
    const units = await this.prisma.esimUnit.findMany({
      where: { channelOrderNo: { in: [...new Set(charged.map((o) => o.channelOrderNo))] } },
      include: { order: { select: { usdToMyr: true } }, orderItem: { select: { unitCostUsd: true } } },
    });
    const byChannelOrderNo = new Map(units.map((u) => [u.channelOrderNo, u]));
    const issues: NewIssue[] = [];

    for (const o of charged) {
      const iccid = o.cardInfo!.iccid!;
      const unit = byChannelOrderNo.get(o.channelOrderNo);
      if (!unit) {
        issues.push({
          kind: 'ORPHAN_PROVIDER_ORDER',
          reference: o.orderNo,
          providerOrderNo: o.orderNo,
          channelOrderNo: o.channelOrderNo,
          amountMyr: await this.estimateCostMyr(o.productCode),
          details: { iccid, productCode: o.productCode ?? null, createdTime: o.createdTime ?? null, action: 'No unit of ours matches this provider order. Ask the provider to refund it, or attach it to the right order.' },
        });
        continue;
      }
      if (unit.iccid === iccid) continue;
      const cost = toSen(unit.orderItem.unitCostUsd.times(unit.order.usdToMyr)).toFixed(2);
      const ref = { providerOrderNo: o.orderNo, channelOrderNo: o.channelOrderNo, unitId: unit.id, orderId: unit.orderId, amountMyr: cost };
      if (unit.iccid) {
        issues.push({ kind: 'DUPLICATE_ESIM', reference: o.orderNo, ...ref, details: { iccid, unitIccid: unit.iccid, action: 'Provider issued a second eSIM for this unit. Ask the provider to refund it.' } });
      } else if (unit.status !== 'PENDING' && unit.status !== 'PURCHASING') {
        issues.push({ kind: 'UNRECORDED_ESIM', reference: o.orderNo, ...ref, details: { iccid, unitStatus: unit.status, action: `We consider this unit ${unit.status} but the provider issued (and charged) an eSIM for it. Claim a provider refund.` } });
      }
      // PENDING / PURCHASING without an ICCID: still in flight; RECONCILE_PURCHASE handles it.
    }
    return issues;
  }

  /** Every eSIM we booked a cost for must exist at the provider (only when the provider list is complete). */
  private async findMissingAtProvider(orders: ProviderOrderInfo[], from: Date, to: Date): Promise<NewIssue[]> {
    const known = new Set(orders.map((o) => o.orderNo));
    const units = await this.prisma.esimUnit.findMany({
      where: {
        providerOrderNo: { not: null },
        iccid: { not: null },
        issuedAt: { gte: new Date(from.getTime() + EDGE_MARGIN_MS), lte: new Date(to.getTime() - EDGE_MARGIN_MS) },
      },
      include: { order: { select: { usdToMyr: true } }, orderItem: { select: { unitCostUsd: true } } },
    });
    return units
      .filter((u) => !known.has(u.providerOrderNo!))
      .map((u) => ({
        kind: 'MISSING_AT_PROVIDER' as const,
        reference: u.providerOrderNo!,
        providerOrderNo: u.providerOrderNo,
        channelOrderNo: u.channelOrderNo,
        unitId: u.id,
        orderId: u.orderId,
        amountMyr: toSen(u.orderItem.unitCostUsd.times(u.order.usdToMyr)).toFixed(2),
        details: { iccid: u.iccid, action: 'We hold this eSIM and booked its cost, but the provider does not list the order. Check with the provider before the invoice.' },
      }));
  }

  /** An issued eSIM with no provider cost in the ledger means profit is overstated. */
  private async findCostNotBooked(): Promise<NewIssue[]> {
    const rows = await this.prisma.$queryRaw<{ id: string; orderId: string; channelOrderNo: string; providerOrderNo: string | null; amountMyr: string }[]>`
      SELECT u.id, u."orderId", u."channelOrderNo", u."providerOrderNo", round(i."unitCostUsd" * o."usdToMyr", 2)::text AS "amountMyr"
      FROM "EsimUnit" u
      JOIN "OrderItem" i ON i.id = u."orderItemId"
      JOIN "Order" o ON o.id = u."orderId"
      WHERE u.iccid IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "LedgerEntry" l WHERE l."unitId" = u.id AND l.kind = 'PROVIDER_COST')
      LIMIT 1000`;
    return rows.map((r) => ({
      kind: 'COST_NOT_BOOKED' as const,
      reference: r.id,
      unitId: r.id,
      orderId: r.orderId,
      channelOrderNo: r.channelOrderNo,
      providerOrderNo: r.providerOrderNo,
      amountMyr: r.amountMyr,
      details: { action: 'This eSIM has no provider cost in the ledger, so the order profit is overstated.' },
    }));
  }

  private async findStaleCredits(): Promise<NewIssue[]> {
    const before = new Date(Date.now() - this.config.env.STALE_PROVIDER_CREDIT_DAYS * 86_400_000);
    const lines = await this.prisma.refundLine.findMany({
      where: { status: 'ACTIVE', providerCreditStatus: 'PENDING', createdAt: { lt: before } },
      include: { unit: { include: { order: { select: { usdToMyr: true } }, orderItem: { select: { unitCostUsd: true } } } } },
      take: 1000,
    });
    return lines.map((l) => ({
      kind: 'STALE_PROVIDER_CREDIT' as const,
      reference: l.id,
      unitId: l.unitId,
      orderId: l.unit.orderId,
      channelOrderNo: l.unit.channelOrderNo,
      providerOrderNo: l.unit.providerOrderNo,
      amountMyr: toSen(l.unit.orderItem.unitCostUsd.times(l.unit.order.usdToMyr)).toFixed(2),
      details: { refundedAt: l.createdAt.toISOString(), usageAtRefund: l.usageAtRefund, action: `Provider credit not recorded after ${this.config.env.STALE_PROVIDER_CREDIT_DAYS} days. Chase the provider ticket or record 0.` },
    }));
  }

  private async estimateCostMyr(productCode?: string): Promise<string | null> {
    if (!productCode) return null;
    const product = await this.prisma.providerProduct.findUnique({ where: { productCode }, select: { netPriceUsd: true } });
    if (!product) return null;
    const rule = await this.pricing.currentRule('WEBSITE');
    return toSen(dec(product.netPriceUsd).times(rule.usdToMyr)).toFixed(2);
  }
}
