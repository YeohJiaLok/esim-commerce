import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';

export interface OpsAlert {
  level: 'warn' | 'error';
  code: string;
  message: string;
  details?: unknown;
  at: Date;
}

/**
 * Alerts for the operations team (balance running out, purchasing paused, money
 * discrepancies, prices below cost, jobs that gave up).
 *
 * Each alert is a structured log line that a log-based rule can match on
 * `alert=<code>` (production would page through Slack / PagerDuty from there) and a
 * row in OpsAlert, so the console shows alerts from every process: the API server, a
 * worker, a script. Raising never fails or waits on the caller's work: the row is
 * written outside the caller's transaction, and a failed write is only logged.
 */
@Injectable()
export class OpsAlerts implements OnModuleDestroy {
  private readonly logger = new Logger('OpsAlert');
  /** This process's latest alerts, newest first (tests read them without the DB). */
  readonly recent: OpsAlert[] = [];
  private readonly writes = new Set<Promise<unknown>>();

  constructor(private readonly prisma: PrismaService) {}

  raise(level: OpsAlert['level'], code: string, message: string, details?: unknown): void {
    const alert: OpsAlert = { level, code, message, details, at: new Date() };
    this.recent.unshift(alert);
    this.recent.length = Math.min(this.recent.length, 100);
    this.logger[level](`alert=${code} ${message}`);

    const write = this.prisma.opsAlert
      .create({ data: { level, code, message, details: details === undefined ? undefined : JSON.parse(JSON.stringify(details)), createdAt: alert.at } })
      .catch((e: Error) => this.logger.warn(`could not store alert ${code}: ${e.message}`))
      .finally(() => this.writes.delete(write));
    this.writes.add(write);
  }

  /** Latest stored alerts, newest first. */
  async list(limit = 100) {
    await this.flush();
    const rows = await this.prisma.opsAlert.findMany({ orderBy: { createdAt: 'desc' }, take: limit });
    return rows.map((r) => ({ level: r.level, code: r.code, message: r.message, details: r.details, at: r.createdAt }));
  }

  /** Wait until every alert raised so far is stored. */
  async flush(): Promise<void> {
    await Promise.all([...this.writes]);
  }

  async onModuleDestroy(): Promise<void> {
    await this.flush();
  }
}
