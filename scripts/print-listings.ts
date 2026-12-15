/**
 * Print the listing plan for every channel from the provider catalogue file, using
 * the default pricing rule. No database needed.
 *
 *   npm run listings                       # summary tables
 *   npm run listings -- --variations       # every SKU of every listing
 *   npm run listings -- --channel SHOPEE
 */
import { resolve } from 'node:path';
import { loadCatalogueFile } from '../src/catalogue/catalogue-file.js';
import { CHANNEL_POLICIES } from '../src/catalogue/grouping/policies.js';
import { buildListingPlan, validatePlan } from '../src/catalogue/grouping/plan.js';
import { planToMarkdown } from '../src/catalogue/grouping/report.js';
import type { ChannelCode } from '../src/catalogue/grouping/types.js';
import { defaultPriceMyr } from '../src/pricing/pricing.js';

const args = process.argv.slice(2);
const file = resolve(args.find((a) => a.endsWith('.json')) ?? 'data/provider-products.json');
const channelArg = args.includes('--channel') ? args[args.indexOf('--channel') + 1] : undefined;
const pricing = { markup: process.env.DEFAULT_MARKUP ?? '1.5', usdToMyr: process.env.DEFAULT_USD_TO_MYR ?? '4.00' };

const { products } = loadCatalogueFile(file);
const priced = products.map((p) => ({ ...p, priceMyr: defaultPriceMyr(p.netPriceUsd, pricing) }));
const channels = (channelArg ? [channelArg] : ['SHOPEE', 'LAZADA', 'WEBSITE']) as ChannelCode[];

let failed = false;
console.log(`Catalogue: ${products.length} products. Pricing: cost x ${pricing.markup} x ${pricing.usdToMyr} MYR/USD.\n`);
for (const ch of channels) {
  const policy = CHANNEL_POLICIES[ch];
  const plan = buildListingPlan(priced, policy);
  const violations = validatePlan(plan, policy, products.map((p) => p.productCode));
  console.log(planToMarkdown(plan, { showVariations: args.includes('--variations') }));
  console.log(violations.length ? `\n**${violations.length} VIOLATIONS**: ${JSON.stringify(violations, null, 2)}\n` : `\nAll ${ch} limits satisfied; every product listed once or dropped with a reason.\n`);
  failed ||= violations.length > 0;
}
process.exit(failed ? 1 : 0);
