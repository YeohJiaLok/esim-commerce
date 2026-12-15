import { createHash } from 'node:crypto';
import { safeEqual } from '../common/http.js';

/**
 * Webhook signature, provider-api.md §7.5:
 *   1. every field except `sign`, skipping null/empty values
 *   2. nested objects flattened with dot paths (data.orderInfo.iccid)
 *   3. "key + value" strings sorted ascending (ASCII), joined with no separator
 *   4. md5(secret + joined + secret), lowercase hex
 *
 * Arrays are not specified by the provider. Our rule, "indexed" (default): an array
 * is an object keyed by position, so data.data[0].iccid becomes "data.data.0.iccid"
 * and iccidOrderList[1] becomes "...iccidOrderList.1". Reasons: it is the natural
 * extension of rule 2 (dot paths all the way down), it signs every element (any
 * tampering inside an array changes the signature), it is order-sensitive like the
 * data itself, and it needs no serialisation choices (spacing, key order) that two
 * implementations could disagree on. "json" (JSON.stringify of the array as the
 * value) is available behind PROVIDER_SIGN_ARRAY_MODE in case the provider confirms
 * that is what they do; the choice is config, not code.
 */
export type ArrayMode = 'indexed' | 'json';

export function signaturePairs(body: Record<string, unknown>, mode: ArrayMode = 'indexed'): string[] {
  const out: string[] = [];
  const visit = (value: unknown, path: string): void => {
    if (value === null || value === undefined || value === '') return;
    if (Array.isArray(value)) {
      if (value.length === 0) return;
      if (mode === 'json') out.push(path + JSON.stringify(value));
      else value.forEach((v, i) => visit(v, `${path}.${i}`));
      return;
    }
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) visit(v, path ? `${path}.${k}` : k);
      return;
    }
    out.push(path + String(value));
  };
  for (const [k, v] of Object.entries(body)) if (k !== 'sign') visit(v, k);
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function providerSign(body: Record<string, unknown>, secret: string, mode: ArrayMode = 'indexed'): string {
  return createHash('md5').update(secret + signaturePairs(body, mode).join('') + secret, 'utf8').digest('hex');
}

export function verifyProviderSignature(body: Record<string, unknown>, secret: string, mode: ArrayMode = 'indexed'): boolean {
  const sign = body.sign;
  if (typeof sign !== 'string' || sign.length !== 32) return false;
  return safeEqual(sign.toLowerCase(), providerSign(body, secret, mode));
}
