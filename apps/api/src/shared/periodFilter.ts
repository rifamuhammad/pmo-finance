import { prisma } from './prisma.js';

// Tahun buku mencakup semua bulan dan jurnal historis, termasuk jurnal lama dengan ID periode tahunan.
export function jakartaPeriodRange(p: { startDate: Date; endDate: Date }) {
  const shift = 7 * 3600 * 1000;
  const end = new Date(p.endDate);
  end.setUTCMilliseconds(999);
  return { start: new Date(p.startDate.getTime() - shift), end: new Date(end.getTime() - shift) };
}

export async function periodRange(fiscalPeriodId: unknown): Promise<{ start: Date; end: Date; code: string; name: string } | null> {
  if (typeof fiscalPeriodId !== 'string' || !fiscalPeriodId) return null;
  const p = await prisma.fiscalPeriod.findUnique({ where: { id: fiscalPeriodId }, select: { startDate: true, endDate: true, code: true, name: true } });
  if (!p) return null;
  return { ...jakartaPeriodRange(p), code: p.code, name: p.name };
}
