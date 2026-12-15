/**
 * Port for the upstream eSIM provider (provider-api.md). The rest of the system only
 * depends on this interface; HttpProviderClient talks to the real API, MockProvider
 * simulates it in-process (including asynchronous, signed webhooks).
 */
export interface CreateOrderRequest {
  productCode: string;
  channelOrderNo: string;
  idempotencyKey: string;
  email?: string;
}

export interface ProviderOrderInfo {
  orderNo: string;
  channelOrderNo: string;
  productCode?: string;
  orderType?: string;
  orderStatus?: string;
  profileStatus?: string;
  activatedStartTime?: string;
  latestActivationTime?: string;
  createdTime?: string;
  qrCode?: string;
  cardInfo?: { iccid?: string; imsi?: string; msisdn?: string };
}

export interface EsimProvider {
  listProducts(pageNum: number, pageSize: number): Promise<{ total: number; list: unknown[] }>;
  /** Async: returns only the provider orderNo; the eSIM arrives by webhook eventType=1. */
  createOrder(req: CreateOrderRequest): Promise<{ orderNo: string | null }>;
  findOrders(q: { orderNo?: string; iccid?: string; channelOrderNo?: string }): Promise<ProviderOrderInfo[]>;
  /** §5.3: every order on our account created in a time window (paged, pageSize <= 100). */
  listOrders(q: { pageNum: number; pageSize: number; createdStartTime: string; createdEndTime: string }): Promise<{ total: number; list: ProviderOrderInfo[] }>;
  /** §5.7: prepaid balance we buy eSIMs from. */
  getBalance(): Promise<{ currency: string; balance: string }>;
}

/** Provider timestamps (§5.2 examples): ISO-8601 UTC without milliseconds. */
export function providerTime(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export const ESIM_PROVIDER = Symbol('ESIM_PROVIDER');

/**
 * Provider failure, classified for the caller:
 *  - transient: timeout, network, 2000, 0429 -> retry the SAME request (same idempotencyKey)
 *  - stillProcessing: subCode 5000 on create -> the request is in flight; wait for the webhook
 *  - business: definitive answer (product gone, balance low ...) -> see `retryLater`
 */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly kind: 'transient' | 'auth' | 'business' | 'stillProcessing',
    readonly code?: string,
    readonly subCode?: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
  /** Definitive failure that may succeed later with a NEW request (e.g. balance topped up). */
  get retryLater(): boolean {
    return this.kind === 'business' && ['4010', '5044', '4000', '5013'].includes(this.subCode ?? this.code ?? '');
  }
}

/** Issue-failure codes in webhook eventType=1 that are worth a new attempt later. */
export const RETRYABLE_ISSUE_CODES = new Set(['5044', '4010', '4000', '2000']);
