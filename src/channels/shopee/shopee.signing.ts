import { createHmac } from 'node:crypto';
import { safeEqual } from '../../common/http.js';

/**
 * Shopee Open Platform v2 signatures.
 *  - Shop API call:  HMAC-SHA256(partner_key, partner_id + api_path + timestamp + access_token + shop_id), hex
 *  - Public call:    HMAC-SHA256(partner_key, partner_id + api_path + timestamp), hex (auth endpoints)
 *  - Push (webhook): Authorization header = HMAC-SHA256(partner_key, push_url + "|" + raw_body), hex
 */
export function shopeeApiSign(partnerKey: string, partnerId: string, path: string, timestamp: number, accessToken = '', shopId = ''): string {
  return createHmac('sha256', partnerKey).update(`${partnerId}${path}${timestamp}${accessToken}${shopId}`).digest('hex');
}

export function shopeePushSign(partnerKey: string, pushUrl: string, rawBody: string | Buffer): string {
  return createHmac('sha256', partnerKey).update(`${pushUrl}|${rawBody.toString()}`).digest('hex');
}

export function verifyShopeePush(partnerKey: string, pushUrl: string, rawBody: Buffer, authorization: string | undefined): boolean {
  if (!authorization) return false;
  return safeEqual(authorization.trim().toLowerCase(), shopeePushSign(partnerKey, pushUrl, rawBody));
}
