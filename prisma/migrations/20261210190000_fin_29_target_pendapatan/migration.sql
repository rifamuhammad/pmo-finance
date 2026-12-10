-- FIN-29: target pendapatan per unit, per bulan, per jenis pendapatan. Menggantikan pengaturan rabTargets
-- (target tahunan) di SystemSetting PENERIMAAN_MASTER_CONFIG. Target lama tidak dipindahkan karena belum
-- dipisah per jenis; GM PMO menginput ulang lewat menu Target Pendapatan.
CREATE TABLE "RevenueTarget" (
    "id" TEXT NOT NULL,
    "businessUnitId" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "month" INTEGER NOT NULL,
    "revenueType" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "createdById" TEXT NOT NULL,
    "updatedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RevenueTarget_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RevenueTarget_businessUnitId_year_month_revenueType_key" ON "RevenueTarget"("businessUnitId", "year", "month", "revenueType");
CREATE INDEX "RevenueTarget_year_month_idx" ON "RevenueTarget"("year", "month");

ALTER TABLE "RevenueTarget" ADD CONSTRAINT "RevenueTarget_businessUnitId_fkey" FOREIGN KEY ("businessUnitId") REFERENCES "BusinessUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
