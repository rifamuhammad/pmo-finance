import { Router, type Request } from 'express';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { fromCents, toCents } from '../../shared/decimal.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { isUnitScopedRole } from '../master/syncRoles.js';
import { REVENUE_SOURCES, REVENUE_TYPES, SOURCE_LABEL } from './daily-revenue.js';
import { settledCityLedgerForRange } from './city-ledger.js';
import { loadRevenueUnits } from './revenue-target.js';

/**
 * FIN-36 Laporan Periodik dan Target vs Realisasi.
 *
 * Keputusan Nafis (10 Desember 2026):
 * - Periode harian, mingguan (Senin s.d. Minggu), bulanan, triwulan, tahunan. Export .xlsx untuk semua periode.
 * - Hanya data Final yang dihitung: pendapatan harian (receiptType LANGSUNG) dengan approvalStatus APPROVED,
 *   bukan VOID. Buku Harian lama sebelum FIN-30 yang sudah disetujui ikut dihitung (sama dengan FIN-31).
 * - Akses `revenuereport:view`: Bendahara, Manager Keuangan, GM PMO, dan Manager Unit (hanya unitnya sendiri).
 * - Target tampil hanya di bulanan, triwulan, tahunan, untuk pemegang `revenuetarget:view`.
 *   Target satu angka per unit (keputusan 14 Desember 2026); capaian = realisasi Eksternal + Internal UT dibanding target.
 *   Target tidak dibandingkan saat filter sumber bayar atau jenis pendapatan aktif.
 *
 * Nominal yang dihitung adalah nominal bruto per sumber bayar (rincian FIN-30). Tanggal memakai Asia/Jakarta.
 */
export const revenueReportRouter = Router();

export const REPORT_PERIODS = ['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY'] as const;
type ReportPeriod = (typeof REPORT_PERIODS)[number];
type RevenueType = (typeof REVENUE_TYPES)[number];
type Source = (typeof REVENUE_SOURCES)[number] | 'POTONG_ANGGARAN' | 'LAINNYA';

const PERIOD_LABEL: Record<ReportPeriod, string> = {
  DAILY: 'Harian',
  WEEKLY: 'Mingguan',
  MONTHLY: 'Bulanan',
  QUARTERLY: 'Triwulan',
  YEARLY: 'Tahunan',
};
const TARGET_PERIODS: readonly ReportPeriod[] = ['MONTHLY', 'QUARTERLY', 'YEARLY'];
// FIN-71: Potong Anggaran hanya dari penyelesaian City Ledger Internal UT.
const REPORT_SOURCES: readonly Source[] = [...REVENUE_SOURCES, 'POTONG_ANGGARAN', 'LAINNYA'];
const REPORT_SOURCE_LABEL: Record<Source, string> = { ...SOURCE_LABEL, POTONG_ANGGARAN: 'Potong Anggaran', LAINNYA: 'Lainnya' };
const MONTHS_ID = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const DAYS_ID = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

const METHOD_TO_SOURCE: Record<string, Source> = {
  BANK_TRANSFER: 'TRANSFER',
  TRANSFER: 'TRANSFER',
  QRIS: 'QRIS',
  EDC_DEBIT: 'DEBIT',
  EDC_CREDIT: 'KREDIT',
  CASH: 'TUNAI',
};

const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Format tanggal harus YYYY-MM-DD.')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Tanggal tidak valid.')
  .refine((v) => v >= '2020-01-01' && v <= '2035-12-31', 'Tanggal harus antara 2020 dan 2035.');

const reportQuerySchema = z
  .object({
    period: z.enum(REPORT_PERIODS).default('MONTHLY'),
    date: isoDate.optional(),
    businessUnitId: z.string().trim().min(1).max(64).optional(),
    revenueType: z.enum(REVENUE_TYPES).optional(),
    source: z.enum(REVENUE_SOURCES).optional(),
  })
  .strict();

type ReportQuery = z.infer<typeof reportQuerySchema>;

function todayJakarta(): string {
  return new Date(Date.now() + JAKARTA_OFFSET_MS).toISOString().slice(0, 10);
}

function jakartaDateKey(d: Date): string {
  return new Date(d.getTime() + JAKARTA_OFFSET_MS).toISOString().slice(0, 10);
}

/** Awal hari Asia/Jakarta dalam UTC. */
function jakartaDayStart(isoDay: string): Date {
  return new Date(Date.parse(`${isoDay}T00:00:00Z`) - JAKARTA_OFFSET_MS);
}

const isoOf = (utcMidnight: number) => new Date(utcMidnight).toISOString().slice(0, 10);

/** Rentang periode berisi tanggal acuan. `to` inklusif. */
export function resolvePeriodRange(period: ReportPeriod, anchor: string): { from: string; to: string; label: string } {
  const [y, m, d] = anchor.split('-').map(Number);
  const anchorUtc = Date.UTC(y, m - 1, d);
  switch (period) {
    case 'DAILY': {
      const dow = new Date(anchorUtc).getUTCDay();
      return { from: anchor, to: anchor, label: `${DAYS_ID[dow]}, ${d} ${MONTHS_ID[m - 1]} ${y}` };
    }
    case 'WEEKLY': {
      const dow = (new Date(anchorUtc).getUTCDay() + 6) % 7; // Senin = 0
      const start = anchorUtc - dow * DAY_MS;
      const end = start + 6 * DAY_MS;
      const s = new Date(start);
      const e = new Date(end);
      return {
        from: isoOf(start),
        to: isoOf(end),
        label: `${s.getUTCDate()} ${MONTHS_ID[s.getUTCMonth()]} ${s.getUTCFullYear()} s.d. ${e.getUTCDate()} ${MONTHS_ID[e.getUTCMonth()]} ${e.getUTCFullYear()}`,
      };
    }
    case 'MONTHLY':
      return { from: isoOf(Date.UTC(y, m - 1, 1)), to: isoOf(Date.UTC(y, m, 0)), label: `${MONTHS_ID[m - 1]} ${y}` };
    case 'QUARTERLY': {
      const q = Math.floor((m - 1) / 3);
      return { from: isoOf(Date.UTC(y, q * 3, 1)), to: isoOf(Date.UTC(y, q * 3 + 3, 0)), label: `Triwulan ${q + 1} ${y}` };
    }
    case 'YEARLY':
      return { from: `${y}-01-01`, to: `${y}-12-31`, label: `Tahun ${y}` };
  }
}

/** Bulan-bulan (tahun, bulan) dalam rentang, untuk menjumlah target. */
function monthsInRange(from: string, to: string): Array<{ year: number; month: number }> {
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  const out: Array<{ year: number; month: number }> = [];
  for (let i = fy * 12 + fm - 1; i <= ty * 12 + tm - 1; i += 1) out.push({ year: Math.floor(i / 12), month: (i % 12) + 1 });
  return out;
}

function canSeeTargets(req: Request): boolean {
  const perms = req.user!.permissions;
  return perms.includes('revenuetarget:view') || perms.includes('*');
}

/** Unit diambil dari token untuk role unit; role lain boleh memilih unit lewat query. */
function resolveUnitFilter(req: Request, requested?: string): string | undefined {
  if (isUnitScopedRole(req.user!.roleCode)) {
    if (!req.user!.businessUnitId) throw new AppError(403, 'UNIT_REQUIRED', 'Akun Anda belum terhubung ke unit.');
    return req.user!.businessUnitId;
  }
  return requested;
}

interface Bucket {
  eksternal: bigint;
  internalUt: bigint;
  count: number;
}
const emptyBucket = (): Bucket => ({ eksternal: 0n, internalUt: 0n, count: 0 });

function pct(real: bigint, target: bigint): number | null {
  if (target <= 0n) return null;
  return Math.round(Number((real * 1000000n) / target) / 100) / 100;
}

function serializeBucket(b: Bucket) {
  return { eksternal: fromCents(b.eksternal), internalUt: fromCents(b.internalUt), total: fromCents(b.eksternal + b.internalUt), count: b.count };
}

export async function buildPeriodicReport(req: Request, query: ReportQuery) {
  const anchor = query.date ?? todayJakarta();
  const range = resolvePeriodRange(query.period, anchor);
  const unitId = resolveUnitFilter(req, query.businessUnitId);
  // Target satu angka per unit (tidak dipecah per jenis), jadi tidak dibandingkan saat filter jenis atau sumber aktif.
  const showTarget = TARGET_PERIODS.includes(query.period) && canSeeTargets(req) && !query.source && !query.revenueType;
  const types: readonly RevenueType[] = query.revenueType ? [query.revenueType] : REVENUE_TYPES;

  const [units, payments] = await Promise.all([
    loadRevenueUnits(),
    prisma.payment.findMany({
      where: {
        receiptType: 'LANGSUNG',
        status: { not: 'VOID' },
        approvalStatus: 'APPROVED',
        paymentDate: { gte: jakartaDayStart(range.from), lt: new Date(jakartaDayStart(range.to).getTime() + DAY_MS) },
        ...(unitId ? { businessUnitId: unitId } : {}),
      },
      select: {
        id: true,
        paymentDate: true,
        method: true,
        grossAmount: true,
        revenueType: true,
        taxCollectorProfile: true,
        businessUnitId: true,
        businessUnit: { select: { code: true, name: true } },
        sourceLines: { select: { source: true, amount: true } },
      },
      orderBy: { paymentDate: 'asc' },
    }),
  ]);

  // Baris rincian: per hari untuk harian/mingguan/bulanan, per bulan untuk triwulan/tahunan.
  const byMonth = query.period === 'QUARTERLY' || query.period === 'YEARLY';
  const rowKeys: string[] = [];
  if (byMonth) {
    for (const { year, month } of monthsInRange(range.from, range.to)) rowKeys.push(`${year}-${String(month).padStart(2, '0')}`);
  } else {
    for (let t = Date.parse(`${range.from}T00:00:00Z`); t <= Date.parse(`${range.to}T00:00:00Z`); t += DAY_MS) rowKeys.push(isoOf(t));
  }
  const rows = new Map<string, Bucket>(rowKeys.map((k) => [k, emptyBucket()]));

  const unitRows = new Map<string, { id: string; code: string; name: string; bucket: Bucket }>();
  for (const u of units) {
    if (!unitId || u.id === unitId) unitRows.set(u.id, { id: u.id, code: u.code, name: u.name, bucket: emptyBucket() });
  }
  const perSource = Object.fromEntries(REPORT_SOURCES.map((s) => [s, 0n])) as Record<Source, bigint>;
  const grand = emptyBucket();
  let legacyCount = 0;

  for (const p of payments) {
    const type: RevenueType = p.revenueType === 'INTERNAL_UT' || (!p.revenueType && p.taxCollectorProfile === 'INTERNAL_UT') ? 'INTERNAL_UT' : 'EKSTERNAL';
    if (!types.includes(type)) continue;

    const parts: Array<[Source, bigint]> =
      p.revenueType && p.sourceLines.length
        ? p.sourceLines.map((l) => [(REPORT_SOURCES as readonly string[]).includes(l.source) ? (l.source as Source) : 'LAINNYA', toCents(l.amount)])
        : [[METHOD_TO_SOURCE[p.method] ?? 'LAINNYA', toCents(p.grossAmount)]];
    const counted = query.source ? parts.filter(([s]) => s === query.source) : parts;
    if (!counted.length) continue;
    const amount = counted.reduce((s, [, c]) => s + c, 0n);
    for (const [s, c] of counted) perSource[s] += c;
    if (!p.revenueType) legacyCount += 1;

    const day = jakartaDateKey(p.paymentDate);
    const targets: Bucket[] = [grand];
    const row = rows.get(byMonth ? day.slice(0, 7) : day);
    if (row) targets.push(row);
    const unitKey = p.businessUnitId ?? '-';
    if (!unitRows.has(unitKey)) {
      unitRows.set(unitKey, { id: unitKey, code: p.businessUnit?.code ?? '-', name: p.businessUnit?.name ?? 'Tanpa unit', bucket: emptyBucket() });
    }
    targets.push(unitRows.get(unitKey)!.bucket);
    for (const b of targets) {
      if (type === 'INTERNAL_UT') b.internalUt += amount;
      else b.eksternal += amount;
      b.count += 1;
    }
  }

  // FIN-71: City Ledger Internal UT yang sudah diselesaikan, dihitung pada tanggal penyelesaian.
  if (types.includes('INTERNAL_UT')) {
    const settled = await settledCityLedgerForRange(
      jakartaDayStart(range.from),
      new Date(jakartaDayStart(range.to).getTime() + DAY_MS),
      unitId
    );
    for (const e of settled) {
      const src: Source = e.settlement?.method === 'POTONG_ANGGARAN' ? 'POTONG_ANGGARAN' : 'TRANSFER';
      if (query.source && query.source !== src) continue;
      const amount = toCents(e.totalAmount);
      perSource[src] += amount;
      const day = jakartaDateKey(e.settlement!.settlementDate);
      const targets: Bucket[] = [grand];
      const row = rows.get(byMonth ? day.slice(0, 7) : day);
      if (row) targets.push(row);
      if (!unitRows.has(e.businessUnitId)) {
        unitRows.set(e.businessUnitId, { id: e.businessUnitId, code: e.businessUnit?.code ?? '-', name: e.businessUnit?.name ?? '-', bucket: emptyBucket() });
      }
      targets.push(unitRows.get(e.businessUnitId)!.bucket);
      for (const b of targets) {
        b.internalUt += amount;
        b.count += 1;
      }
    }
  }

  // Target per unit: jumlah target bulan-bulan dalam periode.
  const targetByUnit = new Map<string, bigint>();
  if (showTarget) {
    const months = monthsInRange(range.from, range.to);
    const targetRows = await prisma.revenueTarget.findMany({
      where: {
        OR: months.map((m) => ({ year: m.year, month: m.month })),
        ...(unitId ? { businessUnitId: unitId } : {}),
      },
    });
    for (const t of targetRows) targetByUnit.set(t.businessUnitId, (targetByUnit.get(t.businessUnitId) ?? 0n) + toCents(t.amount));
  }
  /** Capaian = realisasi total (Eksternal + Internal UT) dibanding target total. */
  const compare = (real: Bucket, target: bigint | undefined) => {
    if (!showTarget) return { target: null, achievement: null };
    const t = target ?? 0n;
    return { target: fromCents(t), achievement: pct(real.eksternal + real.internalUt, t) };
  };
  const grandTarget = [...targetByUnit.values()].reduce((acc, t) => acc + t, 0n);

  const rowLabel = (key: string) => {
    if (byMonth) {
      const [yy, mm] = key.split('-').map(Number);
      return `${MONTHS_ID[mm - 1]} ${yy}`;
    }
    const dt = new Date(`${key}T00:00:00Z`);
    return `${DAYS_ID[dt.getUTCDay()]}, ${dt.getUTCDate()} ${MONTHS_ID[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`;
  };

  return {
    period: query.period,
    periodLabel: PERIOD_LABEL[query.period],
    range: { from: range.from, to: range.to, label: range.label },
    filters: { businessUnitId: unitId ?? null, revenueType: query.revenueType ?? null, source: query.source ?? null },
    showTarget,
    /** Alasan target tidak tampil, untuk keterangan di layar. */
    targetNote: showTarget
      ? null
      : !TARGET_PERIODS.includes(query.period)
        ? 'Target tidak ditampilkan di laporan harian dan mingguan.'
        : query.source
          ? 'Target tidak dibandingkan saat filter sumber bayar aktif, karena target tidak dipecah per sumber.'
          : query.revenueType
            ? 'Target tidak dibandingkan saat filter jenis pendapatan aktif, karena target tidak dipecah Eksternal dan Internal UT.'
            : null,
    rowGranularity: byMonth ? 'MONTH' : 'DAY',
    rows: rowKeys.map((key) => ({ key, label: rowLabel(key), ...serializeBucket(rows.get(key)!) })),
    perUnit: [...unitRows.values()].map((u) => ({
      unitId: u.id,
      unitCode: u.code,
      unitName: u.name,
      ...serializeBucket(u.bucket),
      ...compare(u.bucket, targetByUnit.get(u.id)),
    })),
    sources: REPORT_SOURCES.map((s) => ({ code: s, label: REPORT_SOURCE_LABEL[s], amount: fromCents(perSource[s]) })),
    totals: { ...serializeBucket(grand), legacyCount, ...compare(grand, grandTarget) },
  };
}

revenueReportRouter.get('/periodic', requirePermission('revenuereport:view'), async (req, res, next) => {
  try {
    const data = await buildPeriodicReport(req, reportQuerySchema.parse(req.query));
    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

revenueReportRouter.get('/periodic/export.xlsx', requirePermission('revenuereport:view'), async (req, res, next) => {
  try {
    const data = await buildPeriodicReport(req, reportQuerySchema.parse(req.query));

    const wb = new ExcelJS.Workbook();
    wb.creator = 'PMO Finance';
    const money = '#,##0.00';
    const filterText = [
      data.filters.revenueType ? `Jenis: ${data.filters.revenueType === 'INTERNAL_UT' ? 'Internal UT' : 'Eksternal'}` : 'Jenis: semua',
      data.filters.source ? `Sumber: ${REPORT_SOURCE_LABEL[data.filters.source as Source]}` : 'Sumber: semua',
      data.perUnit.length === 1 ? `Unit: ${data.perUnit[0].unitCode}` : 'Unit: semua',
    ].join(' · ');
    const header = (ws: ExcelJS.Worksheet, cols: string[]) => {
      ws.addRow([`Laporan Pendapatan ${data.periodLabel}, ${data.range.label}`]).font = { bold: true, size: 12 };
      ws.addRow([`${data.range.from} s.d. ${data.range.to} · Hanya data Final · ${filterText}`]);
      if (data.targetNote) ws.addRow([data.targetNote]);
      ws.addRow([]);
      ws.addRow(cols).font = { bold: true };
    };

    const wsRows = wb.addWorksheet(data.rowGranularity === 'MONTH' ? 'Per Bulan' : 'Per Tanggal');
    header(wsRows, [data.rowGranularity === 'MONTH' ? 'Bulan' : 'Tanggal', 'Eksternal', 'Internal UT', 'Total', 'Jumlah Catatan']);
    for (const r of data.rows) wsRows.addRow([r.label, Number(r.eksternal), Number(r.internalUt), Number(r.total), r.count]);
    wsRows.addRow(['TOTAL', Number(data.totals.eksternal), Number(data.totals.internalUt), Number(data.totals.total), data.totals.count]).font = { bold: true };
    [2, 3, 4].forEach((c) => (wsRows.getColumn(c).numFmt = money));
    wsRows.getColumn(1).width = 28;

    const wsUnit = wb.addWorksheet('Per Unit');
    const unitCols = ['Unit', 'Realisasi Eksternal', 'Realisasi Internal UT', 'Realisasi Total', 'Jumlah Catatan'];
    if (data.showTarget) unitCols.push('Target', 'Capaian (%)');
    header(wsUnit, unitCols);
    const unitLine = (label: string, u: (typeof data.perUnit)[number] | typeof data.totals) => {
      const line: Array<string | number | null> = [label, Number(u.eksternal), Number(u.internalUt), Number(u.total), u.count];
      if (data.showTarget && u.target != null) line.push(Number(u.target), u.achievement ?? null);
      return line;
    };
    for (const u of data.perUnit) wsUnit.addRow(unitLine(`${u.unitCode} - ${u.unitName}`, u));
    wsUnit.addRow(unitLine('TOTAL', data.totals)).font = { bold: true };
    [2, 3, 4, 6].forEach((c) => (wsUnit.getColumn(c).numFmt = money));
    wsUnit.getColumn(1).width = 40;

    const wsSource = wb.addWorksheet('Per Sumber Bayar');
    header(wsSource, ['Sumber Bayar', 'Nominal']);
    for (const s of data.sources) wsSource.addRow([s.label, Number(s.amount)]);
    wsSource.getColumn(2).numFmt = money;
    wsSource.getColumn(1).width = 20;

    const buffer = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="laporan-pendapatan-${data.period.toLowerCase()}-${data.range.from}_${data.range.to}.xlsx"`);
    res.send(Buffer.from(buffer as ArrayBuffer));
  } catch (err) {
    next(err);
  }
});
