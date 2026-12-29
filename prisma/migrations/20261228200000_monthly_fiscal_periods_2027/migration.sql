-- Lengkapi tahun buku 2027 tanpa mengubah status periode yang sudah dibuat.
INSERT INTO "FiscalPeriod" ("id", "code", "name", "startDate", "endDate", "status", "isClosed")
SELECT gen_random_uuid()::text, 'FP-2027-' || lpad(n::text, 2, '0'),
       'Periode ' || lpad(n::text, 2, '0') || '/2027',
       make_date(2027, n, 1)::timestamp,
       make_date(2027, n, 1)::timestamp + interval '1 month' - interval '1 millisecond',
       COALESCE(fy."status", 'OPEN'), COALESCE(fy."isClosed", false)
FROM generate_series(1, 12) AS months(n)
LEFT JOIN "FiscalPeriod" AS fy ON fy."code" = 'FY-2027'
ON CONFLICT ("code") DO NOTHING;
