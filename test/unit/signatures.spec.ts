import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { lazadaApiSign, lazadaPushSign, verifyLazadaPush } from '../../src/channels/lazada/lazada.signing.js';
import { shopeeApiSign, shopeePushSign, verifyShopeePush } from '../../src/channels/shopee/shopee.signing.js';
import { providerSign, signaturePairs, verifyProviderSignature } from '../../src/provider/provider-signature.js';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

describe('provider webhook signature (§7.5)', () => {
  it('matches the worked example in the spec', () => {
    const body = { foo: 1, bar: 2, foo_bar: 3, foobar: 4, sign: 'x' };
    expect(signaturePairs(body).join('')).toBe('bar2foo1foo_bar3foobar4');
    expect(providerSign(body, 'S')).toBe(md5('Sbar2foo1foo_bar3foobar4S'));
  });

  it('flattens nested objects with dot paths and skips null/empty values', () => {
    const pairs = signaturePairs({ code: '0000', data: { eventType: 1, orderInfo: { iccid: '89', imsi: '', msisdn: null } } });
    expect(pairs).toEqual(['code0000', 'data.eventType1', 'data.orderInfo.iccid89']);
  });

  it('flattens arrays by index (our documented rule) or as JSON (configurable)', () => {
    const body = { data: { eventType: 4, data: [{ iccid: 'A', iccidOrderList: ['PV1', 'PV2'] }] } };
    expect(signaturePairs(body, 'indexed')).toEqual([
      'data.data.0.iccidA', 'data.data.0.iccidOrderList.0PV1', 'data.data.0.iccidOrderList.1PV2', 'data.eventType4',
    ]);
    expect(signaturePairs(body, 'json')).toEqual(['data.data[{"iccid":"A","iccidOrderList":["PV1","PV2"]}]', 'data.eventType4']);
  });

  it('verifies a correct signature and rejects any tampering, including inside arrays', () => {
    const body: Record<string, unknown> = { code: '0000', data: { eventType: 5, data: [{ orderNo: 'PV1', orderStatus: 'INUSE' }] } };
    body.sign = providerSign(body, 'secret');
    expect(verifyProviderSignature(body, 'secret')).toBe(true);
    expect(verifyProviderSignature({ ...body, sign: String(body.sign).toUpperCase() }, 'secret')).toBe(true);
    const tampered = structuredClone(body) as { data: { data: { orderStatus: string }[] } };
    tampered.data.data[0]!.orderStatus = 'USED';
    expect(verifyProviderSignature(tampered as never, 'secret')).toBe(false);
    expect(verifyProviderSignature(body, 'other-secret')).toBe(false);
    expect(verifyProviderSignature({ ...body, sign: undefined }, 'secret')).toBe(false);
  });
});

describe('Shopee signatures', () => {
  it('signs API calls over partner_id + path + timestamp + token + shop_id', () => {
    const a = shopeeApiSign('key', '2001', '/api/v2/order/get_order_list', 1700000000, 'tok', '99');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(shopeeApiSign('key', '2001', '/api/v2/order/get_order_list', 1700000001, 'tok', '99'));
  });
  it('verifies push Authorization = HMAC(url|body)', () => {
    const raw = Buffer.from('{"code":3}');
    const auth = shopeePushSign('key', 'https://x/webhooks/shopee', raw);
    expect(verifyShopeePush('key', 'https://x/webhooks/shopee', raw, auth)).toBe(true);
    expect(verifyShopeePush('key', 'https://x/webhooks/shopee', Buffer.from('{"code":4}'), auth)).toBe(false);
    expect(verifyShopeePush('key', 'https://x/webhooks/shopee', raw, undefined)).toBe(false);
  });
});

describe('Lazada signatures', () => {
  it('signs sorted params prefixed by the API path, uppercase hex', () => {
    const s1 = lazadaApiSign('secret', '/order/get', { order_id: '1', app_key: 'k', timestamp: '1' });
    const s2 = lazadaApiSign('secret', '/order/get', { timestamp: '1', app_key: 'k', order_id: '1' });
    expect(s1).toBe(s2);
    expect(s1).toMatch(/^[0-9A-F]{64}$/);
  });
  it('verifies push Authorization = HMAC(appKey + body)', () => {
    const raw = Buffer.from('{"message_type":0}');
    expect(verifyLazadaPush('k', 's', raw, lazadaPushSign('k', 's', raw))).toBe(true);
    expect(verifyLazadaPush('k', 's', raw, lazadaPushSign('k', 'wrong', raw))).toBe(false);
  });
});
