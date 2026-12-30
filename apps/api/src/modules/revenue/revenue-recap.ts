import { styleReportHeader } from '../../shared/reportTable.js';
import { Router, type Request } from 'express';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { fromCents, toCents } from '../../shared/decimal.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { isUnitScopedRole } from '../master/syncRoles.js';
import { REVENUE_SOURCES, SOURCE_LABEL } from './daily-revenue.js';

/**
 * FIN-31 Pemeriksaan Rekening dan Rekap Pembayaran: rekap Buku Harian per tanggal dan per sumber bayar.
 *
 * Sumber data:
 * - Catatan pendapatan harian FIN-30 (revenueType terisi): nominal diambil dari rincian per sumber.
 * - Buku Harian lama sebelum FIN-30 (tanpa rincian): seluruh nominal masuk ke satu sumber menurut metode bayar,
 *   hanya yang sudah disetujui. Metode yang tidak dikenali masuk kolom Lainnya.
 * Dokumen yang dibatalkan (VOID) tidak pernah dihitung. Tanggal mengikuti zona Asia/Jakarta (UTC+7).
 */
export const revenueRecapRouter = Router();

const RECAP_SOURCES = [...REVENUE_SOURCES, 'LAINNYA'] as const;
type RecapSource = (typeof RECAP_SOURCES)[number];
const RECAP_LABEL: Record<RecapSource, string> = { ...SOURCE_LABEL, LAINNYA: 'Lainnya' };

const METHOD_TO_SOURCE: Record<string, RecapSource> = {
  BANK_TRANSFER: 'TRANSFER',
  TRANSFER: 'TRANSFER',
  QRIS: 'QRIS',
  EDC_DEBIT: 'DEBIT',
  EDC_CREDIT: 'KREDIT',
  CASH: 'TUNAI',
};

/**
 * Cakupan status:
 * - SUBMITTED (bawaan): yang sudah dikirim unit, yaitu Dikirim, Terverifikasi, dan Final. Cocok untuk dicocokkan
 *   dengan input harian unit.
 * - FINAL: hanya yang sudah difinalisasi Bendahara.
 * - ALL: termasuk Draft.
 */
const SCOPE_STATUSES = {
  SUBMITTED: ['PENDING_APPROVAL', 'UNIT_VERIFIED', 'APPROVED'],
  FINAL: ['APPROVED'],
  ALL: ['DRAFT', 'PENDING_APPROVAL', 'UNIT_VERIFIED', 'APPROVED'],
} as const;

const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 366;

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Format tanggal harus YYYY-MM-DD.')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Tanggal tidak valid.');

const recapQuerySchema = z
  .object({
    from: isoDate,
    to: isoDate,
    businessUnitId: z.string().trim().min(1).max(64).optional(),
    scope: z.enum(['SUBMITTED', 'FINAL', 'ALL']).default('SUBMITTED'),
  })
  .strict()
  .refine((q) => q.from <= q.to, { message: 'Tanggal awal harus sebelum atau sama dengan tanggal akhir.', path: ['from'] })
  .refine(
    (q) => (Date.parse(`${q.to}T00:00:00Z`) - Date.parse(`${q.from}T00:00:00Z`)) / 86_400_000 < MAX_RANGE_DAYS,
    { message: `Rentang maksimal ${MAX_RANGE_DAYS} hari.`, path: ['to'] }
  );

type RecapQuery = z.infer<typeof recapQuerySchema>;

function jakartaDateKey(d: Date): string {
  return new Date(d.getTime() + JAKARTA_OFFSET_MS).toISOString().slice(0, 10);
}

function jakartaDayStart(isoDay: string): Date {
  return new Date(Date.parse(`${isoDay}T00:00:00Z`) - JAKARTA_OFFSET_MS);
}

function emptyBucket(): Record<RecapSource, bigint> {
  return Object.fromEntries(RECAP_SOURCES.map((s) => [s, 0n])) as Record<RecapSource, bigint>;
}

function bucketTotal(b: Record<RecapSource, bigint>): bigint {
  return RECAP_SOURCES.reduce((sum, s) => sum + b[s], 0n);
}

function serializeBucket(b: Record<RecapSource, bigint>): Record<RecapSource, string> {
  return Object.fromEntries(RECAP_SOURCES.map((s) => [s, fromCents(b[s])])) as Record<RecapSource, string>;
}

/** Unit diambil dari token untuk role unit; role lain boleh memilih unit lewat query. */
function resolveUnitFilter(req: Request, requested?: string): string | undefined {
  if (isUnitScopedRole(req.user!.roleCode)) {
    if (!req.user!.businessUnitId) throw new AppError(403, 'UNIT_REQUIRED', 'Akun Anda belum terhubung ke unit.');
    return req.user!.businessUnitId;
  }
  return requested;
}

export async function buildDailySourceRecap(req: Request, query: RecapQuery) {
  const unitId = resolveUnitFilter(req, query.businessUnitId);
  const statuses = [...SCOPE_STATUSES[query.scope]];

  const payments = await prisma.payment.findMany({
    where: {
      receiptType: 'LANGSUNG',
      status: { not: 'VOID' },
      paymentDate: { gte: jakartaDayStart(query.from), lt: new Date(jakartaDayStart(query.to).getTime() + 86_400_000) },
      ...(unitId ? { businessUnitId: unitId } : {}),
      OR: [
        { revenueType: { not: null }, approvalStatus: { in: statuses } },
        // Buku Harian lama: hanya yang sudah disetujui dianggap sah.
        { revenueType: null, approvalStatus: 'APPROVED' },
      ],
    },
    select: {
      id: true,
      paymentDate: true,
      method: true,
      grossAmount: true,
      revenueType: true,
      businessUnitId: true,
      businessUnit: { select: { code: true, name: true } },
      sourceLines: { select: { source: true, amount: true } },
    },
    orderBy: { paymentDate: 'asc' },
  });

  const byDate = new Map<string, { bucket: Record<RecapSource, bigint>; count: number }>();
  const byUnit = new Map<string, { code: string; name: string; bucket: Record<RecapSource, bigint>; count: number }>();
  const grand = emptyBucket();
  let legacyCount = 0;

  for (const p of payments) {
    const dateKey = jakartaDateKey(p.paymentDate);
    const dateEntry = byDate.get(dateKey) ?? { bucket: emptyBucket(), count: 0 };
    const unitKey = p.businessUnitId ?? '-';
    const unitEntry = byUnit.get(unitKey) ?? {
      code: p.businessUnit?.code ?? '-',
      name: p.businessUnit?.name ?? 'Tanpa unit',
      bucket: emptyBucket(),
      count: 0,
    };

    const parts: Array<[RecapSource, bigint]> =
      p.revenueType && p.sourceLines.length
        ? p.sourceLines.map((l) => [(RECAP_SOURCES as readonly string[]).includes(l.source) ? (l.source as RecapSource) : 'LAINNYA', toCents(l.amount)])
        : [[METHOD_TO_SOURCE[p.method] ?? 'LAINNYA', toCents(p.grossAmount)]];
    if (!p.revenueType) legacyCount += 1;

    for (const [source, cents] of parts) {
      dateEntry.bucket[source] += cents;
      unitEntry.bucket[source] += cents;
      grand[source] += cents;
    }
    dateEntry.count += 1;
    unitEntry.count += 1;
    byDate.set(dateKey, dateEntry);
    byUnit.set(unitKey, unitEntry);
  }

  return {
    range: { from: query.from, to: query.to },
    scope: query.scope,
    businessUnitId: unitId ?? null,
    sources: RECAP_SOURCES.map((s) => ({ code: s, label: RECAP_LABEL[s] })),
    rows: [...byDate.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, e]) => ({ date, perSource: serializeBucket(e.bucket), total: fromCents(bucketTotal(e.bucket)), count: e.count })),
    perUnit: [...byUnit.values()]
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((e) => ({ unitCode: e.code, unitName: e.name, perSource: serializeBucket(e.bucket), total: fromCents(bucketTotal(e.bucket)), count: e.count })),
    totals: { perSource: serializeBucket(grand), total: fromCents(bucketTotal(grand)), count: payments.length, legacyCount },
  };
}

revenueRecapRouter.get('/daily-sources', requirePermission('revenuerecap:view'), async (req, res, next) => {
  try {
    const query = recapQuerySchema.parse(req.query);
    const data = await buildDailySourceRecap(req, query);
    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

revenueRecapRouter.get('/daily-sources/export.xlsx', requirePermission('revenuerecap:view'), async (req, res, next) => {
  try {
    const query = recapQuerySchema.parse(req.query);
    const data = await buildDailySourceRecap(req, query);

    const wb = new ExcelJS.Workbook();
    wb.creator = 'PMO Finance';
    const money = '#,##0.00';
    const header = (ws: ExcelJS.Worksheet, first: string) => {
      ws.addRow([`Rekap Pembayaran per Sumber Bayar, ${data.range.from} s.d. ${data.range.to}`]).font = { bold: true, size: 12 };
      ws.addRow([`Cakupan: ${data.scope === 'FINAL' ? 'Final' : data.scope === 'ALL' ? 'Semua termasuk Draft' : 'Dikirim, Terverifikasi, Final'}`]);
      ws.addRow([]);
      const h = ws.addRow([first, ...RECAP_SOURCES.map((s) => RECAP_LABEL[s]), 'Total', 'Jumlah Catatan']);
      styleReportHeader(h);
    };
    const numericCols = (ws: ExcelJS.Worksheet, startCol: number) => {
      for (let c = startCol; c < startCol + RECAP_SOURCES.length + 1; c += 1) ws.getColumn(c).numFmt = money;
    };

    const wsDate = wb.addWorksheet('Per Tanggal');
    header(wsDate, 'Tanggal');
    for (const r of data.rows) {
      wsDate.addRow([r.date, ...RECAP_SOURCES.map((s) => Number(r.perSource[s])), Number(r.total), r.count]);
    }
    wsDate.addRow(['TOTAL', ...RECAP_SOURCES.map((s) => Number(data.totals.perSource[s])), Number(data.totals.total), data.totals.count]).font = { bold: true };
    numericCols(wsDate, 2);
    wsDate.getColumn(1).width = 14;

    const wsUnit = wb.addWorksheet('Per Unit');
    header(wsUnit, 'Unit');
    for (const u of data.perUnit) {
      wsUnit.addRow([`${u.unitCode} - ${u.unitName}`, ...RECAP_SOURCES.map((s) => Number(u.perSource[s])), Number(u.total), u.count]);
    }
    numericCols(wsUnit, 2);
    wsUnit.getColumn(1).width = 34;

    const buffer = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="rekap-sumber-bayar-${data.range.from}_${data.range.to}.xlsx"`);
    res.send(Buffer.from(buffer as ArrayBuffer));
  } catch (err) {
    next(err);
  }
});
