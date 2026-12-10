import type { Prisma, PrismaClient } from '@prisma/client';
import { toCents } from '../../shared/decimal.js';
import { STATUS } from './shared.js';

/**
 * Penghubung Dana Block Grant (per triwulan) dengan Rekonsiliasi Bulanan.
 *
 * Mutasi uang masuk yang belum cocok dianggap milik block grant bila di rekening yang sama ada block grant
 * yang belum dicocokkan, dengan nominal sama dan tanggal terima paling jauh WINDOW_DAYS hari dari tanggal mutasi
 * (aturan yang sama dengan tanda "Disarankan" saat mencocokkan).
 * Mutasi seperti ini:
 *  - di Rekonsiliasi Bulanan ditandai "Menunggu Dana Block Grant", bukan pekerjaan rekonsiliasi bulanan;
 *  - membuat bulan tidak bisa dikunci, karena mutasi di bulan yang terkunci tidak bisa dipakai block grant lagi.
 */
export const WINDOW_DAYS = 45;

// Block grant yang masih harus dicocokkan Bendahara.
export const OPEN_FOR_MATCHING: string[] = [STATUS.DRAFT, STATUS.MENUNGGU_REKONSILIASI, STATUS.BELUM_SESUAI];

type Db = PrismaClient | Prisma.TransactionClient;

export type OpenBlockGrant = { code: string; bankAccountId: string; receivedDate: Date; amount: Prisma.Decimal };
type LineLike = { bankAccountId: string; direction: string; matchStatus: string; transactionDate: Date; amount: Prisma.Decimal };

const DAY_MS = 24 * 60 * 60 * 1000;

export async function findOpenBlockGrants(db: Db, bankAccountIds: string[]): Promise<OpenBlockGrant[]> {
  if (bankAccountIds.length === 0) return [];
  return db.blockGrant.findMany({
    where: { bankAccountId: { in: bankAccountIds }, status: { in: OPEN_FOR_MATCHING } },
    select: { code: true, bankAccountId: true, receivedDate: true, amount: true },
    orderBy: { code: 'asc' },
  });
}

/** Block grant terbuka yang kemungkinan dananya adalah mutasi ini. Kosong bila mutasi bukan uang masuk yang belum cocok. */
export function blockGrantsForLine(line: LineLike, open: OpenBlockGrant[]): OpenBlockGrant[] {
  if (line.direction !== 'CREDIT' || line.matchStatus !== 'UNMATCHED') return [];
  return open.filter(
    (bg) =>
      bg.bankAccountId === line.bankAccountId &&
      toCents(bg.amount) === toCents(line.amount) &&
      Math.abs(line.transactionDate.getTime() - bg.receivedDate.getTime()) <= WINDOW_DAYS * DAY_MS
  );
}

/** Kode block grant yang membuat sesi impor ini belum boleh dikunci. */
export async function blockGrantsBlockingFinalize(db: Db, importId: string, bankAccountId: string): Promise<string[]> {
  const open = await findOpenBlockGrants(db, [bankAccountId]);
  if (open.length === 0) return [];
  const lines = await db.bankStatementLine.findMany({
    where: { importId, direction: 'CREDIT', matchStatus: 'UNMATCHED' },
    select: { bankAccountId: true, direction: true, matchStatus: true, transactionDate: true, amount: true },
  });
  const codes = new Set<string>();
  for (const l of lines) for (const bg of blockGrantsForLine(l, open)) codes.add(bg.code);
  return [...codes].sort();
}
