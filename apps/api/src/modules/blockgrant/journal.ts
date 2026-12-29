import type { Prisma } from '@prisma/client';
import { AppError } from '../../middleware/auth.js';
import { createOrGetBalancedJournal } from '../../shared/accounting-engine.js';
import { jakartaDayFormatter, POSTED_JOURNAL_STATUSES } from '../../shared/accounting-scope.js';
import { recordAuditLog } from '../../shared/audit.js';
import { fromCents, toCents } from '../../shared/decimal.js';
import { monthBounds } from '../accounting/bankBook.js';
import { blockGrantInclude, ENTITY_TYPE, MODULE, STATUS, type BlockGrantWithBank } from './shared.js';

export type BlockGrantDateBasis = 'STATEMENT_DATE' | 'APPROVAL_DATE';

export function readBlockGrantJournalConfig() {
  const creditCode = process.env.BLOCK_GRANT_JOURNAL_CREDIT_COA?.trim() || null;
  const rawBasis = process.env.BLOCK_GRANT_JOURNAL_DATE_BASIS?.trim() || null;
  const dateBasis: BlockGrantDateBasis | null =
    rawBasis === 'STATEMENT_DATE' || rawBasis === 'APPROVAL_DATE' ? rawBasis : null;
  const partiallySet = Boolean(creditCode || rawBasis) && (!creditCode || !dateBasis);
  return {
    configured: Boolean(creditCode && dateBasis),
    partiallySet,
    creditAccountCode: creditCode,
    dateBasis,
    rawBasis,
  };
}

export async function postBlockGrantReceipts(
  tx: Prisma.TransactionClient,
  grant: BlockGrantWithBank,
  approvedAt: Date,
  user: { userId: string; fullName: string },
) {
  const creditCode = process.env.BLOCK_GRANT_JOURNAL_CREDIT_COA?.trim();
  const dateBasis = process.env.BLOCK_GRANT_JOURNAL_DATE_BASIS?.trim();
  if (!creditCode && !dateBasis) return [];
  if (!creditCode || (dateBasis !== 'STATEMENT_DATE' && dateBasis !== 'APPROVAL_DATE')) {
    throw new AppError(409, 'BLOCK_GRANT_JOURNAL_CONFIG', 'Lengkapi akun kredit dan aturan tanggal jurnal Block Grant.');
  }

  const bank = await tx.bankAccount.findUniqueOrThrow({ where: { id: grant.bankAccountId }, select: { glAccountCode: true, businessUnitId: true } });
  const accounts = await tx.chartOfAccount.findMany({ where: { code: { in: [bank.glAccountCode, creditCode] }, isActive: true }, select: { code: true } });
  if (accounts.length !== 2) {
    throw new AppError(409, 'BLOCK_GRANT_JOURNAL_COA', 'Gunakan akun bank dan akun kredit Block Grant yang berbeda dan aktif.');
  }
  const lines = await tx.bankStatementLine.findMany({
    where: { matchedEntityType: ENTITY_TYPE, matchedEntityId: grant.id, bankAccountId: grant.bankAccountId, direction: 'CREDIT', matchStatus: 'MATCHED' },
    select: { id: true, transactionDate: true, amount: true, referenceNo: true },
    orderBy: [{ transactionDate: 'asc' }, { id: 'asc' }],
  });
  if (!lines.length || lines.some((line) => toCents(line.amount) <= 0n)
    || lines.reduce((sum, line) => sum + toCents(line.amount), 0n) !== toCents(grant.amount)) {
    throw new AppError(409, 'BLOCK_GRANT_JOURNAL_AMOUNT', 'Total mutasi masuk yang cocok harus sama dengan nominal Block Grant.');
  }

  const journalNumbers = [];
  for (const line of lines) {
    const amount = line.amount.toFixed(2);
    const description = `Penerimaan ${grant.code} · mutasi ${line.referenceNo}`;
    const journal = await createOrGetBalancedJournal({
      entryDate: dateBasis === 'STATEMENT_DATE' ? line.transactionDate : approvedAt,
      businessUnitId: bank.businessUnitId,
      sourceType: 'BLOCK_GRANT_RECEIPT',
      sourceId: grant.id,
      sourceDocNumber: grant.code,
      idempotencyKey: `BLOCK_GRANT_RECEIPT_${grant.id}_${line.id}`,
      description,
      createdById: user.userId,
      createdByName: user.fullName,
      lines: [
        { accountCode: bank.glAccountCode, description, debit: amount, credit: '0' },
        { accountCode: creditCode, description, debit: '0', credit: amount },
      ],
    }, tx);
    journalNumbers.push(journal.journalNumber);
  }
  return journalNumbers;
}

export type BlockGrantAuditStatus =
  | 'POSTED'
  | 'NOT_CONFIGURED'
  | 'MANUAL_JOURNAL_DETECTED'
  | 'PERIOD_BLOCKED'
  | 'AMOUNT_MISMATCH'
  | 'READY_TO_POST';

/** Audit satu per satu seluruh Block Grant berstatus DISETUJUI sebelum mengaktifkan atau melakukan backfill jurnal. */
export async function auditBlockGrantJournals(db: Prisma.TransactionClient) {
  const cfg = readBlockGrantJournalConfig();
  const creditAccount = cfg.creditAccountCode
    ? await db.chartOfAccount.findUnique({ where: { code: cfg.creditAccountCode }, select: { code: true, name: true, isActive: true } })
    : null;

  const grants = await db.blockGrant.findMany({
    where: { status: STATUS.DISETUJUI },
    include: blockGrantInclude,
    orderBy: [{ fiscalYear: 'desc' }, { receivedDate: 'asc' }, { code: 'asc' }],
  });

  const grantIds = grants.map((g) => g.id);
  const [matchedLines, autoJournals] = grantIds.length
    ? await Promise.all([
        db.bankStatementLine.findMany({
          where: { matchedEntityType: ENTITY_TYPE, matchedEntityId: { in: grantIds }, direction: 'CREDIT', matchStatus: 'MATCHED' },
          select: { id: true, bankAccountId: true, matchedEntityId: true, transactionDate: true, amount: true, referenceNo: true },
          orderBy: [{ transactionDate: 'asc' }, { id: 'asc' }],
        }),
        db.journalEntry.findMany({
          where: { sourceType: 'BLOCK_GRANT_RECEIPT', sourceId: { in: grantIds }, status: { in: POSTED_JOURNAL_STATUSES } },
          select: { id: true, sourceId: true, journalNumber: true, entryDate: true, idempotencyKey: true, totalDebit: true },
          orderBy: { entryDate: 'asc' },
        }),
      ])
    : [[], []];

  const bankIds = [...new Set(grants.map((g) => g.bankAccountId))];
  const bankDetails = bankIds.length
    ? await db.bankAccount.findMany({ where: { id: { in: bankIds } }, select: { id: true, glAccountCode: true } })
    : [];
  const bankCoaById = new Map(bankDetails.map((b) => [b.id, b.glAccountCode]));

  const neededMonths = new Set<string>();
  const lineTargetMonth = (lineDate: Date, approvedAt: Date | null) => {
    const basisDate = cfg.dateBasis === 'APPROVAL_DATE' ? (approvedAt ?? lineDate) : lineDate;
    return jakartaDayFormatter.format(basisDate).slice(0, 7);
  };
  for (const g of grants) {
    for (const l of matchedLines.filter((x) => x.matchedEntityId === g.id)) {
      neededMonths.add(lineTargetMonth(l.transactionDate, g.approvedAt));
    }
  }
  const periodCodes = [...neededMonths].map((m) => `FP-${m}`);
  const periods = periodCodes.length
    ? await db.fiscalPeriod.findMany({ where: { code: { in: periodCodes } }, select: { code: true, status: true, isClosed: true } })
    : [];
  const periodByCode = new Map(periods.map((p) => [p.code, p]));

  const audited = [];
  for (const g of grants) {
    const gLines = matchedLines.filter((l) => l.matchedEntityId === g.id && l.bankAccountId === g.bankAccountId);
    const gAuto = autoJournals.filter((j) => j.sourceId === g.id);
    const autoByKey = new Map(gAuto.map((j) => [j.idempotencyKey, j.journalNumber]));
    const bankCoa = bankCoaById.get(g.bankAccountId) ?? null;

    const amountMatch =
      gLines.length > 0 &&
      gLines.every((l) => toCents(l.amount) > 0n) &&
      gLines.reduce((s, l) => s + toCents(l.amount), 0n) === toCents(g.amount);

    const lineDetails = gLines.map((l) => {
      const targetMonth = lineTargetMonth(l.transactionDate, g.approvedAt);
      const fp = periodByCode.get(`FP-${targetMonth}`);
      const periodStatus = !fp ? 'MISSING' : fp.isClosed || fp.status === 'CLOSED' ? 'CLOSED' : fp.status;
      return {
        id: l.id,
        transactionDate: jakartaDayFormatter.format(l.transactionDate),
        amount: fromCents(toCents(l.amount)),
        referenceNo: l.referenceNo,
        targetMonth,
        periodStatus,
        postedJournalNumber: autoByKey.get(`BLOCK_GRANT_RECEIPT_${g.id}_${l.id}`) ?? null,
      };
    });

    const allPosted = gLines.length > 0 && lineDetails.every((l) => Boolean(l.postedJournalNumber));

    // Deteksi kemungkinan jurnal manual/lama pada akun bank & nominal yang sama pada bulan target.
    const possibleManualJournals: Array<{ journalNumber: string; entryDate: string; sourceType: string; description: string; amount: string }> = [];
    if (!allPosted && bankCoa && lineDetails.length > 0) {
      const targetMonths = [...new Set(lineDetails.map((l) => l.targetMonth))];
      const expectedAmounts = new Set(lineDetails.map((l) => toCents(l.amount)));
      expectedAmounts.add(toCents(g.amount));
      const seenManual = new Set<string>();
      for (const m of targetMonths) {
        const { start, end } = monthBounds(m);
        const candidates = await db.journalLine.findMany({
          where: {
            accountCode: bankCoa,
            debit: { gt: 0 },
            journalEntry: {
              status: { in: POSTED_JOURNAL_STATUSES },
              sourceType: { not: 'BLOCK_GRANT_RECEIPT' },
              entryDate: { gte: start, lt: end },
            },
          },
          select: {
            debit: true,
            journalEntry: { select: { id: true, journalNumber: true, entryDate: true, sourceType: true, description: true } },
          },
        });
        for (const c of candidates) {
          const amt = toCents(c.debit);
          if (!expectedAmounts.has(amt) || seenManual.has(c.journalEntry.id)) continue;
          seenManual.add(c.journalEntry.id);
          possibleManualJournals.push({
            journalNumber: c.journalEntry.journalNumber,
            entryDate: jakartaDayFormatter.format(c.journalEntry.entryDate),
            sourceType: c.journalEntry.sourceType,
            description: c.journalEntry.description,
            amount: fromCents(amt),
          });
        }
      }
    }

    let auditStatus: BlockGrantAuditStatus;
    if (allPosted) auditStatus = 'POSTED';
    else if (!cfg.configured || !creditAccount?.isActive) auditStatus = 'NOT_CONFIGURED';
    else if (!amountMatch) auditStatus = 'AMOUNT_MISMATCH';
    else if (possibleManualJournals.length > 0) auditStatus = 'MANUAL_JOURNAL_DETECTED';
    else if (lineDetails.some((l) => l.periodStatus !== 'OPEN')) auditStatus = 'PERIOD_BLOCKED';
    else auditStatus = 'READY_TO_POST';

    audited.push({
      id: g.id,
      code: g.code,
      fiscalYear: g.fiscalYear,
      stage: g.stage,
      amount: fromCents(toCents(g.amount)),
      receivedDate: jakartaDayFormatter.format(g.receivedDate),
      approvedAt: g.approvedAt ? jakartaDayFormatter.format(g.approvedAt) : null,
      bankAccount: {
        id: g.bankAccount.id,
        code: g.bankAccount.code,
        bankName: g.bankAccount.bankName,
        accountNumberMasked: g.bankAccount.accountNumberMasked,
      },
      auditStatus,
      matchedLines: lineDetails,
      existingAutoJournals: gAuto.map((j) => ({
        journalNumber: j.journalNumber,
        entryDate: jakartaDayFormatter.format(j.entryDate),
        amount: fromCents(toCents(j.totalDebit)),
      })),
      possibleManualJournals,
    });
  }

  return {
    config: {
      configured: cfg.configured && Boolean(creditAccount?.isActive),
      partiallySet: cfg.partiallySet,
      creditAccountCode: cfg.creditAccountCode,
      creditAccountName: creditAccount?.name ?? null,
      creditAccountActive: Boolean(creditAccount?.isActive),
      dateBasis: cfg.dateBasis,
    },
    grants: audited,
  };
}

/** Backfill terkendali 1 Block Grant historis oleh Manager Keuangan setelah kebijakan dikonfigurasi dan diperiksa. */
export async function postHistoricalBlockGrantJournal(
  db: Prisma.TransactionClient,
  grantId: string,
  user: { userId: string; fullName: string; roleCode: string },
  opts: { confirmNoManualDuplicate?: boolean; requestId?: string } = {}
) {
  const cfg = readBlockGrantJournalConfig();
  if (!cfg.configured) {
    throw new AppError(409, 'BLOCK_GRANT_JOURNAL_CONFIG', 'Konfigurasi BLOCK_GRANT_JOURNAL_CREDIT_COA dan BLOCK_GRANT_JOURNAL_DATE_BASIS belum lengkap.');
  }
  const grant = await db.blockGrant.findUnique({ where: { id: grantId }, include: blockGrantInclude });
  if (!grant) throw new AppError(404, 'BLOCK_GRANT_NOT_FOUND', 'Data block grant tidak ditemukan.');
  if (grant.status !== STATUS.DISETUJUI) {
    throw new AppError(409, 'BLOCK_GRANT_NOT_APPROVED', 'Hanya block grant berstatus Dikonfirmasi (DISETUJUI) yang dapat diposting jurnalnya.');
  }

  const audit = await auditBlockGrantJournals(db);
  const entry = audit.grants.find((g) => g.id === grantId);
  if (!entry) throw new AppError(404, 'BLOCK_GRANT_NOT_FOUND', 'Data block grant tidak ditemukan pada daftar audit.');

  if (entry.auditStatus === 'POSTED') {
    return {
      grantId: grant.id,
      code: grant.code,
      alreadyPosted: true,
      journalNumbers: entry.existingAutoJournals.map((j) => j.journalNumber),
    };
  }
  if (entry.auditStatus === 'MANUAL_JOURNAL_DETECTED' && !opts.confirmNoManualDuplicate) {
    const refs = entry.possibleManualJournals.map((j) => j.journalNumber).join(', ');
    throw new AppError(
      409,
      'MANUAL_JOURNAL_EXISTS',
      `Ditemukan jurnal lain pada akun bank dan nominal yang sama (${refs}). Periksa terlebih dahulu agar tidak terjadi jurnal ganda.`
    );
  }
  if (entry.auditStatus === 'PERIOD_BLOCKED') {
    const blockedMonths = [...new Set(entry.matchedLines.filter((l) => l.periodStatus !== 'OPEN').map((l) => `${l.targetMonth} (${l.periodStatus})`))].join(', ');
    throw new AppError(
      409,
      'FISCAL_PERIOD_CLOSED',
      `Periode akuntansi tujuan belum terbuka untuk posting (${blockedMonths}).`
    );
  }

  const journalNumbers = await postBlockGrantReceipts(db, grant, grant.approvedAt ?? new Date(), user);
  await recordAuditLog(
    {
      actorId: user.userId,
      actorName: user.fullName,
      actorRole: user.roleCode,
      action: 'BLOCK_GRANT_HISTORICAL_JOURNAL_POSTED',
      module: MODULE,
      entityType: ENTITY_TYPE,
      entityId: grant.id,
      entityCode: grant.code,
      summary: `Posting jurnal historis block grant ${grant.code}: ${journalNumbers.join(', ')}`,
      afterData: { journalNumbers, confirmNoManualDuplicate: Boolean(opts.confirmNoManualDuplicate) } as never,
      requestId: opts.requestId,
    },
    db as never
  );

  return {
    grantId: grant.id,
    code: grant.code,
    alreadyPosted: false,
    journalNumbers,
  };
}
