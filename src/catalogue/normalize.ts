import { destinationFor } from './destinations.js';
import type { ProviderProductInfo } from './provider-product.schema.js';

export type ProductType = 'DAILY_PACK' | 'DATA_PACK';
export type AllowanceKind = 'DAILY_CAPPED' | 'DAILY_UNLIMITED' | 'TOTAL';

/** The catalogue fields the rest of the system works with, provider quirks removed. */
export interface NormalizedProduct {
  productCode: string;
  name: string;
  productType: ProductType;
  destinationId: string;
  destinationName: string;
  countryCodes: string[];
  netPriceUsd: string;
  usagePeriodDays: number;
  validityPeriodDays: number;
  periodType: number | null;
  allowanceKind: AllowanceKind;
  allowanceMb: number | null;
  activeType: string;
  cardType: string | null;
  limitSpeed: string | null;
  ruleDesc: string | null;
  providerModifiedAt: Date | null;
}

const UNIT_MB: Record<string, number> = { MB: 1, GB: 1024, TB: 1024 * 1024 };

/** "1GB" -> 1024, "500MB" -> 500, "Unlimited"/"" -> null */
export function parseSizeToMb(value: string | undefined, unit?: string): number | null {
  if (!value) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(MB|GB|TB)?\s*$/i.exec(value);
  if (!m) return null;
  const u = (m[2] ?? unit ?? 'GB').toUpperCase();
  const factor = UNIT_MB[u];
  if (factor === undefined) return null;
  return Math.round(Number(m[1]) * factor);
}

export class CatalogueDataError extends Error {}

export function normalizeProduct(p: ProviderProductInfo): NormalizedProduct {
  const dest = destinationFor(p.countryCodeList);
  let allowanceKind: AllowanceKind;
  let allowanceMb: number | null;

  if (p.productType === 'DATA_PACK') {
    if (p.dataLimited !== 'Y' || p.dataTotal === undefined) {
      throw new CatalogueDataError(`${p.productCode}: DATA_PACK without dataTotal`);
    }
    allowanceKind = 'TOTAL';
    allowanceMb = parseSizeToMb(String(p.dataTotal), p.dataUnit ?? 'GB');
  } else {
    // Day pass. No highSpeed => no daily cap. The catalogue's ruleDesc agrees
    // ("Unlimited data every day") for all 60 such products.
    const perDay = parseSizeToMb(p.highSpeed);
    allowanceKind = perDay === null ? 'DAILY_UNLIMITED' : 'DAILY_CAPPED';
    allowanceMb = perDay;
  }

  return {
    productCode: p.productCode,
    name: p.productName,
    productType: p.productType,
    destinationId: dest.id,
    destinationName: dest.name,
    countryCodes: dest.countryCodes,
    netPriceUsd: p.netPrice,
    usagePeriodDays: p.usagePeriod,
    validityPeriodDays: p.validityPeriod,
    periodType: p.periodType ?? null,
    allowanceKind,
    allowanceMb,
    activeType: p.activeType,
    cardType: p.cardType ?? null,
    limitSpeed: p.limitSpeed ?? null,
    ruleDesc: p.ruleDesc ?? null,
    providerModifiedAt: p.lastModifiedTime ? new Date(p.lastModifiedTime) : null,
  };
}

/** Human label for the allowance, e.g. "1GB/Day", "Unlimited", "10GB". */
export function allowanceLabel(p: Pick<NormalizedProduct, 'allowanceKind' | 'allowanceMb'>): string {
  if (p.allowanceKind === 'DAILY_UNLIMITED' || p.allowanceMb === null) return 'Unlimited';
  const size = p.allowanceMb % 1024 === 0 ? `${p.allowanceMb / 1024}GB` : `${p.allowanceMb}MB`;
  return p.allowanceKind === 'DAILY_CAPPED' ? `${size}/Day` : size;
}

/** Sort key for the allowance axis: bigger allowance sorts later, unlimited last. */
export function allowanceRank(p: Pick<NormalizedProduct, 'allowanceKind' | 'allowanceMb'>): number {
  return p.allowanceMb ?? Number.MAX_SAFE_INTEGER;
}

export function daysLabel(days: number): string {
  return days === 1 ? '1 Day' : `${days} Days`;
}
