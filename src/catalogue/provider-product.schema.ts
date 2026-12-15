import { z } from 'zod';

/**
 * ProductInfo as documented in provider-api.md §4.1. Optional fields are optional
 * because the real catalogue omits them (no product carries cardType, periodType,
 * limitSpeed, mccList or lastModifiedTime), and we must not reject a sync for that.
 */
export const providerProductSchema = z.object({
  productCode: z.string().min(1),
  productName: z.string().min(1),
  productType: z.enum(['DAILY_PACK', 'DATA_PACK']),
  countryCodeList: z.array(z.string().length(2)).min(1),
  mccList: z.array(z.string()).optional(),
  netPrice: z.union([z.number(), z.string()]).transform((v) => String(v)),
  periodType: z.number().int().optional(),
  usagePeriod: z.number().int().positive(),
  validityPeriod: z.number().int().positive(),
  dataLimited: z.enum(['Y', 'N']),
  dataTotal: z.number().positive().optional(),
  dataUnit: z.string().optional(),
  highSpeed: z.string().optional(),
  limitSpeed: z.string().optional(),
  activeType: z.string(),
  ruleDesc: z.string().optional(),
  cardType: z.string().optional(),
  lastModifiedTime: z.string().optional(),
});
export type ProviderProductInfo = z.infer<typeof providerProductSchema>;

export const providerProductListResponseSchema = z.object({
  code: z.string(),
  msg: z.string().optional(),
  data: z.object({ total: z.number().int(), list: z.array(z.unknown()) }),
});
