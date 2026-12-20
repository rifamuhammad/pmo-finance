-- FIN-71 (CR-13): City Ledger pencatatan Internal UT
-- CreateTable
CREATE TABLE "InternalLedgerEntry" (
    "id" TEXT NOT NULL,
    "docNumber" TEXT NOT NULL,
    "businessUnitId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "usageDate" TIMESTAMP(3) NOT NULL,
    "activityTitle" TEXT NOT NULL,
    "productServiceId" TEXT,
    "description" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "unitLabel" TEXT,
    "unitPrice" DECIMAL(18,2) NOT NULL,
    "revenueAccountCode" TEXT NOT NULL,
    "taxScheme" TEXT NOT NULL DEFAULT 'PPN12_PMK131',
    "taxInclusive" BOOLEAN NOT NULL DEFAULT true,
    "taxCollectorProfile" TEXT NOT NULL DEFAULT 'INTERNAL_UT',
    "nilaiJual" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "dppPb1" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "dppPpn" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "dppPph" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "ppnAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "pph42Amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "pph23Rate15Amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "pph21Amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "pb1Amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "totalAmount" DECIMAL(18,2) NOT NULL,
    "notes" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "returnReason" TEXT,
    "submittedAt" TIMESTAMP(3),
    "recordedById" TEXT,
    "recordedByName" TEXT,
    "recordedAt" TIMESTAMP(3),
    "journalEntryId" TEXT,
    "settlementStatus" TEXT NOT NULL DEFAULT 'BELUM',
    "settlementId" TEXT,
    "unpaidNote" TEXT,
    "unpaidMarkedByName" TEXT,
    "unpaidMarkedAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InternalLedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InternalLedgerSettlement" (
    "id" TEXT NOT NULL,
    "docNumber" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "settlementDate" TIMESTAMP(3) NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "bankStatementLineId" TEXT,
    "referenceNo" TEXT,
    "notes" TEXT,
    "journalEntryId" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InternalLedgerSettlement_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InternalLedgerEntry_docNumber_key" ON "InternalLedgerEntry"("docNumber");

-- CreateIndex
CREATE INDEX "InternalLedgerEntry_businessUnitId_status_idx" ON "InternalLedgerEntry"("businessUnitId", "status");

-- CreateIndex
CREATE INDEX "InternalLedgerEntry_customerId_settlementStatus_idx" ON "InternalLedgerEntry"("customerId", "settlementStatus");

-- CreateIndex
CREATE UNIQUE INDEX "InternalLedgerSettlement_docNumber_key" ON "InternalLedgerSettlement"("docNumber");

-- CreateIndex
CREATE UNIQUE INDEX "InternalLedgerSettlement_bankStatementLineId_key" ON "InternalLedgerSettlement"("bankStatementLineId");

-- AddForeignKey
ALTER TABLE "InternalLedgerEntry" ADD CONSTRAINT "InternalLedgerEntry_businessUnitId_fkey" FOREIGN KEY ("businessUnitId") REFERENCES "BusinessUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InternalLedgerEntry" ADD CONSTRAINT "InternalLedgerEntry_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InternalLedgerEntry" ADD CONSTRAINT "InternalLedgerEntry_productServiceId_fkey" FOREIGN KEY ("productServiceId") REFERENCES "ProductService"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InternalLedgerEntry" ADD CONSTRAINT "InternalLedgerEntry_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "InternalLedgerSettlement"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InternalLedgerSettlement" ADD CONSTRAINT "InternalLedgerSettlement_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

