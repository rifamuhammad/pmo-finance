import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Status perjadin yang dananya sedang DIPESAN: sudah disetujui Manager Unit, belum disahkan GM PMO
 * (menunggu Manager Keuangan atau menunggu GM PMO).
 * Setelah disahkan GM, nilainya pindah ke committedAmount pos DRAUK (lihat routes.ts).
 */
export const PERJADIN_RESERVING_STATUSES = ['MENUNGGU_KEUANGAN', 'MENUNGGU_GM'];

/**
 * Dana perjadin yang sedang dipesan, dalam bentuk yang sama dengan item pengajuan cost
 * ({ budgetLineId, totalAmount }) supaya bisa langsung digabung di costrequest/flow.ts.
 * excludeId: perjadin yang sedang dicek tidak ikut dihitung (ID pengajuan cost lain tidak berpengaruh).
 */
export function perjadinReservedRows(db: Db, filter: { budgetId?: string; lineIds?: string[] }, excludeId?: string) {
  return db.perjadin.findMany({
    where: {
      status: { in: PERJADIN_RESERVING_STATUSES },
      ...(filter.budgetId ? { budgetId: filter.budgetId } : {}),
      ...(filter.lineIds ? { budgetLineId: { in: filter.lineIds } } : {}),
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { budgetLineId: true, totalAmount: true },
  });
}
