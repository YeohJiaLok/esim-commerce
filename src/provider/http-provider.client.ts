import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../config/app-config.js';
import { ProviderError, type CreateOrderRequest, type EsimProvider, type ProviderOrderInfo } from './provider.types.js';

interface Envelope<T> {
  code: string;
  msg?: string;
  subCode?: string;
  subMsg?: string;
  data?: T;
}

/**
 * Real provider client (provider-api.md §1-5).
 * - Token cached until 60s before expiry; concurrent callers share one refresh.
 * - 2003/2004 (token invalid/unknown) -> drop token, fetch a new one, retry once.
 * - Every call has a hard timeout; a timeout is "transient" so the caller retries
 *   with the same idempotencyKey (§5.1).
 */
@Injectable()
export class HttpProviderClient implements EsimProvider {
  private readonly logger = new Logger(HttpProviderClient.name);
  private token: { value: string; expiresAt: number } | null = null;
  private tokenInFlight: Promise<string> | null = null;

  constructor(private readonly config: AppConfig) {}

  async listProducts(pageNum: number, pageSize: number) {
    return this.call<{ total: number; list: unknown[] }>('/eSIMApi/v2/products/list', { pageNum, pageSize });
  }

  async createOrder(req: CreateOrderRequest) {
    try {
      const data = await this.call<{ orderNo: string }>('/eSIMApi/v2/order/create', { ...req });
      return { orderNo: data.orderNo };
    } catch (e) {
      if (e instanceof ProviderError && e.subCode === '5000') {
        throw new ProviderError('order with this idempotency key still processing', 'stillProcessing', e.code, e.subCode);
      }
      throw e;
    }
  }

  async findOrders(q: { orderNo?: string; iccid?: string; channelOrderNo?: string }) {
    const data = await this.call<{ list: ProviderOrderInfo[] }>('/eSIMApi/v2/order/orders', q);
    return data.list ?? [];
  }

  async listOrders(q: { pageNum: number; pageSize: number; createdStartTime: string; createdEndTime: string }) {
    const data = await this.call<{ total: number; list: ProviderOrderInfo[] }>('/eSIMApi/v2/order/list', { ...q });
    return { total: Number(data.total ?? 0), list: data.list ?? [] };
  }

  async getBalance() {
    const data = await this.call<{ currency: string; accountList?: { type: string; status: string; balance: string }[] }>('/eSIMApi/v2/account/balance', {});
    const account = data.accountList?.find((a) => a.type === 'BASIC' && a.status === 'ENABLE') ?? data.accountList?.[0];
    if (!account) throw new ProviderError('account/balance: no account in response', 'business');
    return { currency: data.currency, balance: account.balance };
  }

  private async call<T>(path: string, body: Record<string, unknown>, retriedAuth = false): Promise<T> {
    const token = await this.getToken();
    const env = await this.post<T>(path, body, token);
    if (env.code === '2003' || env.code === '2004') {
      this.token = null;
      if (!retriedAuth) return this.call(path, body, true);
      throw new ProviderError(`auth failed: ${env.msg}`, 'auth', env.code);
    }
    if (env.code === '0000') return env.data as T;
    if (env.code === '2000' || env.code === '0429') {
      throw new ProviderError(`${path}: ${env.msg ?? env.code}`, 'transient', env.code, env.subCode);
    }
    throw new ProviderError(`${path}: ${env.subMsg || env.msg || env.code}`, 'business', env.code, env.subCode || undefined);
  }

  private async getToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    this.tokenInFlight ??= (async () => {
      try {
        const env = await this.post<{ accessToken: string; expires: number }>('/oauth/token', {
          accountId: this.config.env.PROVIDER_ACCOUNT_ID,
          secret: this.config.env.PROVIDER_SECRET,
        });
        if (env.code !== '0000' || !env.data) throw new ProviderError(`token: ${env.msg}`, 'auth', env.code);
        this.token = { value: env.data.accessToken, expiresAt: Date.now() + env.data.expires * 1000 };
        return this.token.value;
      } finally {
        this.tokenInFlight = null;
      }
    })();
    return this.tokenInFlight;
  }

  private async post<T>(path: string, body: Record<string, unknown>, token?: string): Promise<Envelope<T>> {
    let res: Response;
    try {
      res = await fetch(this.config.env.PROVIDER_BASE_URL + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.env.PROVIDER_TIMEOUT_MS),
      });
    } catch (e) {
      // Timeout or network error: the request may or may not have reached the provider.
      throw new ProviderError(`${path}: ${(e as Error).message}`, 'transient');
    }
    if (res.status >= 500 || res.status === 429) throw new ProviderError(`${path}: HTTP ${res.status}`, 'transient');
    try {
      return (await res.json()) as Envelope<T>;
    } catch {
      throw new ProviderError(`${path}: invalid JSON (HTTP ${res.status})`, 'transient');
    }
  }
}
