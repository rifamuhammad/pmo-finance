import type { Prisma, PrismaClient } from '@prisma/client';
import { AppError } from '../middleware/auth.js';

/**
 * FIN-38: unit bisnis yang dinonaktifkan tidak boleh dipakai untuk data baru.
 * Data lama yang sudah berjalan (Draft, Dikirim, dst.) tetap bisa diselesaikan.
 * Pakai helper ini di setiap endpoint yang membuat data baru dengan businessUnitId.
 */
export async function assertActiveBusinessUnit(
  client: PrismaClient | Prisma.TransactionClient,
  businessUnitId: string | null | undefined
) {
  if (!businessUnitId) throw new AppError(400, 'BUSINESS_UNIT_REQUIRED', 'Unit bisnis wajib diisi.');
  const unit = await client.businessUnit.findUnique({ where: { id: businessUnitId } });
  if (!unit) throw new AppError(404, 'BUSINESS_UNIT_NOT_FOUND', 'Unit bisnis tidak ditemukan.');
  if (!unit.isActive) {
    throw new AppError(409, 'BUSINESS_UNIT_INACTIVE', `Unit ${unit.code} sudah nonaktif dan tidak bisa dipakai untuk data baru.`);
  }
  return unit;
}

/** Jenis unit yang dipakai Iterasi 1. */
export const BUSINESS_UNIT_TYPES = ['REVENUE_CENTER', 'COST_CENTER'] as const;
