import { createHash } from 'node:crypto';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { AppConfig } from '../config/app-config.js';
import type { Prisma } from '../generated/prisma/client.js';
import { JobQueue, JobType } from '../jobs/job-queue.service.js';
import { FulfilmentService } from '../orders/fulfilment.service.js';
import { PrismaService, isUniqueViolation } from '../prisma/prisma.service.js';
import { verifyProviderSignature } from './provider-signature.js';
import { RETRYABLE_ISSUE_CODES } from './provider.types.js';

export const PROVIDER_ACK = { code: '0000', msg: 'success' } as const;

interface OrderCreatedData {
  eventType: 1;
  idempotencyKey?: string;
  orderInfo?: { orderNo?: string; channelOrderNo?: string; iccid?: string; qrCode?: string; imsi?: string; msisdn?: string; latestActivationTime?: string };
}
interface StatusEntry { orderNo?: string; iccid?: string; orderStatus?: string; statusChangeTime?: string }
interface ProfileEntry { iccid?: string; state?: string; updateTime?: string }

/**
 * Provider webhooks (§7). Intake is deliberately tiny so we always answer well within
 * the 10 s limit: verify the signature, store the event once (unique dedupeKey),
 * enqueue processing in the same transaction, ACK. The provider re-sends until it
 * gets the exact ACK, so a crash before commit just means it arrives again.
 */
@Injectable()
export class ProviderEventsService implements OnModuleInit {
  private readonly logger = new Logger(ProviderEventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobQueue,
    private readonly fulfilment: FulfilmentService,
    private readonly config: AppConfig,
  ) {}

  onModuleInit(): void {
    this.jobs.register(JobType.PROCESS_PROVIDER_EVENT, (p) => this.process(String(p.eventId)));
  }

  /** Returns false if the signature is invalid (caller rejects the request). */
  async receive(body: Record<string, unknown>): Promise<{ accepted: boolean; duplicate: boolean }> {
    if (!verifyProviderSignature(body, this.config.env.PROVIDER_WEBHOOK_SECRET, this.config.env.PROVIDER_SIGN_ARRAY_MODE)) {
      this.logger.warn('provider webhook with invalid signature rejected');
      return { accepted: false, duplicate: false };
    }
    const data = (body.data ?? {}) as Record<string, unknown>;
    const eventType = String(data.eventType ?? 'unknown');
    try {
      await this.prisma.$transaction(async (tx) => {
        const event = await tx.inboundEvent.create({
          data: { source: 'PROVIDER', eventType, dedupeKey: dedupeKey(body), payload: body as Prisma.InputJsonValue },
        });
        await this.jobs.enqueue(tx, JobType.PROCESS_PROVIDER_EVENT, { eventId: event.id }, { dedupeKey: `provider-event:${event.id}` });
      });
      return { accepted: true, duplicate: false };
    } catch (e) {
      if (isUniqueViolation(e)) return { accepted: true, duplicate: true }; // seen before: ACK again, do nothing
      throw e;
    }
  }

  async process(eventId: string): Promise<void> {
    const event = await this.prisma.inboundEvent.findUnique({ where: { id: eventId } });
    if (!event || event.status === 'PROCESSED' || event.status === 'IGNORED') return;
    const body = event.payload as Record<string, unknown>;
    const data = (body.data ?? {}) as Record<string, unknown>;
    let outcome: 'PROCESSED' | 'IGNORED' = 'PROCESSED';
    let note: string | null = null;
    try {
      switch (Number(data.eventType)) {
        case 1: {
          const r = await this.onOrderCreated(String(body.code), String(body.msg ?? ''), data as unknown as OrderCreatedData);
          if (r === 'UNKNOWN_ORDER') {
            outcome = 'IGNORED';
            note = 'no matching purchase (unknown idempotencyKey/channelOrderNo)';
          }
          break;
        }
        case 4:
          await this.onProfileChanged((data.data ?? []) as ProfileEntry[]);
          break;
        case 5:
          await this.onOrderStatusChanged((data.data ?? []) as StatusEntry[]);
          break;
        default:
          outcome = 'IGNORED';
          note = `eventType ${String(data.eventType)} not handled`;
      }
      await this.prisma.inboundEvent.update({ where: { id: eventId }, data: { status: outcome, error: note, processedAt: new Date() } });
    } catch (e) {
      await this.prisma.inboundEvent.update({ where: { id: eventId }, data: { status: 'FAILED', error: (e as Error).message.slice(0, 1000) } });
      throw e;
    }
  }

  private async onOrderCreated(code: string, msg: string, data: OrderCreatedData) {
    const ref = { idempotencyKey: data.idempotencyKey, channelOrderNo: data.orderInfo?.channelOrderNo };
    if (code !== '0000') {
      await this.fulfilment.failAttempt({ idempotencyKey: data.idempotencyKey }, code, msg || 'issue failed', RETRYABLE_ISSUE_CODES.has(code));
      return 'FAILED' as const;
    }
    const o = data.orderInfo;
    if (!o?.iccid || !o.qrCode || !o.orderNo) throw new Error('order created event without iccid/qrCode/orderNo');
    return this.fulfilment.applyIssued(ref, {
      orderNo: o.orderNo, iccid: o.iccid, qrCode: o.qrCode, imsi: o.imsi, msisdn: o.msisdn, latestActivationTime: o.latestActivationTime,
    });
  }

  /** Order status (eventType 5). Out-of-order events (older statusChangeTime) are ignored. */
  private async onOrderStatusChanged(entries: StatusEntry[]): Promise<void> {
    for (const e of entries) {
      const at = e.statusChangeTime ? new Date(e.statusChangeTime) : new Date();
      const unit = await this.prisma.esimUnit.findFirst({
        where: { OR: [...(e.orderNo ? [{ providerOrderNo: e.orderNo }] : []), ...(e.iccid ? [{ iccid: e.iccid }] : [])] },
      });
      if (!unit || !e.orderStatus) continue;
      await this.prisma.esimUnit.updateMany({
        where: { id: unit.id, OR: [{ providerStatusAt: null }, { providerStatusAt: { lt: at } }] },
        data: {
          providerStatus: e.orderStatus,
          providerStatusAt: at,
          ...(['ACTIVATED', 'INUSE'].includes(e.orderStatus) && !unit.activatedAt ? { activatedAt: at } : {}),
        },
      });
    }
  }

  /** Profile status (eventType 4): install/enable state of the eSIM on the phone. */
  private async onProfileChanged(entries: ProfileEntry[]): Promise<void> {
    for (const e of entries) {
      if (!e.iccid || !e.state) continue;
      const at = e.updateTime ? new Date(e.updateTime) : new Date();
      await this.prisma.esimUnit.updateMany({
        where: { iccid: e.iccid, OR: [{ profileStateAt: null }, { profileStateAt: { lt: at } }] },
        data: { profileState: e.state, profileStateAt: at },
      });
    }
  }
}

/**
 * Identity of an event for de-duplication. For eventType 1 it is the purchase
 * (idempotencyKey) and its outcome; for status/profile events, the content itself
 * (timestamp + sign excluded, since a re-push may re-sign with a new timestamp).
 */
export function dedupeKey(body: Record<string, unknown>): string {
  const data = (body.data ?? {}) as Record<string, unknown>;
  if (Number(data.eventType) === 1) {
    const info = (data.orderInfo ?? {}) as Record<string, unknown>;
    return `1:${String(data.idempotencyKey ?? info.channelOrderNo)}:${String(body.code)}:${String(info.iccid ?? '')}`;
  }
  return `${String(data.eventType)}:${createHash('sha256').update(JSON.stringify(data)).digest('hex')}`;
}
