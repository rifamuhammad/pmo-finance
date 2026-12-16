-- FIN-30: Kwitansi pendapatan harian terbit otomatis saat Final dengan nomor sendiri, nomor Buku Harian tetap.
ALTER TABLE "Payment" ADD COLUMN "kwitansiNumber" TEXT;
ALTER TABLE "Payment" ADD COLUMN "kwitansiType" TEXT;
CREATE UNIQUE INDEX "Payment_kwitansiNumber_key" ON "Payment"("kwitansiNumber");
