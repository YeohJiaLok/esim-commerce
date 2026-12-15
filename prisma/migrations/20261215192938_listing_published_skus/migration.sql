-- AlterTable
ALTER TABLE "Listing" ADD COLUMN     "publishedSkus" TEXT[];

-- Listings already on a marketplace were published with the SKUs they hold now.
UPDATE "Listing" l SET "publishedSkus" = COALESCE(
  (SELECT array_agg(v."sellerSku" ORDER BY v."sellerSku") FROM "ListingVariation" v WHERE v."listingId" = l."id" AND v."isActive"),
  '{}')
WHERE l."externalItemId" IS NOT NULL;
