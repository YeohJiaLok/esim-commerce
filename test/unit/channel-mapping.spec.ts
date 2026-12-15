import { describe, expect, it } from 'vitest';
import { classifyFee, groupUnits } from '../../src/channels/lazada/lazada.adapter.js';
import { toShopeeTierVariation } from '../../src/channels/shopee/shopee.adapter.js';
import { deriveOrderStatus } from '../../src/orders/order-status.js';
import { classifyUsage, suggestBuyerRefund } from '../../src/refunds/refund.service.js';
import { dec } from '../../src/common/money.js';

describe('Shopee tier mapping', () => {
  it('maps our tiers to tier_variation and each SKU to a tier_index pair', () => {
    const r = toShopeeTierVariation(1, {
      listingId: 'L', title: 'T', tier1Name: 'Data', tier1Options: ['1GB/Day', '2GB/Day'], tier2Name: 'Days', tier2Options: ['1 Day', '2 Days'],
      variations: [{ sellerSku: 'A', tier1Value: '2GB/Day', tier2Value: '1 Day', priceMyr: '9.00' }],
    });
    expect(r.tier_variation.map((t) => t.name)).toEqual(['Data', 'Days']);
    expect(r.model[0]).toMatchObject({ tier_index: [1, 0], model_sku: 'A', original_price: 9 });
  });
});

describe('Lazada mapping', () => {
  it('groups one-order-item-per-unit back into lines, keeping every unit reference', () => {
    const lines = groupUnits([
      { order_item_id: 1, order_id: 9, sku: 'X', item_price: '10.00', paid_price: '10.00', status: 'pending' },
      { order_item_id: 2, order_id: 9, sku: 'X', item_price: '10.00', paid_price: '10.00', status: 'pending' },
      { order_item_id: 3, order_id: 9, sku: 'Y', item_price: '1,200.50', paid_price: '1,200.50', status: 'pending' },
    ]);
    expect(lines).toEqual([
      expect.objectContaining({ sellerSku: 'X', quantity: 2, unitRefs: ['1', '2'], unitPriceMyr: '10.00' }),
      expect.objectContaining({ sellerSku: 'Y', quantity: 1, unitRefs: ['3'], unitPriceMyr: '1200.50' }),
    ]);
  });
  it('classifies finance transactions by fee name', () => {
    expect(classifyFee('Item Price Credit')).toBe('SALE');
    expect(classifyFee('Commission')).toBe('CHANNEL_COMMISSION');
    expect(classifyFee('Payment Fee')).toBe('PAYMENT_FEE');
    expect(classifyFee('Reversal Item Price')).toBe('BUYER_REFUND');
    expect(classifyFee('Seller Voucher')).toBe('CHANNEL_ADJUSTMENT');
    expect(classifyFee('LazCoins Discount Programme Fee')).toBe('CHANNEL_ADJUSTMENT');
  });
});

describe('order status derivation', () => {
  const u = (status: 'PENDING' | 'PURCHASING' | 'ISSUED' | 'DELIVERED' | 'FAILED' | 'REFUNDED', delivered = false) => ({ status, deliveredAt: delivered ? new Date() : null });
  it.each([
    [[u('PENDING'), u('PENDING')], 'RECEIVED'],
    [[u('DELIVERED', true), u('PURCHASING')], 'FULFILLING'],
    [[u('DELIVERED', true), u('DELIVERED', true)], 'FULFILLED'],
    [[u('DELIVERED', true), u('REFUNDED', true)], 'FULFILLED'],
    [[u('DELIVERED', true), u('FAILED')], 'PARTIALLY_FAILED'],
    [[u('FAILED'), u('FAILED')], 'FAILED'],
    [[u('REFUNDED'), u('REFUNDED')], 'CANCELLED'],
  ] as const)('%j -> %s', (units, expected) => {
    expect(deriveOrderStatus([...units])).toBe(expected);
  });
});

describe('refund policy', () => {
  const base = { iccid: '89', providerStatus: null, profileState: null, activatedAt: null };
  it('classifies usage from provider webhooks', () => {
    expect(classifyUsage({ ...base, iccid: null })).toBe('NOT_PURCHASED');
    expect(classifyUsage(base)).toBe('NOT_INSTALLED');
    expect(classifyUsage({ ...base, profileState: 'Installed' })).toBe('INSTALLED_NOT_ACTIVATED');
    expect(classifyUsage({ ...base, providerStatus: 'INUSE' })).toBe('IN_USE');
    expect(classifyUsage({ ...base, providerStatus: 'USED' })).toBe('USED_UP_OR_EXPIRED');
  });
  it('suggests full refunds before use and pro-rata unused days for a day pass in use', () => {
    const unit = (activatedAt: Date | null) =>
      ({ ...base, activatedAt, unitNo: 1, orderItem: { unitPriceMyr: dec('50.00'), usagePeriodDays: 5, productType: 'DAILY_PACK', externalItemId: null, destinationId: 'TH', sellerSku: null } }) as never;
    expect(suggestBuyerRefund(unit(null), 'NOT_INSTALLED').amount.toFixed(2)).toBe('50.00');
    const now = new Date('2026-01-10T12:00:00Z');
    // activated 1.5 days ago -> 2 days counted as used -> 3 of 5 unused -> 30.00
    expect(suggestBuyerRefund(unit(new Date('2026-01-09T00:00:00Z')), 'IN_USE', now).amount.toFixed(2)).toBe('30.00');
    expect(suggestBuyerRefund(unit(null), 'USED_UP_OR_EXPIRED').amount.toFixed(2)).toBe('0.00');
  });
});
