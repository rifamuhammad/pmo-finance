import { createHash } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import ExcelJS from 'exceljs';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { recordAuditLog } from '../../shared/audit.js';
import { fromCents, toCents } from '../../shared/decimal.js';
import { compareJakartaJournalOrder } from '../../shared/accounting-scope.js';
import { isUnitScoped } from '../../shared/guards.js';
import { prisma } from '../../shared/prisma.js';

export const bankBookRouter = Router();

export const requireCashBookAccess: RequestHandler = (req, res, next) => {
  if (isUnitScoped(req.user!)) {
    return next(new AppError(403, 'BANK_BOOK_SCOPE', 'Buku Bank memuat saldo rekening lintas unit.'));
  }
  const permission = req.user!.permissions.includes('accounting:bank:view') ? 'accounting:bank:view' : 'accounting:view';
  requirePermission(permission)(req, res, next);
};
bankBookRouter.use(requireCashBookAccess);

export const monthSchema = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'Pilih bulan yang valid.');
const selectionSchema = z.object({ bankAccountId: z.string().uuid(), month: monthSchema }).strict();
const exportSchema = selectionSchema.extend({ revision: z.string().regex(/^[a-f0-9]{64}$/).optional() });
const balanceAmount = z.string().trim().regex(/^-?\d{1,16}(\.\d{1,2})?$/, 'Isi saldo dengan angka dan maksimal dua desimal.');
const balanceSchema = z.object({
  openingBalance: balanceAmount,
  closingBalance: balanceAmount,
  reference: z.string().trim().min(3).max(180),
  noActivity: z.boolean().default(false),
}).strict();

const accountSelect = { id: true, code: true, bankName: true, accountNumberMasked: true, glAccountCode: true, domain: true, isActive: true } satisfies Prisma.BankAccountSelect;
type Account = Prisma.BankAccountGetPayload<{ select: typeof accountSelect }>;
type AccountRef = { bankAccountId: string; reference: string | null };

const displayAccount = (account: Account) => ({
  id: account.id,
  code: account.code,
  name: account.bankName,
  number: '•••• ' + account.accountNumberMasked.replace(/\D/g, '').slice(-4),
  domain: account.domain,
  isActive: account.isActive,
});

export function monthBounds(month: string) {
  const [year, number] = month.split('-').map(Number);
  const jakartaOffset = 7 * 60 * 60_000;
  return {
    start: new Date(Date.UTC(year, number - 1, 1) - jakartaOffset),
    end: new Date(Date.UTC(year, number, 1) - jakartaOffset),
  };
}

export const dateInJakarta = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' });
const journalSource = { id: true, journalNumber: true, entryDate: true, sourceType: true, sourceId: true, sourceDocNumber: true, reversedFromId: true } satisfies Prisma.JournalEntrySelect;
type JournalSource = Prisma.JournalEntryGetPayload<{ select: typeof journalSource }>;
const paymentSources = new Set(['DIRECT_RECEIPT', 'DAILY_REVENUE_SETTLEMENT', 'DAILY_REVENUE_RECON_ADJ', 'PAYMENT_VOID']);
const blockGrantSources = new Set(['BLOCK_GRANT', 'BLOCK_GRANT_RECEIPT']);

async function sourcesFor(db: Prisma.TransactionClient, journals: JournalSource[]) {
  const ids = (types: Set<string>) => [...new Set(journals.flatMap((j) => j.sourceId && types.has(j.sourceType) ? [j.sourceId] : []))];
  const journalIds = (type: string) => journals.filter((j) => j.sourceType === type).map((j) => j.id);
  const paymentIds = ids(paymentSources);
  const costIds = ids(new Set(['COST_REQUEST_PAYMENT']));
  const [payments, costs, costHistory, honoraria, trips, tax, deposits, grants] = await Promise.all([
    db.payment.findMany({
      where: { OR: [{ id: { in: paymentIds } }, { journalEntryId: { in: journalIds('PAYMENT') } }] },
      select: { id: true, journalEntryId: true, bankAccountId: true, receiptNumber: true, referenceNo: true },
    }),
    db.costRequest.findMany({
      where: { paymentJournalId: { in: journalIds('COST_REQUEST_PAYMENT') } },
      select: { paymentJournalId: true, paidFromBankAccountId: true, completedRef: true },
    }),
    db.auditLog.findMany({
      where: { entityType: 'CostRequest', entityId: { in: costIds }, action: 'COST_REQUEST_PAYMENT_POSTED' },
      select: { afterData: true },
      orderBy: { createdAt: 'asc' },
    }),
    db.honorarium.findMany({
      where: { paymentJournalId: { in: journalIds('HONORARIUM_PAYMENT') } },
      select: { paymentJournalId: true, paidFromAccountId: true, paymentRef: true },
    }),
    db.perjadin.findMany({
      where: { OR: [{ advanceJournalId: { in: journalIds('PERJADIN_ADVANCE') } }, { settleJournalId: { in: journalIds('PERJADIN_SETTLEMENT') } }] },
      select: { advanceJournalId: true, advanceBankAccountId: true, advanceRef: true, settleJournalId: true, settleBankAccountId: true, settleRef: true },
    }),
    db.taxRemittance.findMany({
      where: { id: { in: ids(new Set(['TAX_REMITTANCE'])) } },
      select: { id: true, bankAccountId: true, reference: true },
    }),
    db.cashDeposit.findMany({
      where: { id: { in: ids(new Set(['CASH_DEPOSIT'])) } },
      select: { id: true, bankAccountId: true, referenceNo: true },
    }),
    db.blockGrant.findMany({
      where: { id: { in: ids(blockGrantSources) } },
      select: { id: true, bankAccountId: true, code: true },
    }),
  ]);
  const byJournal = new Map<string, AccountRef>();
  const bySource = new Map<string, AccountRef>();
  const byNumber = new Map<string, AccountRef>();
  const add = (map: Map<string, AccountRef>, key: string | null, account: string | null, reference: string | null) => {
    if (key && account) map.set(key, { bankAccountId: account, reference });
  };
  for (const p of payments) {
    add(bySource, 'Payment:' + p.id, p.bankAccountId, p.receiptNumber);
    add(byJournal, p.journalEntryId, p.bankAccountId, p.referenceNo || p.receiptNumber);
  }
  for (const h of costHistory) {
    const d = h.afterData;
    if (!d || typeof d !== 'object' || Array.isArray(d)) continue;
    if (typeof d.journalNumber === 'string' && typeof d.bankAccountId === 'string') {
      add(byNumber, d.journalNumber, d.bankAccountId, typeof d.paymentRef === 'string' ? d.paymentRef : null);
    }
  }
  for (const c of costs) add(byJournal, c.paymentJournalId, c.paidFromBankAccountId, c.completedRef);
  for (const h of honoraria) add(byJournal, h.paymentJournalId, h.paidFromAccountId, h.paymentRef);
  for (const p of trips) {
    add(byJournal, p.advanceJournalId, p.advanceBankAccountId, p.advanceRef);
    add(byJournal, p.settleJournalId, p.settleBankAccountId, p.settleRef);
  }
  for (const t of tax) add(bySource, 'TAX_REMITTANCE:' + t.id, t.bankAccountId, t.reference);
  for (const d of deposits) add(bySource, 'CASH_DEPOSIT:' + d.id, d.bankAccountId, d.referenceNo);
  for (const g of grants) for (const kind of blockGrantSources) add(bySource, kind + ':' + g.id, g.bankAccountId, g.code);

  return (journal: JournalSource) => byJournal.get(journal.id) ?? byNumber.get(journal.journalNumber)
    ?? bySource.get((paymentSources.has(journal.sourceType) ? 'Payment' : journal.sourceType) + ':' + journal.sourceId);
}

export async function buildBankBook(db: Prisma.TransactionClient, bankAccountId: string, month: string) {
  const { start, end } = monthBounds(month);
  const accounts = await db.bankAccount.findMany({ select: accountSelect });
  const account = accounts.find((a) => a.id === bankAccountId);
  if (!account) throw new AppError(404, 'BANK_ACCOUNT_NOT_FOUND', 'Rekening bank tidak ditemukan.');

  const accountsById = new Map(accounts.map((a) => [a.id, a]));
  const ownersByCoa = new Map<string, Account[]>();
  for (const row of accounts) {
    const owners = ownersByCoa.get(row.glAccountCode) ?? [];
    owners.push(row);
    ownersByCoa.set(row.glAccountCode, owners);
  }
  const bankLineFilter = { accountCode: { in: [...new Set([...ownersByCoa.keys(), '110102010100', '1-1120'])] } };
  const [journals, statementLines, evidence, fiscalPeriod] = await Promise.all([
    db.journalEntry.findMany({
      where: { status: { in: ['POSTED', 'REVERSED'] }, entryDate: { lt: end }, lines: { some: bankLineFilter } },
      select: {
        ...journalSource,
        lines: {
          where: bankLineFilter,
          select: { id: true, accountCode: true, description: true, debit: true, credit: true },
          orderBy: { id: 'asc' },
        },
      },
      orderBy: [{ entryDate: 'asc' }, { journalNumber: 'asc' }],
    }),
    db.bankStatementLine.findMany({
      where: { bankAccountId, transactionDate: { gte: start, lt: end } },
      select: { matchStatus: true, matchedEntityType: true, matchedEntityId: true, matchedDocNumber: true, statementImport: { select: { status: true } } },
    }),
    db.bankStatementBalance.findUnique({ where: { bankAccountId_month: { bankAccountId, month } } }),
    db.fiscalPeriod.findUnique({ where: { code: 'FP-' + month }, select: { id: true, status: true, isClosed: true } }),
  ]);
  const sortedJournals = [...journals].sort((a, b) => compareJakartaJournalOrder(a, b));
  const resolveSource = await sourcesFor(db, sortedJournals);
  const byJournalId = new Map(sortedJournals.map((j) => [j.id, j]));
  const postedGrants = new Set<string>();
  const ambiguous = new Set<string>();
  const mismapped = new Set<string>();
  let opening = 0n;
  let debit = 0n;
  let credit = 0n;
  const entries = [];

  for (const journal of sortedJournals) {
    // Pembalik mengikuti rekening jurnal asli, termasuk pembayaran lama yang sudah dibayar ulang.
    let original: JournalSource = journal;
    const visited = new Set<string>([journal.id]);
    while (original.reversedFromId && !visited.has(original.reversedFromId)) {
      const parent = byJournalId.get(original.reversedFromId);
      if (!parent) break;
      visited.add(parent.id);
      original = parent;
    }
    const source = resolveSource(original) ?? resolveSource(journal);
    const sourceAccount = source ? accountsById.get(source.bankAccountId) : undefined;

    for (const line of journal.lines) {
      const owners = ownersByCoa.get(line.accountCode) ?? [];
      // Sumber transaksi lebih kuat daripada COA, terutama saat dua rekening berbagi satu COA.
      const explicit = sourceAccount && (line.accountCode === sourceAccount.glAccountCode || journal.lines.length === 1);
      const owner = explicit ? sourceAccount : owners.length === 1 ? owners[0] : undefined;
      if (!owner && (owners.some((a) => a.id === bankAccountId) || source?.bankAccountId === bankAccountId)) {
        ambiguous.add(journal.journalNumber);
      }
      if (owner?.id !== bankAccountId) continue;
      if (line.accountCode !== account.glAccountCode) mismapped.add(journal.journalNumber);
      if (blockGrantSources.has(journal.sourceType) && journal.sourceId && toCents(line.debit) > 0n) postedGrants.add(journal.sourceId);
      const rowDebit = toCents(line.debit);
      const rowCredit = toCents(line.credit);
      if (journal.entryDate < start) {
        opening += rowDebit - rowCredit;
        continue;
      }
      debit += rowDebit;
      credit += rowCredit;
      entries.push({
        id: line.id,
        date: dateInJakarta.format(journal.entryDate),
        entryDate: journal.entryDate.toISOString(),
        description: line.description,
        reference: journal.sourceDocNumber ?? source?.reference ?? journal.journalNumber,
        bankReference: source?.reference ?? null,
        journalNumber: journal.journalNumber,
        sourceType: journal.sourceType,
        debit: fromCents(rowDebit),
        credit: fromCents(rowCredit),
        runningBalance: fromCents(opening + debit - credit),
      });
    }
  }

  const ending = opening + debit - credit;
  const openingDifference = evidence ? opening - toCents(evidence.openingBalance) : null;
  const closingDifference = evidence ? ending - toCents(evidence.closingBalance) : null;
  const pending = statementLines.filter((line) => line.statementImport.status !== 'FINALIZED' || !['MATCHED', 'EXCEPTION'].includes(line.matchStatus)).length;
  const unpostedGrants = [...new Set(statementLines.flatMap((line) =>
    line.matchedEntityType === 'BlockGrant' && line.matchedEntityId && !postedGrants.has(line.matchedEntityId)
      ? [line.matchedDocNumber ?? line.matchedEntityId] : []
  ))].sort();
  const missingStatement = statementLines.length === 0 && !evidence?.noActivity;
  const unexpectedStatement = (statementLines.length > 0 || entries.length > 0) && evidence?.noActivity;
  const incomplete = !evidence || missingStatement || unexpectedStatement || ambiguous.size > 0 || mismapped.size > 0 || unpostedGrants.length > 0;
  const difference = (openingDifference !== null && openingDifference !== 0n) || (closingDifference !== null && closingDifference !== 0n);
  const status = difference ? 'DIFFERENCE' : incomplete ? 'INCOMPLETE' : pending ? 'PENDING' : 'MATCHED';

  return {
    account: displayAccount(account),
    month,
    fiscalPeriodId: fiscalPeriod?.id ?? null,
    periodStatus: fiscalPeriod?.isClosed ? 'CLOSED' : fiscalPeriod?.status ?? 'MISSING',
    openingBalance: fromCents(opening),
    totalDebit: fromCents(debit),
    totalCredit: fromCents(credit),
    closingBalance: fromCents(ending),
    entries,
    reconciliation: {
      status,
      evidence: evidence && {
        openingBalance: evidence.openingBalance.toFixed(2),
        closingBalance: evidence.closingBalance.toFixed(2),
        reference: evidence.reference,
        noActivity: evidence.noActivity,
        recordedByName: evidence.recordedByName,
      },
      statementCount: statementLines.length,
      pending,
      missingStatement,
      unexpectedStatement: Boolean(unexpectedStatement),
      openingDifference: openingDifference === null ? null : fromCents(openingDifference),
      closingDifference: closingDifference === null ? null : fromCents(closingDifference),
      ambiguous: [...ambiguous],
      mismapped: [...mismapped],
      unpostedGrants,
    },
  };
}

type Report = Awaited<ReturnType<typeof buildBankBook>>;
const reportRevision = (report: Report) => createHash('sha256').update(JSON.stringify(report)).digest('hex');
const statusLabel: Record<Report['reconciliation']['status'], string> = {
  MATCHED: 'Cocok',
  PENDING: 'Menunggu rekonsiliasi',
  DIFFERENCE: 'Selisih',
  INCOMPLETE: 'Bukti belum lengkap',
};

function workbookFor(report: Report) {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('Buku Bank');
  [14, 48, 24, 25, 25, 22, 22, 22].forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
  // Excel menyimpan maksimal 15 digit signifikan, jadi saldo besar disimpan sebagai teks untuk mempertahankan nominal.
  const amount = (value: string | null) => {
    if (value === null) return null;
    const digits = value.replace(/[-.]/g, '').replace(/^0+/, '');
    return digits.length > 15 ? value : Number(value);
  };
  sheet.addRow(['Buku Bank', report.account.name + ' ' + report.account.number, report.month]);
  sheet.addRow(['Status periode', report.periodStatus === 'CLOSED' ? 'Ditutup' : 'Draf']);
  sheet.addRow(['Rekonsiliasi', statusLabel[report.reconciliation.status]]);
  sheet.addRow(['Referensi rekening koran', report.reconciliation.evidence?.reference]);
  for (const [label, value] of [
    ['Saldo awal buku', report.openingBalance],
    ['Saldo awal rekening koran', report.reconciliation.evidence?.openingBalance ?? null],
    ['Selisih saldo awal', report.reconciliation.openingDifference],
    ['Saldo akhir buku', report.closingBalance],
    ['Saldo akhir rekening koran', report.reconciliation.evidence?.closingBalance ?? null],
    ['Selisih saldo akhir', report.reconciliation.closingDifference],
  ] as const) sheet.addRow([label, amount(value)]).getCell(2).numFmt = '#,##0.00';
  if (report.reconciliation.pending) sheet.addRow(['Mutasi menunggu rekonsiliasi', report.reconciliation.pending]);
  if (report.reconciliation.missingStatement) sheet.addRow(['Rekening koran', 'Mutasi bulan ini belum diimpor']);
  if (report.reconciliation.unexpectedStatement) sheet.addRow(['Rekening koran', 'Ada mutasi jurnal atau rekening koran pada bulan yang ditandai tanpa mutasi']);
  if (report.reconciliation.ambiguous.length) sheet.addRow(['Jurnal tanpa rekening pasti', report.reconciliation.ambiguous.join(', ')]);
  if (report.reconciliation.mismapped.length) sheet.addRow(['COA jurnal berbeda dari master rekening', report.reconciliation.mismapped.join(', ')]);
  if (report.reconciliation.unpostedGrants.length) sheet.addRow(['Block Grant belum dijurnal', report.reconciliation.unpostedGrants.join(', ')]);
  sheet.addRow([]);
  const header = sheet.addRow(['Tanggal', 'Uraian', 'Dokumen sumber', 'Referensi bank', 'Jurnal', 'Debit', 'Kredit', 'Saldo']);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2144' } };
  sheet.views = [{ state: 'frozen', ySplit: header.number }];
  sheet.addRow([null, 'Saldo awal', null, null, null, null, null, amount(report.openingBalance)]);
  for (const row of report.entries) {
    sheet.addRow([row.date, row.description, row.reference, row.bankReference, row.journalNumber, amount(row.debit), amount(row.credit), amount(row.runningBalance)]);
  }
  sheet.autoFilter = { from: 'A' + header.number, to: 'H' + sheet.rowCount };
  sheet.addRow([null, 'Total dan saldo akhir', null, null, null, amount(report.totalDebit), amount(report.totalCredit), amount(report.closingBalance)]).font = { bold: true };
  for (const index of [6, 7, 8]) sheet.getColumn(index).numFmt = '#,##0.00';
  return wb;
}

const readReport = (bankAccountId: string, month: string) => prisma.$transaction(
  (db) => buildBankBook(db, bankAccountId, month),
  { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000 },
);

export async function bankBookReconciliationChecks(month: string) {
  const accounts = await prisma.bankAccount.findMany({ where: { isActive: true }, select: { id: true }, orderBy: { code: 'asc' } });
  const checks = [];
  for (const { id } of accounts) {
    const { account, reconciliation } = await readReport(id, month);
    const reasons = [statusLabel[reconciliation.status]];
    if (reconciliation.openingDifference && reconciliation.openingDifference !== '0.00') reasons.push('selisih awal Rp ' + reconciliation.openingDifference);
    if (reconciliation.closingDifference && reconciliation.closingDifference !== '0.00') reasons.push('selisih akhir Rp ' + reconciliation.closingDifference);
    if (reconciliation.unpostedGrants.length) reasons.push('Block Grant belum dijurnal');
    const query = new URLSearchParams({ bankAccountId: id, month });
    checks.push({
      key: 'buku_bank_' + id,
      label: 'Buku Bank · ' + account.name + ' ' + account.number,
      ok: reconciliation.status === 'MATCHED',
      required: false,
      detail: reasons.join(' · '),
      link: '/laporan/buku-bank?' + query,
    });
  }
  return checks;
}

bankBookRouter.get('/accounts', async (req, res, next) => {
  try {
    const accounts = await prisma.bankAccount.findMany({ select: accountSelect, orderBy: [{ isActive: 'desc' }, { code: 'asc' }] });
    res.json({ success: true, data: { accounts: accounts.map(displayAccount) }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

bankBookRouter.get('/', async (req, res, next) => {
  try {
    const { bankAccountId, month } = selectionSchema.parse(req.query);
    const report = await readReport(bankAccountId, month);
    res.json({ success: true, data: { ...report, revision: reportRevision(report) }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

bankBookRouter.get('/export', async (req, res, next) => {
  try {
    const { bankAccountId, month, revision } = exportSchema.parse(req.query);
    const report = await readReport(bankAccountId, month);
    if (revision && revision !== reportRevision(report)) {
      throw new AppError(409, 'BANK_BOOK_CHANGED', 'Data Buku Bank berubah. Periksa angka terbaru sebelum mengunduh kembali.');
    }
    const code = report.account.code.replace(/[^a-z0-9-]/gi, '-');
    const buffer = await workbookFor(report).xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="buku-bank-${code}-${month}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    next(err);
  }
});

bankBookRouter.put('/statement-balance', requirePermission('bankstatement:import'), async (req, res, next) => {
  try {
    const { bankAccountId, month } = selectionSchema.parse(req.query);
    const input = balanceSchema.parse(req.body);
    const opening = new Prisma.Decimal(input.openingBalance);
    const closing = new Prisma.Decimal(input.closingBalance);
    if (input.noActivity && !opening.equals(closing)) {
      throw new AppError(400, 'NO_ACTIVITY_BALANCE_MISMATCH', 'Pada bulan tanpa mutasi, saldo awal dan akhir rekening koran harus sama.');
    }

    const user = req.user!;
    await prisma.$transaction(async (db) => {
      const account = await db.bankAccount.findUnique({ where: { id: bankAccountId }, select: { code: true } });
      if (!account) throw new AppError(404, 'BANK_ACCOUNT_NOT_FOUND', 'Rekening bank tidak ditemukan.');
      const { start, end } = monthBounds(month);
      if (input.noActivity && await db.bankStatementLine.count({ where: { bankAccountId, transactionDate: { gte: start, lt: end } } })) {
        throw new AppError(409, 'STATEMENT_ACTIVITY_EXISTS', 'Sudah ada mutasi rekening koran yang diimpor untuk bulan ini.');
      }
      const key = { bankAccountId, month };
      const where = { bankAccountId_month: key };
      const previous = await db.bankStatementBalance.findUnique({ where });
      const update = { ...input, openingBalance: opening, closingBalance: closing, recordedByName: user.fullName };
      const saved = await db.bankStatementBalance.upsert({ where, create: { ...key, ...update }, update });
      await recordAuditLog({
        actorId: user.userId,
        actorName: user.fullName,
        actorRole: user.roleCode,
        action: 'BANK_STATEMENT_BALANCE_RECORDED',
        module: 'ACCOUNTING',
        entityType: 'BankStatementBalance',
        entityId: bankAccountId,
        entityCode: account.code + '/' + month,
        summary: 'Mencatat saldo rekening koran ' + account.code + ' untuk ' + month,
        beforeData: previous,
        afterData: saved,
        requestId: req.requestId,
      }, db as typeof prisma);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    res.json({ success: true, data: { saved: true }, meta: { requestId: req.requestId } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034') {
      return next(new AppError(409, 'STATEMENT_CHANGED', 'Saldo rekening koran baru saja diperbarui. Muat ulang dan coba lagi.'));
    }
    next(err);
  }
});
