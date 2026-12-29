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
  /** Kompatibilitas pemanggil lama. Semua jurnal mengikuti periode bulanan. */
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

const jakartaMonth = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit' });
const jakartaMonthCode = (date: Date) => 'FP-' + jakartaMonth.format(date);

/** FIN-58: periode bulanan (FP-YYYY-MM) untuk satu tanggal, dihitung dengan kalender Asia/Jakarta. */
export async function monthPeriodFor(tx: Prisma.TransactionClient | typeof prisma, date: Date) {
  return tx.fiscalPeriod.findUnique({ where: { code: jakartaMonthCode(date) } });
}

export async function lockJournalPosting(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('journal-number'))`;
}

function assertPeriodOpen(period: { code: string; name: string; status: string; isClosed: boolean }) {
  if (period.isClosed || period.status === 'CLOSED') {
    throw new AppError(409, 'FISCAL_PERIOD_CLOSED', `Periode akuntansi ${period.code} (${period.name}) telah ditutup.`);
  }
  if (period.status !== 'OPEN') {
    throw new AppError(409, 'FISCAL_PERIOD_LOCKED', `Periode akuntansi ${period.code} (${period.name}) sedang dikunci.`);
  }
}

export async function requireOpenJournalMonth(tx: Prisma.TransactionClient, date: Date, requestedId?: string) {
  if (!Number.isFinite(date.getTime())) throw new AppError(400, 'INVALID_JOURNAL_DATE', 'Tanggal jurnal tidak valid.');
  const code = jakartaMonthCode(date);
  const annualCode = 'FY-' + code.slice(3, 7);
  const periods = await tx.$queryRaw<Array<{ id: string; code: string; name: string; status: string; isClosed: boolean }>>`
    SELECT id, code, name, status, "isClosed" FROM "FiscalPeriod"
    WHERE code IN (${code}, ${annualCode}) OR id = ${requestedId ?? ''}
    ORDER BY code FOR UPDATE
  `;
  if (requestedId && !periods.some((p) => p.id === requestedId)) {
    throw new AppError(400, 'NO_OPEN_FISCAL_PERIOD', 'Periode fiskal yang dipilih tidak ditemukan.');
  }
  for (const period of periods) assertPeriodOpen(period);
  const month = periods.find((p) => p.code === code);
  if (!month) throw new AppError(409, 'FISCAL_MONTH_MISSING', `Periode bulanan ${code} belum tersedia.`);
  return month;
}

export async function createOrGetBalancedJournal(
  input: CreateJournalInput,
  tx?: Prisma.TransactionClient
) {
  if (!tx) return prisma.$transaction((db) => saveBalancedJournal(input, db));
  return saveBalancedJournal(input, tx);
}

async function saveBalancedJournal(input: CreateJournalInput, tx: Prisma.TransactionClient) {
  await lockJournalPosting(tx);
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

  const period = await requireOpenJournalMonth(tx, input.entryDate, input.fiscalPeriodId);
  const jPrefix = `JRN-${period.code}-`;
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
