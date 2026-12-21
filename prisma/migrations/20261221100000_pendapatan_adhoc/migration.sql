-- Pendapatan adhoc: layanan di luar DRAUK/RAB dicatat langsung di Buku Harian tanpa layanan Tarif Layanan.
ALTER TABLE "Payment" ADD COLUMN "isAdhoc" BOOLEAN NOT NULL DEFAULT false;
