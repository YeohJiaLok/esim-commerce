import { createHmac } from 'node:crypto';
import { safeEqual } from '../../common/http.js';

/**
 * Lazada Open Platform signatures.
 *  - API call: sort all params (incl. app_key, timestamp, sign_method, access_token) by
 *    key, concatenate key+value, prefix with the API path, HMAC-SHA256 with the app
 *    secret, uppercase hex.
 *  - Push: Authorization header = HMAC-SHA256(app_secret, app_key + raw_body), hex.
 */
export function lazadaApiSign(appSecret: string, apiPath: string, params: Record<string, string>): string {
  const base = apiPath + Object.keys(params).sort().map((k) => `${k}${params[k]}`).join('');
  return createHmac('sha256', appSecret).update(base, 'utf8').digest('hex').toUpperCase();
}

export function lazadaPushSign(appKey: string, appSecret: string, rawBody: string | Buffer): string {
  return createHmac('sha256', appSecret).update(appKey + rawBody.toString()).digest('hex');
}

export function verifyLazadaPush(appKey: string, appSecret: string, rawBody: Buffer, authorization: string | undefined): boolean {
  if (!authorization) return false;
  return safeEqual(authorization.trim().toLowerCase(), lazadaPushSign(appKey, appSecret, rawBody));
}
