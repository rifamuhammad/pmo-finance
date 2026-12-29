-- Instalasi lama dapat memiliki tabel Perjadin dari sinkronisasi skema Prisma.
DO $$
BEGIN
  IF to_regclass('"Perjadin"') IS NOT NULL THEN
    ALTER TABLE "Perjadin" ADD COLUMN IF NOT EXISTS "nomorSurat" TEXT;
    CREATE INDEX IF NOT EXISTS "Perjadin_nomorSurat_idx" ON "Perjadin" ("nomorSurat");
  END IF;
END $$;
