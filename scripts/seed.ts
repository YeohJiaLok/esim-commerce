/**
 * Seed a clean database:
 *   1. the default pricing rule (cost x DEFAULT_MARKUP x DEFAULT_USD_TO_MYR)
 *   2. the provider catalogue from data/provider-products.json (570 products)
 *   3. listings for WEBSITE, SHOPEE and LAZADA from the grouping engine
 *   4. in mock mode, "publish" marketplace listings to the fake Shopee/Lazada so they
 *      have item/model ids (needed for orders by model id and price pushes)
 * Idempotent: running it again changes nothing.
 */
import { resolve } from 'node:path';
import { createContext } from './bootstrap.js';

const app = await createContext();
try {
  const { AppConfig } = await import('../src/config/app-config.js');
  const { PrismaService } = await import('../src/prisma/prisma.service.js');
  const { CatalogueService } = await import('../src/catalogue/catalogue.service.js');
  const { ListingService } = await import('../src/catalogue/listing.service.js');
  const { loadCatalogueFile } = await import('../src/catalogue/catalogue-file.js');

  const config = app.get(AppConfig);
  const prisma = app.get(PrismaService);
  if ((await prisma.pricingRule.count()) === 0) {
    await prisma.pricingRule.create({
      data: { channel: null, markup: config.env.DEFAULT_MARKUP, usdToMyr: config.env.DEFAULT_USD_TO_MYR, createdBy: 'seed', effectiveFrom: new Date(0) },
    });
  }
  const { raw } = loadCatalogueFile(resolve('data/provider-products.json'));
  console.log('catalogue:', await app.get(CatalogueService).upsert(raw, { fullSnapshot: true }));

  const listings = app.get(ListingService);
  for (const ch of ['WEBSITE', 'SHOPEE', 'LAZADA'] as const) console.log('listings:', await listings.applyPlan(ch, 'seed'));
  if (config.isMock) for (const ch of ['SHOPEE', 'LAZADA'] as const) console.log('publish (fake marketplace):', await listings.publish(ch));
} finally {
  await app.close();
}
