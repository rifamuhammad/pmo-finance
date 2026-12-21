-- FIN-32 Rekonsiliasi Tiga Sumber Data

-- Hasil pemeriksaan bukti Tunai oleh Bendahara
ALTER TABLE "PaymentSourceLine" ADD COLUMN IF NOT EXISTS "cashCheckStatus" TEXT;
ALTER TABLE "PaymentSourceLine" ADD COLUMN IF NOT EXISTS "cashCheckNote" TEXT;
ALTER TABLE "PaymentSourceLine" ADD COLUMN IF NOT EXISTS "cashCheckedById" TEXT;
ALTER TABLE "PaymentSourceLine" ADD COLUMN IF NOT EXISTS "cashCheckedByName" TEXT;
ALTER TABLE "PaymentSourceLine" ADD COLUMN IF NOT EXISTS "cashCheckedAt" TIMESTAMP(3);

-- Faktur pajak per invoice
CREATE TABLE IF NOT EXISTS "FakturPajak" (
    "id" TEXT NOT NULL,
    "customerInvoiceId" TEXT NOT NULL,
    "nomorFaktur" TEXT NOT NULL,
    "tanggalFaktur" TIMESTAMP(3) NOT NULL,
    "dpp" DECIMAL(18,2) NOT NULL,
    "ppn" DECIMAL(18,2) NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT NOT NULL,
    "updatedById" TEXT NOT NULL,
    "updatedByName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "FakturPajak_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "FakturPajak_customerInvoiceId_key" ON "FakturPajak"("customerInvoiceId");
CREATE UNIQUE INDEX IF NOT EXISTS "FakturPajak_nomorFaktur_key" ON "FakturPajak"("nomorFaktur");

DO $$ BEGIN
  ALTER TABLE "FakturPajak" ADD CONSTRAINT "FakturPajak_customerInvoiceId_fkey"
    FOREIGN KEY ("customerInvoiceId") REFERENCES "CustomerInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
