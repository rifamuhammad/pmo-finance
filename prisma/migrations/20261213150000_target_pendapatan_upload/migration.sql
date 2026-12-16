-- Upload target pendapatan dari Excel RAB: rincian target per layanan dan akun COA.
CREATE TABLE "RevenueTargetDetail" (
    "id" TEXT NOT NULL,
    "businessUnitId" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "productServiceId" TEXT NOT NULL,
    "serviceSku" TEXT NOT NULL,
    "serviceName" TEXT NOT NULL,
    "accountCode" TEXT NOT NULL,
    "accountName" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "unitPrice" DECIMAL(18,2),
    "annualTarget" DECIMAL(18,2) NOT NULL,
    "monthlyAmounts" JSONB NOT NULL,
    "note" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "sourceFileName" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RevenueTargetDetail_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "RevenueTargetDetail_businessUnitId_year_idx" ON "RevenueTargetDetail"("businessUnitId", "year");
CREATE INDEX "RevenueTargetDetail_year_idx" ON "RevenueTargetDetail"("year");

ALTER TABLE "RevenueTargetDetail" ADD CONSTRAINT "RevenueTargetDetail_businessUnitId_fkey" FOREIGN KEY ("businessUnitId") REFERENCES "BusinessUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RevenueTargetDetail" ADD CONSTRAINT "RevenueTargetDetail_productServiceId_fkey" FOREIGN KEY ("productServiceId") REFERENCES "ProductService"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
