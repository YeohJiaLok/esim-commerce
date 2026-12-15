import { readFileSync } from 'node:fs';
import { normalizeProduct, type NormalizedProduct } from './normalize.js';
import { providerProductListResponseSchema, providerProductSchema, type ProviderProductInfo } from './provider-product.schema.js';

/** Parse a saved /products/list response (the provider-products.json in the pack). */
export function loadCatalogueFile(path: string): { raw: ProviderProductInfo[]; products: NormalizedProduct[] } {
  const envelope = providerProductListResponseSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  const raw = envelope.data.list.map((p) => providerProductSchema.parse(p));
  return { raw, products: raw.map(normalizeProduct) };
}
