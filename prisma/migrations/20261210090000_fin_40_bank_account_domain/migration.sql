-- FIN-40: peruntukan rekening (PENERIMAAN = Pendapatan, PENGELUARAN) disimpan pasti, tidak ditebak dari nama bank.

-- 1. Tambah kolom sementara boleh kosong.
ALTER TABLE "BankAccount" ADD COLUMN IF NOT EXISTS "domain" TEXT;

-- 2. Isi rekening yang sudah ada. Kata "pengeluaran" di nama atau pemilik rekening didahulukan, lalu kata
--    "penerimaan" atau akun GL kas/bank penerimaan. Sisanya Pengeluaran. Kata "mandiri" tidak lagi dipakai.
--    Rekening yang hasilnya keliru perlu dikoreksi lewat Master Rekening Bank (FIN-39).
UPDATE "BankAccount"
SET "domain" = CASE
  WHEN lower("bankName" || ' ' || "accountHolder") LIKE '%pengeluaran%' THEN 'PENGELUARAN'
  WHEN lower("bankName" || ' ' || "accountHolder") LIKE '%penerimaan%' THEN 'PENERIMAAN'
  WHEN "glAccountCode" IN ('110102010100', '110101020100') THEN 'PENERIMAAN'
  ELSE 'PENGELUARAN'
END
WHERE "domain" IS NULL;

-- 3. Wajib diisi untuk rekening baru.
ALTER TABLE "BankAccount" ALTER COLUMN "domain" SET NOT NULL;
