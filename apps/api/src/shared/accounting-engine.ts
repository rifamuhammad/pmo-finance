import type { Prisma } from '@prisma/client';
import { prisma } from './prisma.js';
import { toCents, fromCents } from './decimal.js';
import { AppError } from '../middleware/auth.js';

export interface JournalLineInput {
  accountCode: string;
  costCenterId?: string | null;
  description: string;
  debit: string | number;
  credit: string | number;
}

export interface CreateJournalInput {
  entryDate: Date;
  fiscalPeriodId?: string;
  /** FIN-58: pakai aturan periode bulanan dan kunci bulan. */
  monthly?: boolean;
  /** FIN-58: UMUM (bawaan), PENYESUAIAN, atau PENUTUP. */
  entryKind?: 'UMUM' | 'PENYESUAIAN' | 'PENUTUP';
  adjustmentType?: string | null;
  businessUnitId: string;
  sourceType: string;
  sourceId?: string | null;
  sourceDocNumber?: string | null;
  idempotencyKey: string;
  description: string;
  createdById: string;
  createdByName: string;
  autoPost?: boolean;
  lines: JournalLineInput[];
}

export async function resolveOpenFiscalPeriodForDate(
  tx: Prisma.TransactionClient | typeof prisma,
  targetDate: Date = new Date()
) {
  const openPeriods = await tx.fiscalPeriod.findMany({
    where: { isClosed: false, status: 'OPEN' },
    orderBy: { startDate: 'desc' },
  });
  if (openPeriods.length === 0) {
    return tx.fiscalPeriod.findFirst({
      where: { isClosed: false },
      orderBy: { startDate: 'desc' },
    });
  }

  const targetMs = targetDate.getTime();
  // 1. Prefer an OPEN period covering targetDate, choosing the narrowest range (monthly FP-YYYY-MM over annual FY-YYYY)
  const covering = openPeriods
    .filter((p) => p.startDate.getTime() <= targetMs && p.endDate.getTime() >= targetMs)
    .sort((a, b) => (a.endDate.getTime() - a.startDate.getTime()) - (b.endDate.getTime() - b.startDate.getTime()));
  if (covering.length > 0) return covering[0];

  // 2. Prefer an OPEN monthly period (FP-*) in the same calendar year as targetDate
  const targetYear = targetDate.getUTCFullYear();
  const sameYearMonthly = openPeriods.find(
    (p) => p.code.startsWith('FP-') && p.startDate.getUTCFullYear() === targetYear
  );
  if (sameYearMonthly) return sameYearMonthly;

  // 3. Fallback to the latest OPEN monthly period (FP-*) already started, else latest OPEN period covering now
  const nowMs = Date.now();
  const activeMonthly = openPeriods.find((p) => p.code.startsWith('FP-') && p.startDate.getTime() <= nowMs);
  if (activeMonthly) return activeMonthly;

  const anyMonthly = openPeriods.find((p) => p.code.startsWith('FP-'));
  if (anyMonthly) return anyMonthly;

  const coveringNow = openPeriods
    .filter((p) => p.startDate.getTime() <= nowMs && p.endDate.getTime() >= nowMs)
    .sort((a, b) => (a.endDate.getTime() - a.startDate.getTime()) - (b.endDate.getTime() - b.startDate.getTime()));
  return coveringNow[0] || openPeriods[0];
}

/** FIN-58: periode bulanan (FP-YYYY-MM) untuk satu tanggal, dihitung dengan kalender Asia/Jakarta. */
export async function monthPeriodFor(tx: Prisma.TransactionClient | typeof prisma, date: Date) {
  const ym = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit' }).format(date);
  return tx.fiscalPeriod.findUnique({ where: { code: `FP-${ym}` } });
}

export async function createOrGetBalancedJournal(
  input: CreateJournalInput,
  tx: Prisma.TransactionClient | typeof prisma = prisma
) {
  // Idempotency check: if already posted/created with the same key, return existing
  const existing = await tx.journalEntry.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
    include: { lines: true },
  });
  if (existing) {
    return existing;
  }

  if (!input.lines || input.lines.length < 2) {
    throw new AppError(400, 'JOURNAL_MIN_LINES', 'Jurnal akuntansi wajib memiliki minimal 2 baris (debit dan kredit).');
  }

  let totalDebitCents = 0n;
  let totalCreditCents = 0n;

  for (const line of input.lines) {
    const d = toCents(line.debit);
    const c = toCents(line.credit);
    if (d < 0n || c < 0n) {
      throw new AppError(400, 'NEGATIVE_JOURNAL_AMOUNT', 'Nominal debit atau kredit pada baris jurnal tidak boleh negatif.');
    }
    if (d === 0n && c === 0n) {
      throw new AppError(400, 'ZERO_JOURNAL_LINE', 'Baris jurnal harus memiliki nilai debit atau kredit lebih besar dari nol.');
    }
    if (d > 0n && c > 0n) {
      throw new AppError(400, 'BOTH_DEBIT_AND_CREDIT', 'Satu baris jurnal tidak boleh mengisi debit dan kredit sekaligus.');
    }
    totalDebitCents += d;
    totalCreditCents += c;
  }

  if (totalDebitCents !== totalCreditCents) {
    throw new AppError(
      400,
      'UNBALANCED_JOURNAL',
      `Jurnal tidak seimbang: Total Debit (${fromCents(totalDebitCents)}) tidak sama dengan Total Kredit (${fromCents(totalCreditCents)}).`
    );
  }

  // Resolve fiscal period matching entryDate (prefers monthly FP-* over annual FY-*)
  let period = input.fiscalPeriodId
    ? await tx.fiscalPeriod.findUnique({ where: { id: input.fiscalPeriodId } })
    : await resolveOpenFiscalPeriodForDate(tx, input.entryDate);

  if (!period) {
    throw new AppError(400, 'NO_OPEN_FISCAL_PERIOD', 'Tidak ditemukan periode fiskal aktif untuk memposting jurnal.');
  }

  // FIN-58: siklus akuntansi bulanan untuk alur yang sudah memakainya (input.monthly).
  // Jurnal masuk periode bulan tanggal transaksinya (kalender Jakarta), dan bulan yang sedang ditutup (LOCKED)
  // atau sudah ditutup (CLOSED) menolak jurnal baru, walaupun pemanggil mengirim periode tahunan.
  // Modul lama (Penerimaan, PR/PO) belum memakai aturan ini. TODO: koordinasi dengan pemegang modul Penerimaan.
  if (input.monthly) {
    const month = await monthPeriodFor(tx, input.entryDate);
    if (month) period = month;
  }

  if (period.isClosed || period.status === 'CLOSED') {
    throw new AppError(
      409,
      'FISCAL_PERIOD_CLOSED',
      `Periode akuntansi ${period.code} (${period.name}) telah ditutup. Buka kembali periode melalui prosedur otorisasi jika diperlukan koreksi.`
    );
  }

  if (period.status === 'LOCKED') {
    throw new AppError(
      409,
      'FISCAL_PERIOD_LOCKED',
      `Periode akuntansi ${period.code} (${period.name}) sedang dikunci sementara (LOCKED) untuk proses rekonsiliasi dan tutup buku. Transaksi baru tidak diperkenankan.`
    );
  }

  const jPrefix = `JRN-${period.code}-`;
  // Antre per transaksi supaya dua jurnal yang diposting bersamaan tidak mendapat nomor yang sama.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('journal-number'))`;
  const existingJournals = await tx.journalEntry.findMany({
    where: { journalNumber: { startsWith: jPrefix } },
    select: { journalNumber: true },
  });
  let maxSeq = existingJournals.length;
  for (const row of existingJournals) {
    const num = parseInt(row.journalNumber.slice(jPrefix.length), 10);
    if (!Number.isNaN(num) && num > maxSeq) maxSeq = num;
  }
  let seq = maxSeq + 1;
  let journalNumber = `${jPrefix}${String(seq).padStart(4, '0')}`;
  while (await tx.journalEntry.findUnique({ where: { journalNumber }, select: { id: true } })) {
    seq++;
    journalNumber = `${jPrefix}${String(seq).padStart(4, '0')}`;
  }
  const shouldPost = input.autoPost !== false;

  const created = await tx.journalEntry.create({
    data: {
      journalNumber,
      entryDate: input.entryDate,
      fiscalPeriodId: period.id,
      businessUnitId: input.businessUnitId,
      sourceType: input.sourceType,
      entryKind: input.entryKind ?? 'UMUM',
      adjustmentType: input.adjustmentType ?? null,
      sourceId: input.sourceId ?? null,
      sourceDocNumber: input.sourceDocNumber ?? null,
      idempotencyKey: input.idempotencyKey,
      description: input.description,
      totalDebit: fromCents(totalDebitCents),
      totalCredit: fromCents(totalCreditCents),
      status: shouldPost ? 'POSTED' : 'DRAFT',
      createdById: input.createdById,
      createdByName: input.createdByName,
      postedById: shouldPost ? input.createdById : null,
      postedAt: shouldPost ? new Date() : null,
      lines: {
        create: input.lines.map((l) => ({
          accountCode: l.accountCode,
          costCenterId: l.costCenterId ?? null,
          description: l.description,
          debit: fromCents(toCents(l.debit)),
          credit: fromCents(toCents(l.credit)),
        })),
      },
    },
    include: {
      lines: {
        include: { account: true },
      },
    },
  });

  return created;
}
