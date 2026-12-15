-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('WEBSITE', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "ProductType" AS ENUM ('DAILY_PACK', 'DATA_PACK');

-- CreateEnum
CREATE TYPE "AllowanceKind" AS ENUM ('DAILY_CAPPED', 'DAILY_UNLIMITED', 'TOTAL');

-- CreateEnum
CREATE TYPE "ProductStatus" AS ENUM ('ACTIVE', 'DISCONTINUED');

-- CreateEnum
CREATE TYPE "ListingStatus" AS ENUM ('DRAFT', 'ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "SyncStatus" AS ENUM ('NOT_APPLICABLE', 'PENDING', 'IN_SYNC', 'FAILED');

-- CreateEnum
CREATE TYPE "PriceChangeReason" AS ENUM ('INITIAL', 'RULE_CHANGE', 'COST_CHANGE', 'ADMIN_OVERRIDE', 'OVERRIDE_CLEARED');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('RECEIVED', 'FULFILLING', 'FULFILLED', 'PARTIALLY_FAILED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "SettlementStatus" AS ENUM ('PROVISIONAL', 'SETTLED');

-- CreateEnum
CREATE TYPE "EsimStatus" AS ENUM ('PENDING', 'PURCHASING', 'ISSUED', 'DELIVERED', 'FAILED', 'CANCELLED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "AttemptStatus" AS ENUM ('CREATED', 'ACCEPTED', 'SUCCEEDED', 'FAILED');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('SENT', 'FAILED');

-- CreateEnum
CREATE TYPE "RefundOrigin" AS ENUM ('WEBSITE_BUYER', 'SHOPEE_CANCELLATION', 'SHOPEE_RETURN', 'LAZADA_CANCELLATION', 'LAZADA_REVERSE', 'ADMIN');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('REQUESTED', 'COMPLETED', 'REJECTED');

-- CreateEnum
CREATE TYPE "RefundLineStatus" AS ENUM ('ACTIVE', 'VOID');

-- CreateEnum
CREATE TYPE "UsageAtRefund" AS ENUM ('NOT_PURCHASED', 'NOT_INSTALLED', 'INSTALLED_NOT_ACTIVATED', 'IN_USE', 'USED_UP_OR_EXPIRED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "ProviderCreditStatus" AS ENUM ('NOT_REQUIRED', 'PENDING', 'RECORDED');

-- CreateEnum
CREATE TYPE "LedgerKind" AS ENUM ('SALE', 'CHANNEL_COMMISSION', 'CHANNEL_SERVICE_FEE', 'PAYMENT_FEE', 'CHANNEL_ADJUSTMENT', 'BUYER_REFUND', 'PROVIDER_COST', 'PROVIDER_CREDIT');

-- CreateEnum
CREATE TYPE "LedgerSource" AS ENUM ('ESTIMATE', 'WEBSITE_PAYMENT', 'SHOPEE_ESCROW', 'LAZADA_FINANCE', 'PROVIDER', 'ADMIN');

-- CreateEnum
CREATE TYPE "InboundSource" AS ENUM ('PROVIDER', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "InboundStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'IGNORED', 'FAILED');

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'DEAD');

-- CreateTable
CREATE TABLE "Destination" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "countryCodes" TEXT[],
    "sortOrder" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "Destination_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderProduct" (
    "id" UUID NOT NULL,
    "productCode" TEXT NOT NULL,
    "destinationId" TEXT NOT NULL,
    "productType" "ProductType" NOT NULL,
    "name" TEXT NOT NULL,
    "countryCodes" TEXT[],
    "netPriceUsd" DECIMAL(12,2) NOT NULL,
    "usagePeriodDays" INTEGER NOT NULL,
    "validityPeriodDays" INTEGER NOT NULL,
    "periodType" INTEGER,
    "allowanceKind" "AllowanceKind" NOT NULL,
    "allowanceMb" INTEGER,
    "activeType" TEXT NOT NULL,
    "cardType" TEXT,
    "limitSpeed" TEXT,
    "ruleDesc" TEXT,
    "status" "ProductStatus" NOT NULL DEFAULT 'ACTIVE',
    "providerModifiedAt" TIMESTAMPTZ(3),
    "lastSyncedAt" TIMESTAMPTZ(3) NOT NULL,
    "raw" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProviderProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PricingRule" (
    "id" UUID NOT NULL,
    "channel" "Channel",
    "markup" DECIMAL(8,4) NOT NULL,
    "usdToMyr" DECIMAL(12,6) NOT NULL,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PricingRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Listing" (
    "id" UUID NOT NULL,
    "channel" "Channel" NOT NULL,
    "groupKey" TEXT NOT NULL,
    "destinationId" TEXT NOT NULL,
    "productType" "ProductType" NOT NULL,
    "title" TEXT NOT NULL,
    "tier1Name" TEXT NOT NULL,
    "tier1Options" TEXT[],
    "tier2Name" TEXT,
    "tier2Options" TEXT[],
    "status" "ListingStatus" NOT NULL DEFAULT 'DRAFT',
    "externalItemId" TEXT,
    "syncStatus" "SyncStatus" NOT NULL DEFAULT 'PENDING',
    "syncError" TEXT,
    "lastSyncedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Listing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ListingVariation" (
    "id" UUID NOT NULL,
    "listingId" UUID NOT NULL,
    "channel" "Channel" NOT NULL,
    "providerProductId" UUID NOT NULL,
    "sellerSku" TEXT NOT NULL,
    "tier1Value" TEXT NOT NULL,
    "tier2Value" TEXT NOT NULL DEFAULT '',
    "sortOrder" INTEGER NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "externalModelId" TEXT,
    "priceOverrideMyr" DECIMAL(12,2),
    "priceMyr" DECIMAL(12,2) NOT NULL,
    "pushedPriceMyr" DECIMAL(12,2),
    "priceSyncStatus" "SyncStatus" NOT NULL DEFAULT 'PENDING',
    "priceSyncError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ListingVariation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PriceChange" (
    "id" UUID NOT NULL,
    "variationId" UUID NOT NULL,
    "oldPriceMyr" DECIMAL(12,2),
    "newPriceMyr" DECIMAL(12,2) NOT NULL,
    "reason" "PriceChangeReason" NOT NULL,
    "actor" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PriceChange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" UUID NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "externalOrderId" TEXT NOT NULL,
    "externalStatus" TEXT,
    "status" "OrderStatus" NOT NULL DEFAULT 'RECEIVED',
    "buyerName" TEXT,
    "buyerEmail" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'MYR',
    "itemsSubtotalMyr" DECIMAL(12,2) NOT NULL,
    "buyerPaidMyr" DECIMAL(12,2) NOT NULL,
    "usdToMyr" DECIMAL(12,6) NOT NULL,
    "settlementStatus" "SettlementStatus" NOT NULL DEFAULT 'PROVISIONAL',
    "settledAt" TIMESTAMPTZ(3),
    "needsAttention" BOOLEAN NOT NULL DEFAULT false,
    "attentionReason" TEXT,
    "placedAt" TIMESTAMPTZ(3) NOT NULL,
    "raw" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "externalItemId" TEXT,
    "variationId" UUID,
    "providerProductId" UUID NOT NULL,
    "productCode" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "destinationId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPriceMyr" DECIMAL(12,2) NOT NULL,
    "unitCostUsd" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EsimUnit" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "orderItemId" UUID NOT NULL,
    "unitNo" INTEGER NOT NULL,
    "channelOrderNo" TEXT NOT NULL,
    "externalLineRef" TEXT,
    "status" "EsimStatus" NOT NULL DEFAULT 'PENDING',
    "providerOrderNo" TEXT,
    "iccid" TEXT,
    "qrCode" TEXT,
    "imsi" TEXT,
    "msisdn" TEXT,
    "latestActivationAt" TIMESTAMPTZ(3),
    "providerStatus" TEXT,
    "providerStatusAt" TIMESTAMPTZ(3),
    "profileState" TEXT,
    "profileStateAt" TIMESTAMPTZ(3),
    "activatedAt" TIMESTAMPTZ(3),
    "costUsd" DECIMAL(12,2),
    "failureCode" TEXT,
    "failureMessage" TEXT,
    "retryResetAt" TIMESTAMPTZ(3),
    "issuedAt" TIMESTAMPTZ(3),
    "deliveredAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "EsimUnit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PurchaseAttempt" (
    "id" UUID NOT NULL,
    "unitId" UUID NOT NULL,
    "attemptNo" INTEGER NOT NULL,
    "idempotencyKey" VARCHAR(64) NOT NULL,
    "status" "AttemptStatus" NOT NULL DEFAULT 'CREATED',
    "providerOrderNo" TEXT,
    "requestCount" INTEGER NOT NULL DEFAULT 0,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "PurchaseAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EsimDelivery" (
    "id" UUID NOT NULL,
    "unitId" UUID NOT NULL,
    "method" TEXT NOT NULL,
    "recipient" TEXT,
    "status" "DeliveryStatus" NOT NULL,
    "externalRef" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EsimDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Refund" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "channel" "Channel" NOT NULL,
    "externalRefundId" TEXT NOT NULL,
    "origin" "RefundOrigin" NOT NULL,
    "status" "RefundStatus" NOT NULL,
    "reason" TEXT,
    "buyerRefundTotalMyr" DECIMAL(12,2) NOT NULL,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL,
    "decidedAt" TIMESTAMPTZ(3),
    "decidedBy" TEXT,
    "raw" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefundLine" (
    "id" UUID NOT NULL,
    "refundId" UUID NOT NULL,
    "unitId" UUID NOT NULL,
    "status" "RefundLineStatus" NOT NULL DEFAULT 'ACTIVE',
    "usageAtRefund" "UsageAtRefund" NOT NULL,
    "buyerRefundMyr" DECIMAL(12,2) NOT NULL,
    "providerCreditStatus" "ProviderCreditStatus" NOT NULL,
    "providerCreditUsd" DECIMAL(12,2),
    "providerTicketRef" TEXT,
    "providerCreditRecordedAt" TIMESTAMPTZ(3),
    "providerCreditRecordedBy" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RefundLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "orderItemId" UUID,
    "unitId" UUID,
    "refundLineId" UUID,
    "channel" "Channel" NOT NULL,
    "destinationId" TEXT,
    "kind" "LedgerKind" NOT NULL,
    "source" "LedgerSource" NOT NULL,
    "sourceRef" TEXT NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "currency" TEXT NOT NULL,
    "fxRateToMyr" DECIMAL(12,6) NOT NULL,
    "amountMyr" DECIMAL(14,4) NOT NULL,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InboundEvent" (
    "id" UUID NOT NULL,
    "source" "InboundSource" NOT NULL,
    "eventType" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "InboundStatus" NOT NULL DEFAULT 'RECEIVED',
    "error" TEXT,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMPTZ(3),

    CONSTRAINT "InboundEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Job" (
    "id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "dedupeKey" TEXT,
    "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 10,
    "runAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMPTZ(3),
    "lockedBy" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Job_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SyncCursor" (
    "channel" "Channel" NOT NULL,
    "resource" TEXT NOT NULL,
    "cursorAt" TIMESTAMPTZ(3) NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SyncCursor_pkey" PRIMARY KEY ("channel","resource")
);

-- CreateTable
CREATE TABLE "ChannelCredential" (
    "id" UUID NOT NULL,
    "channel" "Channel" NOT NULL,
    "shopId" TEXT NOT NULL,
    "accessToken" TEXT NOT NULL,
    "refreshToken" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ChannelCredential_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" UUID NOT NULL,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderProduct_productCode_key" ON "ProviderProduct"("productCode");

-- CreateIndex
CREATE INDEX "ProviderProduct_destinationId_productType_status_idx" ON "ProviderProduct"("destinationId", "productType", "status");

-- CreateIndex
CREATE INDEX "PricingRule_channel_effectiveFrom_idx" ON "PricingRule"("channel", "effectiveFrom");

-- CreateIndex
CREATE INDEX "Listing_channel_destinationId_productType_idx" ON "Listing"("channel", "destinationId", "productType");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_groupKey_key" ON "Listing"("channel", "groupKey");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_externalItemId_key" ON "Listing"("channel", "externalItemId");

-- CreateIndex
CREATE INDEX "ListingVariation_listingId_idx" ON "ListingVariation"("listingId");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_channel_providerProductId_key" ON "ListingVariation"("channel", "providerProductId");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_channel_sellerSku_key" ON "ListingVariation"("channel", "sellerSku");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_channel_externalModelId_key" ON "ListingVariation"("channel", "externalModelId");

-- CreateIndex
CREATE INDEX "PriceChange_variationId_createdAt_idx" ON "PriceChange"("variationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Order_orderNumber_key" ON "Order"("orderNumber");

-- CreateIndex
CREATE INDEX "Order_placedAt_idx" ON "Order"("placedAt");

-- CreateIndex
CREATE INDEX "Order_status_idx" ON "Order"("status");

-- CreateIndex
CREATE UNIQUE INDEX "Order_channel_externalOrderId_key" ON "Order"("channel", "externalOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItem_orderId_lineNo_key" ON "OrderItem"("orderId", "lineNo");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_channelOrderNo_key" ON "EsimUnit"("channelOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_providerOrderNo_key" ON "EsimUnit"("providerOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_iccid_key" ON "EsimUnit"("iccid");

-- CreateIndex
CREATE INDEX "EsimUnit_orderId_idx" ON "EsimUnit"("orderId");

-- CreateIndex
CREATE INDEX "EsimUnit_status_updatedAt_idx" ON "EsimUnit"("status", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_orderItemId_unitNo_key" ON "EsimUnit"("orderItemId", "unitNo");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_idempotencyKey_key" ON "PurchaseAttempt"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_unitId_attemptNo_key" ON "PurchaseAttempt"("unitId", "attemptNo");

-- CreateIndex
CREATE INDEX "EsimDelivery_unitId_idx" ON "EsimDelivery"("unitId");

-- CreateIndex
CREATE INDEX "Refund_orderId_idx" ON "Refund"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_channel_externalRefundId_key" ON "Refund"("channel", "externalRefundId");

-- CreateIndex
CREATE INDEX "RefundLine_unitId_idx" ON "RefundLine"("unitId");

-- CreateIndex
CREATE INDEX "RefundLine_providerCreditStatus_idx" ON "RefundLine"("providerCreditStatus");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerEntry_sourceRef_key" ON "LedgerEntry"("sourceRef");

-- CreateIndex
CREATE INDEX "LedgerEntry_orderId_idx" ON "LedgerEntry"("orderId");

-- CreateIndex
CREATE INDEX "LedgerEntry_occurredAt_channel_idx" ON "LedgerEntry"("occurredAt", "channel");

-- CreateIndex
CREATE INDEX "InboundEvent_status_receivedAt_idx" ON "InboundEvent"("status", "receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "InboundEvent_source_dedupeKey_key" ON "InboundEvent"("source", "dedupeKey");

-- CreateIndex
CREATE INDEX "Job_status_runAt_idx" ON "Job"("status", "runAt");

-- CreateIndex
CREATE UNIQUE INDEX "ChannelCredential_channel_shopId_key" ON "ChannelCredential"("channel", "shopId");

-- CreateIndex
CREATE INDEX "AuditLog_entity_entityId_idx" ON "AuditLog"("entity", "entityId");

-- AddForeignKey
ALTER TABLE "ProviderProduct" ADD CONSTRAINT "ProviderProduct_destinationId_fkey" FOREIGN KEY ("destinationId") REFERENCES "Destination"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Listing" ADD CONSTRAINT "Listing_destinationId_fkey" FOREIGN KEY ("destinationId") REFERENCES "Destination"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingVariation" ADD CONSTRAINT "ListingVariation_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingVariation" ADD CONSTRAINT "ListingVariation_providerProductId_fkey" FOREIGN KEY ("providerProductId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PriceChange" ADD CONSTRAINT "PriceChange_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "ListingVariation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "ListingVariation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_providerProductId_fkey" FOREIGN KEY ("providerProductId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EsimUnit" ADD CONSTRAINT "EsimUnit_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EsimUnit" ADD CONSTRAINT "EsimUnit_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseAttempt" ADD CONSTRAINT "PurchaseAttempt_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EsimDelivery" ADD CONSTRAINT "EsimDelivery_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundLine" ADD CONSTRAINT "RefundLine_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundLine" ADD CONSTRAINT "RefundLine_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_refundLineId_fkey" FOREIGN KEY ("refundLineId") REFERENCES "RefundLine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- =============================================================================
--  Partial / check constraints Prisma's schema language cannot express.
-- =============================================================================

-- A unit can have at most ONE live purchase attempt (CREATED/ACCEPTED/SUCCEEDED).
-- This is the database-level guarantee that an eSIM is never bought twice, even
-- if two workers race on the same unit.
CREATE UNIQUE INDEX "PurchaseAttempt_one_live_per_unit"
  ON "PurchaseAttempt" ("unitId") WHERE "status" <> 'FAILED';

-- A unit can be in at most one non-void refund.
CREATE UNIQUE INDEX "RefundLine_one_active_per_unit"
  ON "RefundLine" ("unitId") WHERE "status" = 'ACTIVE';

-- Coalesce duplicate jobs while one is still waiting or running.
CREATE UNIQUE INDEX "Job_dedupe_active"
  ON "Job" ("dedupeKey") WHERE "status" IN ('PENDING', 'RUNNING') AND "dedupeKey" IS NOT NULL;

-- Sanity checks on money and quantities.
ALTER TABLE "OrderItem"        ADD CONSTRAINT "OrderItem_quantity_positive"   CHECK ("quantity" > 0);
ALTER TABLE "OrderItem"        ADD CONSTRAINT "OrderItem_price_non_negative"  CHECK ("unitPriceMyr" >= 0);
ALTER TABLE "ListingVariation" ADD CONSTRAINT "Variation_price_positive"      CHECK ("priceMyr" > 0);
ALTER TABLE "RefundLine"       ADD CONSTRAINT "RefundLine_buyer_non_negative" CHECK ("buyerRefundMyr" >= 0);
ALTER TABLE "RefundLine"       ADD CONSTRAINT "RefundLine_credit_non_negative"
  CHECK ("providerCreditUsd" IS NULL OR "providerCreditUsd" >= 0);
ALTER TABLE "PricingRule"      ADD CONSTRAINT "PricingRule_positive"
  CHECK ("markup" > 0 AND "usdToMyr" > 0);

-- Tier slots are unique among ACTIVE variations only, so a re-plan can move
-- variations between listings, and a discontinued product does not block the slot
-- for its replacement.
CREATE UNIQUE INDEX "ListingVariation_active_slot"
  ON "ListingVariation" ("listingId", "tier1Value", "tier2Value") WHERE "isActive";
