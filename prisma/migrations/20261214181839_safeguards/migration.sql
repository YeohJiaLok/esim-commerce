-- CreateEnum
CREATE TYPE "ReconciliationKind" AS ENUM ('ORPHAN_PROVIDER_ORDER', 'DUPLICATE_ESIM', 'UNRECORDED_ESIM', 'MISSING_AT_PROVIDER', 'COST_NOT_BOOKED', 'STALE_PROVIDER_CREDIT');

-- CreateEnum
CREATE TYPE "ReconciliationStatus" AS ENUM ('OPEN', 'RESOLVED');

-- CreateTable
CREATE TABLE "ProviderAccountState" (
    "id" TEXT NOT NULL DEFAULT 'provider',
    "purchasingPaused" BOOLEAN NOT NULL DEFAULT false,
    "pausedReason" TEXT,
    "pausedAt" TIMESTAMPTZ(3),
    "resumedAt" TIMESTAMPTZ(3),
    "lastBalanceUsd" DECIMAL(14,2),
    "balanceCheckedAt" TIMESTAMPTZ(3),
    "lowBalanceAlerted" BOOLEAN NOT NULL DEFAULT false,
    "lastReconciledAt" TIMESTAMPTZ(3),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProviderAccountState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReconciliationIssue" (
    "id" UUID NOT NULL,
    "kind" "ReconciliationKind" NOT NULL,
    "reference" TEXT NOT NULL,
    "providerOrderNo" TEXT,
    "channelOrderNo" TEXT,
    "unitId" UUID,
    "orderId" UUID,
    "amountMyr" DECIMAL(12,2),
    "details" JSONB NOT NULL,
    "status" "ReconciliationStatus" NOT NULL DEFAULT 'OPEN',
    "detectedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMPTZ(3),
    "resolvedBy" TEXT,
    "resolutionNote" TEXT,

    CONSTRAINT "ReconciliationIssue_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReconciliationIssue_status_detectedAt_idx" ON "ReconciliationIssue"("status", "detectedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ReconciliationIssue_kind_reference_key" ON "ReconciliationIssue"("kind", "reference");

-- The account-state table is a singleton.
ALTER TABLE "ProviderAccountState" ADD CONSTRAINT "ProviderAccountState_singleton" CHECK ("id" = 'provider');
INSERT INTO "ProviderAccountState" ("id", "updatedAt") VALUES ('provider', now()) ON CONFLICT DO NOTHING;
