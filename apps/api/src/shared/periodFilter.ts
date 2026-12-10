import { prisma } from './prisma.js';

/**
 * Jurnal diposting ke periode bulanan kalau bulannya terbuka, atau ke periode tahunan (FY) kalau tidak.
 * Jadi laporan per periode disaring dengan rentang tanggal periode itu, bukan dengan fiscalPeriodId jurnal,
 * supaya FY-2026 mencakup semua jurnal Januari sampai Desember 2026 dan FP-2026-11 hanya November.
 */
export async function periodRange(fiscalPeriodId: unknown): Promise<{ start: Date; end: Date; code: string; name: string } | null> {
  if (typeof fiscalPeriodId !== 'string' || !fiscalPeriodId) return null;
  const p = await prisma.fiscalPeriod.findUnique({ where: { id: fiscalPeriodId }, select: { startDate: true, endDate: true, code: true, name: true } });
  return p ? { start: p.startDate, end: p.endDate, code: p.code, name: p.name } : null;
}
