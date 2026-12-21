-- FIN-70: dasar input invoice (harga atau nominal diterima) dan pembulatan hitung mundur.
ALTER TABLE "CustomerInvoice" ADD COLUMN "amountBasis" TEXT NOT NULL DEFAULT 'HARGA';
ALTER TABLE "CustomerInvoice" ADD COLUMN "roundingAmount" DECIMAL(18,2) NOT NULL DEFAULT 0;
