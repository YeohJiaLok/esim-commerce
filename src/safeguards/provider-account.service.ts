import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { DeferJob } from '../common/errors.js';
import { dec } from '../common/money.js';
import { AppConfig } from '../config/app-config.js';
import { JobQueue, JobType } from '../jobs/job-queue.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { ESIM_PROVIDER, type EsimProvider } from '../provider/provider.types.js';
import { OpsAlerts } from './ops-alerts.js';

const STATE_ID = 'provider';
/** While paused, probe the balance this often. */
const PAUSED_PROBE_MS = 60_000;
/** While healthy, refresh the balance this often (feeds the low-balance warning and /metrics). */
const HEALTHY_PROBE_MS = 15 * 60_000;
/** Paused purchase jobs are woken explicitly on resume; this is only the safety net. */
const DEFER_MS = 10 * 60_000;

/**
 * Circuit breaker on the provider account.
 *
 * Without it, an empty prepaid balance (provider 4010) makes every queued purchase fail,
 * back off and retry until each unit exhausts its attempts and is marked FAILED, and
 * someone then re-queues them by hand. With it, the first 4010 pauses purchasing for
 * everyone: queued purchases wait (without using up attempts), ops is alerted once, the
 * balance is probed every minute, and purchasing resumes by itself after the top-up,
 * waking every waiting purchase at once.
 */
@Injectable()
export class ProviderAccountService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ProviderAccountService.name);
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobQueue,
    private readonly config: AppConfig,
    private readonly alerts: OpsAlerts,
    @Inject(ESIM_PROVIDER) private readonly provider: EsimProvider,
  ) {}

  onModuleInit(): void {
    this.jobs.register(JobType.CHECK_PROVIDER_BALANCE, async () => void (await this.checkBalance()));
  }

  onApplicationBootstrap(): void {
    if (!this.config.env.JOB_WORKER_ENABLED) return;
    this.timer = setInterval(() => void this.scheduleProbe().catch((e) => this.logger.error(`balance probe scheduling failed: ${(e as Error).message}`)), PAUSED_PROBE_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async state(db: Tx | PrismaService = this.prisma) {
    return db.providerAccountState.upsert({ where: { id: STATE_ID }, create: { id: STATE_ID }, update: {} });
  }

  /** Called by the purchase job before it opens a purchase intent. */
  async assertPurchasingAllowed(): Promise<void> {
    const s = await this.prisma.providerAccountState.findUnique({ where: { id: STATE_ID }, select: { purchasingPaused: true, pausedReason: true } });
    if (s?.purchasingPaused) throw new DeferJob(`purchasing paused: ${s.pausedReason ?? 'provider account'}`, DEFER_MS);
  }

  /** Trip the breaker (idempotent: only the first caller alerts). */
  async pause(tx: Tx, reason: string): Promise<boolean> {
    const { count } = await tx.providerAccountState.updateMany({
      where: { id: STATE_ID, purchasingPaused: false },
      data: { purchasingPaused: true, pausedReason: reason.slice(0, 500), pausedAt: new Date() },
    });
    if (count === 0) return false;
    await tx.auditLog.create({ data: { actor: 'system', action: 'provider.purchasing.pause', entity: 'ProviderAccountState', entityId: STATE_ID, after: { reason } } });
    await this.jobs.enqueue(tx, JobType.CHECK_PROVIDER_BALANCE, {}, { dedupeKey: 'provider-balance', runAt: new Date(Date.now() + PAUSED_PROBE_MS) });
    this.alerts.raise('error', 'PROVIDER_PURCHASING_PAUSED', `eSIM purchasing paused: ${reason}. Top up the provider account; purchasing resumes automatically.`);
    return true;
  }

  async resume(actor: string, reason: string): Promise<{ resumed: boolean; purchasesWoken: number }> {
    const resumed = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.providerAccountState.updateMany({
        where: { id: STATE_ID, purchasingPaused: true },
        data: { purchasingPaused: false, pausedReason: null, resumedAt: new Date() },
      });
      if (count) await tx.auditLog.create({ data: { actor, action: 'provider.purchasing.resume', entity: 'ProviderAccountState', entityId: STATE_ID, after: { reason } } });
      return count > 0;
    });
    const purchasesWoken = resumed ? await this.jobs.wake(JobType.PURCHASE_ESIM) : 0;
    if (resumed) this.logger.log(`purchasing resumed by ${actor} (${reason}); ${purchasesWoken} waiting purchases woken`);
    return { resumed, purchasesWoken };
  }

  /** Read the balance; warn when low; resume a paused breaker once money is back. */
  async checkBalance() {
    const { balance, currency } = await this.provider.getBalance();
    const bal = dec(balance);
    const s = await this.state();
    const low = bal.lessThan(this.config.env.PROVIDER_LOW_BALANCE_USD);
    await this.prisma.providerAccountState.update({
      where: { id: STATE_ID },
      data: { lastBalanceUsd: bal, balanceCheckedAt: new Date(), lowBalanceAlerted: low ? true : false },
    });
    if (low && !s.lowBalanceAlerted) {
      this.alerts.raise('warn', 'PROVIDER_LOW_BALANCE', `Provider balance is ${currency} ${bal.toFixed(2)} (warning threshold ${this.config.env.PROVIDER_LOW_BALANCE_USD}). Top up before purchases start failing.`);
    }
    let resumed = false;
    if (s.purchasingPaused) {
      if (bal.greaterThanOrEqualTo(this.config.env.PROVIDER_RESUME_MIN_BALANCE_USD)) {
        resumed = (await this.resume('system', `provider balance restored to ${currency} ${bal.toFixed(2)}`)).resumed;
      } else {
        await this.prisma.$transaction((tx) => this.jobs.enqueue(tx, JobType.CHECK_PROVIDER_BALANCE, {}, { dedupeKey: 'provider-balance', runAt: new Date(Date.now() + PAUSED_PROBE_MS) }));
      }
    }
    return { balanceUsd: bal.toFixed(2), currency, low, resumed, ...(await this.status()) };
  }

  async status() {
    const s = await this.state();
    return {
      purchasingPaused: s.purchasingPaused,
      pausedReason: s.pausedReason,
      pausedAt: s.pausedAt,
      resumedAt: s.resumedAt,
      lastBalanceUsd: s.lastBalanceUsd?.toFixed(2) ?? null,
      balanceCheckedAt: s.balanceCheckedAt,
      lowBalanceThresholdUsd: this.config.env.PROVIDER_LOW_BALANCE_USD,
      waitingPurchases: await this.prisma.job.count({ where: { type: JobType.PURCHASE_ESIM, status: 'PENDING' } }),
    };
  }

  private async scheduleProbe(): Promise<void> {
    const s = await this.state();
    const stale = !s.balanceCheckedAt || Date.now() - s.balanceCheckedAt.getTime() > HEALTHY_PROBE_MS;
    if (!s.purchasingPaused && !stale) return;
    await this.prisma.$transaction((tx) => this.jobs.enqueue(tx, JobType.CHECK_PROVIDER_BALANCE, {}, { dedupeKey: 'provider-balance' }));
  }
}
