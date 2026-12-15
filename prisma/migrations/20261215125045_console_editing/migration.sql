-- AlterTable
ALTER TABLE "Listing" ADD COLUMN     "titleOverride" TEXT;

-- AlterTable
ALTER TABLE "ListingVariation" ADD COLUMN     "delistedAt" TIMESTAMPTZ(3),
ADD COLUMN     "delistedBy" TEXT;

-- CreateTable
CREATE TABLE "OpsAlert" (
    "id" UUID NOT NULL,
    "level" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "details" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpsAlert_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OpsAlert_createdAt_idx" ON "OpsAlert"("createdAt");
