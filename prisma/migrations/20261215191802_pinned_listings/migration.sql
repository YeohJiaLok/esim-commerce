-- AlterTable
ALTER TABLE "Listing" ADD COLUMN     "createdBy" TEXT,
ADD COLUMN     "pinned" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "pinnedProducts" TEXT[];
