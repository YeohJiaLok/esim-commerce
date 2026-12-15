import { ApiDoc } from './openapi.js';
import { Body, Controller, Headers, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ChannelSyncService } from '../channels/channel-sync.service.js';
import { MetricsService } from '../observability/metrics.service.js';
import { PROVIDER_ACK, ProviderEventsService } from '../provider/provider-events.service.js';

/**
 * Inbound webhooks. Each handler only verifies, stores and acknowledges; the work
 * happens in the job worker. That keeps us inside the provider's 10 s ACK window and
 * makes a slow or failing downstream step retryable instead of a lost webhook.
 */
@Controller('webhooks')
export class WebhooksController {
  constructor(
    private readonly provider: ProviderEventsService,
    private readonly sync: ChannelSyncService,
    private readonly metrics: MetricsService,
  ) {}

  /** Must answer exactly {"code":"0000","msg":"success"}, even for unknown orders (§7.1). */
  @Post('provider')
  @ApiDoc('eSIM provider events (order issued, profile and order status)', { description: 'Signature: md5(secret + sorted key+value pairs + secret). Always answers {"code":"0000","msg":"success"} once the signature is valid.' })
  @HttpCode(200)
  async providerWebhook(@Body() body: Record<string, unknown>, @Res({ passthrough: true }) res: Response) {
    const r = await this.provider.receive(body ?? {});
    this.metrics.webhooks.inc({ source: 'PROVIDER', result: r.accepted ? 'accepted' : 'bad_signature' });
    if (!r.accepted) {
      res.status(401);
      return { code: '4001', msg: 'invalid signature' };
    }
    return PROVIDER_ACK;
  }

  @Post('shopee')
  @ApiDoc('Shopee push (HMAC-SHA256 of url|body in Authorization)')
  @HttpCode(200)
  shopee(@Req() req: RawBodyRequest<Request>, @Headers('authorization') authorization: string | undefined, @Res({ passthrough: true }) res: Response) {
    return this.marketplace('SHOPEE', req, authorization, res);
  }

  @Post('lazada')
  @ApiDoc('Lazada push (HMAC-SHA256 of app_key+body in Authorization)')
  @HttpCode(200)
  lazada(@Req() req: RawBodyRequest<Request>, @Headers('authorization') authorization: string | undefined, @Res({ passthrough: true }) res: Response) {
    return this.marketplace('LAZADA', req, authorization, res);
  }

  private async marketplace(channel: 'SHOPEE' | 'LAZADA', req: RawBodyRequest<Request>, authorization: string | undefined, res: Response) {
    const ok = await this.sync.receivePush(channel, req.rawBody ?? Buffer.from(''), { authorization });
    this.metrics.webhooks.inc({ source: channel, result: ok ? 'accepted' : 'bad_signature' });
    if (!ok) {
      res.status(401);
      return { code: 'INVALID_SIGNATURE' };
    }
    return {};
  }
}
