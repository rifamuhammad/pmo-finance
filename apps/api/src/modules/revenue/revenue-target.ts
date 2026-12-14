import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { recordAuditLog } from '../../shared/audit.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { isUnitScopedRole } from '../master/syncRoles.js';

/**
 * FIN-29 Target Pendapatan.
 *
 * Keputusan Nafis (10 Desember 2026, diubah 14 Desember 2026):
 * - Target ditetapkan GM PMO saja (`revenuetarget:create`), tanpa approval.
 * - Target satu angka per unit per bulan, tidak dipisah Eksternal dan Internal UT. Realisasi tetap dipecah per jenis.
 * - Target hanya bisa diubah sebelum bulannya berjalan. Bulan berjalan dan bulan lalu terkunci.
 *
 * Target tidak ikut alur harian. Dipakai sebagai pembanding di laporan target vs realisasi.
 * Bulan berjalan dihitung dengan zona Asia/Jakarta (UTC+7).
 */
export const revenueTargetRouter = Router();

/** Nilai kolom revenueType untuk target. Target tidak dipecah per jenis pendapatan. */
export const TARGET_TYPE = 'TOTAL';

const MIN_YEAR = 2020;
const MAX_YEAR = 2035;
const UNIT_ORDER = ['BU-MICE', 'BU-KLINIK', 'BU-ITS', 'BU-TCI'];

/** Tahun dan bulan saat ini di Asia/Jakarta. */
export function currentJakartaPeriod(now = new Date()): { year: number; month: number } {
  const wib = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  return { year: wib.getUTCFullYear(), month: wib.getUTCMonth() + 1 };
}

/** Bulan terkunci kalau sudah berjalan atau sudah lewat. */
export function isTargetMonthLocked(year: number, month: number, now = new Date()): boolean {
  const cur = currentJakartaPeriod(now);
  return year * 12 + month <= cur.year * 12 + cur.month;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function loadRevenueUnits() {
  const units = await prisma.businessUnit.findMany({
    where: { type: 'REVENUE_CENTER', isActive: true },
    select: { id: true, code: true, name: true },
  });
  return units.sort((a, b) => {
    const ia = UNIT_ORDER.indexOf(a.code);
    const ib = UNIT_ORDER.indexOf(b.code);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.code.localeCompare(b.code);
  });
}

export interface UnitTargetSummary {
  /** Target bulan yang diminta. */
  monthTotal: number;
  /** Jumlah target 12 bulan di tahun yang sama. */
  annualTotal: number;
}

/** Target per kode unit untuk laporan target vs realisasi. Unit tanpa target tidak ada di map. */
export async function loadRevenueTargetsForPeriod(year: number, month: number): Promise<Map<string, UnitTargetSummary>> {
  const rows = await prisma.revenueTarget.findMany({
    where: { year },
    include: { businessUnit: { select: { code: true } } },
  });
  const map = new Map<string, UnitTargetSummary>();
  for (const r of rows) {
    const code = r.businessUnit.code;
    if (!map.has(code)) {
      map.set(code, { monthTotal: 0, annualTotal: 0 });
    }
    const t = map.get(code)!;
    const amount = Number(r.amount);
    t.annualTotal += amount;
    if (r.month === month) t.monthTotal += amount;
  }
  for (const t of map.values()) {
    for (const k of Object.keys(t) as Array<keyof UnitTargetSummary>) t[k] = round2(t[k]);
  }
  return map;
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** Simpan target satu bulan sebagai satu angka. Baris lama yang masih dipecah per jenis dihapus. */
export async function saveMonthTarget(
  tx: Tx,
  p: { businessUnitId: string; year: number; month: number; amount: number; userId: string }
) {
  await tx.revenueTarget.deleteMany({
    where: { businessUnitId: p.businessUnitId, year: p.year, month: p.month, revenueType: { not: TARGET_TYPE } },
  });
  await tx.revenueTarget.upsert({
    where: { businessUnitId_year_month_revenueType: { businessUnitId: p.businessUnitId, year: p.year, month: p.month, revenueType: TARGET_TYPE } },
    update: { amount: p.amount, updatedById: p.userId },
    create: { businessUnitId: p.businessUnitId, year: p.year, month: p.month, revenueType: TARGET_TYPE, amount: p.amount, createdById: p.userId, updatedById: p.userId },
  });
}

function parseYear(raw: unknown): number {
  const year = raw === undefined || raw === '' ? currentJakartaPeriod().year : Number(raw);
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) {
    throw new AppError(400, 'INVALID_YEAR', `Tahun harus antara ${MIN_YEAR} dan ${MAX_YEAR}.`);
  }
  return year;
}

/** `onlyUnitId` diisi untuk Manager Unit (FIN-36): hanya target unitnya sendiri. */
async function buildYearView(year: number, onlyUnitId?: string) {
  const [allUnits, rows] = await Promise.all([
    loadRevenueUnits(),
    prisma.revenueTarget.findMany({ where: { year, ...(onlyUnitId ? { businessUnitId: onlyUnitId } : {}) } }),
  ]);
  const units = onlyUnitId ? allUnits.filter((u) => u.id === onlyUnitId) : allUnits;
  const byKey = new Map<string, number>();
  const lastUpdate = new Map<string, Date>();
  for (const r of rows) {
    const key = `${r.businessUnitId}|${r.month}`;
    byKey.set(key, (byKey.get(key) ?? 0) + Number(r.amount));
    const prev = lastUpdate.get(r.businessUnitId);
    if (!prev || r.updatedAt > prev) lastUpdate.set(r.businessUnitId, r.updatedAt);
  }

  let grandTotal = 0;
  const unitViews = units.map((u) => {
    let sum = 0;
    const months = Array.from({ length: 12 }, (_, i) => {
      const month = i + 1;
      const total = round2(byKey.get(`${u.id}|${month}`) ?? 0);
      sum += total;
      return { month, total, locked: isTargetMonthLocked(year, month) };
    });
    grandTotal += sum;
    return {
      id: u.id,
      code: u.code,
      name: u.name,
      months,
      total: round2(sum),
      updatedAt: lastUpdate.get(u.id)?.toISOString() ?? null,
    };
  });

  const cur = currentJakartaPeriod();
  return {
    year,
    currentPeriod: `${cur.year}-${String(cur.month).padStart(2, '0')}`,
    units: unitViews,
    totals: { total: round2(grandTotal) },
  };
}

revenueTargetRouter.get('/', requirePermission('revenuetarget:view'), async (req, res, next) => {
  try {
    let onlyUnitId: string | undefined;
    if (isUnitScopedRole(req.user!.roleCode)) {
      if (!req.user!.businessUnitId) throw new AppError(403, 'UNIT_REQUIRED', 'Akun Anda belum terhubung ke unit.');
      onlyUnitId = req.user!.businessUnitId;
    }
    const data = await buildYearView(parseYear(req.query.year), onlyUnitId);
    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

const amountSchema = z.coerce
  .number({ invalid_type_error: 'Nominal target harus angka.' })
  .nonnegative('Nominal target tidak boleh negatif.')
  .max(1e15, 'Nominal target terlalu besar.');

const saveTargetSchema = z.object({
  businessUnitId: z.string().min(1, 'Unit bisnis wajib dipilih.'),
  year: z.coerce.number().int().min(MIN_YEAR).max(MAX_YEAR),
  months: z
    .array(
      z.object({
        month: z.coerce.number().int().min(1).max(12),
        amount: amountSchema,
      })
      .strict()
    )
    .min(1, 'Isi minimal satu bulan.')
    .max(12),
});

revenueTargetRouter.put('/', requirePermission('revenuetarget:create'), async (req, res, next) => {
  try {
    const parsed = saveTargetSchema.parse(req.body);
    const { businessUnitId, year } = parsed;

    const seen = new Set<number>();
    for (const m of parsed.months) {
      if (seen.has(m.month)) throw new AppError(400, 'DUPLICATE_MONTH', `Bulan ${m.month} dikirim lebih dari sekali.`);
      seen.add(m.month);
    }

    const unit = await prisma.businessUnit.findUnique({ where: { id: businessUnitId } });
    if (!unit || !unit.isActive || unit.type !== 'REVENUE_CENTER') {
      throw new AppError(404, 'BUSINESS_UNIT_NOT_FOUND', 'Unit bisnis pendapatan tidak ditemukan.');
    }

    const locked = parsed.months.filter((m) => isTargetMonthLocked(year, m.month)).map((m) => m.month);
    if (locked.length) {
      throw new AppError(
        409,
        'REVENUE_TARGET_LOCKED',
        'Target bulan yang sudah berjalan atau sudah lewat tidak bisa diubah.',
        { lockedMonths: locked }
      );
    }

    const existing = await prisma.revenueTarget.findMany({
      where: { businessUnitId, year, month: { in: parsed.months.map((m) => m.month) } },
    });
    const before: Record<string, number> = {};
    for (const r of existing) before[`${r.month}`] = (before[`${r.month}`] ?? 0) + Number(r.amount);

    const after: Record<string, number> = {};
    const userId = req.user!.userId;
    await prisma.$transaction(async (tx) => {
      for (const m of parsed.months) {
        const amount = round2(m.amount);
        after[`${m.month}`] = amount;
        await saveMonthTarget(tx, { businessUnitId, year, month: m.month, amount, userId });
      }
      await recordAuditLog(
        {
          actorId: userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'REVENUE_TARGET_SET',
          module: 'REVENUE',
          entityType: 'RevenueTarget',
          entityId: `${unit.code}-${year}`,
          entityCode: `${unit.code}-${year}`,
          summary: `Menetapkan target pendapatan ${unit.code} tahun ${year} untuk bulan ${parsed.months.map((m) => m.month).join(', ')}`,
          beforeData: before,
          afterData: after,
          requestId: req.requestId,
        },
        tx as typeof prisma
      );
    });

    const data = await buildYearView(year);
    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});
