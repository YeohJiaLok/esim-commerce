import type { ListingPlan } from './types.js';

/** Render a plan as Markdown (used by `npm run listings` and pasted into the README). */
export function planToMarkdown(plan: ListingPlan, opts: { showVariations?: boolean } = {}): string {
  const lines: string[] = [];
  const skus = plan.listings.reduce((n, l) => n + l.variations.length, 0);
  lines.push(`### ${plan.channel}: ${plan.listings.length} listings, ${skus} variations, ${plan.dropped.length} products dropped`, '');
  lines.push('| # | Listing | Tier 1 | Tier 2 | SKUs | Price range (MYR) | Ratio |');
  lines.push('|---|---|---|---|---|---|---|');
  plan.listings.forEach((l, i) => {
    const t1 = `${l.tier1Name}: ${compact(l.tier1Options)}`;
    const t2 = l.tier2Name ? `${l.tier2Name}: ${compact(l.tier2Options)}` : '-';
    lines.push(
      `| ${i + 1} | ${l.title} | ${t1} | ${t2} | ${l.variations.length} | ${l.minPriceMyr.toFixed(2)} - ${l.maxPriceMyr.toFixed(2)} | ${l.priceRatio.toFixed(2)}x |`,
    );
  });
  if (opts.showVariations) {
    for (const l of plan.listings) {
      lines.push('', `#### ${l.title}`, '', '| SKU | Variation | Provider product | Price (MYR) |', '|---|---|---|---|');
      for (const v of l.variations) {
        lines.push(`| ${v.sellerSku} | ${[v.tier1Value, v.tier2Value].filter(Boolean).join(' / ')} | ${v.productCode} | ${v.priceMyr.toFixed(2)} |`);
      }
    }
  }
  if (plan.dropped.length) {
    lines.push('', `<details><summary>${plan.dropped.length} dropped products on ${plan.channel}</summary>`, '');
    for (const d of plan.dropped) lines.push(`- \`${d.productCode}\`: ${d.reason}`);
    lines.push('', '</details>');
  }
  return lines.join('\n');
}

function compact(options: string[]): string {
  return options.map((o) => o.replace(/ Days?$/, '')).join(', ');
}
