import { describe, expect, it } from 'vitest';
import { allocate, dec, sum } from '../../src/common/money.js';
import { defaultPriceMyr, effectivePriceMyr, priceRatio } from '../../src/pricing/pricing.js';

describe('pricing', () => {
  const rule = { markup: '1.5', usdToMyr: '4.00' };
  it('default price = cost x markup x FX, rounded half-up to sen', () => {
    expect(defaultPriceMyr('2.88', rule).toFixed(2)).toBe('17.28');
    expect(defaultPriceMyr('0.78', rule).toFixed(2)).toBe('4.68');
    expect(defaultPriceMyr('1.005', { markup: '1', usdToMyr: '1' }).toFixed(2)).toBe('1.01'); // half-up, no float error
  });
  it('an admin override wins over the rule', () => {
    expect(effectivePriceMyr('2.88', rule, '19.90').toFixed(2)).toBe('19.90');
    expect(effectivePriceMyr('2.88', rule, null).toFixed(2)).toBe('17.28');
  });
  it('price ratio is max/min', () => {
    expect(priceRatio(['10', '70']).toNumber()).toBe(7);
  });
});

describe('allocate', () => {
  it('splits exactly, never losing or inventing a sen', () => {
    const parts = allocate('10.00', ['1', '1', '1']);
    expect(parts.map((p) => p.toFixed(2))).toEqual(['3.34', '3.33', '3.33']);
    expect(sum(parts).toFixed(2)).toBe('10.00');
  });
  it('handles negative totals and uneven weights', () => {
    const parts = allocate('-1.61', ['34.56', '35.40']);
    expect(sum(parts).toFixed(2)).toBe('-1.61');
    expect(parts.every((p) => p.isNegative())).toBe(true);
  });
  it('falls back to equal weights when all weights are zero', () => {
    expect(sum(allocate('1.00', ['0', '0', '0'])).equals(dec(1))).toBe(true);
  });
});
