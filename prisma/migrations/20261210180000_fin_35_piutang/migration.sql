-- FIN-35 Piutang: pengingat penagihan dari Manajer Keuangan
ALTER TABLE "CustomerInvoice" ADD COLUMN IF NOT EXISTS "collectionReminderCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "CustomerInvoice" ADD COLUMN IF NOT EXISTS "lastCollectionRemindedAt" TIMESTAMP(3);
