import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../middleware/auth.js';
import { fromCents, toCents } from '../../shared/decimal.js';
import { compareJakartaJournalOrder } from '../../shared/accounting-scope.js';
import { prisma } from '../../shared/prisma.js';
import { buildBankBook, dateInJakarta, monthBounds, monthSchema, requireCashBookAccess } from './bankBook.js';

export const cashBookRouter = Router();
cashBookRouter.use(requireCashBookAccess);
const scopeSchema = z.enum(['GABUNGAN', 'PENERIMAAN', 'PENGELUARAN', 'TUNAI']);
type Scope = z.infer<typeof scopeSchema>;
const querySchema = z.object({ month: monthSchema, scope: scopeSchema.default('GABUNGAN') }).strict();
const exportSchema = querySchema.extend({ revision: z.string().regex(/^[a-f0-9]{64}$/).optional() });
const scopeLabels: Record<Scope, string> = { TUNAI: 'Kas tunai', GABUNGAN: 'Gabungan kas dan bank', PENERIMAAN: 'Rekening Penerimaan', PENGELUARAN: 'Rekening Pengeluaran' };

type Movement = {
  id: string;
  journalNumber: string;
  entryDate: string;
  description: string;
  reference: string;
  bookId: string;
  bookName: string;
  debit: bigint;
  credit: bigint;
};

async function cashMovements(db: Prisma.TransactionClient, start: Date, end: Date, bankCoas: Set<string>) {
  // COA kas fisik resmi dan alias historis. Akun bank yang sedang dipetakan tidak dihitung lagi sebagai kas.
  const cashCodes = ['110101010100', '1-1110'].filter((code) => !bankCoas.has(code));
  const base = { accountCode: { in: cashCodes }, journalEntry: { status: { in: ['POSTED', 'REVERSED'] } } };
  const [opening, lines] = await Promise.all([
    db.journalLine.aggregate({ where: { ...base, journalEntry: { ...base.journalEntry, entryDate: { lt: start } } }, _sum: { debit: true, credit: true } }),
    db.journalLine.findMany({
      where: { ...base, journalEntry: { ...base.journalEntry, entryDate: { gte: start, lt: end } } },
      select: {
        id: true, debit: true, credit: true, description: true,
        journalEntry: { select: { entryDate: true, journalNumber: true, sourceDocNumber: true } },
      },
    }),
  ]);
  return {
    opening: toCents(opening._sum.debit) - toCents(opening._sum.credit),
    movements: lines.map((line): Movement => ({
      id: line.id,
      journalNumber: line.journalEntry.journalNumber,
      entryDate: line.journalEntry.entryDate.toISOString(),
      description: line.description,
      reference: line.journalEntry.sourceDocNumber ?? line.journalEntry.journalNumber,
      bookId: 'kas-tunai',
      bookName: 'Kas Tunai',
      debit: toCents(line.debit),
      credit: toCents(line.credit),
    })),
  };
}

const cents = (amount: string) => toCents(new Prisma.Decimal(amount));

export async function buildCashBook(db: Prisma.TransactionClient, month: string, scope: Scope) {
  const { start, end } = monthBounds(month);
  const [allAccounts, period] = await Promise.all([
    db.bankAccount.findMany({ select: { id: true, domain: true, glAccountCode: true, isActive: true }, orderBy: { code: 'asc' } }),
    db.fiscalPeriod.findUnique({ where: { code: 'FP-' + month }, select: { isClosed: true, status: true } }),
  ]);
  const accounts = scope === 'TUNAI' ? [] : allAccounts.filter((account) => scope === 'GABUNGAN' || account.domain === scope);
  const cash = scope === 'GABUNGAN' || scope === 'TUNAI'
    ? await cashMovements(db, start, end, new Set(allAccounts.map((account) => account.glAccountCode)))
    : { opening: 0n, movements: [] };
  let opening = cash.opening;
  const movements: Movement[] = cash.movements;
  const notices: { account: string; status: string; detail: string; link: string }[] = [];
  for (const account of accounts) {
    const report = await buildBankBook(db, account.id, month);
    opening += cents(report.openingBalance);
    const name = report.account.name + ' ' + report.account.number;
    for (const row of report.entries) movements.push({
      ...row, bookId: account.id, bookName: name, debit: cents(row.debit), credit: cents(row.credit),
    });
    const { reconciliation } = report;
    const details: string[] = [];
    if (reconciliation.ambiguous.length) details.push('Jurnal dengan rekening belum pasti');
    if (reconciliation.mismapped.length) details.push('COA jurnal perlu diperiksa');
    if (reconciliation.unpostedGrants.length) details.push('Block Grant belum dijurnal pada periode ini');
    if (details.length || (account.isActive && reconciliation.status !== 'MATCHED')) notices.push({
      account: name,
      status: reconciliation.status,
      detail: details.join(' · '),
      link: '/laporan/buku-bank?' + new URLSearchParams({ bankAccountId: account.id, month }),
    });
  }

  movements.sort((a, b) => compareJakartaJournalOrder(a, b));
  const movementsByJournal = new Map<string, Movement[]>();
  for (const row of movements) {
    const group = movementsByJournal.get(row.journalNumber) ?? [];
    group.push(row);
    movementsByJournal.set(row.journalNumber, group);
  }

  let totalIn = 0n;
  let totalOut = 0n;
  let totalTransfer = 0n;
  const rows = [];
  for (const group of movementsByJournal.values()) {
    const balancesByBook = new Map<string, bigint>();
    let debit = 0n;
    let credit = 0n;
    for (const row of group) {
      debit += row.debit;
      credit += row.credit;
      balancesByBook.set(row.bookId, (balancesByBook.get(row.bookId) ?? 0n) + row.debit - row.credit);
    }
    let incoming = 0n;
    let outgoing = 0n;
    for (const net of balancesByBook.values()) {
      if (net > 0n) incoming += net;
      else outgoing -= net;
    }
    // Hanya mutasi berlawanan antar-buku dalam cakupan yang dihitung sebagai transfer internal.
    const transfer = incoming < outgoing ? incoming : outgoing;
    const cashIn = debit - transfer;
    const cashOut = credit - transfer;
    totalTransfer += transfer;
    totalIn += cashIn;
    totalOut += cashOut;
    const row = group[0];
    rows.push({
      date: dateInJakarta.format(new Date(row.entryDate)),
      journalNumber: row.journalNumber,
      description: transfer > 0n ? 'Transfer internal · ' + row.description : row.description,
      reference: row.reference,
      books: [...new Set(group.map((item) => item.bookName))],
      cashIn: fromCents(cashIn),
      cashOut: fromCents(cashOut),
      transfer: fromCents(transfer),
      balance: fromCents(opening + totalIn - totalOut),
    });
  }

  return {
    month, scope, scopeLabel: scopeLabels[scope],
    status: period?.isClosed || period?.status === 'CLOSED' ? 'CLOSED' : period?.status ?? 'MISSING',
    opening: fromCents(opening), totalIn: fromCents(totalIn), totalOut: fromCents(totalOut),
    totalTransfer: fromCents(totalTransfer), closing: fromCents(opening + totalIn - totalOut),
    rows, notices,
  };
}

const reportFor = (month: string, scope: Scope) => prisma.$transaction(
  (db) => buildCashBook(db, month, scope),
  { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000 },
);
type CashBook = Awaited<ReturnType<typeof reportFor>>;
const revisionOf = (report: CashBook) => createHash('sha256').update(JSON.stringify(report)).digest('hex');

cashBookRouter.get('/', async (req, res, next) => {
  try {
    const { month, scope } = querySchema.parse(req.query);
    const result = await reportFor(month, scope);
    res.json({ success: true, data: { ...result, revision: revisionOf(result) }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

function excelAmount(amount: string) {
  return amount.replace(/[^0-9]/g, '').replace(/^0+/, '').length > 15 ? amount : Number(amount);
}

cashBookRouter.get('/export', async (req, res, next) => {
  try {
    const { month, scope, revision } = exportSchema.parse(req.query);
    const report = await reportFor(month, scope);
    if (revision && revision !== revisionOf(report)) {
      throw new AppError(409, 'CASH_BOOK_CHANGED', 'Data BKU berubah. Muat ulang sebelum mengunduh.');
    }
    const sheetBook = new ExcelJS.Workbook();
    const sheet = sheetBook.addWorksheet('BKU PMO');
    [14, 42, 34, 24, 24, 20, 20, 20, 20].forEach((width, i) => { sheet.getColumn(i + 1).width = width; });
    sheet.addRow(['Buku Kas Umum PMO', report.scopeLabel, month]).font = { bold: true };
    sheet.addRow(['Periode', report.status === 'CLOSED' ? 'Ditutup' : 'Draf']);
    for (const notice of report.notices) sheet.addRow([notice.status, notice.account, notice.detail || 'Lihat Buku Bank']);
    sheet.addRow([]);
    const header = sheet.addRow(['Tanggal', 'Uraian', 'Kas / rekening', 'Dokumen', 'Jurnal', 'Masuk', 'Keluar', 'Transfer internal', 'Saldo']);
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2144' } };
    sheet.views = [{ state: 'frozen', ySplit: header.number }];
    sheet.addRow([null, 'Saldo awal', null, null, null, null, null, null, excelAmount(report.opening)]);
    for (const row of report.rows) sheet.addRow([
      row.date, row.description, row.books.join(' · '), row.reference, row.journalNumber,
      excelAmount(row.cashIn), excelAmount(row.cashOut), excelAmount(row.transfer), excelAmount(row.balance),
    ]);
    sheet.addRow([null, 'Total dan saldo akhir', null, null, null, excelAmount(report.totalIn), excelAmount(report.totalOut), excelAmount(report.totalTransfer), excelAmount(report.closing)]).font = { bold: true };
    for (const n of [6, 7, 8, 9]) sheet.getColumn(n).numFmt = '#,##0.00';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="bku-pmo-${scope.toLowerCase()}-${month}.xlsx"`);
    res.send(Buffer.from(await sheetBook.xlsx.writeBuffer()));
  } catch (err) {
    next(err);
  }
});
