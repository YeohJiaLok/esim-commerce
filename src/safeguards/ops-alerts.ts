import { Injectable, Logger } from '@nestjs/common';

export interface OpsAlert {
  level: 'warn' | 'error';
  code: string;
  message: string;
  details?: unknown;
  at: Date;
}

/**
 * Alerts for the operations team (balance running out, purchasing paused, money
 * discrepancies, prices below cost). Stubbed: structured log lines that a log-based
 * alert rule can match on `alert=<code>`. In production this would post to Slack /
 * PagerDuty. Kept in memory as well so tests and the admin UI can show recent ones.
 */
@Injectable()
export class OpsAlerts {
  private readonly logger = new Logger('OpsAlert');
  readonly recent: OpsAlert[] = [];

  raise(level: OpsAlert['level'], code: string, message: string, details?: unknown): void {
    const alert: OpsAlert = { level, code, message, details, at: new Date() };
    this.recent.unshift(alert);
    this.recent.length = Math.min(this.recent.length, 100);
    this.logger[level](`alert=${code} ${message}`);
  }
}
