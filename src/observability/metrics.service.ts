import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Prometheus metrics. Its own registry (not the global one) so several app instances
 * in one process (tests, the stress test) never collide.
 *
 * Event metrics are recorded where things happen; state metrics (queue depth, open
 * discrepancies, provider balance) are read from Postgres at scrape time, so every
 * instance reports the same truth and nothing has to be kept in sync.
 */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  readonly jobRuns = new Counter({ name: 'esim_job_runs_total', help: 'Job executions by type and result', labelNames: ['type', 'result'] as const, registers: [this.registry] });
  readonly jobDuration = new Histogram({
    name: 'esim_job_duration_seconds',
    help: 'Job handler duration',
    labelNames: ['type'] as const,
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [this.registry],
  });
  readonly providerCreates = new Counter({
    name: 'esim_provider_create_calls_total',
    help: 'Provider order/create calls by outcome (accepted, transient, still_processing, refused)',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });
  readonly orderToEsimSeconds = new Histogram({
    name: 'esim_order_to_esim_seconds',
    help: 'Time from receiving an order to holding its eSIM (per unit)',
    buckets: [1, 5, 15, 30, 60, 120, 300, 900, 1800, 3600],
    registers: [this.registry],
  });
  readonly webhooks = new Counter({
    name: 'esim_webhooks_total',
    help: 'Inbound webhooks by source and result (accepted, bad_signature)',
    labelNames: ['source', 'result'] as const,
    registers: [this.registry],
  });

  constructor(private readonly prisma: PrismaService) {
    collectDefaultMetrics({ register: this.registry, prefix: 'esim_node_' });
    const prisma_ = this.prisma;

    new Gauge({
      name: 'esim_jobs',
      help: 'Jobs by type and status',
      labelNames: ['type', 'status'] as const,
      registers: [this.registry],
      async collect() {
        this.reset();
        const rows = await prisma_.$queryRaw<{ type: string; status: string; n: number }[]>`
          SELECT "type", "status"::text AS status, count(*)::int AS n FROM "Job" WHERE "status" IN ('PENDING', 'RUNNING', 'DEAD') GROUP BY 1, 2`;
        for (const r of rows) this.set({ type: r.type, status: r.status }, r.n);
      },
    });
    new Gauge({
      name: 'esim_job_oldest_due_seconds',
      help: 'Age of the oldest job that is due but not yet run (queue lag)',
      registers: [this.registry],
      async collect() {
        const [r] = await prisma_.$queryRaw<{ s: number | null }[]>`
          SELECT extract(epoch FROM now() - min("runAt"))::float AS s FROM "Job" WHERE "status" = 'PENDING' AND "runAt" <= now()`;
        this.set(r?.s ?? 0);
      },
    });
    new Gauge({
      name: 'esim_orders_needing_attention',
      help: 'Orders flagged for a human',
      registers: [this.registry],
      async collect() {
        this.set(await prisma_.order.count({ where: { needsAttention: true } }));
      },
    });
    new Gauge({
      name: 'esim_reconciliation_open_issues',
      help: 'Open provider reconciliation discrepancies',
      registers: [this.registry],
      async collect() {
        this.set(await prisma_.reconciliationIssue.count({ where: { status: 'OPEN' } }));
      },
    });
    new Gauge({
      name: 'esim_provider_purchasing_paused',
      help: '1 while eSIM purchasing is paused by the provider-balance circuit breaker',
      registers: [this.registry],
      async collect() {
        const s = await prisma_.providerAccountState.findUnique({ where: { id: 'provider' } });
        this.set(s?.purchasingPaused ? 1 : 0);
      },
    });
    new Gauge({
      name: 'esim_provider_balance_usd',
      help: 'Last known provider prepaid balance (USD)',
      registers: [this.registry],
      async collect() {
        const s = await prisma_.providerAccountState.findUnique({ where: { id: 'provider' } });
        if (s?.lastBalanceUsd) this.set(Number(s.lastBalanceUsd));
      },
    });
    new Gauge({
      name: 'esim_provider_credits_pending',
      help: 'Refunded eSIMs whose provider credit is still to be claimed',
      registers: [this.registry],
      async collect() {
        this.set(await prisma_.refundLine.count({ where: { status: 'ACTIVE', providerCreditStatus: 'PENDING' } }));
      },
    });
  }
}
