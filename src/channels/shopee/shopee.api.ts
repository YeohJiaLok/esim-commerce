import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../config/app-config.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { shopeeApiSign } from './shopee.signing.js';

export type Query = Record<string, string | number | undefined>;

/** Transport for Shopee Open Platform v2. Returns the `response` object of the envelope. */
export interface ShopeeApi {
  request<T = Record<string, unknown>>(method: 'GET' | 'POST', path: string, query?: Query, body?: unknown): Promise<T>;
}

export class ShopeeApiError extends Error {
  constructor(message: string, readonly error: string, readonly retryable: boolean) {
    super(message);
    this.name = 'ShopeeApiError';
  }
}

/**
 * Live transport: signs every call, refreshes the shop access token (4h lifetime,
 * refresh token 30 days) from ChannelCredential before it expires.
 */
@Injectable()
export class ShopeeHttpApi implements ShopeeApi {
  constructor(
    private readonly config: AppConfig,
    private readonly prisma: PrismaService,
  ) {}

  async request<T>(method: 'GET' | 'POST', path: string, query: Query = {}, body?: unknown): Promise<T> {
    const { partnerId, shopId } = this.ids();
    const accessToken = await this.accessToken();
    const timestamp = Math.floor(Date.now() / 1000);
    const sign = shopeeApiSign(this.config.env.SHOPEE_PARTNER_KEY, partnerId, path, timestamp, accessToken, shopId);
    const qs = new URLSearchParams({ partner_id: partnerId, timestamp: String(timestamp), access_token: accessToken, shop_id: shopId, sign });
    for (const [k, v] of Object.entries(query)) if (v !== undefined) qs.set(k, String(v));
    return this.send<T>(method, `${this.config.env.SHOPEE_BASE_URL}${path}?${qs}`, body);
  }

  private async send<T>(method: string, url: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      throw new ShopeeApiError(`Shopee ${url.split('?')[0]}: ${(e as Error).message}`, 'network', true);
    }
    const json = (await res.json().catch(() => ({}))) as { error?: string; message?: string; response?: T };
    if (res.status >= 500 || res.status === 429 || json.error === 'error_server' || json.error === 'error_busy') {
      throw new ShopeeApiError(`Shopee ${res.status} ${json.error ?? ''} ${json.message ?? ''}`, json.error ?? 'http', true);
    }
    if (json.error) throw new ShopeeApiError(`Shopee ${json.error}: ${json.message ?? ''}`, json.error, false);
    return (json.response ?? json) as T;
  }

  private ids() {
    return { partnerId: this.config.env.SHOPEE_PARTNER_ID, shopId: this.config.env.SHOPEE_SHOP_ID };
  }

  private async accessToken(): Promise<string> {
    const { partnerId, shopId } = this.ids();
    const cred = await this.prisma.channelCredential.findUnique({ where: { channel_shopId: { channel: 'SHOPEE', shopId } } });
    if (!cred) throw new ShopeeApiError('No Shopee credential: complete shop authorisation first', 'no_credential', false);
    if (cred.expiresAt.getTime() > Date.now() + 5 * 60_000) return cred.accessToken;

    const path = '/api/v2/auth/access_token/get';
    const timestamp = Math.floor(Date.now() / 1000);
    const sign = shopeeApiSign(this.config.env.SHOPEE_PARTNER_KEY, partnerId, path, timestamp);
    const qs = new URLSearchParams({ partner_id: partnerId, timestamp: String(timestamp), sign });
    const r = await this.send<{ access_token: string; refresh_token: string; expire_in: number }>(
      'POST',
      `${this.config.env.SHOPEE_BASE_URL}${path}?${qs}`,
      { refresh_token: cred.refreshToken, partner_id: Number(partnerId), shop_id: Number(shopId) },
    );
    await this.prisma.channelCredential.update({
      where: { id: cred.id },
      data: { accessToken: r.access_token, refreshToken: r.refresh_token, expiresAt: new Date(Date.now() + r.expire_in * 1000) },
    });
    return r.access_token;
  }
}
