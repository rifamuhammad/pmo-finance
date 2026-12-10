import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { draukForYear } from './drauk.js';
import { UNIT_STATUS } from './blockGrantAllocation.js';
import { lineFunds, unitFunds } from '../costrequest/flow.js';

/**
 * Ringkasan DRAUK tiap unit: pagu, dana block grant yang diterima, dipesan, komitmen, realisasi, dan sisa.
 * Dipakai halaman Anggaran (FIN-24) dan Riwayat dan Laporan (FIN-28), jadi angkanya selalu sama.
 * User yang terikat unit (selain role global) hanya mendapat unitnya sendiri.
 */
const GLOBAL_ROLES = ['SUPER_ADMIN', 'GM_PMO', 'FINANCE_MANAGER', 'BENDAHARA', 'PROCUREMENT', 'COST_CONTROL', 'ACCOUNTING', 'AUDITOR'];
type User = NonNullable<Express.Request['user']>;
type Db = Prisma.TransactionClient | typeof prisma;
export const isUnitScoped = (u: User) => Boolean(u.businessUnitId) && !GLOBAL_ROLES.includes(u.roleCode);
const money = (c: bigint) => Number(fromCents(c));
const pct = (part: bigint, whole: bigint) => (whole > 0n ? Number((part * 10000n) / whole) / 100 : 0);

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
