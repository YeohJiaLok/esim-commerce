import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { hostname } from 'node:os';
import { AppConfig } from '../config/app-config.js';
import { ConflictError, DeferJob, NotFoundError, PermanentError, RetryableError } from '../common/errors.js';
import { OpsAlerts } from '../safeguards/ops-alerts.js';
import { MetricsService } from '../observability/metrics.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';

/**
 * Postgres-backed job queue (transactional outbox).
 *
 * Why not Redis/BullMQ: every job here is the consequence of a database change
 * ("this unit must now be bought", "this price must now be pushed"). Writing the job
 * in the SAME transaction as that change means we can never commit the change and
 * lose the job, or enqueue a job for a change that rolled back. One less piece of
 * infrastructure to run, too. Throughput needs here are small (orders, not clicks).
 */

export const JobType = {
  PURCHASE_ESIM: 'PURCHASE_ESIM',
  DELIVER_ESIM: 'DELIVER_ESIM',
  PROCESS_PROVIDER_EVENT: 'PROCESS_PROVIDER_EVENT',
  PROCESS_MARKETPLACE_EVENT: 'PROCESS_MARKETPLACE_EVENT',
  SYNC_MARKETPLACE_ORDER: 'SYNC_MARKETPLACE_ORDER',
  SYNC_MARKETPLACE_REFUND: 'SYNC_MARKETPLACE_REFUND',
  SYNC_SETTLEMENT: 'SYNC_SETTLEMENT',
  PUSH_LISTING_PRICES: 'PUSH_LISTING_PRICES',
  PUSH_LISTING_DETAILS: 'PUSH_LISTING_DETAILS',
  UNLIST_LISTING: 'UNLIST_LISTING',
  FULFIL_CHANNEL_ORDER: 'FULFIL_CHANNEL_ORDER',
  RECONCILE_PURCHASE: 'RECONCILE_PURCHASE',
  RECONCILE_PROVIDER_ORDERS: 'RECONCILE_PROVIDER_ORDERS',
  CHECK_PROVIDER_BALANCE: 'CHECK_PROVIDER_BALANCE',
} as const;
export type JobType = (typeof JobType)[keyof typeof JobType];

export interface EnqueueOptions {
  dedupeKey?: string;
  runAt?: Date;
  maxAttempts?: number;
  /**
   * For jobs that sync current state somewhere (push prices, push details, unlist, settlement):
   * asked for again while the job is RUNNING, it runs once more when it finishes, because the
   * running copy may already have read the old state. Off for jobs that must not repeat work.
   */
  rerunIfRunning?: boolean;
}

export type JobHandler = (payload: Record<string, unknown>, ctx: { jobId: string; attempt: number }) => Promise<void>;

interface ClaimedJob {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
}

@Injectable()
export class JobQueue implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(JobQueue.name);
  private readonly handlers = new Map<string, JobHandler>();
  private readonly workerId = `${hostname()}:${process.pid}`;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly metrics: MetricsService,
    private readonly alerts: OpsAlerts,
  ) {}

  register(type: JobType, handler: JobHandler): void {
    this.handlers.set(type, handler);
  }

  /**
   * Insert a job inside the caller's transaction. With a dedupeKey, a second enqueue while
   * the first is still PENDING is coalesced into it. While the first is RUNNING it is also
   * coalesced, unless `rerunIfRunning`: then the running job is marked to run once more.
   */
  async enqueue(tx: Tx, type: JobType, payload: Record<string, unknown>, opts: EnqueueOptions = {}): Promise<void> {
    if (opts.rerunIfRunning) {
      await tx.$executeRaw`
        INSERT INTO "Job" ("id", "type", "payload", "dedupeKey", "runAt", "maxAttempts", "updatedAt")
        VALUES (gen_random_uuid(), ${type}, ${JSON.stringify(payload)}::jsonb, ${opts.dedupeKey ?? null},
                ${opts.runAt ?? new Date()}, ${opts.maxAttempts ?? 10}, now())
        ON CONFLICT ("dedupeKey") WHERE "status" IN ('PENDING', 'RUNNING') AND "dedupeKey" IS NOT NULL
        DO UPDATE SET "rerunRequested" = true WHERE "Job"."status" = 'RUNNING'`;
      return;
    }
    await tx.$executeRaw`
      INSERT INTO "Job" ("id", "type", "payload", "dedupeKey", "runAt", "maxAttempts", "updatedAt")
      VALUES (gen_random_uuid(), ${type}, ${JSON.stringify(payload)}::jsonb, ${opts.dedupeKey ?? null},
              ${opts.runAt ?? new Date()}, ${opts.maxAttempts ?? 10}, now())
      ON CONFLICT ("dedupeKey") WHERE "status" IN ('PENDING', 'RUNNING') AND "dedupeKey" IS NOT NULL
      DO NOTHING`;
  }

  onApplicationBootstrap(): void {
    if (!this.config.env.JOB_WORKER_ENABLED) return;
    const tick = async () => {
      if (this.stopped) return;
      try {
        await this.runDue();
      } catch (e) {
        this.logger.error(`worker tick failed: ${(e as Error).message}`);
      }
      if (!this.stopped) this.timer = setTimeout(tick, this.config.env.JOB_POLL_INTERVAL_MS);
    };
    this.timer = setTimeout(tick, this.config.env.JOB_POLL_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  /** Process every job that is due now. Returns how many ran. */
  async runDue(batch = 20): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let total = 0;
    try {
      await this.releaseStaleLocks();
      for (;;) {
        const jobs = await this.claim(batch);
        if (jobs.length === 0) break;
        for (const job of jobs) await this.execute(job);
        total += jobs.length;
      }
    } finally {
      this.running = false;
    }
    return total;
  }

  /**
   * Test/demo helper: run jobs until the queue is idle. Retries due within `horizonMs`
   * (backoff) are pulled forward so tests stay fast; longer timers (the 15-minute
   * purchase reconciliation, settlement polling) are left alone.
   */
  async drain(maxRounds = 50, horizonMs = 5 * 60_000): Promise<number> {
    let total = 0;
    for (let i = 0; i < maxRounds; i++) {
      await this.prisma.$executeRaw`
        UPDATE "Job" SET "runAt" = now()
        WHERE "status" = 'PENDING' AND "runAt" > now() AND "runAt" <= now() + ${horizonMs} * interval '1 millisecond'`;
      const n = await this.runDue();
      total += n;
      if (n === 0) return total;
    }
    throw new Error('drain(): queue did not become idle');
  }

  private async claim(limit: number): Promise<ClaimedJob[]> {
    return this.prisma.$queryRaw<ClaimedJob[]>`
      UPDATE "Job" SET "status" = 'RUNNING', "lockedAt" = now(), "lockedBy" = ${this.workerId},
                       "attempts" = "attempts" + 1, "updatedAt" = now()
      WHERE "id" IN (
        SELECT "id" FROM "Job"
        WHERE "status" = 'PENDING' AND "runAt" <= now()
        ORDER BY "runAt", "createdAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "type", "payload", "attempts", "maxAttempts"`;
  }

  private async execute(job: ClaimedJob): Promise<void> {
    const handler = this.handlers.get(job.type);
    const stopTimer = this.metrics.jobDuration.startTimer({ type: job.type });
    try {
      if (!handler) throw new PermanentError(`no handler registered for ${job.type}`);
      await handler(job.payload, { jobId: job.id, attempt: job.attempts });
      stopTimer();
      // One statement, so a rerun asked for at the last moment is never lost: the enqueue's
      // ON CONFLICT and this update lock the same row.
      await this.prisma.$executeRaw`
        UPDATE "Job" SET
          "status" = CASE WHEN "rerunRequested" THEN 'PENDING'::"JobStatus" ELSE 'SUCCEEDED'::"JobStatus" END,
          "attempts" = CASE WHEN "rerunRequested" THEN 0 ELSE "attempts" END,
          "runAt" = now(), "rerunRequested" = false, "lockedAt" = NULL, "lastError" = NULL, "updatedAt" = now()
        WHERE "id" = ${job.id}::uuid`;
      this.metrics.jobRuns.inc({ type: job.type, result: 'succeeded' });
    } catch (e) {
      stopTimer();
      if (e instanceof DeferJob) {
        this.metrics.jobRuns.inc({ type: job.type, result: 'deferred' });
        await this.prisma.job.update({
          where: { id: job.id },
          data: { status: 'PENDING', runAt: new Date(Date.now() + e.delayMs), lockedAt: null, attempts: { decrement: 1 }, rerunRequested: false, lastError: `deferred: ${e.message}`.slice(0, 2000) },
        });
        return;
      }
      const err = e as Error;
      const permanent = err instanceof PermanentError;
      const exhausted = job.attempts >= job.maxAttempts;
      const delay = err instanceof RetryableError && err.retryAfterMs !== undefined ? err.retryAfterMs : backoffMs(job.attempts);
      await this.prisma.job.update({
        where: { id: job.id },
        data: {
          status: permanent || exhausted ? 'DEAD' : 'PENDING',
          // A retry reads the state again anyway. A DEAD job keeps the request, so a retry runs it.
          runAt: new Date(Date.now() + delay),
          lockedAt: null,
          lastError: `${err.name}: ${err.message}`.slice(0, 2000),
        },
      });
      this.metrics.jobRuns.inc({ type: job.type, result: permanent || exhausted ? 'dead' : 'retry' });
      const level = permanent || exhausted ? 'error' : 'warn';
      this.logger[level](`job ${job.type} ${job.id} attempt ${job.attempts} failed: ${err.message}${permanent || exhausted ? ' (DEAD)' : ''}`);
      if (permanent || exhausted) {
        this.alerts.raise('error', 'JOB_DEAD', `${job.type} gave up after ${job.attempts} attempt(s): ${err.message}`.slice(0, 500), { jobId: job.id, type: job.type, payload: job.payload });
      }
    }
  }

  /**
   * Run a DEAD job again (after the cause is fixed): fresh attempts, due now. A job in
   * any other state is left alone, so a double click cannot run it twice. When a newer job
   * for the same work (same dedupeKey) is already queued, that job covers it: the dead one
   * is marked SUPERSEDED instead of being queued a second time.
   */
  async retry(id: string, actor: string): Promise<{ id: string; status: string; supersededBy?: string }> {
    const job = await this.prisma.job.findUnique({ where: { id }, select: { status: true, type: true, dedupeKey: true } });
    if (!job) throw new NotFoundError('Job', id);
    if (job.status !== 'DEAD') throw new ConflictError(`Job ${id} is ${job.status}, only DEAD jobs can be retried`);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const newer = job.dedupeKey
          ? await tx.job.findFirst({ where: { dedupeKey: job.dedupeKey, status: { in: ['PENDING', 'RUNNING'] } }, select: { id: true } })
          : null;
        const n = await tx.job.updateMany({
          where: { id, status: 'DEAD' },
          data: newer
            ? { status: 'SUPERSEDED', lastError: `superseded by job ${newer.id}` }
            : { status: 'PENDING', attempts: 0, runAt: new Date(), lockedAt: null, lockedBy: null },
        });
        if (n.count === 0) throw new ConflictError(`Job ${id} is no longer DEAD`);
        await tx.auditLog.create({ data: { actor, action: 'job.retry', entity: 'Job', entityId: id, after: { type: job.type, ...(newer ? { supersededBy: newer.id } : {}) } } });
        return newer ? { id, status: 'SUPERSEDED', supersededBy: newer.id } : { id, status: 'PENDING' };
      });
    } catch (e) {
      // A job with the same key was queued between our check and the update.
      if ((e as { code?: string }).code === 'P2002') throw new ConflictError(`A newer job for the same work was just queued; job ${id} was left as it is`);
      throw e;
    }
  }

  /** Make every pending job of a type due now (e.g. purchases after the provider account is topped up). */
  async wake(type: JobType): Promise<number> {
    return this.prisma.$executeRaw`UPDATE "Job" SET "runAt" = now(), "updatedAt" = now() WHERE "type" = ${type} AND "status" = 'PENDING' AND "runAt" > now()`;
  }

  /** A worker that died mid-job leaves it RUNNING; hand it back after 5 minutes. */
  private async releaseStaleLocks(): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "Job" SET "status" = 'PENDING', "lockedAt" = NULL, "updatedAt" = now()
      WHERE "status" = 'RUNNING' AND "lockedAt" < now() - interval '5 minutes'`;
  }
}

/** Exponential backoff with jitter: 2s, 4s, 8s ... capped at 10 minutes. */
export function backoffMs(attempt: number): number {
  const base = Math.min(2 ** attempt * 1000, 10 * 60 * 1000);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}
