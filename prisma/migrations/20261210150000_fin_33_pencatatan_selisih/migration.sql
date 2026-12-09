-- FIN-33 Pencatatan Selisih

-- Potongan MDR per sumber bayar
ALTER TABLE "PaymentSourceLine" ADD COLUMN IF NOT EXISTS "mdrFeeAmount" DECIMAL(18,2);
ALTER TABLE "PaymentSourceLine" ADD COLUMN IF NOT EXISTS "mdrRecordedById" TEXT;
ALTER TABLE "PaymentSourceLine" ADD COLUMN IF NOT EXISTS "mdrRecordedByName" TEXT;
ALTER TABLE "PaymentSourceLine" ADD COLUMN IF NOT EXISTS "mdrRecordedAt" TIMESTAMP(3);

-- Selisih rekonsiliasi
CREATE TABLE IF NOT EXISTS "RevenueDiscrepancy" (
    "id" TEXT NOT NULL,
    "docNumber" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "businessUnitId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'SELISIH',
    "amount" DECIMAL(18,2) NOT NULL,
    "cause" TEXT NOT NULL,
    "reasonsSnapshot" JSONB,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT NOT NULL,
    "unitExplanation" TEXT,
    "unitRespondedById" TEXT,
    "unitRespondedByName" TEXT,
    "unitRespondedAt" TIMESTAMP(3),
    "returnedForCorrection" BOOLEAN NOT NULL DEFAULT false,
    "correctedAt" TIMESTAMP(3),
    "resolutionNote" TEXT,
    "resolvedById" TEXT,
    "resolvedByName" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RevenueDiscrepancy_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "RevenueDiscrepancy_docNumber_key" ON "RevenueDiscrepancy"("docNumber");
CREATE INDEX IF NOT EXISTS "RevenueDiscrepancy_paymentId_idx" ON "RevenueDiscrepancy"("paymentId");
CREATE INDEX IF NOT EXISTS "RevenueDiscrepancy_businessUnitId_status_idx" ON "RevenueDiscrepancy"("businessUnitId", "status");

DO $$ BEGIN
  ALTER TABLE "RevenueDiscrepancy" ADD CONSTRAINT "RevenueDiscrepancy_paymentId_fkey"
    FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
