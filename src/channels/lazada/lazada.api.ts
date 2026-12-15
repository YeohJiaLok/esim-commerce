import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../config/app-config.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { lazadaApiSign } from './lazada.signing.js';

export type Params = Record<string, string | number | undefined>;

/** Transport for the Lazada Open Platform. Returns the whole JSON body (code "0" = ok). */
export interface LazadaApi {
  request<T = Record<string, unknown>>(method: 'GET' | 'POST', apiPath: string, params?: Params): Promise<T>;
}

export class LazadaApiError extends Error {
  constructor(message: string, readonly code: string, readonly retryable: boolean) {
    super(message);
    this.name = 'LazadaApiError';
  }
}

@Injectable()
export class LazadaHttpApi implements LazadaApi {
  constructor(
    private readonly config: AppConfig,
    private readonly prisma: PrismaService,
  ) {}

  async request<T>(method: 'GET' | 'POST', apiPath: string, params: Params = {}): Promise<T> {
    const cred = await this.prisma.channelCredential.findFirst({ where: { channel: 'LAZADA' } });
    if (!cred) throw new LazadaApiError('No Lazada credential: complete seller authorisation first', 'no_credential', false);
    const all: Record<string, string> = {
      app_key: this.config.env.LAZADA_APP_KEY,
      timestamp: String(Date.now()),
      sign_method: 'sha256',
      access_token: cred.accessToken,
    };
    for (const [k, v] of Object.entries(params)) if (v !== undefined) all[k] = String(v);
    all.sign = lazadaApiSign(this.config.env.LAZADA_APP_SECRET, apiPath, all);

    const url = `${this.config.env.LAZADA_BASE_URL}${apiPath}`;
    let res: Response;
    try {
      res =
        method === 'GET'
          ? await fetch(`${url}?${new URLSearchParams(all)}`, { signal: AbortSignal.timeout(15_000) })
          : await fetch(url, { method: 'POST', body: new URLSearchParams(all), signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      throw new LazadaApiError(`Lazada ${apiPath}: ${(e as Error).message}`, 'network', true);
    }
    const json = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
    if (res.status >= 500 || res.status === 429) throw new LazadaApiError(`Lazada ${apiPath}: HTTP ${res.status}`, String(res.status), true);
    if (json.code !== '0') {
      throw new LazadaApiError(`Lazada ${apiPath}: ${json.code} ${json.message ?? ''}`, json.code ?? 'unknown', json.code === 'ApiCallLimit' || json.code === 'ServiceTimeout');
    }
    return json as T;
  }
}
