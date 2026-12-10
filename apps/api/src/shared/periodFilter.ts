import { prisma } from './prisma.js';

/**
 * Jurnal diposting ke periode bulanan kalau bulannya terbuka, atau ke periode tahunan (FY) kalau tidak.
 * Jadi laporan per periode disaring dengan rentang tanggal periode itu, bukan dengan fiscalPeriodId jurnal,
 * supaya FY-2026 mencakup semua jurnal Januari sampai Desember 2026 dan FP-2026-11 hanya November.
 */
export async function periodRange(fiscalPeriodId: unknown): Promise<{ start: Date; end: Date; code: string; name: string } | null> {
  if (typeof fiscalPeriodId !== 'string' || !fiscalPeriodId) return null;
  const p = await prisma.fiscalPeriod.findUnique({ where: { id: fiscalPeriodId }, select: { startDate: true, endDate: true, code: true, name: true } });
  if (!p) return null;
  // Batas periode disimpan sebagai tanggal UTC (1 Des 00.00 sampai 31 Des 23.59.59). Transaksi dicatat dengan jam Jakarta,
  // jadi batasnya digeser 7 jam supaya transaksi 1 Desember pukul 00.00 WIB masuk Desember, bukan November.
  const shift = 7 * 3600 * 1000;
  return { start: new Date(p.startDate.getTime() - shift), end: new Date(p.endDate.getTime() - shift), code: p.code, name: p.name };
}
