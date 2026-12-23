import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, toNumber } from '../../shared/decimal.js';
import { AppError } from '../../middleware/auth.js';
import { STATUS } from './shared.js';

/**
 * Rekening koran per block grant. Bendahara mengunggah mutasi dari baris block grant, lalu file itu dikaitkan ke
 * block grant tersebut (BlockGrantStatement). Saat mencocokkan, kandidat mutasi hanya dari file yang terkait,
 * bukan semua upload di rekening itu. File yang sama boleh dikaitkan ke beberapa block grant, karena rekening koran
 * bulanan bisa berisi transfer lebih dari satu triwulan.
 */
type Db = Prisma.TransactionClient | typeof prisma;

/** Mutasi boleh diunggah selama block grant belum dicocokkan. */
export const UPLOAD_STATUSES: string[] = [STATUS.DRAFT, STATUS.MENUNGGU_REKONSILIASI, STATUS.BELUM_SESUAI];

/** Pesan baku saat mutasi tidak memenuhi nominal block grant (keputusan Syah 23 Des 2026). */
export const SARAN_TIDAK_COCOK = 'Ubah dana block grant atau tambah mutasi rekening untuk memenuhi transaksi ini.';

const rp = (v: Prisma.Decimal | number) => `Rp ${toNumber(v).toLocaleString('id-ID')}`;

/** Kalimat selisih: kurang atau lebih, dengan nominalnya. */
export function selisihText(totalMutasi: Prisma.Decimal | number, nominal: Prisma.Decimal | number): string {
  const diff = toCents(new Prisma.Decimal(totalMutasi)) - toCents(new Prisma.Decimal(nominal));
  if (diff === 0n) return '';
  const abs = new Prisma.Decimal((diff < 0n ? -diff : diff).toString()).div(100);
  return diff < 0n ? `kurang ${rp(abs)}` : `lebih ${rp(abs)}`;
}

/** Block grant tujuan upload: harus ada, belum dicocokkan, dan rekeningnya sama dengan rekening file. */
export async function blockGrantForUpload(db: Db, blockGrantId: string, bankAccountId: string) {
  const bg = await db.blockGrant.findUnique({ where: { id: blockGrantId }, select: { id: true, code: true, status: true, bankAccountId: true, stage: true, fiscalYear: true } });
  if (!bg) throw new AppError(404, 'BLOCK_GRANT_NOT_FOUND', 'Block grant tujuan tidak ditemukan.');
  if (!UPLOAD_STATUSES.includes(bg.status)) {
    throw new AppError(409, 'BLOCK_GRANT_LOCKED', `Block grant ${bg.code} sudah dicocokkan, jadi tidak perlu mutasi tambahan.`);
  }
  if (bg.bankAccountId !== bankAccountId) {
    throw new AppError(400, 'WRONG_BANK_ACCOUNT', `Rekening file ini bukan rekening penerima block grant ${bg.code}.`);
  }
  return bg;
}

/** Kaitkan file mutasi ke block grant. File yang sudah terkait dilewati. Mengembalikan nomor file yang baru dikaitkan. */
export async function linkStatements(
  tx: Prisma.TransactionClient,
  blockGrantId: string,
  importIds: string[],
  user: { userId: string; fullName: string }
): Promise<string[]> {
  const ids = [...new Set(importIds)];
  if (!ids.length) return [];
  const existing = new Set((await tx.blockGrantStatement.findMany({ where: { blockGrantId, importId: { in: ids } }, select: { importId: true } })).map((s) => s.importId));
  const baru = ids.filter((id) => !existing.has(id));
  if (baru.length) {
    await tx.blockGrantStatement.createMany({
      data: baru.map((importId) => ({ blockGrantId, importId, linkedById: user.userId, linkedByName: user.fullName })),
      skipDuplicates: true,
    });
  }
  const imports = await tx.bankStatementImport.findMany({ where: { id: { in: baru } }, select: { importNumber: true }, orderBy: { importNumber: 'asc' } });
  return imports.map((i) => i.importNumber);
}

/** Ringkasan mutasi terkait per block grant: file, dan total uang masuk yang belum dipakai. */
export async function statementSummary(db: Db, blockGrantIds: string[]) {
  const map = new Map<string, { imports: { importNumber: string; periodLabel: string; fileName: string }[]; uangMasukTersedia: number; jumlahMutasiMasuk: number }>();
  if (!blockGrantIds.length) return map;
  const links = await db.blockGrantStatement.findMany({
    where: { blockGrantId: { in: blockGrantIds } },
    select: { blockGrantId: true, importId: true, import: { select: { importNumber: true, periodLabel: true, fileName: true, status: true } } },
    orderBy: { createdAt: 'asc' },
  });
  const importIds = [...new Set(links.map((l) => l.importId))];
  const sums = importIds.length
    ? await db.bankStatementLine.groupBy({
        by: ['importId'],
        where: { importId: { in: importIds }, direction: 'CREDIT', matchStatus: 'UNMATCHED' },
        _sum: { amount: true },
        _count: { _all: true },
      })
    : [];
  const sumOf = new Map(sums.map((s) => [s.importId, { amount: toNumber(s._sum.amount ?? 0), count: s._count._all }]));
  for (const id of blockGrantIds) map.set(id, { imports: [], uangMasukTersedia: 0, jumlahMutasiMasuk: 0 });
  for (const l of links) {
    const m = map.get(l.blockGrantId)!;
    m.imports.push({ importNumber: l.import.importNumber, periodLabel: l.import.periodLabel, fileName: l.import.fileName });
    if (l.import.status !== 'FINALIZED') {
      const s = sumOf.get(l.importId);
      m.uangMasukTersedia += s?.amount ?? 0;
      m.jumlahMutasiMasuk += s?.count ?? 0;
    }
  }
  return map;
}
