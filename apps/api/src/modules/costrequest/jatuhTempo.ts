/**
 * FIN-51 Jatuh tempo dan umur utang vendor.
 * Jatuh tempo = tanggal GM mengesahkan (zona Jakarta) + termin bayar vendor dari Purchasing.
 * Umur dihitung untuk pengadaan yang belum dibayar Bendahara.
 */
const DAY = 86_400_000;
const jakartaDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(d);
const utcDay = (ymd: string) => Date.parse(`${ymd}T00:00:00.000Z`);

export const AGING_BUCKETS = [
  { key: 'BELUM', label: 'Belum jatuh tempo' },
  { key: 'D1_30', label: 'Lewat 1 sampai 30 hari' },
  { key: 'D31_60', label: 'Lewat 31 sampai 60 hari' },
  { key: 'D60', label: 'Lewat lebih dari 60 hari' },
] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number]['key'];

export function dueInfo(cr: { status: string; ratifiedAt: Date | null; paymentTermDays: number }, now = new Date()) {
  if (!cr.ratifiedAt) return { dueDate: null, overdueDays: null, aging: null };
  const due = utcDay(jakartaDate(cr.ratifiedAt)) + cr.paymentTermDays * DAY;
  const dueDate = new Date(due).toISOString().slice(0, 10);
  if (cr.status !== 'MENUNGGU_BENDAHARA') return { dueDate, overdueDays: null, aging: null };
  const overdueDays = Math.round((utcDay(jakartaDate(now)) - due) / DAY);
  const aging: AgingBucket = overdueDays <= 0 ? 'BELUM' : overdueDays <= 30 ? 'D1_30' : overdueDays <= 60 ? 'D31_60' : 'D60';
  return { dueDate, overdueDays, aging };
}
