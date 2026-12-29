import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { AppError } from '../../middleware/auth.js';
import { fromCents, toCents } from '../../shared/decimal.js';
import { prisma } from '../../shared/prisma.js';
import { dateInJakarta, monthBounds, monthSchema } from '../accounting/bankBook.js';
import { CR_STATUS } from './flow.js';
import { serializeTax } from './pajak.js';

export const TAX_LIABILITY_ACCOUNTS: Record<string, { taxType: string; label: string; legacy?: boolean }> = {
  '210201010100': { taxType: 'PPH21', label: 'PPh Pasal 21' },
  '210201010200': { taxType: 'PPH22', label: 'PPh Pasal 22' },
  '210201010300': { taxType: 'PPH23', label: 'PPh Pasal 23' },
  '210201010500': { taxType: 'PPH4_2', label: 'PPh Pasal 4 ayat (2)' },
  '210202010100': { taxType: 'PPN_KELUARAN', label: 'PPN Keluaran' },
  '210203010100': { taxType: 'PB1', label: 'Pajak Daerah PB1 10%' },
  '2-1210': { taxType: 'PPN_KELUARAN_LEGACY', label: 'PPN Keluaran (Akun Lama)', legacy: true },
  '2-1220': { taxType: 'PPH_LEGACY', label: 'Utang PPh (Akun Lama)', legacy: true },
};

const TAX_ACCOUNT_CODES = Object.keys(TAX_LIABILITY_ACCOUNTS);
const TAX_FILTER_VALUES = ['ALL', ...TAX_ACCOUNT_CODES] as [string, ...string[]];

export const taxBookQuerySchema = z
  .object({
    month: monthSchema,
    taxAccount: z.enum(TAX_FILTER_VALUES).default('ALL'),
  })
  .strict();

export const taxBookExportSchema = taxBookQuerySchema.extend({
  revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

interface SourceMeta {
  reference: string | null;
  counterparty: string | null;
  taxPeriod: string | null;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const paymentSourceTypes = new Set(['DIRECT_RECEIPT', 'DAILY_REVENUE_SETTLEMENT', 'DAILY_REVENUE_RECON_ADJ', 'PAYMENT', 'PAYMENT_VOID']);
const invoiceSourceTypes = new Set(['SALES_ORDER', 'INVOICE', 'INVOICE_ISSUED', 'INVOICE_VOID']);

async function resolveTaxSources(
  db: Prisma.TransactionClient,
  journals: Array<{ id: string; sourceType: string; sourceId: string | null }>
) {
  const idsOf = (types: Set<string>) => [...new Set(journals.flatMap((j) => (j.sourceId && types.has(j.sourceType) ? [j.sourceId] : [])))];
  const jIdsOf = (types: Set<string>) => [...new Set(journals.filter((j) => types.has(j.sourceType)).map((j) => j.id))];

  const remittanceIds = idsOf(new Set(['TAX_REMITTANCE']));
  const costIds = idsOf(new Set(['COST_REQUEST_PAYMENT']));
  const costJournalIds = jIdsOf(new Set(['COST_REQUEST_PAYMENT']));
  const honorIds = idsOf(new Set(['HONORARIUM_PAYMENT']));
  const honorJournalIds = jIdsOf(new Set(['HONORARIUM_PAYMENT']));
  const paymentIds = idsOf(paymentSourceTypes);
  const paymentJournalIds = jIdsOf(paymentSourceTypes);
  const invoiceIds = idsOf(invoiceSourceTypes);

  const [remittances, costRequests, honoraria, payments, customerInvoices, salesOrders] = await Promise.all([
    remittanceIds.length
      ? db.taxRemittance.findMany({
          where: { id: { in: remittanceIds } },
          select: { id: true, period: true, reference: true, bankAccount: { select: { bankName: true, accountNumberMasked: true } } },
        })
      : Promise.resolve([]),
    costIds.length || costJournalIds.length
      ? db.costRequest.findMany({
          where: { OR: [{ id: { in: costIds } }, { paymentJournalId: { in: costJournalIds } }] },
          select: { id: true, docNumber: true, paidAt: true, paymentJournalId: true, selectedVendor: { select: { name: true } } },
        })
      : Promise.resolve([]),
    honorIds.length || honorJournalIds.length
      ? db.honorarium.findMany({
          where: { OR: [{ id: { in: honorIds } }, { paymentJournalId: { in: honorJournalIds } }] },
          select: { id: true, docNumber: true, periodYear: true, periodMonth: true, paymentJournalId: true },
        })
      : Promise.resolve([]),
    paymentIds.length || paymentJournalIds.length
      ? db.payment.findMany({
          where: { OR: [{ id: { in: paymentIds } }, { journalEntryId: { in: paymentJournalIds } }] },
          select: { id: true, receiptNumber: true, referenceNo: true, payerName: true, paymentDate: true, journalEntryId: true },
        })
      : Promise.resolve([]),
    invoiceIds.length
      ? db.customerInvoice.findMany({
          where: { id: { in: invoiceIds } },
          select: { id: true, docNumber: true, issueDate: true, customer: { select: { name: true } } },
        })
      : Promise.resolve([]),
    invoiceIds.length
      ? db.salesOrder.findMany({
          where: { id: { in: invoiceIds } },
          select: { id: true, docNumber: true, orderDate: true, customer: { select: { name: true } } },
        })
      : Promise.resolve([]),
  ]);

  const bySource = new Map<string, SourceMeta>();
  const byJournal = new Map<string, SourceMeta>();

  for (const t of remittances) {
    bySource.set(`TAX_REMITTANCE:${t.id}`, {
      reference: t.reference,
      counterparty: `Kas Negara (${t.bankAccount.bankName})`,
      taxPeriod: t.period,
    });
  }
  for (const cr of costRequests) {
    const meta: SourceMeta = {
      reference: cr.docNumber,
      counterparty: cr.selectedVendor?.name ?? null,
      taxPeriod: cr.paidAt ? dateInJakarta.format(cr.paidAt).slice(0, 7) : null,
    };
    bySource.set(`COST_REQUEST_PAYMENT:${cr.id}`, meta);
    if (cr.paymentJournalId) byJournal.set(cr.paymentJournalId, meta);
  }
  for (const h of honoraria) {
    const meta: SourceMeta = {
      reference: h.docNumber,
      counterparty: 'Honorarium Karyawan PMO',
      taxPeriod: `${h.periodYear}-${pad2(h.periodMonth)}`,
    };
    bySource.set(`HONORARIUM_PAYMENT:${h.id}`, meta);
    if (h.paymentJournalId) byJournal.set(h.paymentJournalId, meta);
  }
  for (const p of payments) {
    const meta: SourceMeta = {
      reference: p.receiptNumber || p.referenceNo || null,
      counterparty: p.payerName ?? null,
      taxPeriod: dateInJakarta.format(p.paymentDate).slice(0, 7),
    };
    for (const st of paymentSourceTypes) bySource.set(`${st}:${p.id}`, meta);
    if (p.journalEntryId) byJournal.set(p.journalEntryId, meta);
  }
  for (const inv of customerInvoices) {
    const meta: SourceMeta = {
      reference: inv.docNumber,
      counterparty: inv.customer?.name ?? null,
      taxPeriod: dateInJakarta.format(inv.issueDate).slice(0, 7),
    };
    for (const st of invoiceSourceTypes) bySource.set(`${st}:${inv.id}`, meta);
  }
  for (const so of salesOrders) {
    const meta: SourceMeta = {
      reference: so.docNumber,
      counterparty: so.customer?.name ?? null,
      taxPeriod: dateInJakarta.format(so.orderDate).slice(0, 7),
    };
    for (const st of invoiceSourceTypes) {
      if (!bySource.has(`${st}:${so.id}`)) bySource.set(`${st}:${so.id}`, meta);
    }
  }

  return { bySource, byJournal };
}

export async function buildTaxBook(db: Prisma.TransactionClient, month: string, taxAccount: string) {
  const { start, end } = monthBounds(month);
  const postedFilter = { status: { in: ['POSTED', 'REVERSED'] } };

  const [period, openingGroups, monthLines, paidCostRequests, honorTaxSetor] = await Promise.all([
    db.fiscalPeriod.findUnique({ where: { code: `FP-${month}` }, select: { isClosed: true, status: true } }),
    db.journalLine.groupBy({
      by: ['accountCode'],
      where: {
        accountCode: { in: TAX_ACCOUNT_CODES },
        journalEntry: { ...postedFilter, entryDate: { lt: start } },
      },
      _sum: { debit: true, credit: true },
    }),
    db.journalLine.findMany({
      where: {
        accountCode: { in: TAX_ACCOUNT_CODES },
        journalEntry: { ...postedFilter, entryDate: { gte: start, lt: end } },
      },
      select: {
        id: true,
        accountCode: true,
        description: true,
        debit: true,
        credit: true,
        journalEntryId: true,
        journalEntry: {
          select: {
            id: true,
            journalNumber: true,
            entryDate: true,
            sourceType: true,
            sourceId: true,
            sourceDocNumber: true,
            reversedFromId: true,
            description: true,
            businessUnit: { select: { code: true, name: true } },
          },
        },
      },
      orderBy: [{ journalEntry: { entryDate: 'asc' } }, { journalEntry: { journalNumber: 'asc' } }, { id: 'asc' }],
    }),
    db.costRequest.findMany({
      where: { status: CR_STATUS.SELESAI, paidAt: { gte: start, lt: end } },
      select: {
        id: true,
        docNumber: true,
        totalAmount: true,
        priceAmount: true,
        priceBasis: true,
        ppnIncluded: true,
        pphType: true,
        pphRate: true,
        pphBorne: true,
        paymentJournalId: true,
      },
    }),
    db.honorarium.findMany({
      where: { pajakTanggalSetor: { gte: start, lt: end }, totalPph21: { gt: 0 } },
      select: { id: true, docNumber: true, pajakNtpn: true, totalPph21: true },
    }),
  ]);

  const uniqueJournals = [...new Map(monthLines.map((l) => [l.journalEntry.id, l.journalEntry])).values()];
  const sources = await resolveTaxSources(db, uniqueJournals);

  const openingByCode = new Map<string, bigint>();
  for (const g of openingGroups) {
    openingByCode.set(g.accountCode, toCents(g._sum.credit) - toCents(g._sum.debit));
  }

  const allAccountSummaries = TAX_ACCOUNT_CODES.map((code) => {
    const meta = TAX_LIABILITY_ACCOUNTS[code];
    const open = openingByCode.get(code) ?? 0n;
    const accLines = monthLines.filter((l) => l.accountCode === code);
    let withheld = 0n;
    let remitted = 0n;
    for (const l of accLines) {
      withheld += toCents(l.credit);
      remitted += toCents(l.debit);
    }
    const closing = open + withheld - remitted;
    return {
      accountCode: code,
      taxType: meta.taxType,
      taxLabel: meta.label,
      openingCents: open,
      withheldCents: withheld,
      remittedCents: remitted,
      closingCents: closing,
      entryCount: accLines.length,
    };
  }).filter((a) => a.openingCents !== 0n || a.entryCount > 0);

  const availableAccounts = allAccountSummaries.map((a) => ({
    accountCode: a.accountCode,
    taxType: a.taxType,
    taxLabel: a.taxLabel,
  }));

  const selectedSummaries = taxAccount === 'ALL' ? allAccountSummaries : allAccountSummaries.filter((a) => a.accountCode === taxAccount);
  const selectedCodes = new Set(taxAccount === 'ALL' ? TAX_ACCOUNT_CODES : [taxAccount]);

  const openingCents =
    taxAccount === 'ALL'
      ? allAccountSummaries.reduce((sum, a) => sum + a.openingCents, 0n)
      : (openingByCode.get(taxAccount) ?? 0n);

  let runningCents = openingCents;
  let totalWithheldCents = 0n;
  let totalRemittedCents = 0n;

  const filteredLines = monthLines
    .filter((l) => selectedCodes.has(l.accountCode))
    .sort((a, b) => {
      const dateA = dateInJakarta.format(a.journalEntry.entryDate);
      const dateB = dateInJakarta.format(b.journalEntry.entryDate);
      if (dateA !== dateB) return dateA.localeCompare(dateB);
      const jCmp = a.journalEntry.journalNumber.localeCompare(b.journalEntry.journalNumber);
      if (jCmp !== 0) return jCmp;
      return a.id.localeCompare(b.id);
    });
  const entries = filteredLines.map((l) => {
    const j = l.journalEntry;
    const meta = TAX_LIABILITY_ACCOUNTS[l.accountCode] ?? { taxType: l.accountCode, label: l.accountCode };
    const src = (j.sourceId ? sources.bySource.get(`${j.sourceType}:${j.sourceId}`) : undefined) ?? sources.byJournal.get(j.id);
    const date = dateInJakarta.format(j.entryDate);
    const withheldCents = toCents(l.credit);
    const remittedCents = toCents(l.debit);
    runningCents += withheldCents - remittedCents;
    totalWithheldCents += withheldCents;
    totalRemittedCents += remittedCents;
    const isReversal = Boolean(j.reversedFromId) || j.sourceType === 'REVERSAL';

    return {
      id: l.id,
      date,
      accountCode: l.accountCode,
      taxType: meta.taxType,
      taxLabel: meta.label,
      taxPeriod: src?.taxPeriod ?? date.slice(0, 7),
      direction: withheldCents >= remittedCents ? ('WITHHELD' as const) : ('REMITTED' as const),
      isReversal,
      description: l.description || j.description,
      reference: src?.reference || j.sourceDocNumber || j.journalNumber,
      counterparty: src?.counterparty ?? j.businessUnit?.name ?? null,
      journalId: j.id,
      journalNumber: j.journalNumber,
      sourceType: j.sourceType,
      withheld: fromCents(withheldCents),
      remitted: fromCents(remittedCents),
      runningBalance: fromCents(runningCents),
    };
  });

  const closingCents = openingCents + totalWithheldCents - totalRemittedCents;

  // PPN tagihan pengadaan vendor dibayar ke vendor sebagai beban unit (bukan pungut/setor ke kas negara).
  let invoicePpnCents = 0n;
  let invoicePpnCount = 0;
  let unpostedPphCount = 0;
  for (const cr of paidCostRequests) {
    const tax = serializeTax(cr);
    if (tax.ppn > 0) {
      invoicePpnCents += toCents(String(tax.ppn));
      invoicePpnCount += 1;
    }
    if (tax.pph > 0 && !cr.paymentJournalId) {
      const pphCoa = cr.pphType === 'PPH21' ? '210201010100' : cr.pphType === 'PPH22' ? '210201010200' : cr.pphType === 'PPH23' ? '210201010300' : cr.pphType === 'PPH4_2' ? '210201010500' : null;
      if (taxAccount === 'ALL' || pphCoa === taxAccount) unpostedPphCount += 1;
    }
  }

  const notices: Array<{ code: string; message: string }> = [];
  if (unpostedPphCount > 0) {
    notices.push({
      code: 'UNJOURNALED_COST_REQUEST_PPH',
      message: `${unpostedPphCount} pembayaran pengadaan ber-PPh pada bulan ini belum memiliki tautan jurnal pembayaran sehingga tidak dihitung di saldo berjalan buku pajak.`,
    });
  }
  const pph21DebitRefs = new Set(
    monthLines
      .filter((l) => l.accountCode === '210201010100' && toCents(l.debit) > 0n)
      .map((l) => (l.journalEntry.sourceDocNumber ?? '').toUpperCase())
  );
  const unjournaledHonorSetor = honorTaxSetor.filter((h) => !h.pajakNtpn || !pph21DebitRefs.has(h.pajakNtpn.toUpperCase()));
  if ((taxAccount === 'ALL' || taxAccount === '210201010100') && unjournaledHonorSetor.length > 0) {
    const refs = unjournaledHonorSetor.map((h) => h.docNumber).join(', ');
    notices.push({
      code: 'UNJOURNALED_HONORARIUM_REMITTANCE',
      message: `${unjournaledHonorSetor.length} bukti setor PPh 21 Honorarium (${refs}) tercatat pada bulan ini tetapi belum memiliki jurnal setoran debit 210201010100.`,
    });
  }

  return {
    month,
    taxAccount,
    periodStatus: period?.isClosed || period?.status === 'CLOSED' ? 'CLOSED' : (period?.status ?? 'MISSING'),
    openingBalance: fromCents(openingCents),
    totalWithheld: fromCents(totalWithheldCents),
    totalRemitted: fromCents(totalRemittedCents),
    closingBalance: fromCents(closingCents),
    availableAccounts,
    accounts: selectedSummaries.map((a) => ({
      accountCode: a.accountCode,
      taxType: a.taxType,
      taxLabel: a.taxLabel,
      openingBalance: fromCents(a.openingCents),
      totalWithheld: fromCents(a.withheldCents),
      totalRemitted: fromCents(a.remittedCents),
      closingBalance: fromCents(a.closingCents),
      entryCount: a.entryCount,
    })),
    entries,
    invoicePpnInfo: {
      totalAmount: fromCents(invoicePpnCents),
      transactionCount: invoicePpnCount,
      note: 'PPN pada tagihan pengadaan vendor dibayarkan ke vendor dan dicatat sebagai beban unit, terpisah dari kewajiban pajak yang dipungut atau disetor PMO.',
    },
    notices,
  };
}

export const taxBookReportFor = (month: string, taxAccount: string) =>
  prisma.$transaction((db) => buildTaxBook(db, month, taxAccount), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    timeout: 30_000,
  });

export type TaxBookReport = Awaited<ReturnType<typeof taxBookReportFor>>;

export const taxBookRevisionOf = (report: TaxBookReport) => createHash('sha256').update(JSON.stringify(report)).digest('hex');

function excelAmount(amount: string) {
  return amount.replace(/[^0-9]/g, '').replace(/^0+/, '').length > 15 ? amount : Number(amount);
}

export async function buildTaxBookExcel(report: TaxBookReport): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Mutasi Buku Pajak');
  [13, 22, 16, 11, 42, 24, 24, 18, 18, 18].forEach((w, i) => {
    ws.getColumn(i + 1).width = w;
  });

  const filterLabel = report.taxAccount === 'ALL' ? 'Semua jenis pajak bertransaksi' : `${TAX_LIABILITY_ACCOUNTS[report.taxAccount]?.label ?? report.taxAccount} (${report.taxAccount})`;
  ws.addRow(['Buku Pajak Bulanan PMO', filterLabel, report.month]).font = { bold: true };
  ws.addRow(['Status periode', report.periodStatus === 'CLOSED' ? 'Ditutup' : 'Draf']);
  for (const n of report.notices) ws.addRow(['Catatan', n.message]);
  ws.addRow([]);

  const header = ws.addRow(['Tanggal', 'Jenis Pajak', 'COA', 'Masa', 'Uraian', 'Referensi', 'Jurnal', 'Potong / Pungut', 'Setor / Pengurangan', 'Saldo']);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2144' } };
  ws.views = [{ state: 'frozen', ySplit: header.number }];

  ws.addRow([null, null, null, null, 'Saldo awal', null, null, null, null, excelAmount(report.openingBalance)]);
  for (const e of report.entries) {
    ws.addRow([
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
  const totalRow = ws.addRow([
    null,
    null,
    null,
    null,
    'Total dan saldo akhir',
    null,
    null,
    excelAmount(report.totalWithheld),
    excelAmount(report.totalRemitted),
    excelAmount(report.closingBalance),
  ]);
  totalRow.font = { bold: true };

  if (report.invoicePpnInfo.transactionCount > 0) {
    ws.addRow([]);
    ws.addRow(['Informasi Terpisah: PPN pada Tagihan Pengadaan Vendor (tidak masuk saldo kewajiban pajak)']).font = { bold: true };
    ws.addRow([null, 'PPN Tagihan Pengadaan', null, report.month, report.invoicePpnInfo.note, `${report.invoicePpnInfo.transactionCount} transaksi`, null, null, null, excelAmount(report.invoicePpnInfo.totalAmount)]);
  }

  for (const col of [8, 9, 10]) ws.getColumn(col).numFmt = '#,##0.00';

  const summary = wb.addWorksheet('Ringkasan per Jenis');
  [24, 16, 18, 18, 18, 18, 14].forEach((w, i) => {
    summary.getColumn(i + 1).width = w;
  });
  summary.addRow(['Ringkasan Buku Pajak per Jenis', report.month]).font = { bold: true };
  summary.addRow([]);
  const sHead = summary.addRow(['Jenis Pajak', 'COA', 'Saldo Awal', 'Potong / Pungut', 'Setor / Pengurangan', 'Saldo Akhir', 'Jumlah Mutasi']);
  sHead.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  sHead.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2144' } };
  for (const a of report.accounts) {
    summary.addRow([
      a.taxLabel,
      a.accountCode,
      excelAmount(a.openingBalance),
      excelAmount(a.totalWithheld),
      excelAmount(a.totalRemitted),
      excelAmount(a.closingBalance),
      a.entryCount,
    ]);
  }
  const sTotal = summary.addRow([
    'Total',
    null,
    excelAmount(report.openingBalance),
    excelAmount(report.totalWithheld),
    excelAmount(report.totalRemitted),
    excelAmount(report.closingBalance),
    report.entries.length,
  ]);
  sTotal.font = { bold: true };
  for (const col of [3, 4, 5, 6]) summary.getColumn(col).numFmt = '#,##0.00';

  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function assertTaxBookRevision(report: TaxBookReport, revision?: string) {
  if (revision && revision !== taxBookRevisionOf(report)) {
    throw new AppError(409, 'TAX_BOOK_CHANGED', 'Data Buku Pajak berubah. Muat ulang sebelum mengunduh.');
  }
}
