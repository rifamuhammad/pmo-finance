-- Rincian Buku Harian dipilih dari master Tarif Layanan. Catatan lama tetap memakai rincian teks.
ALTER TABLE "Payment" ADD COLUMN "productServiceId" TEXT;
CREATE INDEX "Payment_productServiceId_idx" ON "Payment"("productServiceId");
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_productServiceId_fkey" FOREIGN KEY ("productServiceId") REFERENCES "ProductService"("id") ON DELETE SET NULL ON UPDATE CASCADE;
