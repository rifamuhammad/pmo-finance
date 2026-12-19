-- FIN-33: selisih yang dikembalikan untuk koreksi hanya berubah jadi DIKOREKSI saat verifikasi Manager Unit,
-- padahal alur sekarang tidak lagi lewat verifikasi itu. Selisih yang pendapatannya sudah Final ditutup di sini.
UPDATE "RevenueDiscrepancy" d
SET "status" = 'DIKOREKSI',
    "correctedAt" = COALESCE(p."approvedAt", NOW()),
    "updatedAt" = NOW()
FROM "Payment" p
WHERE d."paymentId" = p."id"
  AND d."status" = 'DIKONFIRMASI_MU'
  AND d."returnedForCorrection" = true
  AND d."correctedAt" IS NULL
  AND p."approvalStatus" = 'APPROVED';
