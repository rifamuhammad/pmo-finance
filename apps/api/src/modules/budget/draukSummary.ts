import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { draukForYear } from './drauk.js';
import { UNIT_STATUS } from './blockGrantAllocation.js';
import { lineFunds, unitFunds, CR_STATUS } from '../costrequest/flow.js';

/**
 * Ringkasan DRAUK tiap unit: pagu, dana block grant yang diterima, dipesan, komitmen, realisasi, dan sisa.
 * Dipakai halaman Anggaran (FIN-24) dan Riwayat dan Laporan (FIN-28), jadi angkanya selalu sama.
 * User yang terikat unit (selain role global) hanya mendapat unitnya sendiri.
 */
type User = NonNullable<Express.Request['user']>;
type Db = Prisma.TransactionClient | typeof prisma;
// FIN-55: satu aturan pembatasan unit untuk semua modul.
import { isUnitScoped } from '../../shared/guards.js';
export { isUnitScoped };
const money = (c: bigint) => Number(fromCents(c));
const pct = (part: bigint, whole: bigint) => (whole > 0n ? Number((part * 10000n) / whole) / 100 : 0);
const jakartaYearMonth = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit' }).format(d);

const twOfMonths = (m: bigint[]) => [0, 1, 2, 3].map((q) => m[q * 3] + m[q * 3 + 1] + m[q * 3 + 2]);

/**
 * Realisasi per bulan tiap pos, dasar kolom Realisasi TW I-IV di laporan RKATU dan grid Lihat Prognosis.
 * Sumbernya pembayaran yang sudah dicatat Bendahara: pengajuan berstatus SELESAI menurut tanggal bayar (FIN-27),
 * ditambah pengeluaran jalur lama (Expense PAID/POSTED), honorarium yang sudah dibayar (bruto ke pos honor, BPJS PMO ke pos BPJS), dan perjadin yang sudah diselesaikan Bendahara (realisasi SPJ). Bulan ditentukan dari tanggal bayar zona Jakarta.
 * Pembayaran sebelum tahun anggaran masuk Januari, sesudahnya masuk Desember, supaya totalnya tetap sama dengan realisasi pos.
 */
async function realisasiPerBulan(db: Db, lineIds: string[], fiscalYear: number) {
  const out = new Map<string, bigint[]>();
  if (lineIds.length === 0) return out;
  const add = (lineId: string, at: Date, amount: Prisma.Decimal) => {
    const [y, m] = jakartaYearMonth(at).split('-').map(Number);
    const i = y < fiscalYear ? 0 : y > fiscalYear ? 11 : m - 1;
    const months = out.get(lineId) ?? Array.from({ length: 12 }, () => 0n);
    months[i] += toCents(amount);
    out.set(lineId, months);
  };
  const [items, expenses, honors, perjadin] = await Promise.all([
    db.costRequestItem.findMany({
      where: { budgetLineId: { in: lineIds }, costRequest: { status: CR_STATUS.SELESAI } },
      select: { budgetLineId: true, totalAmount: true, costRequest: { select: { paidAt: true, updatedAt: true } } },
    }),
    db.expense.findMany({
      where: { budgetLineId: { in: lineIds }, status: { in: ['PAID', 'POSTED'] } },
      select: { budgetLineId: true, totalAmount: true, paidAt: true, transactionDate: true },
    }),
    db.honorariumLine.findMany({
      where: { honorarium: { paidAt: { not: null } }, OR: [{ honorLineId: { in: lineIds } }, { bpjsLineId: { in: lineIds } }] },
      select: { honorLineId: true, bpjsLineId: true, bruto: true, bpjsPmo: true, honorarium: { select: { paidAt: true } } },
    }),
    db.perjadin.findMany({
      where: { budgetLineId: { in: lineIds }, status: 'SELESAI', settledAt: { not: null } },
      select: { budgetLineId: true, realizedAmount: true, settledAt: true },
    }),
  ]);
  for (const i of items) add(i.budgetLineId, i.costRequest.paidAt ?? i.costRequest.updatedAt, i.totalAmount);
  for (const e of expenses) add(e.budgetLineId, e.paidAt ?? e.transactionDate, e.totalAmount);
  for (const p of perjadin) if (!p.realizedAmount.isZero()) add(p.budgetLineId, p.settledAt!, p.realizedAmount);
  const wanted = new Set(lineIds);
  for (const h of honors) {
    if (h.honorLineId && wanted.has(h.honorLineId)) add(h.honorLineId, h.honorarium.paidAt!, h.bruto);
    if (h.bpjsLineId && wanted.has(h.bpjsLineId) && !h.bpjsPmo.isZero()) add(h.bpjsLineId, h.honorarium.paidAt!, h.bpjsPmo);
  }
  return out;
}

export async function buildDraukSummary(db: Db, user: User, fiscalYear: number, unitFilter?: string) {
  let drauks = await draukForYear(db, fiscalYear);
  if (isUnitScoped(user)) drauks = drauks.filter((d) => d.businessUnitId === user.businessUnitId);
  else if (unitFilter) drauks = drauks.filter((d) => d.businessUnitId === unitFilter);

  const units = await Promise.all(
    drauks.map(async (d) => {
      const lines = await db.budgetLine.findMany({
        where: { budgetId: d.id },
        orderBy: { description: 'asc' },
      });
      const funds = await unitFunds(db, d.id);
      const lf = await lineFunds(
        db,
        lines.map((l) => l.id),
      );
      const pagu = toCents(d.totalAllocated);
      const committed = toCents(d.totalCommitted);
      const actual = toCents(d.totalActual);
      // Rencana per triwulan dari impor DRAUK. Null kalau ada pos yang belum punya pembagian triwulan.
      const twOf = (l: (typeof lines)[number]) =>
        l.prognosisTw1 === null ? null : [l.prognosisTw1, l.prognosisTw2, l.prognosisTw3, l.prognosisTw4].map((x) => toCents(x));
      const lineTw = lines.map(twOf);
      const unitTw = lines.length > 0 && lineTw.every(Boolean) ? [0, 1, 2, 3].map((i) => money(lineTw.reduce((s, t) => s + t![i], 0n))) : null;
      const realMonths = await realisasiPerBulan(db, lines.map((l) => l.id), fiscalYear);
      const zero12 = Array.from({ length: 12 }, () => 0n);
      const realOf = (id: string) => realMonths.get(id) ?? zero12;
      const unitRealTw = [0, 1, 2, 3].map((i) => money(lines.reduce((s, l) => s + twOfMonths(realOf(l.id))[i], 0n)));
      const monthsOf = (l: (typeof lines)[number]) =>
        Array.isArray(l.prognosisBulanan) && l.prognosisBulanan.length === 12 ? (l.prognosisBulanan as string[]).map((x) => money(toCents(x))) : null;
      const unchecked = d.allocations.filter((a) => a.unitStatus !== UNIT_STATUS.DITERIMA).reduce((s, a) => s + toCents(a.amount), 0n);
      return {
        budgetId: d.id,
        docNumber: d.docNumber,
        businessUnit: d.businessUnit,
        pagu: money(pagu),
        received: money(funds.released),
        receivedUnchecked: money(unchecked),
        reserved: money(funds.reserved),
        committed: money(committed),
        actual: money(actual),
        remainingPagu: money(pagu - committed - actual - funds.reserved),
        availableFunds: money(funds.available),
        actualPct: pct(actual, pagu),
        triwulan: unitTw,
        realisasiTriwulan: unitRealTw,
        // Pos yang terhapus di antara dua query (DRAUK sedang diimpor ulang) dilewati.
        lines: lines.flatMap((l) => {
          const f = lf.get(l.id);
          if (!f) return [];
          const lc = toCents(l.committedAmount);
          const la = toCents(l.actualAmount);
          return [
            {
              id: l.id,
              description: l.description,
              accountCode: l.accountCode,
              pagu: money(f.pagu),
              reserved: money(f.reserved),
              committed: money(lc),
              actual: money(la),
              remaining: money(f.available),
              actualPct: pct(la, f.pagu),
              triwulan: twOf(l)?.map(money) ?? null,
              realisasiTriwulan: twOfMonths(realOf(l.id)).map(money),
              prognosisBulanan: monthsOf(l),
              realisasiBulanan: realOf(l.id).map(money),
              bulanPelaksanaan: l.bulanPelaksanaan,
              kodeDetil: l.kodeDetil,
              subActivity: l.subActivity,
              kelompokPagu: l.kelompokPagu,
              sumberDana: l.sumberDana,
              statusBarjas: l.statusBarjas,
            },
          ];
        }),
      };
    }),
  );
  const sum = (k: 'pagu' | 'received' | 'receivedUnchecked' | 'reserved' | 'committed' | 'actual' | 'remainingPagu' | 'availableFunds') =>
    units.reduce((s, u) => s + toCents(u[k]), 0n);
  const totalPagu = sum('pagu');
  return {
    fiscalYear,
    units,
    totals: {
      pagu: money(totalPagu),
      received: money(sum('received')),
      receivedUnchecked: money(sum('receivedUnchecked')),
      reserved: money(sum('reserved')),
      committed: money(sum('committed')),
      actual: money(sum('actual')),
      remainingPagu: money(sum('remainingPagu')),
      availableFunds: money(sum('availableFunds')),
      actualPct: pct(sum('actual'), totalPagu),
    },
  };
}
