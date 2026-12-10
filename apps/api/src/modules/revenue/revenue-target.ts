import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { recordAuditLog } from '../../shared/audit.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { isUnitScopedRole } from '../master/syncRoles.js';
import { REVENUE_TYPES } from './daily-revenue.js';

/**
 * FIN-29 Target Pendapatan.
 *
 * Keputusan Nafis (10 Desember 2026):
 * - Target ditetapkan GM PMO saja (`revenuetarget:create`), tanpa approval.
 * - Target per unit, per bulan, dipisah per jenis: Eksternal dan Internal UT.
 * - Target hanya bisa diubah sebelum bulannya berjalan. Bulan berjalan dan bulan lalu terkunci.
 *
 * Target tidak ikut alur harian. Dipakai sebagai pembanding di laporan target vs realisasi.
 * Bulan berjalan dihitung dengan zona Asia/Jakarta (UTC+7).
 */
export const revenueTargetRouter = Router();

type RevenueType = (typeof REVENUE_TYPES)[number];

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
  monthEksternal: number;
  monthInternalUt: number;
  monthTotal: number;
  /** Jumlah target 12 bulan di tahun yang sama. */
  annualEksternal: number;
  annualInternalUt: number;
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
      map.set(code, { monthEksternal: 0, monthInternalUt: 0, monthTotal: 0, annualEksternal: 0, annualInternalUt: 0, annualTotal: 0 });
    }
    const t = map.get(code)!;
    const amount = Number(r.amount);
    const isInternal = r.revenueType === 'INTERNAL_UT';
    if (isInternal) t.annualInternalUt += amount;
    else t.annualEksternal += amount;
    t.annualTotal += amount;
    if (r.month === month) {
      if (isInternal) t.monthInternalUt += amount;
      else t.monthEksternal += amount;
      t.monthTotal += amount;
    }
  }
  for (const t of map.values()) {
    for (const k of Object.keys(t) as Array<keyof UnitTargetSummary>) t[k] = round2(t[k]);
  }
  return map;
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
    byKey.set(`${r.businessUnitId}|${r.month}|${r.revenueType}`, Number(r.amount));
    const prev = lastUpdate.get(r.businessUnitId);
    if (!prev || r.updatedAt > prev) lastUpdate.set(r.businessUnitId, r.updatedAt);
  }

  const totals = { eksternal: 0, internalUt: 0, total: 0 };
  const unitViews = units.map((u) => {
    let sumEks = 0;
    let sumInt = 0;
    const months = Array.from({ length: 12 }, (_, i) => {
      const month = i + 1;
      const eksternal = byKey.get(`${u.id}|${month}|EKSTERNAL`) ?? 0;
      const internalUt = byKey.get(`${u.id}|${month}|INTERNAL_UT`) ?? 0;
      sumEks += eksternal;
      sumInt += internalUt;
      return { month, eksternal, internalUt, total: round2(eksternal + internalUt), locked: isTargetMonthLocked(year, month) };
    });
    totals.eksternal += sumEks;
    totals.internalUt += sumInt;
    return {
      id: u.id,
      code: u.code,
      name: u.name,
      months,
      totalEksternal: round2(sumEks),
      totalInternalUt: round2(sumInt),
      total: round2(sumEks + sumInt),
      updatedAt: lastUpdate.get(u.id)?.toISOString() ?? null,
    };
  });
  totals.total = totals.eksternal + totals.internalUt;

  const cur = currentJakartaPeriod();
  return {
    year,
    currentPeriod: `${cur.year}-${String(cur.month).padStart(2, '0')}`,
    units: unitViews,
    totals: { eksternal: round2(totals.eksternal), internalUt: round2(totals.internalUt), total: round2(totals.total) },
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
        eksternal: amountSchema,
        internalUt: amountSchema,
      })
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
    for (const r of existing) before[`${r.month}-${r.revenueType}`] = Number(r.amount);

    const after: Record<string, number> = {};
    const userId = req.user!.userId;
    await prisma.$transaction(async (tx) => {
      for (const m of parsed.months) {
        const pairs: Array<[RevenueType, number]> = [
          ['EKSTERNAL', round2(m.eksternal)],
          ['INTERNAL_UT', round2(m.internalUt)],
        ];
        for (const [revenueType, amount] of pairs) {
          after[`${m.month}-${revenueType}`] = amount;
          await tx.revenueTarget.upsert({
            where: { businessUnitId_year_month_revenueType: { businessUnitId, year, month: m.month, revenueType } },
            update: { amount, updatedById: userId },
            create: { businessUnitId, year, month: m.month, revenueType, amount, createdById: userId, updatedById: userId },
          });
        }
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
