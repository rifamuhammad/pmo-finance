-- Kategori pelanggan (Bisnis atau Perorangan) dan status kelengkapan data pelanggan.
ALTER TABLE "Customer" ADD COLUMN "category" TEXT NOT NULL DEFAULT 'BISNIS';
ALTER TABLE "Customer" ADD COLUMN "dataComplete" BOOLEAN NOT NULL DEFAULT true;
UPDATE "Customer" SET "category" = 'PERORANGAN' WHERE "organizationType" = 'INDIVIDUAL';

-- Buku Harian yang menunggu data pelanggan dilengkapi Staf Unit sebelum terkirim ke Bendahara.
ALTER TABLE "Payment" ADD COLUMN "customerDataPending" BOOLEAN NOT NULL DEFAULT false;
