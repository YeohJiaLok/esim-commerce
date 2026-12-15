import { Injectable, Logger } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AppConfig } from '../config/app-config.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { providerSign } from './provider-signature.js';
import { ProviderError, type CreateOrderRequest, type EsimProvider, type ProviderOrderInfo } from './provider.types.js';

type Fault =
  | { kind: 'timeoutAfterAccept' } // request reached the provider, response lost
  | { kind: 'timeoutBeforeAccept' } // request never reached the provider
  | { kind: 'business'; subCode: string };

type WebhookSink = (body: Record<string, unknown>) => Promise<void>;

interface MockOrder {
  info: ProviderOrderInfo;
  idempotencyKey: string;
  issueResult: 'success' | { failCode: string };
}

/**
 * In-process stand-in for the eSIM provider, faithful to the parts of the contract
 * that matter for correctness:
 *  - createOrder is idempotent per idempotencyKey (same key -> same orderNo, one eSIM)
 *  - the eSIM is NOT in the create response; it arrives later as a signed webhook
 *  - webhooks can be replayed (duplicates) and faults injected (timeouts, failures)
 *
 * Tests drive it explicitly (autoEmit=false, flushWebhooks()); `npm run dev` in mock
 * mode emits webhooks automatically shortly after each order.
 */
@Injectable()
export class MockProvider implements EsimProvider {
  private readonly logger = new Logger('MockProvider');
  private readonly byKey = new Map<string, MockOrder>();
  private readonly byOrderNo = new Map<string, MockOrder>();
  private readonly faults: Fault[] = [];
  private readonly issueOutcomes: ('success' | { failCode: string })[] = [];
  /** Orders created but not yet issued; issuing them emits the eventType=1 webhook. */
  private pendingIssue: MockOrder[] = [];
  private sink: WebhookSink | null = null;
  private seq = 0;
  /** Every createOrder HTTP call received, including retries. */
  readonly createCalls: CreateOrderRequest[] = [];
  readonly sentWebhooks: Record<string, unknown>[] = [];
  autoEmit = true;
  /** Prepaid balance (USD). Tests lower it to simulate running out of credit. */
  balanceUsd = '10000.00';
  /** Orders the provider has but whose create response and webhook never reached us. */
  private readonly orphans: MockOrder[] = [];

  constructor(private readonly config: AppConfig) {}

  // ---- EsimProvider -------------------------------------------------------

  async listProducts(pageNum: number, pageSize: number) {
    const file = resolve(process.cwd(), 'data/provider-products.json');
    const all = (JSON.parse(readFileSync(file, 'utf8')) as { data: { list: unknown[] } }).data.list;
    return { total: all.length, list: all.slice((pageNum - 1) * pageSize, pageNum * pageSize) };
  }

  async createOrder(req: CreateOrderRequest): Promise<{ orderNo: string | null }> {
    this.createCalls.push(req);
    const fault = this.faults.shift();
    if (fault?.kind === 'timeoutBeforeAccept') throw new ProviderError('mock: timeout', 'transient');
    if (fault?.kind === 'business') throw new ProviderError(`mock: business ${fault.subCode}`, 'business', '5000', fault.subCode);

    let order = this.byKey.get(req.idempotencyKey);
    if (!order) {
      const orderNo = `PV${Date.now()}${String(++this.seq).padStart(4, '0')}`;
      order = {
        idempotencyKey: req.idempotencyKey,
        issueResult: this.issueOutcomes.shift() ?? 'success',
        info: { orderNo, channelOrderNo: req.channelOrderNo, productCode: req.productCode, orderStatus: 'NOTACTIVE', orderType: 'MULTIPLEMONTHS_AUTO', createdTime: iso(new Date()) },
      };
      this.byKey.set(req.idempotencyKey, order);
      this.byOrderNo.set(orderNo, order);
      this.pendingIssue.push(order);
      if (this.autoEmit) setTimeout(() => void this.flushWebhooks(), 150);
    }
    if (fault?.kind === 'timeoutAfterAccept') throw new ProviderError('mock: timeout after accept', 'transient');
    return { orderNo: order.info.orderNo };
  }

  async findOrders(q: { orderNo?: string; iccid?: string; channelOrderNo?: string }) {
    return [...this.byOrderNo.values()]
      .filter((o) => (!q.orderNo || o.info.orderNo === q.orderNo) && (!q.iccid || o.info.cardInfo?.iccid === q.iccid) && (!q.channelOrderNo || o.info.channelOrderNo === q.channelOrderNo))
      .map((o) => o.info);
  }

  async listOrders(q: { pageNum: number; pageSize: number; createdStartTime: string; createdEndTime: string }) {
    const from = Date.parse(q.createdStartTime);
    const to = Date.parse(q.createdEndTime);
    const all = [...this.byOrderNo.values(), ...this.orphans]
      .map((o) => o.info)
      .filter((i) => i.createdTime && Date.parse(i.createdTime) >= from && Date.parse(i.createdTime) <= to)
      .sort((a, b) => a.orderNo.localeCompare(b.orderNo));
    return { total: all.length, list: all.slice((q.pageNum - 1) * q.pageSize, q.pageNum * q.pageSize) };
  }

  async getBalance() {
    return { currency: 'USD', balance: this.balanceUsd };
  }

  // ---- Test / demo controls ----------------------------------------------

  setWebhookSink(sink: WebhookSink): void {
    this.sink = sink;
  }
  injectFault(f: Fault): void {
    this.faults.push(f);
  }
  /** Outcome of the NEXT newly created provider order. */
  nextIssueFails(failCode: string): void {
    this.issueOutcomes.push({ failCode });
  }
  /** Number of distinct eSIMs the provider has (or will have) charged us for. */
  get esimsBought(): number {
    return [...this.byOrderNo.values()].filter((o) => o.issueResult === 'success').length;
  }

  /** Issue every pending eSIM and deliver its webhook. Returns how many were sent. */
  async flushWebhooks(): Promise<number> {
    const batch = this.pendingIssue;
    this.pendingIssue = [];
    for (const o of batch) await this.deliver(this.orderCreatedEvent(o));
    return batch.length;
  }

  /** Issue pending eSIMs but lose their webhooks (exercises reconciliation). */
  issueWithoutWebhooks(): number {
    const batch = this.pendingIssue;
    this.pendingIssue = [];
    for (const o of batch) this.orderCreatedEvent(o);
    return batch.length;
  }

  /** Re-send a webhook that was already delivered (provider retry / duplicate). */
  async replay(index = -1): Promise<void> {
    const body = this.sentWebhooks.at(index);
    if (body) await this.deliver(structuredClone(body));
  }

  async emitOrderStatus(orderNo: string, orderStatus: string, at = new Date()): Promise<void> {
    const o = this.byOrderNo.get(orderNo);
    if (!o) throw new Error(`mock: unknown order ${orderNo}`);
    o.info.orderStatus = orderStatus;
    await this.deliver(this.signed({
      eventType: 5,
      businessType: 'ESIM',
      data: [{ orderNo, channelOrderNo: o.info.channelOrderNo, iccid: o.info.cardInfo?.iccid, orderStatus, statusChangeTime: iso(at) }],
    }));
  }

  async emitProfileState(iccid: string, state: string, at = new Date()): Promise<void> {
    const o = [...this.byOrderNo.values()].find((x) => x.info.cardInfo?.iccid === iccid);
    await this.deliver(this.signed({
      eventType: 4,
      businessType: 'ESIM',
      data: [{ iccid, state, installDevice: 'iPhone 16 Pro', installCount: '1', installTime: iso(at), updateTime: iso(at), iccidOrderList: o ? [o.info.orderNo] : [] }],
    }));
  }

  /**
   * An eSIM the provider issued and charged us for that we never recorded (e.g. a
   * create call that succeeded after our side had given up). Reconciliation must find it.
   */
  addOrphanOrder(channelOrderNo: string, productCode = 'A-0047-ES-AU-K7-MQ-D-4D/60D-1GB'): string {
    const orderNo = `PV${Date.now()}${String(++this.seq).padStart(4, '0')}`;
    const o: MockOrder = { idempotencyKey: `orphan-${orderNo}`, issueResult: 'success', info: { orderNo, channelOrderNo, productCode, orderStatus: 'NOTACTIVE' } };
    this.orderCreatedEvent(o); // fills ICCID / QR / createdTime without sending anything
    this.orphans.push(o);
    return orderNo;
  }

  /**
   * A real provider keeps its order history; this in-process stand-in loses it when the
   * process restarts. In local development it rebuilds that history from the eSIMs we
   * recorded, so a provider reconciliation after a restart (or after `npm run demo`)
   * compares against what a real provider would return instead of flagging every eSIM
   * as missing. Returns the number of orders restored.
   */
  async restoreIssued(prisma: PrismaService): Promise<number> {
    const units = await prisma.esimUnit.findMany({
      where: { providerOrderNo: { not: null }, iccid: { not: null }, issuedAt: { not: null } },
      select: {
        channelOrderNo: true, providerOrderNo: true, iccid: true, qrCode: true, imsi: true, msisdn: true, issuedAt: true, providerStatus: true,
        orderItem: { select: { productCode: true } },
        attempts: { select: { idempotencyKey: true, providerOrderNo: true } },
      },
    });
    let restored = 0;
    for (const u of units) {
      const orderNo = u.providerOrderNo!;
      if (this.byOrderNo.has(orderNo)) continue;
      const key = u.attempts.find((a) => a.providerOrderNo === orderNo)?.idempotencyKey ?? `restored-${orderNo}`;
      const order: MockOrder = {
        idempotencyKey: key,
        issueResult: 'success',
        info: {
          orderNo, channelOrderNo: u.channelOrderNo, productCode: u.orderItem.productCode, orderStatus: u.providerStatus ?? 'NOTACTIVE',
          orderType: 'MULTIPLEMONTHS_AUTO', createdTime: iso(u.issuedAt!), qrCode: u.qrCode ?? undefined,
          cardInfo: { iccid: u.iccid!, imsi: u.imsi ?? undefined, msisdn: u.msisdn ?? undefined },
        },
      };
      this.byKey.set(key, order);
      this.byOrderNo.set(orderNo, order);
      restored++;
    }
    return restored;
  }

  reset(): void {
    this.orphans.length = 0;
    this.balanceUsd = '10000.00';
    this.byKey.clear();
    this.byOrderNo.clear();
    this.faults.length = 0;
    this.issueOutcomes.length = 0;
    this.pendingIssue = [];
    this.createCalls.length = 0;
    this.sentWebhooks.length = 0;
  }

  // ---- internals ------------------------------------------------------------

  private orderCreatedEvent(o: MockOrder): Record<string, unknown> {
    if (o.issueResult !== 'success') {
      return this.signed(
        { eventType: 1, businessType: 'ESIM', idempotencyKey: o.idempotencyKey, orderInfo: { orderNo: o.info.orderNo, channelOrderNo: o.info.channelOrderNo } },
        o.issueResult.failCode,
        'no card available',
      );
    }
    const iccid = `8999${String(Date.now()).slice(-9)}${String(randomInt(1e6)).padStart(6, '0')}`.slice(0, 19);
    const activation = Array.from({ length: 32 }, () => '0123456789ABCDEF'[randomInt(16)]).join('');
    o.info.qrCode = `LPA:1$rsp.provider.example$${activation}`;
    o.info.cardInfo = { iccid, imsi: `26003${randomInt(1e9)}`, msisdn: `8373${randomInt(1e5)}` };
    o.info.latestActivationTime = iso(new Date(Date.now() + 60 * 86400_000));
    o.info.createdTime ??= iso(new Date());
    o.info.profileStatus = 'nodownload';
    return this.signed({
      eventType: 1,
      businessType: 'ESIM',
      idempotencyKey: o.idempotencyKey,
      orderInfo: {
        orderNo: o.info.orderNo,
        channelOrderNo: o.info.channelOrderNo,
        iccid,
        qrCode: o.info.qrCode,
        imsi: o.info.cardInfo.imsi,
        msisdn: o.info.cardInfo.msisdn,
        latestActivationTime: o.info.latestActivationTime,
        createdTime: o.info.createdTime,
        orderType: o.info.orderType,
      },
    });
  }

  private signed(data: Record<string, unknown>, code = '0000', msg = 'success'): Record<string, unknown> {
    const body: Record<string, unknown> = { code, msg, timestamp: iso(new Date()), data };
    body.sign = providerSign(body, this.config.env.PROVIDER_WEBHOOK_SECRET, this.config.env.PROVIDER_SIGN_ARRAY_MODE);
    return body;
  }

  private async deliver(body: Record<string, unknown>): Promise<void> {
    this.sentWebhooks.push(body);
    if (!this.sink) {
      this.logger.warn('no webhook sink registered; event dropped');
      return;
    }
    await this.sink(body);
  }
}

function iso(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
