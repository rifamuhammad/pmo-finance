import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';

type Db = Prisma.TransactionClient | typeof prisma;

/** Status honorarium yang dananya sedang dipesan: sudah disahkan Manager Keuangan, belum di-ACC GM PMO. */
export const HONOR_RESERVING_STATUSES = ['MENUNGGU_GM'];

/**
 * Baris dana honorarium yang sedang dipesan, dalam bentuk yang sama dengan item pengajuan cost
 * ({ budgetLineId, totalAmount }) supaya bisa langsung digabung di costrequest/flow.ts.
 * Pos honor dibebani bruto, pos BPJS dibebani iuran BPJS bagian PMO.
 * excludeId: honorarium yang sedang dicek tidak ikut dihitung (ID pengajuan cost lain tidak berpengaruh).
 */
export async function honorReservedRows(db: Db, filter: { budgetId?: string; lineIds?: string[] }, excludeId?: string) {
  const lines = await db.honorariumLine.findMany({
    where: {
      honorarium: { status: { in: HONOR_RESERVING_STATUSES }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    },
    select: { honorLineId: true, bpjsLineId: true, bruto: true, bpjsPmo: true },
  });
  if (lines.length === 0) return [];
  const rows: { budgetLineId: string; totalAmount: Prisma.Decimal }[] = [];
  for (const l of lines) {
    // Pos selalu terisi sejak diusulkan Bendahara; baris tanpa pos tidak memesan dana.
    if (l.honorLineId) rows.push({ budgetLineId: l.honorLineId, totalAmount: l.bruto });
    if (l.bpjsLineId && !l.bpjsPmo.isZero()) rows.push({ budgetLineId: l.bpjsLineId, totalAmount: l.bpjsPmo });
  }
  let ids: Set<string>;
  if (filter.lineIds) ids = new Set(filter.lineIds);
  else if (filter.budgetId) {
    const inBudget = await db.budgetLine.findMany({
      where: { budgetId: filter.budgetId, id: { in: [...new Set(rows.map((r) => r.budgetLineId))] } },
      select: { id: true },
    });
    ids = new Set(inBudget.map((l) => l.id));
  } else return rows;
  return rows.filter((r) => ids.has(r.budgetLineId));
}
