import { allowanceLabel, allowanceRank, daysLabel } from '../normalize.js';
import type { CurationRules, DroppedProduct, PricedProduct } from './types.js';

/**
 * Decide which products a channel will sell. Every drop carries a reason that ends
 * up in the plan output (and the README), because "you can drop products as long
 * as you explain why".
 */
export function curate(
  products: PricedProduct[],
  rules: CurationRules,
): { kept: PricedProduct[]; dropped: DroppedProduct[] } {
  const dropped: DroppedProduct[] = [];
  let kept = products;

  if (rules.dayPassDurations) {
    const allowed = new Set(rules.dayPassDurations);
    kept = kept.filter((p) => {
      if (p.productType !== 'DAILY_PACK' || allowed.has(p.usagePeriodDays)) return true;
      dropped.push({
        productCode: p.productCode,
        reason: `${p.destinationName} ${allowanceLabel(p)} ${daysLabel(p.usagePeriodDays)}: duration not offered on this channel (long tail trimmed to the standard set of durations)`,
      });
      return false;
    });
  }

  if (rules.dropDominated) {
    const survivors: PricedProduct[] = [];
    for (const p of kept) {
      const better = findDominator(p, kept);
      if (better) {
        dropped.push({
          productCode: p.productCode,
          reason: `${p.destinationName} ${allowanceLabel(p)} ${daysLabel(p.usagePeriodDays)} costs USD ${p.netPriceUsd} but ${allowanceLabel(better)} ${daysLabel(better.usagePeriodDays)} costs USD ${better.netPriceUsd}: dominated (same or more data and days for no more money)`,
        });
      } else {
        survivors.push(p);
      }
    }
    kept = survivors;
  }

  return { kept, dropped };
}

/**
 * q dominates p if it is the same destination and type, gives at least as much data
 * and at least as many days, costs no more, and is strictly better somewhere.
 * Exact ties (same allowance, days and cost) are resolved by productCode so exactly
 * one of a duplicate pair survives.
 */
export function findDominator(p: PricedProduct, all: PricedProduct[]): PricedProduct | undefined {
  const pCost = Number(p.netPriceUsd);
  const pRank = allowanceRank(p);
  return all.find((q) => {
    if (q === p || q.destinationId !== p.destinationId || q.productType !== p.productType) return false;
    const qCost = Number(q.netPriceUsd);
    const qRank = allowanceRank(q);
    if (qRank < pRank || q.usagePeriodDays < p.usagePeriodDays || qCost > pCost) return false;
    const strictlyBetter = qRank > pRank || q.usagePeriodDays > p.usagePeriodDays || qCost < pCost;
    return strictlyBetter || q.productCode < p.productCode;
  });
}
