import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { AppError } from '../../middleware/auth.js';
import { recordAuditLog } from '../../shared/audit.js';
import { isUnitScoped } from '../../shared/guards.js';
import { prisma } from '../../shared/prisma.js';
import { buildTaxBook } from '../costrequest/bukuPajakMutasi.js';
import { buildBankBook, dateInJakarta, monthSchema } from './bankBook.js';
import { fromCents, toCents } from '../../shared/decimal.js';
import { lpjAttachments } from './lpjAttachments.js';
import { buildCashBook } from './cashBook.js';

export const lpjPackageRouter = Router();

const VIEW_PERMS = ['accounting:view', 'accounting:bank:view', 'report:view'];
const requireLpjView: RequestHandler = (req, _res, next) => {
  const user = req.user;
  if (!user) return next(new AppError(401, 'UNAUTHORIZED', 'Autentikasi diperlukan.'));
  if (isUnitScoped(user)) {
    return next(new AppError(403, 'LPJ_SCOPE', 'Paket LPJ Bulanan memuat saldo lintas unit PMO.'));
  }
  const ok = user.permissions.includes('*') || VIEW_PERMS.some((p) => user.permissions.includes(p));
  if (!ok) return next(new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki izin membuka Paket LPJ Bulanan.'));
  next();
};

const canFinalizeLpj = (user: NonNullable<Express.Request['user']>) => {
  const hasManage = user.permissions.includes('*') || user.permissions.includes('accounting:manage');
  return hasManage && (user.roleCode === 'FINANCE_MANAGER' || user.roleCode === 'SUPER_ADMIN');
};

lpjPackageRouter.use(requireLpjView);

const querySchema = z.object({ month: monthSchema }).strict();
const finalizeSchema = z
  .object({
    month: monthSchema,
    note: z.string().trim().max(500).optional(),
    revision: z.string().length(64).optional(),
  })
  .strict();
const exportSchema = z
  .object({
    month: monthSchema,
    versionId: z.string().uuid().optional(),
    revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  .strict();
const versionIdParam = z.object({ id: z.string().uuid('ID versi LPJ tidak valid.') });

const denominations = [
  ...[100000, 75000, 50000, 20000, 10000, 5000, 2000, 1000].map(value => ({ key: 'paper' + value, value, unit: 'lembar' })),
  ...[1000, 500, 200, 100, 50].map(value => ({ key: 'coin' + value, value, unit: 'keping' })),
];
const inspectionSchema = z.object({
  month: monthSchema,
  revision: z.number().int().nonnegative(),
  inspectedOn: z.string().date(),
  counts: z.record(z.number().int().min(0).max(9999999)),
  note: z.string().trim().max(1000),
}).strict();
const canInspect = (user: NonNullable<Express.Request['user']>) =>
  canFinalizeLpj(user) || user.roleCode === 'BENDAHARA';

function countCash(counts: Record<string, number>) {
  return denominations.reduce((sum, item) => sum + BigInt(item.value) * BigInt(counts[item.key] ?? 0) * 100n, 0n);
}

lpjPackageRouter.put('/inspection', async (req, res, next) => {
  try {
    const user = req.user!;
    if (!canInspect(user)) throw new AppError(403, 'FORBIDDEN', 'Tidak berwenang mencatat pemeriksaan kas.');
    const { month, counts, inspectedOn, note, revision } = inspectionSchema.parse(req.body);
    if (Object.keys(counts).length !== denominations.length || denominations.some(d => !(d.key in counts))) {
      throw new AppError(400, 'INVALID_COUNTS', 'Lengkapi seluruh pecahan uang.');
    }
    if (inspectedOn < month + '-01' || inspectedOn > dateInJakarta.format(new Date())) {
      throw new AppError(400, 'INVALID_DATE', 'Tanggal pemeriksaan di luar rentang yang diizinkan.');
    }
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`lpj-finalize-${month}`}))`;
      const cash = await buildCashBook(tx, month, 'TUNAI');
      if (cash.status === 'MISSING') throw new AppError(409, 'NO_PERIOD', 'Periode belum tersedia.');
      const previous = await tx.lpjCashInspection.findUnique({ where: { month } });
      if ((previous?.revision ?? 0) !== revision) throw new AppError(409, 'STALE', 'Pemeriksaan telah berubah. Muat ulang halaman.');
      const total = countCash(counts);
      if (total !== toCents(cash.closing) && !note) throw new AppError(400, 'NOTE_REQUIRED', 'Jelaskan selisih terhadap saldo kas tunai.');
      const fields = { counts, inspectedOn, note, recordedById: user.userId, recordedByName: user.fullName };
      const saved = await tx.lpjCashInspection.upsert({
        where: { month }, create: { month, ...fields }, update: { ...fields, revision: { increment: 1 } },
      });
      await recordAuditLog({
        actorId: user.userId, actorName: user.fullName, actorRole: user.roleCode,
        action: 'LPJ_CASH_INSPECTED', module: 'LPJ_PACKAGE', entityType: 'LpjCashInspection',
        entityId: month, entityCode: 'LPJ-' + month, summary: 'Pemeriksaan kas tunai ' + month,
        beforeData: previous, afterData: saved, requestId: req.requestId,
      }, tx as never);
    });
    res.json({ success: true, data: { month } });
  } catch (err) { next(err); }
});

async function loadPackage(db: Prisma.TransactionClient, month: string) {
  const [period, accounts, cashBook, cashBookIn, cashBookOut, taxBook, cashOnly, inspection, attachments] = await Promise.all([
    db.fiscalPeriod.findUnique({ where: { code: `FP-${month}` }, select: { id: true, code: true, name: true, status: true, isClosed: true } }),
    db.bankAccount.findMany({ select: { id: true, code: true, isActive: true }, orderBy: { code: 'asc' } }),
    buildCashBook(db, month, 'GABUNGAN'),
    buildCashBook(db, month, 'PENERIMAAN'),
    buildCashBook(db, month, 'PENGELUARAN'),
    buildTaxBook(db, month, 'ALL'),
    buildCashBook(db, month, 'TUNAI'),
    db.lpjCashInspection.findUnique({ where: { month } }),
    lpjAttachments(db, month),
  ]);

  const bankBooks = [];
  for (const acc of accounts) {
    const bb = await buildBankBook(db, acc.id, month);
    const hasActivity = bb.openingBalance !== '0.00' || bb.entries.length > 0 || Boolean(bb.reconciliation.evidence);
    if (acc.isActive || hasActivity) {
      bankBooks.push(bb);
    }
  }

  const counts = (inspection?.counts ?? {}) as Record<string, number>;
  const physical = countCash(counts);
  const periodStatus = !period ? 'MISSING' : period.isClosed || period.status === 'CLOSED' ? 'CLOSED' : period.status;

  const snapshot = {
    month,
    periodId: period?.id ?? null,
    periodCode: period?.code ?? `FP-${month}`,
    periodName: period?.name ?? month,
    periodStatus,
    cashBook,
    cashOnly,
    inspection: inspection ? {
      ...inspection, recordedAt: inspection.recordedAt.toISOString(),
      items: denominations.map(item => ({ ...item, quantity: counts[item.key] ?? 0 })),
      total: fromCents(physical), difference: fromCents(physical - toCents(cashOnly.closing)),
    } : null,
    cashBookScopes: {
      PENERIMAAN: {
        opening: cashBookIn.opening,
        totalIn: cashBookIn.totalIn,
        totalOut: cashBookIn.totalOut,
        totalTransfer: cashBookIn.totalTransfer,
        closing: cashBookIn.closing,
        rowCount: cashBookIn.rows.length,
      },
      PENGELUARAN: {
        opening: cashBookOut.opening,
        totalIn: cashBookOut.totalIn,
        totalOut: cashBookOut.totalOut,
        totalTransfer: cashBookOut.totalTransfer,
        closing: cashBookOut.closing,
        rowCount: cashBookOut.rows.length,
      },
    },
    bankBooks,
    taxBook,
    attachments: attachments.linked,
  };
  return { snapshot, review: attachments.review };
}

export async function buildLpjSnapshot(db: Prisma.TransactionClient, month: string) {
  return (await loadPackage(db, month)).snapshot;
}

export type LpjSnapshot = Awaited<ReturnType<typeof buildLpjSnapshot>>;
const hashSnapshot = (snap: Partial<LpjSnapshot>) => createHash('sha256').update(JSON.stringify(snap)).digest('hex');

// Compare older archives using the fields present when they were signed off.
function matchesVersion(current: LpjSnapshot, hash: string, saved: { snapshot: unknown; snapshotHash: string }) {
  if (hash === saved.snapshotHash) return true;
  if (current.inspection || !saved.snapshot || typeof saved.snapshot !== 'object' || 'cashOnly' in saved.snapshot) return false;
  const { cashOnly, inspection, ...legacy } = current;
  return hashSnapshot(legacy) === saved.snapshotHash;
}

function finalizationIssues(snapshot: LpjSnapshot) {
  const issues: string[] = [];
  if (snapshot.periodStatus !== 'CLOSED') issues.push('Tutup buku bulan ini terlebih dahulu.');
  if (!snapshot.inspection) issues.push('Catat hasil pemeriksaan kas fisik, termasuk jika saldo nol.');
  else if (snapshot.inspection.difference !== '0.00' && !snapshot.inspection.note) {
    issues.push('Perbarui penjelasan selisih kas sebelum pengesahan.');
  }
  const { cashBook, bankBooks, cashOnly } = snapshot;
  for (const field of ['opening', 'closing'] as const) {
    const balance = field === 'opening' ? 'openingBalance' : 'closingBalance';
    const total = bankBooks.reduce((sum, bank) => sum + toCents(bank[balance]), toCents(cashOnly[field]));
    if (total !== toCents(cashBook[field])) {
      issues.push('Saldo ' + (field === 'opening' ? 'awal' : 'akhir') + ' BKU berbeda dari total kas tunai dan bank.');
    }
  }
  if (bankBooks.some(bank => bank.reconciliation.unpostedGrants.length)) {
    issues.push('Periksa Block Grant yang belum dijurnal di Buku Bank.');
  }
  return issues;
}

function summarizeVersion(v: {
  id: string;
  month: string;
  version: number;
  status: string;
  periodStatusAtIssue: string;
  snapshotHash: string;
  note: string | null;
  approvedById: string;
  approvedByName: string;
  approvedAt: Date;
  snapshot: unknown;
}) {
  const snap = v.snapshot as LpjSnapshot | null;
  return {
    id: v.id,
    month: v.month,
    version: v.version,
    status: v.status,
    periodStatusAtIssue: v.periodStatusAtIssue,
    snapshotHash: v.snapshotHash,
    note: v.note,
    approvedById: v.approvedById,
    approvedByName: v.approvedByName,
    approvedAt: v.approvedAt,
    summaryTotals: snap
      ? {
          bkuClosing: snap.cashBook?.closing ?? '0.00',
          bkuTotalIn: snap.cashBook?.totalIn ?? '0.00',
          bkuTotalOut: snap.cashBook?.totalOut ?? '0.00',
          taxClosing: snap.taxBook?.closingBalance ?? '0.00',
          bankCount: snap.bankBooks?.length ?? 0,
          attachmentCount: snap.attachments?.length ?? 0,
        }
      : null,
  };
}

lpjPackageRouter.get('/year', async (req, res, next) => {
  try {
    const year = z.string().regex(/^20\d{2}$/).parse(req.query.year);
    const months = Array.from({ length: 12 }, (_, i) => year + '-' + String(i + 1).padStart(2, '0'));
    const [periods, inspections, finals] = await prisma.$transaction([
      prisma.fiscalPeriod.findMany({
        where: { code: { in: months.map(month => 'FP-' + month) } },
        select: { code: true, status: true, isClosed: true },
      }),
      prisma.lpjCashInspection.findMany({
        where: { month: { in: months } }, select: { month: true, recordedAt: true },
      }),
      prisma.lpjPackageVersion.findMany({
        where: { month: { in: months }, status: 'FINAL' },
        select: { month: true, version: true, approvedAt: true },
        orderBy: { version: 'desc' },
      }),
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const data = months.map(month => {
      const period = periods.find(p => p.code === 'FP-' + month);
      const inspection = inspections.find(row => row.month === month);
      const final = finals.find(row => row.month === month);
      return {
        month,
        period: period?.isClosed ? 'CLOSED' : period?.status ?? 'MISSING',
        inspected: Boolean(inspection),
        version: final?.version ?? null,
        inspectionChanged: Boolean(final && inspection && inspection.recordedAt > final.approvedAt),
      };
    });
    res.json({ success: true, data });
  } catch (err) { next(err); }
});

lpjPackageRouter.get('/', async (req, res, next) => {
  try {
    const { month } = querySchema.parse(req.query);
    const { snapshot, versions, review } = await prisma.$transaction(
      async (tx) => {
        const { snapshot, review } = await loadPackage(tx, month);
        const vers = await tx.lpjPackageVersion.findMany({
          where: { month },
          orderBy: { version: 'desc' },
        });
        return { snapshot, review, versions: vers };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000 }
    );

    const revision = hashSnapshot(snapshot);
    const latestFinal = versions.find((v) => v.status === 'FINAL') ?? null;
    const changedSinceFinal = Boolean(latestFinal && !matchesVersion(snapshot, revision, latestFinal));
    const userCanFinalize = canFinalizeLpj(req.user!);
    const issues = finalizationIssues(snapshot);

    res.json({
      success: true,
      data: {
        ...snapshot,
        revision,
        latestFinalVersion: latestFinal ? summarizeVersion(latestFinal) : null,
        changedSinceFinal,
        attachmentsToReview: review,
        finalizationIssues: issues,
        canInspect: canInspect(req.user!),
        denominations,
        canFinalizeRole: userCanFinalize,
        canFinalizeNow: userCanFinalize && !issues.length && (!latestFinal || changedSinceFinal),
        versions: versions.map(summarizeVersion),
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

lpjPackageRouter.post('/finalize', async (req, res, next) => {
  try {
    const user = req.user!;
    if (!canFinalizeLpj(user)) {
      throw new AppError(403, 'FORBIDDEN_ROLE', 'Pengesahan versi final LPJ hanya dilakukan oleh Manager Keuangan.');
    }
    const { month, note, revision } = finalizeSchema.parse(req.body ?? {});

    const created = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`lpj-finalize-${month}`}))`;
        const snapshot = await buildLpjSnapshot(tx, month);
        if (snapshot.periodStatus !== 'CLOSED') {
          throw new AppError(409, 'PERIOD_NOT_CLOSED', `Bulan ${month} belum ditutup. Lakukan Tutup Buku terlebih dahulu sebelum mengesahkan versi final LPJ.`);
        }
        const snapshotHash = hashSnapshot(snapshot);
        if (revision && snapshotHash !== revision) throw new AppError(409, 'STALE', 'Data LPJ berubah. Muat ulang sebelum pengesahan.');
        const issues = finalizationIssues(snapshot);
        if (issues.length) throw new AppError(409, 'LPJ_INCOMPLETE', issues.join(' '));
        const latest = await tx.lpjPackageVersion.findFirst({
          where: { month },
          orderBy: { version: 'desc' },
        });
        if (latest && latest.status === 'FINAL' && matchesVersion(snapshot, snapshotHash, latest)) {
          throw new AppError(409, 'LPJ_NO_CHANGES', `Tidak ada perubahan data sejak versi final v${latest.version}.`);
        }

        await tx.lpjPackageVersion.updateMany({
          where: { month, status: 'FINAL' },
          data: { status: 'SUPERSEDED' },
        });

        const nextVersion = (latest?.version ?? 0) + 1;
        const saved = await tx.lpjPackageVersion.create({
          data: {
            month,
            version: nextVersion,
            status: 'FINAL',
            periodStatusAtIssue: snapshot.periodStatus,
            snapshotHash,
            snapshot: snapshot as unknown as Prisma.InputJsonValue,
            note: note || null,
            approvedById: user.userId,
            approvedByName: user.fullName,
          },
        });

        await recordAuditLog(
          {
            actorId: user.userId,
            actorName: user.fullName,
            actorRole: user.roleCode,
            action: 'LPJ_VERSION_FINALIZED',
            module: 'LPJ_PACKAGE',
            entityType: 'LpjPackageVersion',
            entityId: saved.id,
            entityCode: `LPJ-${month}-v${nextVersion}`,
            summary: `Mengesahkan paket LPJ bulan ${month} versi v${nextVersion}${note ? `: ${note}` : ''}`,
            afterData: { month, version: nextVersion, snapshotHash, note: note || null } as never,
            requestId: req.requestId,
          },
          tx as never
        );
        return saved;
      },
      { timeout: 30_000 }
    );

    res.status(201).json({
      success: true,
      data: summarizeVersion(created),
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

lpjPackageRouter.get('/versions/:id', async (req, res, next) => {
  try {
    const { id } = versionIdParam.parse(req.params);
    const v = await prisma.lpjPackageVersion.findUnique({ where: { id } });
    if (!v) throw new AppError(404, 'LPJ_VERSION_NOT_FOUND', 'Versi LPJ tidak ditemukan.');
    res.json({
      success: true,
      data: {
        ...summarizeVersion(v),
        snapshot: v.snapshot as LpjSnapshot,
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

function excelAmount(amount: string) {
  return amount.replace(/[^0-9]/g, '').replace(/^0+/, '').length > 15 ? amount : Number(amount);
}

function safeSheetName(raw: string, used: Set<string>) {
  const cleaned = raw.replace(/[\\/*?:[\]]/g, '').trim().slice(0, 31) || 'Sheet';
  let name = cleaned;
  let i = 2;
  while (used.has(name)) {
    const suffix = ` ${i++}`;
    name = cleaned.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(name);
  return name;
}

async function buildLpjWorkbook(
  snapshot: LpjSnapshot,
  meta: { label: string; approvedByName?: string; approvedAt?: string; note?: string | null; hash: string }
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const usedNames = new Set<string>();

  // 1. Sheet Ringkasan LPJ
  const sum = wb.addWorksheet(safeSheetName('Ringkasan LPJ', usedNames));
  [34, 24, 20, 20, 20, 22].forEach((w, i) => {
    sum.getColumn(i + 1).width = w;
  });
  sum.addRow(['Paket LPJ Bulanan PMO UTama', snapshot.month, meta.label]).font = { bold: true };
  sum.addRow(['Status periode', snapshot.periodStatus === 'CLOSED' ? 'Ditutup' : 'Draf']);
  if (meta.approvedByName) {
    sum.addRow(['Disahkan oleh', meta.approvedByName, meta.approvedAt ?? '']);
  }
  if (meta.note) {
    sum.addRow(['Catatan pengesahan', meta.note]);
  }
  sum.addRow(['Checksum integritas', meta.hash]);
  sum.addRow([]);

  sum.addRow(['Ringkasan Buku Kas Umum (BKU PMO)']).font = { bold: true };
  const bkuHead = sum.addRow(['Cakupan', 'Saldo Awal', 'Masuk', 'Keluar', 'Transfer Internal', 'Saldo Akhir']);
  bkuHead.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  bkuHead.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2144' } };
  sum.addRow([
    'Gabungan kas dan bank',
    excelAmount(snapshot.cashBook.opening),
    excelAmount(snapshot.cashBook.totalIn),
    excelAmount(snapshot.cashBook.totalOut),
    excelAmount(snapshot.cashBook.totalTransfer),
    excelAmount(snapshot.cashBook.closing),
  ]);
  sum.addRow([
    'Rekening Penerimaan',
    excelAmount(snapshot.cashBookScopes.PENERIMAAN.opening),
    excelAmount(snapshot.cashBookScopes.PENERIMAAN.totalIn),
    excelAmount(snapshot.cashBookScopes.PENERIMAAN.totalOut),
    excelAmount(snapshot.cashBookScopes.PENERIMAAN.totalTransfer),
    excelAmount(snapshot.cashBookScopes.PENERIMAAN.closing),
  ]);
  sum.addRow([
    'Rekening Pengeluaran',
    excelAmount(snapshot.cashBookScopes.PENGELUARAN.opening),
    excelAmount(snapshot.cashBookScopes.PENGELUARAN.totalIn),
    excelAmount(snapshot.cashBookScopes.PENGELUARAN.totalOut),
    excelAmount(snapshot.cashBookScopes.PENGELUARAN.totalTransfer),
    excelAmount(snapshot.cashBookScopes.PENGELUARAN.closing),
  ]);
  sum.addRow([]);

  sum.addRow(['Ringkasan Buku Bank per Rekening']).font = { bold: true };
  const bbHead = sum.addRow(['Rekening', 'Status Rekonsiliasi', 'Saldo Awal', 'Debit', 'Kredit', 'Saldo Akhir']);
  bbHead.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  bbHead.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2144' } };
  for (const bb of snapshot.bankBooks) {
    sum.addRow([
      `${bb.account.name} ${bb.account.number}`,
      bb.reconciliation.status,
      excelAmount(bb.openingBalance),
      excelAmount(bb.totalDebit),
      excelAmount(bb.totalCredit),
      excelAmount(bb.closingBalance),
    ]);
  }
  sum.addRow([]);

  sum.addRow(['Ringkasan Buku Pajak Bulanan']).font = { bold: true };
  const taxHead = sum.addRow(['Jenis Pajak', 'COA', 'Saldo Awal', 'Potong / Pungut', 'Setor / Kurang', 'Saldo Akhir']);
  taxHead.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  taxHead.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2144' } };
  for (const a of snapshot.taxBook.accounts) {
    sum.addRow([
      a.taxLabel,
      a.accountCode,
      excelAmount(a.openingBalance),
      excelAmount(a.totalWithheld),
      excelAmount(a.totalRemitted),
      excelAmount(a.closingBalance),
    ]);
  }
  sum.addRow([
    'Total Kewajiban Pajak',
    '',
    excelAmount(snapshot.taxBook.openingBalance),
    excelAmount(snapshot.taxBook.totalWithheld),
    excelAmount(snapshot.taxBook.totalRemitted),
    excelAmount(snapshot.taxBook.closingBalance),
  ]).font = { bold: true };
  sum.addRow(['PPN Tagihan Pengadaan (Terpisah)', `${snapshot.taxBook.invoicePpnInfo.transactionCount} transaksi`, null, null, null, excelAmount(snapshot.taxBook.invoicePpnInfo.totalAmount)]);
  for (const col of [2, 3, 4, 5, 6]) sum.getColumn(col).numFmt = '#,##0.00';

  // 2. Sheet BKU PMO
  const bku = wb.addWorksheet(safeSheetName('BKU PMO', usedNames));
  [13, 40, 30, 22, 22, 18, 18, 18, 18].forEach((w, i) => {
    bku.getColumn(i + 1).width = w;
  });
  bku.addRow(['Buku Kas Umum PMO', snapshot.cashBook.scopeLabel, snapshot.month, meta.label]).font = { bold: true };
  bku.addRow([]);
  const bkuCols = bku.addRow(['Tanggal', 'Uraian', 'Kas / rekening', 'Dokumen', 'Jurnal', 'Masuk', 'Keluar', 'Transfer internal', 'Saldo']);
  bkuCols.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  bkuCols.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2144' } };
  bku.views = [{ state: 'frozen', ySplit: bkuCols.number }];
  bku.addRow([null, 'Saldo awal', null, null, null, null, null, null, excelAmount(snapshot.cashBook.opening)]);
  for (const r of snapshot.cashBook.rows) {
    bku.addRow([
      r.date,
      r.description,
      r.books.join(' · '),
      r.reference,
      r.journalNumber,
      excelAmount(r.cashIn),
      excelAmount(r.cashOut),
      excelAmount(r.transfer),
      excelAmount(r.balance),
    ]);
  }
  bku.addRow([
    null,
    'Total dan saldo akhir',
    null,
    null,
    null,
    excelAmount(snapshot.cashBook.totalIn),
    excelAmount(snapshot.cashBook.totalOut),
    excelAmount(snapshot.cashBook.totalTransfer),
    excelAmount(snapshot.cashBook.closing),
  ]).font = { bold: true };
  for (const col of [6, 7, 8, 9]) bku.getColumn(col).numFmt = '#,##0.00';

  // 3. Sheets Buku Bank (1 per rekening)
  for (const bb of snapshot.bankBooks) {
    const ws = wb.addWorksheet(safeSheetName(`Buku Bank ${bb.account.code}`, usedNames));
    [13, 40, 22, 22, 18, 18, 18].forEach((w, i) => {
      ws.getColumn(i + 1).width = w;
    });
    ws.addRow(['Buku Bank', `${bb.account.name} ${bb.account.number}`, snapshot.month, meta.label]).font = { bold: true };
    ws.addRow(['Status rekonsiliasi', bb.reconciliation.status]);
    ws.addRow([]);
    const h = ws.addRow(['Tanggal', 'Uraian', 'Referensi', 'Jurnal', 'Debit', 'Kredit', 'Saldo']);
    h.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2144' } };
    ws.views = [{ state: 'frozen', ySplit: h.number }];
    ws.addRow([null, 'Saldo awal', null, null, null, null, excelAmount(bb.openingBalance)]);
    for (const e of bb.entries) {
      ws.addRow([e.date, e.description, e.reference, e.journalNumber, excelAmount(e.debit), excelAmount(e.credit), excelAmount(e.runningBalance)]);
    }
    ws.addRow([null, 'Total dan saldo akhir', null, null, excelAmount(bb.totalDebit), excelAmount(bb.totalCredit), excelAmount(bb.closingBalance)]).font = { bold: true };
    for (const col of [5, 6, 7]) ws.getColumn(col).numFmt = '#,##0.00';
  }

  // 4. Sheet Buku Pajak
  const tax = wb.addWorksheet(safeSheetName('Buku Pajak', usedNames));
  [13, 22, 16, 11, 40, 22, 22, 18, 18, 18].forEach((w, i) => {
    tax.getColumn(i + 1).width = w;
  });
  tax.addRow(['Buku Pajak Bulanan', snapshot.month, meta.label]).font = { bold: true };
  tax.addRow([]);
  const th = tax.addRow(['Tanggal', 'Jenis Pajak', 'COA', 'Masa', 'Uraian', 'Referensi', 'Jurnal', 'Potong / Pungut', 'Setor / Kurang', 'Saldo']);
  th.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  th.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2144' } };
  tax.views = [{ state: 'frozen', ySplit: th.number }];
  tax.addRow([null, null, null, null, 'Saldo awal', null, null, null, null, excelAmount(snapshot.taxBook.openingBalance)]);
  for (const e of snapshot.taxBook.entries) {
    tax.addRow([
      e.date,
      e.taxLabel,
      e.accountCode,
      e.taxPeriod ?? '',
      e.description,
      e.reference,
      e.journalNumber,
      excelAmount(e.withheld),
      excelAmount(e.remitted),
      excelAmount(e.runningBalance),
    ]);
  }
  tax.addRow([
    null,
    null,
    null,
    null,
    'Total dan saldo akhir',
    null,
    null,
    excelAmount(snapshot.taxBook.totalWithheld),
    excelAmount(snapshot.taxBook.totalRemitted),
    excelAmount(snapshot.taxBook.closingBalance),
  ]).font = { bold: true };
  for (const col of [8, 9, 10]) tax.getColumn(col).numFmt = '#,##0.00';

  if (snapshot.cashOnly) {
    const cash = wb.addWorksheet('Kas Tunai');
    cash.columns = [15, 50, 25, 22, 22, 22].map(width => ({ width }));
    cash.addRow(['Tanggal', 'Uraian', 'Jurnal', 'Masuk', 'Keluar', 'Saldo']).font = { bold: true };
    cash.addRow(['', 'Saldo awal', '', null, null, excelAmount(snapshot.cashOnly.opening)]);
    for (const row of snapshot.cashOnly.rows) {
      cash.addRow([row.date, row.description, row.journalNumber, excelAmount(row.cashIn), excelAmount(row.cashOut), excelAmount(row.balance)]);
    }
    cash.addRow(['', 'Saldo akhir', '', null, null, excelAmount(snapshot.cashOnly.closing)]);
    const check = wb.addWorksheet('Pemeriksaan Kas');
    check.columns = [26, 25, 20, 24].map(width => ({ width }));
    const counted = snapshot.inspection;
    if (counted) {
      check.addRow(['Diperiksa tanggal', counted.inspectedOn, 'Dicatat oleh', counted.recordedByName]);
      check.addRow(['Pecahan', 'Satuan', 'Jumlah', 'Nilai (Rp)']).font = { bold: true };
      for (const item of counted.items) check.addRow([item.value, item.unit, item.quantity, item.value * item.quantity]);
      check.addRow(['Kas fisik', excelAmount(counted.total)]);
      check.addRow(['Fisik dikurangi buku', excelAmount(counted.difference)]);
      check.addRow(['Catatan', counted.note]);
    } else check.addRow(['Belum diperiksa']);
  }

  const grants = wb.addWorksheet('Block Grant');
  grants.columns = [14, 22, 30, 26, 20, 20].map(width => ({ width }));
  grants.addRow(['Tanggal', 'Rekening', 'Referensi', 'Jurnal', 'Debit', 'Kredit']).font = { bold: true };
  for (const bank of snapshot.bankBooks) {
    for (const row of bank.entries) {
      if (!['BLOCK_GRANT', 'BLOCK_GRANT_RECEIPT'].includes(row.sourceType)) continue;
      grants.addRow([row.date, bank.account.code, row.reference, row.journalNumber, excelAmount(row.debit), excelAmount(row.credit)]);
    }
    for (const code of bank.reconciliation.unpostedGrants ?? []) {
      grants.addRow([null, bank.account.code, code, 'Belum dijurnal']);
    }
  }
  if (grants.rowCount === 1) grants.addRow([null, 'Tidak ada mutasi Block Grant teridentifikasi.']);
  for (const col of [5, 6]) grants.getColumn(col).numFmt = '#,##0.00';

  // 5. Sheet Daftar Lampiran
  const attWs = wb.addWorksheet(safeSheetName('Daftar Lampiran', usedNames));
  [16, 38, 18, 20, 24, 14, 36].forEach((w, i) => {
    attWs.getColumn(i + 1).width = w;
  });
  attWs.addRow(['Daftar Lampiran Periode', snapshot.month, meta.label]).font = { bold: true };
  attWs.addRow([]);
  const ah = attWs.addRow(['Tanggal Unggah', 'Nama Dokumen', 'Modul', 'Jenis Dokumen', 'Diunggah Oleh', 'Ukuran (KB)', 'Jurnal sumber']);
  ah.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  ah.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2144' } };
  if (!snapshot.attachments.length) {
    attWs.addRow([null, 'Tidak ada lampiran dokumen tercatat pada periode ini.']);
  } else {
    for (const a of snapshot.attachments) {
      attWs.addRow([a.uploadedAt, a.displayName, a.module, a.documentType, a.uploadedByName, Math.max(1, Math.round(a.sizeBytes / 1024)), a.journals?.join(', ') ?? '-']);
    }
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

lpjPackageRouter.get('/export', async (req, res, next) => {
  try {
    const { month, versionId, revision } = exportSchema.parse(req.query);

    let snapshot: LpjSnapshot;
    let fileName: string;
    let meta: { label: string; approvedByName?: string; approvedAt?: string; note?: string | null; hash: string };

    if (versionId) {
      const saved = await prisma.lpjPackageVersion.findUnique({ where: { id: versionId } });
      if (!saved || saved.month !== month) {
        throw new AppError(404, 'LPJ_VERSION_NOT_FOUND', 'Versi LPJ tidak ditemukan untuk bulan tersebut.');
      }
      snapshot = saved.snapshot as unknown as LpjSnapshot;
      const statusLabel = saved.status === 'FINAL' ? `Final v${saved.version}` : `Versi Sebelumnya v${saved.version}`;
      fileName = `lpj-pmo-${month}-v${saved.version}.xlsx`;
      meta = {
        label: statusLabel,
        approvedByName: saved.approvedByName,
        approvedAt: dateInJakarta.format(saved.approvedAt),
        note: saved.note,
        hash: saved.snapshotHash,
      };
    } else {
      snapshot = await prisma.$transaction((tx) => buildLpjSnapshot(tx, month), {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: 30_000,
      });
      const currentHash = hashSnapshot(snapshot);
      if (revision && revision !== currentHash) {
        throw new AppError(409, 'LPJ_CHANGED', 'Data paket LPJ berubah. Muat ulang sebelum mengunduh.');
      }
      fileName = `lpj-pmo-${month}-draf.xlsx`;
      meta = { label: 'Draf', hash: currentHash };
    }

    const buffer = await buildLpjWorkbook(snapshot, meta);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});
