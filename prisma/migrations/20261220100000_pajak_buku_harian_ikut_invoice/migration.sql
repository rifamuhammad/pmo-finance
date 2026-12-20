-- FIN-70: rincian pajak Buku Harian berinvoice mengikuti invoice. Sebelumnya dihitung ulang dari nominal Buku Harian
-- (uang bersih) seolah-olah harga, sehingga PPN exclude terhitung dua kali di Pembukuan Pajak dan Surat Penarikan Dana Pajak.
-- Porsi = pajak invoice x nominal catatan / total invoice, dibulatkan ke rupiah. Catatan yang membuat invoice terbayar
-- penuh (urut waktu dibuat) mengambil sisa supaya jumlah semua tahap sama dengan invoice. Jurnal tidak berubah.
WITH base AS (
  SELECT
    pay."id",
    pay."createdAt",
    pay."customerInvoiceId",
    pay."grossAmount" AS gross,
    i."totalAmount" AS total,
    i."taxScheme" AS inv_scheme,
    i."taxInclusive" AS inv_inclusive,
    i."taxCollectorProfile" AS inv_collector,
    i."totalAmount"
      + CASE WHEN i."taxScheme" IN ('BEBAS_PAJAK', 'PB1_10', 'PPH21_5') THEN 0
             ELSE (CASE WHEN i."taxCollectorProfile" IN ('FP_020_INSTANSI', 'FP_030_BUMN') THEN i."ppnAmount" ELSE 0 END)
                + (CASE WHEN i."taxCollectorProfile" IN ('FP_020_INSTANSI', 'FP_030_BUMN', 'BADAN_POTONG_PPH')
                        THEN i."pph42Amount" + i."pph23Amount" + i."pph23Rate15Amount" ELSE 0 END)
        END AS "inv_brutoDocumentAmount",
    i."nilaiJual" AS "inv_nilaiJual",
    i."dppPb1" AS "inv_dppPb1",
    i."dppPpn" AS "inv_dppPpn",
    i."dppPph" AS "inv_dppPph",
    i."ppnAmount" AS "inv_ppnAmount",
    i."pph42Amount" AS "inv_pph42Amount",
    i."pph23Amount" AS "inv_pph23Amount",
    i."pph23Rate15Amount" AS "inv_pph23Rate15Amount",
    i."pph21Amount" AS "inv_pph21Amount",
    i."pb1Amount" AS "inv_pb1Amount"
  FROM "Payment" pay
  JOIN "CustomerInvoice" i ON i."id" = pay."customerInvoiceId"
  WHERE pay."revenueType" IS NOT NULL
    AND pay."status" <> 'VOID'
    AND i."totalAmount" > 0
),
prop AS (
  SELECT
    b.*,
    ROUND(b."inv_brutoDocumentAmount" * b.gross / b.total) AS "p_brutoDocumentAmount",
    ROUND(b."inv_nilaiJual" * b.gross / b.total) AS "p_nilaiJual",
    ROUND(b."inv_dppPb1" * b.gross / b.total) AS "p_dppPb1",
    ROUND(b."inv_dppPpn" * b.gross / b.total) AS "p_dppPpn",
    ROUND(b."inv_dppPph" * b.gross / b.total) AS "p_dppPph",
    ROUND(b."inv_ppnAmount" * b.gross / b.total) AS "p_ppnAmount",
    ROUND(b."inv_pph42Amount" * b.gross / b.total) AS "p_pph42Amount",
    ROUND(b."inv_pph23Amount" * b.gross / b.total) AS "p_pph23Amount",
    ROUND(b."inv_pph23Rate15Amount" * b.gross / b.total) AS "p_pph23Rate15Amount",
    ROUND(b."inv_pph21Amount" * b.gross / b.total) AS "p_pph21Amount",
    ROUND(b."inv_pb1Amount" * b.gross / b.total) AS "p_pb1Amount",
    SUM(b.gross) OVER (PARTITION BY b."customerInvoiceId" ORDER BY b."createdAt", b."id") AS cum_gross,
    SUM(b.gross) OVER (PARTITION BY b."customerInvoiceId") AS all_gross
  FROM base b
),
alloc AS (
  SELECT
    p.*,
    -- Catatan pertama yang membuat invoice terbayar penuh.
    (p.cum_gross >= p.total AND p.cum_gross - p.gross < p.total) AS is_last,
    SUM(p."p_brutoDocumentAmount") OVER w AS "sum_brutoDocumentAmount",
    SUM(p."p_nilaiJual") OVER w AS "sum_nilaiJual",
    SUM(p."p_dppPb1") OVER w AS "sum_dppPb1",
    SUM(p."p_dppPpn") OVER w AS "sum_dppPpn",
    SUM(p."p_dppPph") OVER w AS "sum_dppPph",
    SUM(p."p_ppnAmount") OVER w AS "sum_ppnAmount",
    SUM(p."p_pph42Amount") OVER w AS "sum_pph42Amount",
    SUM(p."p_pph23Amount") OVER w AS "sum_pph23Amount",
    SUM(p."p_pph23Rate15Amount") OVER w AS "sum_pph23Rate15Amount",
    SUM(p."p_pph21Amount") OVER w AS "sum_pph21Amount",
    SUM(p."p_pb1Amount") OVER w AS "sum_pb1Amount"
  FROM prop p
  WINDOW w AS (PARTITION BY p."customerInvoiceId" ORDER BY p."createdAt", p."id" ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
)
UPDATE "Payment" pay
SET
  "taxScheme" = a.inv_scheme,
  "taxInclusive" = a.inv_inclusive,
  "taxCollectorProfile" = a.inv_collector,
  "brutoDocumentAmount" = CASE WHEN a.is_last THEN GREATEST(a."inv_brutoDocumentAmount" - (a."sum_brutoDocumentAmount" - a."p_brutoDocumentAmount"), 0) ELSE a."p_brutoDocumentAmount" END,
  "nilaiJual" = CASE WHEN a.is_last THEN GREATEST(a."inv_nilaiJual" - (a."sum_nilaiJual" - a."p_nilaiJual"), 0) ELSE a."p_nilaiJual" END,
  "dppPb1" = CASE WHEN a.is_last THEN GREATEST(a."inv_dppPb1" - (a."sum_dppPb1" - a."p_dppPb1"), 0) ELSE a."p_dppPb1" END,
  "dppPpn" = CASE WHEN a.is_last THEN GREATEST(a."inv_dppPpn" - (a."sum_dppPpn" - a."p_dppPpn"), 0) ELSE a."p_dppPpn" END,
  "dppPph" = CASE WHEN a.is_last THEN GREATEST(a."inv_dppPph" - (a."sum_dppPph" - a."p_dppPph"), 0) ELSE a."p_dppPph" END,
  "ppnAmount" = CASE WHEN a.is_last THEN GREATEST(a."inv_ppnAmount" - (a."sum_ppnAmount" - a."p_ppnAmount"), 0) ELSE a."p_ppnAmount" END,
  "pph42Amount" = CASE WHEN a.is_last THEN GREATEST(a."inv_pph42Amount" - (a."sum_pph42Amount" - a."p_pph42Amount"), 0) ELSE a."p_pph42Amount" END,
  "pph23Amount" = CASE WHEN a.is_last THEN GREATEST(a."inv_pph23Amount" - (a."sum_pph23Amount" - a."p_pph23Amount"), 0) ELSE a."p_pph23Amount" END,
  "pph23Rate15Amount" = CASE WHEN a.is_last THEN GREATEST(a."inv_pph23Rate15Amount" - (a."sum_pph23Rate15Amount" - a."p_pph23Rate15Amount"), 0) ELSE a."p_pph23Rate15Amount" END,
  "pph21Amount" = CASE WHEN a.is_last THEN GREATEST(a."inv_pph21Amount" - (a."sum_pph21Amount" - a."p_pph21Amount"), 0) ELSE a."p_pph21Amount" END,
  "pb1Amount" = CASE WHEN a.is_last THEN GREATEST(a."inv_pb1Amount" - (a."sum_pb1Amount" - a."p_pb1Amount"), 0) ELSE a."p_pb1Amount" END
FROM alloc a
WHERE pay."id" = a."id";
