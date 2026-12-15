import { Injectable, Logger } from '@nestjs/common';
import type { DeliveryResult, EsimForDelivery } from '../channels/channel.types.js';

/**
 * Email delivery for website orders. Stubbed: logs instead of sending. A real
 * implementation would render the LPA string as a QR image and send via SES/SendGrid
 * with an idempotency key of channelOrderNo.
 */
@Injectable()
export class EmailNotifier {
  private readonly logger = new Logger('EmailNotifier');
  readonly sent: { to: string; esim: EsimForDelivery }[] = [];

  async sendEsim(to: string, esim: EsimForDelivery): Promise<DeliveryResult> {
    this.sent.push({ to, esim });
    this.logger.log(`email to ${maskEmail(to)}: eSIM ${esim.iccid} for ${esim.channelOrderNo}`);
    return { method: 'EMAIL', recipient: to, externalRef: `email:${esim.channelOrderNo}` };
  }
}

function maskEmail(e: string): string {
  const [u, d] = e.split('@');
  return `${(u ?? '').slice(0, 2)}***@${d ?? ''}`;
}
