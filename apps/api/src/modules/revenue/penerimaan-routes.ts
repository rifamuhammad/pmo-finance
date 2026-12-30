import { notYetForReviewerWhere } from './review-visibility.js';
import { findOrCreateManualCustomer, newCustomerSchema } from './customer-manual.js';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents, addMoney, subMoney, mulMoney } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { assertActiveBusinessUnit } from '../../shared/business-unit.js';
import { createOrGetBalancedJournal } from '../../shared/accounting-engine.js';
import {
  pushNotification,
  resolveEntityNotifications,
  shortActorName,
  shortUnitCode,
  formatIdrCompact,
  compactParts,
} from '../../shared/notifications.js';
import { AppError, requirePermission, enforceUnitScope } from '../../middleware/auth.js';
import { createSchedule, ensureInstallments, replaceSchedule, scheduleInputSchema, scheduleView, stageLabel } from './installments.js';
import { isUnitScopedRole } from '../master/syncRoles.js';

/** FIN-37: persetujuan dan finalisasi pendapatan dipegang Bendahara (sebelumnya Manager Keuangan). */
export const REVENUE_APPROVER_ROLE = 'BENDAHARA';
import {
  computePtnbhRevenueTax,
  solvePtnbhAmountForNet,
  utRemitFromAmounts,
  normalizeTaxScheme,
  normalizeCollectorProfile,
  terbilangRupiah,
} from './tax-engine.js';
import {
  buildPenerimaanMonthlyWorkbook,
  buildAgingReceivablesWorkbook,
  type BukuHarianRowExport,
} from './penerimaan-export.js';
import { loadRevenueTargetsForPeriod, currentJakartaPeriod } from './revenue-target.js';
import { parseReceivableKind, receivableKindOf, receivableKindWhere, type ReceivableKind } from './receivables.js';
import {
  savePaymentProofFromDataUrl,
  loadPaymentProofBinary,
  getPaymentProofMap,
  saveInvoiceProofFromDataUrl,
  loadInvoiceProofBinary,
} from './payment-proof.js';

export const penerimaanRouter = Router();

const MONTH_NAMES_ID = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
];

function formatMonthPeriodLabel(monthParam?: string): { start: Date; end: Date; label: string; ym: string } {
  const now = new Date();
  let year = now.getFullYear();
  let month = now.getMonth() + 1;
  if (monthParam && /^\d{4}-\d{2}$/.test(monthParam)) {
    const [y, m] = monthParam.split('-').map(Number);
    if (y >= 2020 && y <= 2035 && m >= 1 && m <= 12) {
      year = y;
      month = m;
    }
  }
  const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0));
  const end = new Date(Date.UTC(year, month, 1, 0, 0, 0));
  const label = `${MONTH_NAMES_ID[month - 1]} ${year}`;
  const ym = `${year}-${String(month).padStart(2, '0')}`;
  return { start, end, label, ym };
}

async function resolveSafeCoa(tx: any, preferred: string, fallback: string): Promise<string> {
  const found = await tx.chartOfAccount.findUnique({ where: { code: preferred } });
  if (found) return preferred;
  const fb = await tx.chartOfAccount.findUnique({ where: { code: fallback } });
  return fb ? fallback : preferred;
}

export async function generateOfficialDocNo(tx: any, kind: 'INV' | 'KU' | 'KU-UM' | 'TT' | 'BH', refDate = new Date()): Promise<string> {
  const mm = String(refDate.getMonth() + 1).padStart(2, '0');
  const yyyy = refDate.getFullYear();
  if (kind === 'INV') {
    const rows = await tx.customerInvoice.findMany({ select: { docNumber: true } });
    let maxSeq = rows.length;
    for (const r of rows) {
      const s = String(r.docNumber || '');
      const m = s.match(/^No\.(\d+)\//i) || s.match(/^[A-Z]+-\d{4}-(\d+)$/i);
      if (m) {
        const n = parseInt(m[1], 10);
        if (!Number.isNaN(n) && n > maxSeq) maxSeq = n;
      }
    }
    let seq = maxSeq + 1;
    let docNumber = `No.${String(seq).padStart(3, '0')}/KU-INV/PMO/${mm}-${yyyy}`;
    while (await tx.customerInvoice.findUnique({ where: { docNumber }, select: { id: true } })) {
      seq++;
      docNumber = `No.${String(seq).padStart(3, '0')}/KU-INV/PMO/${mm}-${yyyy}`;
    }
    return docNumber;
  }

  // Antre per transaksi supaya dua finalisasi bersamaan tidak mendapat nomor yang sama.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('payment-official-doc-no'))`;
  // Nomor Kwitansi pendapatan harian disimpan di kwitansiNumber (nomor BH tetap), jadi ikut dihitung.
  const rows = await tx.payment.findMany({ select: { receiptNumber: true, kwitansiNumber: true } });
  const numbers: string[] = rows.flatMap((r: { receiptNumber: string; kwitansiNumber: string | null }) =>
    r.kwitansiNumber ? [r.receiptNumber, r.kwitansiNumber] : [r.receiptNumber]
  );
  const isBhKind = kind === 'BH';
  let maxSeq = 0;
  for (const num of numbers) {
    const s = String(num || '');
    const rowIsBh = /^No\.\d+\/BH\//i.test(s);
    if (isBhKind !== rowIsBh) continue;
    const m = s.match(/^No\.(\d+)\//i) || s.match(/^[A-Z]+-\d{4}-(\d+)$/i);
    if (m) {
      const n = parseInt(m[1], 10);
      if (!Number.isNaN(n) && n > maxSeq) maxSeq = n;
    }
  }
  const prefix = kind === 'BH' ? 'BH' : kind === 'KU-UM' ? 'KU-UM' : kind === 'TT' ? 'TT' : 'KU';
  let seq = maxSeq + 1;
  let receiptNumber = `No.${String(seq).padStart(3, '0')}/${prefix}/PMO/${mm}-${yyyy}`;
  while (await tx.payment.findFirst({ where: { OR: [{ receiptNumber }, { kwitansiNumber: receiptNumber }] }, select: { id: true } })) {
    seq++;
    receiptNumber = `No.${String(seq).padStart(3, '0')}/${prefix}/PMO/${mm}-${yyyy}`;
  }
  return receiptNumber;
}

/**
 * FIN-30: Kwitansi pendapatan harian. Terbit otomatis saat Final dengan nomor sendiri (nomor BH tetap).
 * Jenisnya mengikuti tahap bayar: DP dan Termin = Kwitansi Uang Muka (KU-UM), Pelunasan = Kwitansi (KU).
 * Pembayaran yang membuat invoice lunas (misalnya termin terakhir) terbit sebagai Kwitansi (KU).
 * Dipanggil setelah jurnal pelunasan diposting, jadi sisa tagihan invoice sudah dikurangi catatan ini.
 * Tidak menerbitkan ulang kalau sudah ada.
 */
export async function issueDailyKwitansi(
  tx: any,
  payment: { id: string; paymentStage: string | null; paymentDate: Date | null; kwitansiNumber?: string | null; customerInvoiceId?: string | null }
) {
  if (payment.kwitansiNumber) return tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
  const inv = payment.customerInvoiceId
    ? await tx.customerInvoice.findUnique({ where: { id: payment.customerInvoiceId }, select: { balanceDue: true } })
    : null;
  const settlesInvoice = Boolean(inv) && toCents(inv.balanceDue) <= 0n;
  const partial = payment.paymentStage === 'UANG_MUKA' || payment.paymentStage === 'TERMIN';
  const kwitansiType = partial && !settlesInvoice ? 'KUITANSI_UM' : 'KUITANSI';
  const kwitansiNumber = await generateOfficialDocNo(tx, kwitansiType === 'KUITANSI_UM' ? 'KU-UM' : 'KU', payment.paymentDate || new Date());
  return tx.payment.update({ where: { id: payment.id }, data: { kwitansiNumber, kwitansiType } });
}

export function getDefaultRevenueCoaForUnit(unitCode?: string | null): string {
  if (unitCode === 'BU-MICE') return '420301070200';
  if (unitCode === 'BU-KLINIK') return '420301069900';
  if (unitCode === 'BU-ITS') return '420301040200';
  if (unitCode === 'BU-TCI') return '420301010200';
  return '420301090100';
}

function getDeferredCoaForUnit(unitCode?: string | null): string {
  if (unitCode === 'BU-ITS') return '210401020500';
  return '210401020900';
}

// 4 unit operasional yang selalu tampil di laporan target vs realisasi.
// FIN-29: nilai target tidak lagi disimpan di sini, tetapi di tabel RevenueTarget (per unit, bulan, jenis).
const OFFICIAL_REVENUE_UNITS: Record<string, { unitName: string }> = {
  'BU-MICE': { unitName: 'Divisi MICE (Wisma, Ballroom & F&B)' },
  'BU-ITS': { unitName: 'Divisi IT Solution' },
  'BU-TCI': { unitName: 'Divisi TCI (Training, Certification & Innovation)' },
  'BU-KLINIK': { unitName: 'Divisi Klinik Pratama' },
};

const PENERIMAAN_MASTER_SETTING_KEY = 'PENERIMAAN_MASTER_CONFIG';

interface PenerimaanMasterConfig {
  taxRemittanceBank: {
    bankLabel: string;
    accountNo: string;
    accountHolder: string;
  };
  signatory: {
    managerTitle: string;
    managerName: string;
    managerNip: string;
    headTitle: string;
    headName: string;
    headNip: string;
    recipientTitle: string;
    letterPrefix: string;
  };
}

const DEFAULT_PENERIMAAN_MASTER_CONFIG: PenerimaanMasterConfig = {
  taxRemittanceBank: {
    bankLabel: 'Bank BRI',
    accountNo: '1173.01.000574.30.4',
    accountHolder: 'PTNBH UT NON PPh 21',
  },
  signatory: {
    managerTitle: 'Manajer Keuangan, Sumber Daya, dan Umum',
    managerName: 'Husain Husin Mamonto, S.M.',
    managerNip: 'NIP. 197506182003121002',
    headTitle: 'Plh. Kepala Pusat Bisnis dan Investasi',
    headName: 'Dr. Abdurrahman Rahim Thaha, M.A.B.',
    headNip: 'NIP. 198612162022031003',
    recipientTitle: 'Kepala Pusat Pengelolaan Keuangan, Universitas Terbuka',
    letterPrefix: 'UN31.PMO/KU',
  },
};

export function getDefaultTaxSchemeForCoa(coaCode?: string | null, unitCode?: string | null): string {
  const code = String(coaCode || '').trim();
  if (code.startsWith('42030106') || unitCode === 'BU-KLINIK') return 'BEBAS_PAJAK';
  if (code === '420301070400') return 'PB1_10';
  if (code === '420301070100' || code === '420301070200') return 'PPN12_PPH4_2';
  if (code === '420301070300' || code === '420301090100') return 'PPN12_PMK131';
  if (
    code.startsWith('42030101') ||
    code.startsWith('42030102') ||
    code.startsWith('42030103') ||
    code.startsWith('42030104') ||
    code.startsWith('42030105') ||
    unitCode === 'BU-ITS' ||
    unitCode === 'BU-TCI'
  ) {
    return 'PPN12_PPH23';
  }
  return 'PPN12_PMK131';
}

async function loadPenerimaanMasterConfig(): Promise<PenerimaanMasterConfig> {
  try {
    const row = await prisma.systemSetting.findUnique({ where: { key: PENERIMAAN_MASTER_SETTING_KEY } });
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      return {
        taxRemittanceBank: {
          ...DEFAULT_PENERIMAAN_MASTER_CONFIG.taxRemittanceBank,
          ...(parsed.taxRemittanceBank || {}),
        },
        signatory: {
          ...DEFAULT_PENERIMAAN_MASTER_CONFIG.signatory,
          ...(parsed.signatory || {}),
        },
      };
    }
  } catch {
    // Fall back safely to official defaults
  }
  return {
    taxRemittanceBank: { ...DEFAULT_PENERIMAAN_MASTER_CONFIG.taxRemittanceBank },
    signatory: { ...DEFAULT_PENERIMAAN_MASTER_CONFIG.signatory },
  };
}

function inferPreferredMandiriCode(_unitCode?: string | null, _rincianOrTitle?: string | null): 'BNK-MDR-01' {
  return 'BNK-MDR-01'; // Rekening tunggal Bank Mandiri Penerimaan (164-00-2022-999-5)
}

export async function resolveDefaultPenerimaanBankAccount(tx: any, unitCode?: string | null, rincianOrTitle?: string | null): Promise<string | null> {
  const preferredCode = inferPreferredMandiriCode(unitCode, rincianOrTitle);
  const preferred = await tx.bankAccount.findFirst({ where: { code: preferredCode, isActive: true } });
  if (preferred) return preferred.id;
  // FIN-40: cadangan = rekening aktif yang memang ditetapkan untuk Pendapatan.
  const fallback = await tx.bankAccount.findFirst({
    where: { domain: 'PENERIMAAN', isActive: true },
    orderBy: { code: 'asc' },
  });
  return fallback?.id || null;
}

const REMIND_COOLDOWN_MS = 60 * 1000; // 60 seconds anti-spam cooldown

function paymentTabUrl(receiptType?: string | null, status?: string): string {
  const tab = receiptType === 'LANGSUNG' ? 'buku_harian' : 'kwitansi';
  return status ? `/revenue?tab=${tab}&status=${status}` : `/revenue?tab=${tab}`;
}

function paymentShortDocLabel(receiptType?: string | null): string {
  if (receiptType === 'LANGSUNG') return 'Buku Harian';
  if (receiptType === 'KUITANSI_UM') return 'Kwitansi DP';
  return 'Kwitansi';
}

async function postOfficialInvoiceRecognitionJournal(
  tx: any,
  inv: any,
  actor: { userId: string; fullName: string }
) {
  const arCoa = await resolveSafeCoa(tx, '110302030100', '1-1210');
  const ppnCoa = await resolveSafeCoa(tx, '210202010100', '2-1210');
  const pb1Coa = await resolveSafeCoa(tx, '210203010100', '210202010100');
  const pph42Coa = await resolveSafeCoa(tx, '210201010500', '2-1220');
  const prepaidTaxCoa = await resolveSafeCoa(tx, '110502020100', '110302030100');
  const unitCode = inv.businessUnit?.code || 'PMO';
  const effectiveCoa = inv.revenueAccountCode || getDefaultRevenueCoaForUnit(unitCode);
  const creditTargetCoa =
    inv.invoiceType === 'UANG_MUKA'
      ? await resolveSafeCoa(tx, getDeferredCoaForUnit(unitCode), '210401020900')
      : await resolveSafeCoa(tx, effectiveCoa, '420301090100');

  const collector = normalizeCollectorProfile(inv.taxCollectorProfile);
  const taxScheme = normalizeTaxScheme(inv.taxScheme);
  const ppnWithheld =
    taxScheme !== 'BEBAS_PAJAK' &&
    taxScheme !== 'PB1_10' &&
    taxScheme !== 'PPH21_5' &&
    (collector === 'FP_020_INSTANSI' || collector === 'FP_030_BUMN');
  const pphWithheld =
    taxScheme !== 'BEBAS_PAJAK' &&
    taxScheme !== 'PB1_10' &&
    taxScheme !== 'PPH21_5' &&
    (collector === 'FP_020_INSTANSI' || collector === 'FP_030_BUMN' || collector === 'BADAN_POTONG_PPH');

  const debitReceivable = Number(inv.netReceivableAmount || inv.totalAmount || 0);
  const ppnNum = Number(inv.ppnAmount || 0);
  const pb1Num = Number(inv.pb1Amount || 0);
  const pph42Num = Number(inv.pph42Amount || 0);
  const pph23Num = Number(inv.pph23Amount || 0);
  const pph2315Num = Number(inv.pph23Rate15Amount || 0);
  const pph21Num = Number(inv.pph21Amount || 0);

  const withheldPph = pphWithheld ? pph42Num + pph23Num + pph2315Num : 0;
  const utPpn = ppnWithheld ? 0 : ppnNum;
  const utPb1 = pb1Num;
  const utPph = (!pphWithheld ? pph42Num + pph2315Num : 0) + pph21Num;

  const journalLines: Array<{ accountCode: string; description: string; debit: string; credit: string }> = [];
  if (debitReceivable > 0) {
    journalLines.push({
      accountCode: arCoa,
      description: `Piutang Tagihan ${inv.docNumber} (${inv.customer?.name || 'Pelanggan'})`,
      debit: fromCents(toCents(debitReceivable)),
      credit: '0.00',
    });
  }
  if (withheldPph > 0) {
    journalLines.push({
      accountCode: prepaidTaxCoa,
      description: `Pajak Dipotong Rekanan / Bukti Potong (${inv.docNumber})`,
      debit: fromCents(toCents(withheldPph)),
      credit: '0.00',
    });
  }

  const totalDebitCheck = debitReceivable + withheldPph;
  const creditTaxes = utPpn + utPb1 + utPph;
  const creditPrincipal = Math.max(0, totalDebitCheck - creditTaxes);

  if (creditPrincipal > 0) {
    journalLines.push({
      accountCode: creditTargetCoa,
      description:
        inv.invoiceType === 'UANG_MUKA'
          ? `Pendapatan Diterima di Muka (${inv.docNumber}) - ${inv.activityTitle || ''}`
          : `Pendapatan ${unitCode} (${inv.docNumber}) - ${inv.activityTitle || ''}`,
      debit: '0.00',
      credit: fromCents(toCents(creditPrincipal)),
    });
  }
  if (utPpn > 0) {
    journalLines.push({
      accountCode: ppnCoa,
      description: `PPN Keluaran 12% (DPP 11/12) atas ${inv.docNumber}`,
      debit: '0.00',
      credit: fromCents(toCents(utPpn)),
    });
  }
  if (utPb1 > 0) {
    journalLines.push({
      accountCode: pb1Coa,
      description: `Utang Pajak Daerah PB1 10% atas ${inv.docNumber}`,
      debit: '0.00',
      credit: fromCents(toCents(utPb1)),
    });
  }
  if (utPph > 0) {
    journalLines.push({
      accountCode: pph42Coa,
      description: `Utang PPh Penerimaan atas ${inv.docNumber}`,
      debit: '0.00',
      credit: fromCents(toCents(utPph)),
    });
  }

  if (journalLines.length >= 2 && totalDebitCheck > 0) {
    return createOrGetBalancedJournal(
      {
        entryDate: new Date(inv.issueDate),
        businessUnitId: inv.businessUnitId,
        sourceType: 'CUSTOMER_INVOICE',
        sourceId: inv.id,
        sourceDocNumber: inv.docNumber,
        idempotencyKey: `INVOICE_ISSUE_${inv.id}`,
        description: `Penerbitan Invoice ${inv.invoiceType} ${inv.docNumber} (${inv.customer?.name || 'Pelanggan'}) - ${inv.activityTitle || ''}`,
        createdById: actor.userId,
        createdByName: actor.fullName,
        lines: journalLines,
      },
      tx
    );
  }
  return null;
}

export async function postDirectReceiptJournal(
  tx: any,
  payment: any,
  actor: { userId: string; fullName: string }
) {
  const unitCode = payment.businessUnit?.code || 'PMO';
  const coaCode = payment.revenueAccountCode || getDefaultRevenueCoaForUnit(unitCode);
  const grossNum = Number(payment.grossAmount);
  const feeStr = fromCents(toCents(payment.feeAmount || 0));
  const netStr = fromCents(toCents(payment.netAmount));
  const overpayNum = Math.min(grossNum, Math.round(Number(payment.overpaymentAmount || 0)));
  const docBrutoBasis = Math.max(0, Math.round(grossNum) - overpayNum);

  const tax = computePtnbhRevenueTax({
    amountAfterDiscount: docBrutoBasis,
    taxScheme: payment.taxScheme,
    taxInclusive: payment.taxInclusive !== false,
    taxCollectorProfile: payment.taxCollectorProfile,
    taxAlreadyProcessed: Boolean(payment.taxAlreadyProcessed),
  });

  const cashCoa = await resolveSafeCoa(tx, '110101010100', '1-1110');
  const bankCoa = await resolveSafeCoa(tx, '110102010100', '1-1120');
  // FIN-30: rincian per sumber. Porsi Tunai didebit ke Kas, sisanya ke Bank.
  const sourceLines: Array<{ source: string; amount: any }> = await tx.paymentSourceLine.findMany({ where: { paymentId: payment.id } });
  const cashPortionCents = sourceLines.length > 0
    ? sourceLines.filter((l) => l.source === 'TUNAI').reduce((sum, l) => sum + toCents(l.amount), 0n)
    : payment.method === 'CASH' ? toCents(netStr) : 0n;
  const cashDebitCents = cashPortionCents > toCents(netStr) ? toCents(netStr) : cashPortionCents;
  const bankDebitCents = toCents(netStr) - cashDebitCents;
  const feeCoa = await resolveSafeCoa(tx, '590101010300', '5-1500');
  const ppnCoa = await resolveSafeCoa(tx, '210202010100', '2-1210');
  const pb1Coa = await resolveSafeCoa(tx, '210203010100', '210202010100');
  const pph42Coa = await resolveSafeCoa(tx, '210201010500', '2-1220');
  const overpayCoa = await resolveSafeCoa(tx, '210101010200', '210301010200');
  const creditRevCoa =
    payment.paymentStage === 'UANG_MUKA'
      ? await resolveSafeCoa(tx, getDeferredCoaForUnit(unitCode), '210401020900')
      : await resolveSafeCoa(tx, coaCode, '420301090100');

  const debitDesc = `Penerimaan langsung ${payment.receiptNumber} (${payment.payerName || 'Pelanggan'}) - ${payment.rincianLabel || 'Layanan'}`;
  const jLines: Array<{ accountCode: string; description: string; debit: string; credit: string }> = [];
  if (cashDebitCents > 0n) {
    jLines.push({ accountCode: cashCoa, description: `${debitDesc} [Tunai]`, debit: fromCents(cashDebitCents), credit: '0.00' });
  }
  if (bankDebitCents > 0n || cashDebitCents === 0n) {
    jLines.push({ accountCode: bankCoa, description: debitDesc, debit: fromCents(bankDebitCents), credit: '0.00' });
  }
  if (toCents(feeStr) > 0n) {
    jLines.push({
      accountCode: feeCoa,
      description: `Biaya admin bank ${payment.receiptNumber}`,
      debit: feeStr,
      credit: '0.00',
    });
  }

  const taxSum = tax.utRemitPpn + tax.utRemitPph42 + tax.utRemitPph23Rate15 + tax.utRemitPph21 + tax.utRemitPb1;
  // FIN-30: hitung dalam sen supaya nominal berdesimal (mis. 250000.50) tetap seimbang dengan sisi debit.
  const principalCreditCents = toCents(payment.grossAmount) - toCents(overpayNum) - toCents(taxSum);
  const principalCredit = Number(fromCents(principalCreditCents > 0n ? principalCreditCents : 0n));

  if (principalCredit > 0) {
    jLines.push({
      accountCode: creditRevCoa,
      description: `${payment.paymentStage === 'UANG_MUKA' ? 'Pendapatan Diterima di Muka' : 'Pendapatan'} ${unitCode}: ${payment.activityTitle || ''}`,
      debit: '0.00',
      credit: fromCents(toCents(principalCredit)),
    });
  }
  if (tax.utRemitPpn > 0) {
    jLines.push({
      accountCode: ppnCoa,
      description: `Utang PPN Keluaran 12% (${payment.receiptNumber})`,
      debit: '0.00',
      credit: fromCents(toCents(tax.utRemitPpn)),
    });
  }
  if (tax.utRemitPb1 > 0) {
    jLines.push({
      accountCode: pb1Coa,
      description: `Utang Pajak Daerah PB1 10% (${payment.receiptNumber})`,
      debit: '0.00',
      credit: fromCents(toCents(tax.utRemitPb1)),
    });
  }
  if (tax.utRemitPph42 + tax.utRemitPph23Rate15 + tax.utRemitPph21 > 0) {
    jLines.push({
      accountCode: pph42Coa,
      description: `Utang PPh Penerimaan (${payment.receiptNumber})`,
      debit: '0.00',
      credit: fromCents(toCents(tax.utRemitPph42 + tax.utRemitPph23Rate15 + tax.utRemitPph21)),
    });
  }
  if (overpayNum > 0) {
    jLines.push({
      accountCode: overpayCoa,
      description: `Utang Pengembalian Lebih Bayar (${payment.receiptNumber})`,
      debit: '0.00',
      credit: fromCents(toCents(overpayNum)),
    });
  }

  return createOrGetBalancedJournal(
    {
      entryDate: new Date(payment.paymentDate),
      businessUnitId: payment.businessUnitId,
      sourceType: 'DIRECT_RECEIPT',
      sourceId: payment.id,
      sourceDocNumber: payment.receiptNumber,
      idempotencyKey: `JRN_DIRECT_APPROVE_${payment.id}`,
      description: `Penerimaan Langsung ${payment.receiptNumber} (${unitCode}) - ${payment.activityTitle || ''}`,
      createdById: actor.userId,
      createdByName: actor.fullName,
      lines: jLines,
    },
    tx
  );
}

/**
 * FIN-33: jurnal penyesuaian rekonsiliasi saat Final (nilai dalam sen).
 * - MDR dan uang masuk kurang: Beban Administrasi Rekening (590101010300) di debit, Bank di kredit.
 * - Uang masuk lebih: Bank di debit, Pendapatan Lainnya dari Unit Bisnis (420301090100) di kredit.
 * Mengembalikan null kalau tidak ada penyesuaian.
 */
export async function postReconAdjustmentJournal(
  tx: any,
  payment: any,
  adj: { mdr: bigint; shortfall: bigint; excess: bigint },
  actor: { userId: string; fullName: string }
) {
  if (adj.mdr === 0n && adj.shortfall === 0n && adj.excess === 0n) return null;
  const bankCoa = await resolveSafeCoa(tx, '110102010100', '1-1120');
  const feeCoa = await resolveSafeCoa(tx, '590101010300', '5-1500');
  const otherIncomeCoa = await resolveSafeCoa(tx, '420301090100', '4-9000');
  const lines: Array<{ accountCode: string; description: string; debit: string; credit: string }> = [];
  const ref = payment.receiptNumber;
  if (adj.mdr > 0n) {
    lines.push({ accountCode: feeCoa, description: `Potongan MDR ${ref}`, debit: fromCents(adj.mdr), credit: '0.00' });
  }
  if (adj.shortfall > 0n) {
    lines.push({ accountCode: feeCoa, description: `Selisih kurang rekonsiliasi ${ref} (Belum Terverifikasi)`, debit: fromCents(adj.shortfall), credit: '0.00' });
  }
  if (adj.mdr + adj.shortfall > 0n) {
    lines.push({ accountCode: bankCoa, description: `Penyesuaian mutasi bank ${ref}`, debit: '0.00', credit: fromCents(adj.mdr + adj.shortfall) });
  }
  if (adj.excess > 0n) {
    lines.push({ accountCode: bankCoa, description: `Selisih lebih mutasi bank ${ref}`, debit: fromCents(adj.excess), credit: '0.00' });
    lines.push({ accountCode: otherIncomeCoa, description: `Selisih lebih rekonsiliasi ${ref} (Belum Terverifikasi)`, debit: '0.00', credit: fromCents(adj.excess) });
  }
  return createOrGetBalancedJournal(
    {
      entryDate: new Date(payment.paymentDate),
      businessUnitId: payment.businessUnitId,
      sourceType: 'DAILY_REVENUE_RECON_ADJ',
      sourceId: payment.id,
      sourceDocNumber: ref,
      idempotencyKey: `JRN_DAILY_RECON_ADJ_${payment.id}`,
      description: `Penyesuaian rekonsiliasi pendapatan harian ${ref}`,
      createdById: actor.userId,
      createdByName: actor.fullName,
      lines,
    },
    tx
  );
}

/**
 * FIN-32: pendapatan harian yang ditautkan ke invoice tidak diakui lagi sebagai pendapatan, karena invoice
 * yang disetujui sudah mencatat Piutang ke Pendapatan. Saat Final dicatat sebagai pelunasan piutang:
 * Kas (porsi Tunai) dan Bank di debit, Piutang di kredit, kelebihan bayar ke utang pengembalian.
 */
export async function postDailyRevenueInvoiceSettlement(
  tx: any,
  payment: any,
  actor: { userId: string; fullName: string }
) {
  const inv = await tx.customerInvoice.findUnique({
    where: { id: payment.customerInvoiceId },
    include: { customer: true },
  });
  if (!inv) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice yang ditautkan tidak ditemukan.');
  if (inv.status === 'VOID') throw new AppError(409, 'INVOICE_VOIDED', `Invoice ${inv.docNumber} sudah dibatalkan.`);
  if (inv.approvalStatus !== 'APPROVED') {
    throw new AppError(409, 'INVOICE_NOT_APPROVED', `Invoice ${inv.docNumber} belum disetujui.`);
  }

  const grossCents = toCents(payment.grossAmount);
  const balanceCents = toCents(inv.balanceDue);
  const appliedCents = grossCents > balanceCents ? (balanceCents > 0n ? balanceCents : 0n) : grossCents;
  const overpayCents = grossCents - appliedCents;
  const applied = fromCents(appliedCents);

  const newPaid = addMoney(inv.paidAmount, applied);
  const newBalance = subMoney(inv.totalAmount, newPaid);
  const newStatus = toCents(newBalance) <= 0n ? 'PAID' : 'PARTIALLY_PAID';
  await tx.customerInvoice.update({
    where: { id: inv.id },
    data: { paidAmount: newPaid, balanceDue: newBalance, status: newStatus },
  });
  if (inv.salesOrderId) {
    await tx.salesOrder.update({ where: { id: inv.salesOrderId }, data: { status: newStatus } });
  }
  if (overpayCents > 0n) {
    await tx.payment.update({ where: { id: payment.id }, data: { overpaymentAmount: fromCents(overpayCents) } });
  }

  const cashCoa = await resolveSafeCoa(tx, '110101010100', '1-1110');
  const bankCoa = await resolveSafeCoa(tx, '110102010100', '1-1120');
  const arCoa = await resolveSafeCoa(tx, '110302030100', '1-1210');
  const overpayCoa = await resolveSafeCoa(tx, '210101010200', '210301010200');

  const sourceLines: Array<{ source: string; amount: any }> = await tx.paymentSourceLine.findMany({ where: { paymentId: payment.id } });
  const cashCents = sourceLines.filter((l) => l.source === 'TUNAI').reduce((sum, l) => sum + toCents(l.amount), 0n);
  const cashDebit = cashCents > grossCents ? grossCents : cashCents;
  const bankDebit = grossCents - cashDebit;
  const desc = `Pelunasan ${inv.docNumber} (${inv.customer?.name || payment.payerName || 'Pelanggan'}) lewat ${payment.receiptNumber}`;

  const lines: Array<{ accountCode: string; description: string; debit: string; credit: string }> = [];
  if (cashDebit > 0n) lines.push({ accountCode: cashCoa, description: `${desc} [Tunai]`, debit: fromCents(cashDebit), credit: '0.00' });
  if (bankDebit > 0n) lines.push({ accountCode: bankCoa, description: desc, debit: fromCents(bankDebit), credit: '0.00' });
  if (appliedCents > 0n) lines.push({ accountCode: arCoa, description: `Pelunasan piutang ${inv.docNumber}`, debit: '0.00', credit: applied });
  if (overpayCents > 0n) {
    lines.push({ accountCode: overpayCoa, description: `Kelebihan bayar ${inv.docNumber} (${payment.receiptNumber})`, debit: '0.00', credit: fromCents(overpayCents) });
  }

  return createOrGetBalancedJournal(
    {
      entryDate: new Date(payment.paymentDate),
      businessUnitId: payment.businessUnitId,
      sourceType: 'DAILY_REVENUE_SETTLEMENT',
      sourceId: payment.id,
      sourceDocNumber: payment.receiptNumber,
      idempotencyKey: `JRN_DAILY_INV_SETTLE_${payment.id}`,
      description: `Pelunasan invoice ${inv.docNumber} dari pendapatan harian ${payment.receiptNumber}`,
      createdById: actor.userId,
      createdByName: actor.fullName,
      lines,
    },
    tx
  );
}

// ============================================================================
// 1. UPDATE CATALOG ITEM (PRICE, COA, TAX SCHEME, LOCATION, FACILITIES)
// ============================================================================
const updateProductSchema = z.object({
  name: z.string().min(3).optional(),
  category: z.string().min(2).optional(),
  location: z.string().nullable().optional(),
  unit: z.string().min(1).optional(),
  unitPrice: z.number().nonnegative().optional(),
  taxCode: z.string().optional(),
  taxScheme: z.enum(['PB1_10', 'PPN12_PMK131', 'PPN12_PPH4_2', 'PPN12_PPH23', 'PPN12_PPH23_15', 'PPH21_5', 'BEBAS_PAJAK']).optional(),
  taxInclusive: z.boolean().optional(),
  revenueAccountCode: z.string().min(4).optional(),
  overtimeNote: z.string().nullable().optional(),
  freeFacilities: z.string().nullable().optional(),
  isActive: z.boolean().optional(),
  reason: z.string().optional(),
});

penerimaanRouter.patch('/products/:id', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const parsed = updateProductSchema.parse(req.body);
    const existing = await prisma.productService.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Item katalog layanan tidak ditemukan.');

    const updated = await prisma.$transaction(async (tx) => {
      const priceChanged =
        parsed.unitPrice !== undefined && toCents(parsed.unitPrice) !== toCents(existing.unitPrice);

      if (priceChanged) {
        await tx.productPriceHistory.create({
          data: {
            productServiceId: existing.id,
            oldPrice: existing.unitPrice,
            newPrice: fromCents(toCents(parsed.unitPrice!)),
            changedById: req.user!.userId,
            changedByName: req.user!.fullName,
            reason: parsed.reason?.trim() || 'Pembaruan master katalog tarif & COA Penerimaan',
          },
        });
      }

      const nextProd = await tx.productService.update({
        where: { id: existing.id },
        data: {
          ...(parsed.name !== undefined ? { name: parsed.name.trim() } : {}),
          ...(parsed.category !== undefined ? { category: parsed.category.trim() } : {}),
          ...(parsed.location !== undefined ? { location: parsed.location?.trim() || null } : {}),
          ...(parsed.unit !== undefined ? { unit: parsed.unit.trim() } : {}),
          ...(parsed.unitPrice !== undefined ? { unitPrice: fromCents(toCents(parsed.unitPrice)) } : {}),
          ...(parsed.taxCode !== undefined ? { taxCode: parsed.taxCode.trim() } : {}),
          ...(parsed.taxScheme !== undefined ? { taxScheme: parsed.taxScheme } : {}),
          ...(parsed.taxInclusive !== undefined ? { taxInclusive: parsed.taxInclusive } : {}),
          ...(parsed.revenueAccountCode !== undefined ? { revenueAccountCode: parsed.revenueAccountCode.trim() } : {}),
          ...(parsed.overtimeNote !== undefined ? { overtimeNote: parsed.overtimeNote?.trim() || null } : {}),
          ...(parsed.freeFacilities !== undefined ? { freeFacilities: parsed.freeFacilities?.trim() || null } : {}),
          ...(parsed.isActive !== undefined ? { isActive: parsed.isActive } : {}),
        },
        include: { businessUnit: true, priceHistories: { orderBy: { changedAt: 'desc' }, take: 5 } },
      });

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'PRODUCT_CATALOG_UPDATED',
          module: 'REVENUE',
          entityType: 'ProductService',
          entityId: nextProd.id,
          entityCode: nextProd.sku,
          summary: `Memperbarui katalog ${nextProd.sku} (${nextProd.name}) - COA ${nextProd.revenueAccountCode}, Skema Pajak ${nextProd.taxScheme}`,
          beforeData: {
            unitPrice: existing.unitPrice,
            revenueAccountCode: existing.revenueAccountCode,
            taxScheme: existing.taxScheme,
          },
          afterData: {
            unitPrice: nextProd.unitPrice,
            revenueAccountCode: nextProd.revenueAccountCode,
            taxScheme: nextProd.taxScheme,
          },
          requestId: req.requestId,
        },
        tx as any
      );

      return nextProd;
    });

    res.json({
      success: true,
      data: { ...updated, unitPrice: Number(updated.unitPrice) },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// 2. PTNBH TAX PREVIEW CALCULATOR (FOR REAL-TIME UI FORM PREVIEW)
// ============================================================================
const taxPreviewSchema = z.object({
  subtotal: z.number().nonnegative(),
  discountPercent: z.number().min(0).max(100).default(0),
  discountAmount: z.number().nonnegative().default(0),
  taxScheme: z.string().default('PPN12_PMK131'),
  taxInclusive: z.boolean().default(true),
  taxCollectorProfile: z.string().default('FP_040_UMUM'),
  // FIN-70: diisi untuk hitung mundur dari nominal diterima; subtotal dan diskon diabaikan.
  receivedAmount: z.number().positive().optional(),
});

penerimaanRouter.post('/tax-preview', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const p = taxPreviewSchema.parse(req.body);
    if (p.receivedAmount !== undefined) {
      const solved = solvePtnbhAmountForNet({
        targetNet: p.receivedAmount,
        taxScheme: p.taxScheme,
        taxInclusive: p.taxInclusive,
        taxCollectorProfile: p.taxCollectorProfile,
      });
      const total = solved.tax.netReceivableAmount + solved.roundingAmount;
      res.json({
        success: true,
        data: {
          subtotal: solved.amountAfterDiscount,
          discountAmount: 0,
          amountAfterDiscount: solved.amountAfterDiscount,
          ...solved.tax,
          brutoDocumentAmount: solved.tax.brutoDocumentAmount + solved.roundingAmount,
          netReceivableAmount: total,
          roundingAmount: solved.roundingAmount,
          terbilangGrandTotal: terbilangRupiah(solved.tax.brutoDocumentAmount + solved.roundingAmount),
          terbilangNetReceivable: terbilangRupiah(total),
        },
        meta: { requestId: req.requestId },
      });
      return;
    }
    const discFromPct = p.discountPercent > 0 ? Math.round((p.subtotal * p.discountPercent) / 100) : 0;
    const totalDisc = Math.min(p.subtotal, p.discountAmount > 0 ? p.discountAmount : discFromPct);
    const afterDisc = Math.max(0, p.subtotal - totalDisc);
    const tax = computePtnbhRevenueTax({
      amountAfterDiscount: afterDisc,
      taxScheme: p.taxScheme,
      taxInclusive: p.taxInclusive,
      taxCollectorProfile: p.taxCollectorProfile,
    });
    res.json({
      success: true,
      data: {
        subtotal: Math.round(p.subtotal),
        discountAmount: Math.round(totalDisc),
        amountAfterDiscount: Math.round(afterDisc),
        ...tax,
        terbilangGrandTotal: terbilangRupiah(tax.brutoDocumentAmount),
        terbilangNetReceivable: terbilangRupiah(tax.netReceivableAmount),
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// 3. CREATE QUICK INVOICE OR MULTI-INVOICE UNDER CONTRACT/ACTIVITY (PTNBH)
// ============================================================================
const createOfficialInvoiceSchema = z.object({
  salesOrderId: z.string().optional().nullable(),
  // Pelanggan dari master, atau pelanggan baru yang diketik manual (newCustomer).
  customerId: z.string().min(1).optional().nullable(),
  newCustomer: newCustomerSchema.optional().nullable(),
  businessUnitId: z.string().min(1),
  invoiceType: z
    .enum(['UANG_MUKA', 'TERMIN', 'PELUNASAN', 'SEWA_TAMBAHAN', 'SERVICE_CHARGE', 'BERKALA'])
    .default('PELUNASAN'),
  activityTitle: z.string().min(3, 'Nama kegiatan / uraian tagihan wajib diisi.'),
  activityDate: z.string().optional(),
  rincianLabel: z.string().optional(),
  revenueAccountCode: z.string().optional(),
  taxScheme: z.enum(['PB1_10', 'PPN12_PMK131', 'PPN12_PPH4_2', 'PPN12_PPH23', 'PPN12_PPH23_15', 'PPH21_5', 'BEBAS_PAJAK']).optional(),
  taxInclusive: z.boolean().default(true),
  taxCollectorProfile: z
    .enum(['FP_040_UMUM', 'FP_020_INSTANSI', 'FP_030_BUMN', 'BADAN_POTONG_PPH', 'INTERNAL_UT'])
    .optional(),
  autoFitTax: z.boolean().optional().default(false),
  // FIN-70: HARGA = harga baris dihitung pajaknya; DITERIMA = harga dicari dari nominal diterima (uang bersih).
  amountBasis: z.enum(['HARGA', 'DITERIMA']).default('HARGA'),
  receivedAmount: z.number().positive().optional().nullable(),
  discountPercent: z.number().min(0).max(100).default(0),
  discountAmount: z.number().nonnegative().default(0),
  dpPercent: z.number().min(0).max(100).default(0),
  picName: z.string().optional(),
  subCategory: z.string().optional(),
  dueInDays: z.number().int().min(0).max(365).default(14),
  issueDate: z.string().optional(),
  bankAccountId: z.string().optional().nullable(),
  proofImageDataUrl: z.string().optional().nullable(),
  proofFileName: z.string().optional().nullable(),
  notes: z.string().optional(),
  // Jadwal pembayaran (DP opsional, Termin 1..n, Pelunasan sisa). Kosong: satu item Pelunasan sebesar total.
  installments: scheduleInputSchema.optional().nullable(),
  lines: z
    .array(
      z.object({
        productServiceId: z.string().optional().nullable(),
        description: z.string().min(2),
        // Jumlah 1 & Jumlah 2 (opsional) bilangan bulat; satuan masing-masing maksimal 5 kata.
        quantity: z.number().int('Jumlah harus bilangan bulat.').positive('Jumlah minimal 1.'),
        quantityUnit: z
          .string()
          .trim()
          .transform((v) => v.replace(/\s+/g, ' '))
          .refine((v) => v.length <= 80, 'Satuan maksimal 80 karakter.')
          .refine((v) => v.length === 0 || v.split(' ').filter(Boolean).length <= 5, 'Satuan maksimal 5 kata.')
          .transform((v) => (v.length ? v : null))
          .optional()
          .nullable(),
        duration: z.number().int('Jumlah kedua harus bilangan bulat.').positive('Jumlah kedua minimal 1.').default(1),
        durationUnit: z
          .string()
          .trim()
          .transform((v) => v.replace(/\s+/g, ' '))
          .refine((v) => v.length <= 80, 'Satuan maksimal 80 karakter.')
          .refine((v) => v.length === 0 || v.split(' ').filter(Boolean).length <= 5, 'Satuan maksimal 5 kata.')
          .transform((v) => (v.length ? v : null))
          .optional()
          .nullable(),
        unitPrice: z.number().nonnegative(),
      })
    )
    .min(1),
});

penerimaanRouter.post('/invoices', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const parsed = createOfficialInvoiceSchema.parse(req.body);
    enforceUnitScope(req.user, parsed.businessUnitId);
    if (!parsed.customerId && !parsed.newCustomer) {
      throw new AppError(400, 'CUSTOMER_REQUIRED', 'Pilih pelanggan dari master atau isi nama pelanggan baru.');
    }
    if (parsed.customerId && parsed.newCustomer) {
      throw new AppError(400, 'CUSTOMER_AMBIGUOUS', 'Pilih salah satu: pelanggan dari master atau pelanggan baru.');
    }

    const unit = await prisma.businessUnit.findUnique({ where: { id: parsed.businessUnitId } });
    if (!unit) throw new AppError(404, 'UNIT_NOT_FOUND', 'Unit bisnis tidak ditemukan.');
    await assertActiveBusinessUnit(prisma, unit.id); // FIN-38
    const customer = parsed.newCustomer
      ? await findOrCreateManualCustomer(req, parsed.newCustomer)
      : await prisma.customer.findUnique({ where: { id: parsed.customerId! } });
    if (!customer) throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Pelanggan tidak ditemukan.');

    // Resolve default taxScheme & COA from first catalog item if omitted
    let firstProd: any = null;
    const firstProdId = parsed.lines.find((l) => l.productServiceId)?.productServiceId;
    if (firstProdId) {
      firstProd = await prisma.productService.findUnique({ where: { id: firstProdId } });
    }

    const effectiveCoa =
      (parsed.autoFitTax && firstProd?.revenueAccountCode) ||
      parsed.revenueAccountCode?.trim() ||
      firstProd?.revenueAccountCode ||
      getDefaultRevenueCoaForUnit(unit.code);
    const effectiveTaxScheme = parsed.autoFitTax
      ? normalizeTaxScheme(firstProd?.taxScheme || getDefaultTaxSchemeForCoa(effectiveCoa, unit.code))
      : normalizeTaxScheme(parsed.taxScheme || firstProd?.taxScheme || getDefaultTaxSchemeForCoa(effectiveCoa, unit.code));
    const effectiveTaxInclusive = parsed.autoFitTax
      ? firstProd
        ? firstProd.taxInclusive !== false
        : true
      : parsed.taxInclusive;
    const effectiveCollector = parsed.autoFitTax
      ? normalizeCollectorProfile(customer.taxCollectorProfile || customer.organizationType)
      : normalizeCollectorProfile(parsed.taxCollectorProfile || customer.taxCollectorProfile || customer.organizationType);
    const effectiveRincian =
      parsed.rincianLabel?.trim() || firstProd?.location || firstProd?.category || parsed.lines[0].description;

    // FIN-70: nominal diterima. Satu baris, harga dicari dari nominal itu; tanpa diskon dan DP persen.
    const byReceived = parsed.amountBasis === 'DITERIMA';
    let solved: ReturnType<typeof solvePtnbhAmountForNet> | null = null;
    if (byReceived) {
      if (!parsed.receivedAmount) throw new AppError(400, 'RECEIVED_AMOUNT_REQUIRED', 'Isi nominal diterima.');
      if (parsed.lines.length !== 1) {
        throw new AppError(400, 'RECEIVED_SINGLE_LINE', 'Invoice dari nominal diterima hanya boleh satu baris layanan.');
      }
      solved = solvePtnbhAmountForNet({
        targetNet: parsed.receivedAmount,
        taxScheme: effectiveTaxScheme,
        taxInclusive: effectiveTaxInclusive,
        taxCollectorProfile: effectiveCollector,
      });
      parsed.lines = [{ ...parsed.lines[0], quantity: 1, duration: 1, unitPrice: solved.amountAfterDiscount }];
      parsed.discountAmount = 0;
      parsed.discountPercent = 0;
      parsed.dpPercent = 0;
    }

    let subtotalNum = 0;
    const normalizedLines = parsed.lines.map((l) => {
      const dur = Number(l.duration || 1);
      const lineSub = Math.round(l.quantity * dur * l.unitPrice);
      subtotalNum += lineSub;
      return {
        description: l.description.trim(),
        quantity: fromCents(toCents(l.quantity)),
        quantityUnit: l.quantityUnit?.trim() || null,
        duration: fromCents(toCents(dur)),
        durationUnit: l.durationUnit?.trim() || null,
        unitPrice: fromCents(toCents(l.unitPrice)),
        lineSub,
      };
    });

    const discNum =
      parsed.discountAmount > 0
        ? Math.min(subtotalNum, Math.round(parsed.discountAmount))
        : parsed.discountPercent > 0
          ? Math.round((subtotalNum * parsed.discountPercent) / 100)
          : 0;
    const afterDisc = Math.max(0, subtotalNum - discNum);
    const effectiveDpPct = parsed.invoiceType === 'UANG_MUKA' && parsed.dpPercent > 0 && parsed.dpPercent < 100 ? parsed.dpPercent : 0;
    const taxableBasis = effectiveDpPct > 0 ? Math.round((afterDisc * effectiveDpPct) / 100) : afterDisc;

    const tax = solved
      ? solved.tax
      : computePtnbhRevenueTax({
          amountAfterDiscount: taxableBasis,
          taxScheme: effectiveTaxScheme,
          taxInclusive: effectiveTaxInclusive,
          taxCollectorProfile: effectiveCollector,
        });
    const roundingAmount = solved?.roundingAmount ?? 0;

    const issueDate = parsed.issueDate ? new Date(parsed.issueDate) : new Date();
    const dueDate = new Date(issueDate.getTime() + parsed.dueInDays * 86400000);

    const created = await prisma.$transaction(async (tx) => {
      const docNumber = await generateOfficialDocNo(tx, 'INV', issueDate);
      // Pembulatan hitung mundur membuat tagihan tepat sama dengan nominal diterima.
      const totalStr = fromCents(toCents(tax.netReceivableAmount + roundingAmount));
      const brutoStr = fromCents(toCents(tax.brutoDocumentAmount + roundingAmount));
      const resolvedBankId =
        parsed.bankAccountId ||
        (await resolveDefaultPenerimaanBankAccount(tx, unit.code, `${effectiveRincian} ${parsed.activityTitle}`));

      const inv = await tx.customerInvoice.create({
        data: {
          docNumber,
          salesOrderId: parsed.salesOrderId || null,
          customerId: customer.id,
          businessUnitId: unit.id,
          invoiceType: parsed.invoiceType,
          activityTitle: parsed.activityTitle.trim(),
          activityDate: parsed.activityDate?.trim() || null,
          rincianLabel: effectiveRincian,
          revenueAccountCode: effectiveCoa,
          taxScheme: tax.taxScheme,
          taxInclusive: tax.taxInclusive,
          taxCollectorProfile: tax.taxCollectorProfile,
          fakturPajakCode: tax.fakturPajakCode,
          issueDate,
          dueDate,
          subtotal: fromCents(toCents(subtotalNum)),
          discountPercent: parsed.discountPercent,
          discountAmount: fromCents(toCents(discNum)),
          dpPercent: effectiveDpPct,
          picName: parsed.picName?.trim() || null,
          subCategory: parsed.subCategory?.trim() || (effectiveCollector === 'INTERNAL_UT' ? 'Internal UT' : 'Umum'),
          serviceChargePercent: 0,
          serviceChargeAmount: '0.00',
          nilaiJual: fromCents(toCents(tax.nilaiJual)),
          dppPb1: fromCents(toCents(tax.dppPb1)),
          dppPpn: fromCents(toCents(tax.dppPpn)),
          dppPph: fromCents(toCents(tax.dppPph)),
          ppnAmount: fromCents(toCents(tax.ppnAmount)),
          pph42Amount: fromCents(toCents(tax.pph42Amount)),
          pph23Amount: fromCents(toCents(tax.pph23Amount)),
          pph23Rate15Amount: fromCents(toCents(tax.pph23Rate15Amount)),
          pph21Amount: fromCents(toCents(tax.pph21Amount)),
          pb1Amount: fromCents(toCents(tax.pb1Amount)),
          taxAmount: fromCents(toCents(tax.totalTaxAmount)),
          totalAmount: totalStr,
          netReceivableAmount: totalStr,
          taxWithheldByCustomer: tax.taxWithheldByCustomer,
          amountBasis: parsed.amountBasis,
          roundingAmount: fromCents(toCents(roundingAmount)),
          paidAmount: '0.00',
          balanceDue: totalStr,
          status: 'PENDING_APPROVAL',
          approvalStatus: 'PENDING_APPROVAL',
          serviceDelivered: false,
          bankAccountId: resolvedBankId,
          notes: parsed.notes?.trim() || tax.clauseNotes.join(' '),
          createdById: req.user!.userId,
          createdByName: req.user!.fullName,
          lines: {
            create: normalizedLines.map((l) => ({
              description: l.description,
              quantity: l.quantity,
              quantityUnit: l.quantityUnit,
              duration: l.duration,
              durationUnit: l.durationUnit,
              unitPrice: l.unitPrice,
              discountAmount: '0.00',
              taxAmount: '0.00',
              lineTotal: fromCents(toCents(l.lineSub)),
            })),
          },
        },
        include: { customer: true, businessUnit: true, salesOrder: true, lines: true, payments: true },
      });
      await createSchedule(tx, inv, parsed.installments);

      // Pelanggan baru yang datanya belum lengkap: invoice belum diserahkan ke Bendahara sampai data dilengkapi.
      const customerIncomplete = customer.dataComplete === false;
      if (!customerIncomplete) {
        await pushNotification(tx, {
          roleCode: REVENUE_APPROVER_ROLE,
          category: 'APPROVAL_REQUIRED',
          title: `Invoice ${inv.docNumber}`,
          message: compactParts([
            `Diajukan ${shortActorName(req.user!.fullName)}`,
            shortUnitCode(unit.code),
            customer.name,
            formatIdrCompact(totalStr),
          ]),
          severity: 'INFO',
          targetUrl: '/revenue?tab=invoices&status=PENDING_APPROVAL',
          entityType: 'CustomerInvoice',
          entityId: inv.id,
        });
      }

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'OFFICIAL_INVOICE_SUBMITTED',
          module: 'REVENUE',
          entityType: 'CustomerInvoice',
          entityId: inv.id,
          entityCode: inv.docNumber,
          summary: customerIncomplete
            ? `Menyimpan Invoice ${inv.invoiceType} ${inv.docNumber} (${unit.code}, ${customer.name}) Bruto Rp ${Number(brutoStr).toLocaleString('id-ID')} / Tagihan Neto Rp ${Number(totalStr).toLocaleString('id-ID')} menunggu kelengkapan data pelanggan`
            : `Mengajukan Invoice ${inv.invoiceType} ${inv.docNumber} (${unit.code}, ${customer.name}) Bruto Rp ${Number(brutoStr).toLocaleString('id-ID')} / Tagihan Neto Rp ${Number(totalStr).toLocaleString('id-ID')} untuk persetujuan Bendahara`,
          afterData: { docNumber: inv.docNumber, invoiceType: inv.invoiceType, taxScheme: inv.taxScheme, bruto: brutoStr, netReceivable: totalStr, approvalStatus: 'PENDING_APPROVAL', customerDataPending: customerIncomplete },
          requestId: req.requestId,
        },
        tx as any
      );

      return inv;
    });

    let invoiceProof: any = null;
    if (parsed.proofImageDataUrl && parsed.proofImageDataUrl.trim()) {
      invoiceProof = await saveInvoiceProofFromDataUrl({
        invoiceId: created.id,
        docNumber: created.docNumber,
        dataUrl: parsed.proofImageDataUrl,
        fileName: parsed.proofFileName || undefined,
        uploadedById: req.user!.userId,
        uploadedByName: req.user!.fullName,
      });
    }

    res.status(201).json({
      success: true,
      data: {
        ...created,
        customerDataPending: created.customer?.dataComplete === false,
        subtotal: Number(created.subtotal),
        discountPercent: Number(created.discountPercent),
        discountAmount: Number(created.discountAmount),
        nilaiJual: Number(created.nilaiJual),
        dppPb1: Number(created.dppPb1),
        dppPpn: Number(created.dppPpn),
        dppPph: Number(created.dppPph),
        ppnAmount: Number(created.ppnAmount),
        pph42Amount: Number(created.pph42Amount),
        pph23Amount: Number(created.pph23Amount),
        pb1Amount: Number(created.pb1Amount),
        taxAmount: Number(created.taxAmount),
        totalAmount: Number(created.totalAmount),
        netReceivableAmount: Number(created.netReceivableAmount),
        roundingAmount: Number(created.roundingAmount),
        paidAmount: Number(created.paidAmount),
        balanceDue: Number(created.balanceDue),
        invoiceProof,
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// 4. VOID / HANGUS INVOICE + REISSUE INVOICE
// ============================================================================
penerimaanRouter.post('/customer-invoices/:id/void', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 4) {
      throw new AppError(400, 'VOID_REASON_REQUIRED', 'Alasan pembatalan (HANGUS) invoice wajib diisi minimal 4 karakter.');
    }

    const inv = await prisma.customerInvoice.findUnique({
      where: { id: req.params.id },
      include: { customer: true, businessUnit: true },
    });
    if (!inv) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice tidak ditemukan.');
    // Role unit hanya boleh meng-HANGUS-kan invoice unitnya sendiri.
    if (isUnitScopedRole(req.user!.roleCode) && inv.businessUnitId !== req.user!.businessUnitId) {
      throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice tidak ditemukan.');
    }
    if (inv.status === 'VOID') throw new AppError(409, 'ALREADY_VOID', `Invoice ${inv.docNumber} sudah berstatus HANGUS.`);
    if (toCents(inv.paidAmount) > 0n) {
      throw new AppError(409, 'INVOICE_HAS_PAYMENTS', 'Invoice yang sudah memiliki pembayaran tidak dapat di-HANGUS-kan. Gunakan mekanisme Refund.');
    }

    const updated = await prisma.$transaction(async (tx) => {
      const resInv = await tx.customerInvoice.update({
        where: { id: inv.id },
        data: {
          status: 'VOID',
          balanceDue: '0.00',
          voidReason: reason,
          voidedAt: new Date(),
        },
      });

      // Reverse original invoice recognition journal if posted
      const origJournal = await tx.journalEntry.findFirst({
        where: { sourceType: 'CUSTOMER_INVOICE', sourceId: inv.id, status: 'POSTED' },
        include: { lines: true },
      });
      if (origJournal && origJournal.lines.length > 0) {
        await createOrGetBalancedJournal(
          {
            entryDate: new Date(),
            businessUnitId: inv.businessUnitId,
            sourceType: 'CUSTOMER_INVOICE_VOID',
            sourceId: inv.id,
            sourceDocNumber: inv.docNumber,
            idempotencyKey: `INVOICE_VOID_${inv.id}`,
            description: `Jurnal Pembalik Pembatalan (HANGUS) Invoice ${inv.docNumber}: ${reason}`,
            createdById: req.user!.userId,
            createdByName: req.user!.fullName,
            lines: origJournal.lines.map((l) => ({
              accountCode: l.accountCode,
              costCenterId: l.costCenterId,
              description: `Pembalik HANGUS ${inv.docNumber}: ${l.description}`,
              debit: l.credit.toString(),
              credit: l.debit.toString(),
            })),
          },
          tx
        );
      }

      await resolveEntityNotifications(tx, 'CustomerInvoice', inv.id);

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'INVOICE_VOIDED_HANGUS',
          module: 'REVENUE',
          entityType: 'CustomerInvoice',
          entityId: inv.id,
          entityCode: inv.docNumber,
          summary: `Membatalkan (HANGUS) Invoice ${inv.docNumber} (${inv.customer.name}). Alasan: ${reason}`,
          afterData: { status: 'VOID', voidReason: reason },
          requestId: req.requestId,
        },
        tx as any
      );

      return resInv;
    });

    res.json({ success: true, data: updated, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/**
 * Ubah jadwal pembayaran invoice. Item yang sudah dibayar atau sedang diproses Buku Harian dikunci;
 * item lain boleh diubah selama totalnya tetap sama dengan total invoice.
 */
penerimaanRouter.put('/customer-invoices/:id/installments', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const id = z.string().uuid().parse(req.params.id);
    const body = z.object({ installments: scheduleInputSchema }).strict().parse(req.body);
    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "CustomerInvoice" WHERE id = ${id} FOR UPDATE`;
      const inv = await tx.customerInvoice.findUnique({ where: { id } });
      if (!inv) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice tidak ditemukan.');
      enforceUnitScope(req.user, inv.businessUnitId);
      if (['VOID', 'PAID', 'REJECTED'].includes(inv.status) || toCents(inv.balanceDue) <= 0n) {
        throw new AppError(409, 'INVOICE_NOT_EDITABLE', `Invoice ${inv.docNumber} sudah lunas atau batal; jadwalnya tidak bisa diubah.`);
      }
      const before = scheduleView({ ...inv, installments: await ensureInstallments(tx, id) });
      await replaceSchedule(tx, inv, body.installments);
      const after = await tx.customerInvoice.findUniqueOrThrow({
        where: { id },
        include: {
          installments: true,
          payments: {
            where: { status: { not: 'VOID' } },
            select: { id: true, receiptNumber: true, status: true, approvalStatus: true, invoiceInstallmentId: true, grossAmount: true, paymentStage: true, paymentDate: true, createdAt: true },
          },
        },
      });
      const schedule = scheduleView(after);
      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'INVOICE_SCHEDULE_UPDATED',
          module: 'REVENUE',
          entityType: 'CustomerInvoice',
          entityId: inv.id,
          entityCode: inv.docNumber,
          summary: `Mengubah jadwal pembayaran Invoice ${inv.docNumber}`,
          beforeData: { schedule: before.map((r) => ({ label: r.label, amount: r.amount, dueDate: r.dueDate })) },
          afterData: { schedule: schedule.map((r) => ({ label: r.label, amount: r.amount, dueDate: r.dueDate })) },
          requestId: req.requestId,
        },
        tx as any
      );
      return schedule;
    });
    res.json({ success: true, data: { schedule: result }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

penerimaanRouter.post('/customer-invoices/:id/reissue', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const oldInv = await prisma.customerInvoice.findUnique({
      where: { id: req.params.id },
      include: { lines: true, customer: true, businessUnit: true },
    });
    if (!oldInv) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice asal tidak ditemukan.');

    const reissued = await prisma.$transaction(async (tx) => {
      const docNumber = await generateOfficialDocNo(tx, 'INV', new Date());
      const dueDate = new Date(Date.now() + 14 * 86400000);
      const clone = await tx.customerInvoice.create({
        data: {
          docNumber,
          salesOrderId: oldInv.salesOrderId,
          customerId: oldInv.customerId,
          businessUnitId: oldInv.businessUnitId,
          invoiceType: oldInv.invoiceType,
          activityTitle: oldInv.activityTitle,
          activityDate: oldInv.activityDate,
          rincianLabel: oldInv.rincianLabel,
          revenueAccountCode: oldInv.revenueAccountCode,
          taxScheme: oldInv.taxScheme,
          taxInclusive: oldInv.taxInclusive,
          taxCollectorProfile: oldInv.taxCollectorProfile,
          fakturPajakCode: oldInv.fakturPajakCode,
          issueDate: new Date(),
          dueDate,
          subtotal: oldInv.subtotal,
          discountPercent: oldInv.discountPercent,
          discountAmount: oldInv.discountAmount,
          serviceChargePercent: oldInv.serviceChargePercent,
          serviceChargeAmount: oldInv.serviceChargeAmount,
          nilaiJual: oldInv.nilaiJual,
          dppPb1: oldInv.dppPb1,
          dppPpn: oldInv.dppPpn,
          dppPph: oldInv.dppPph,
          ppnAmount: oldInv.ppnAmount,
          pph42Amount: oldInv.pph42Amount,
          pph23Amount: oldInv.pph23Amount,
          pb1Amount: oldInv.pb1Amount,
          taxAmount: oldInv.taxAmount,
          totalAmount: oldInv.totalAmount,
          netReceivableAmount: oldInv.netReceivableAmount,
          taxWithheldByCustomer: oldInv.taxWithheldByCustomer,
          paidAmount: '0.00',
          balanceDue: oldInv.totalAmount,
          status: 'PENDING_APPROVAL',
          approvalStatus: 'PENDING_APPROVAL',
          serviceDelivered: false,
          bankAccountId: oldInv.bankAccountId,
          notes: `Terbit ulang dari ${oldInv.docNumber}. ${oldInv.notes || ''}`.trim(),
          createdById: req.user!.userId,
          createdByName: req.user!.fullName,
          lines: {
            create: oldInv.lines.map((l) => ({
              description: l.description,
              quantity: l.quantity,
              quantityUnit: l.quantityUnit,
              duration: l.duration,
              durationUnit: l.durationUnit,
              unitPrice: l.unitPrice,
              discountAmount: l.discountAmount,
              taxAmount: l.taxAmount,
              lineTotal: l.lineTotal,
            })),
          },
        },
        include: { customer: true, businessUnit: true, lines: true },
      });

      if (oldInv.customer.dataComplete !== false) {
        await pushNotification(tx, {
          roleCode: REVENUE_APPROVER_ROLE,
          category: 'APPROVAL_REQUIRED',
          title: `Invoice ${clone.docNumber}`,
          message: compactParts([
            `Terbit ulang oleh ${shortActorName(req.user!.fullName)}`,
            oldInv.customer.name,
            formatIdrCompact(clone.totalAmount),
          ]),
          severity: 'INFO',
          targetUrl: '/revenue?tab=invoices&status=PENDING_APPROVAL',
          entityType: 'CustomerInvoice',
          entityId: clone.id,
        });
      }

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'INVOICE_REISSUED',
          module: 'REVENUE',
          entityType: 'CustomerInvoice',
          entityId: clone.id,
          entityCode: clone.docNumber,
          summary: `Mengajukan terbit ulang Invoice ${clone.docNumber} menggantikan ${oldInv.docNumber} (Menunggu Approval Bendahara)`,
          requestId: req.requestId,
        },
        tx as any
      );

      return clone;
    });

    res.status(201).json({ success: true, data: reissued, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/**
 * Menyetujui invoice: jurnal pengakuan (Piutang/Pendapatan/Pajak), status ISSUED, notifikasi, audit.
 * Dipakai tombol Setujui di menu Invoice dan finalisasi Buku Harian (invoice dari Lengkapi Invoice
 * ikut disetujui saat Bendahara memfinalisasi catatannya).
 */
export async function approveCustomerInvoiceInTx(
  tx: any,
  inv: any,
  actor: { userId: string; fullName: string; roleCode: string; requestId?: string; skipNotification?: boolean }
) {
  await postOfficialInvoiceRecognitionJournal(tx, inv, {
    userId: actor.userId,
    fullName: actor.fullName,
  });

  const nextInv = await tx.customerInvoice.update({
    where: { id: inv.id },
    data: {
      status: 'ISSUED',
      approvalStatus: 'APPROVED',
      approvedById: actor.userId,
      approvedByName: actor.fullName,
      approvedAt: new Date(),
      rejectedById: null,
      rejectedByName: null,
      rejectedAt: null,
      rejectionReason: null,
    },
    include: { customer: true, businessUnit: true, lines: true },
  });

  // Auto-clear stale pending/reminder notifications for this invoice
  await resolveEntityNotifications(tx, 'CustomerInvoice', inv.id);

  if (!actor.skipNotification && inv.createdById && inv.createdById !== actor.userId) {
    await pushNotification(tx, {
      userId: inv.createdById,
      category: 'APPROVAL_APPROVED',
      title: `Invoice ${inv.docNumber}`,
      message: compactParts([
        `Disetujui ${shortActorName(actor.fullName)}`,
        inv.customer.name,
        formatIdrCompact(inv.totalAmount),
        'Siap dicetak.',
      ]),
      severity: 'INFO',
      targetUrl: '/revenue?tab=invoices',
      entityType: 'CustomerInvoice',
      entityId: inv.id,
    });
  }

  await recordAuditLog(
    {
      actorId: actor.userId,
      actorName: actor.fullName,
      actorRole: actor.roleCode,
      action: 'OFFICIAL_INVOICE_APPROVED',
      module: 'REVENUE',
      entityType: 'CustomerInvoice',
      entityId: inv.id,
      entityCode: inv.docNumber,
      summary: `Menyetujui penerbitan Invoice ${inv.docNumber} (${inv.businessUnit.code}, ${inv.customer.name}) sebesar Rp ${Number(inv.totalAmount).toLocaleString('id-ID')}`,
      afterData: { status: 'ISSUED', approvalStatus: 'APPROVED', approvedByName: actor.fullName },
      requestId: actor.requestId,
    },
    tx as any
  );

  return nextInv;
}

// Approve Invoice (Manager Finance) -> posts balanced AR/Revenue/Tax GL journal & unlocks print/payment
penerimaanRouter.post('/customer-invoices/:id/approve', requirePermission('payment:approve'), async (req, res, next) => {
  try {
    const inv = await prisma.customerInvoice.findUnique({
      where: { id: req.params.id },
      include: { customer: true, businessUnit: true, lines: true },
    });
    if (!inv) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice tidak ditemukan.');
    if (inv.status === 'VOID') {
      throw new AppError(409, 'INVOICE_VOIDED', `Invoice ${inv.docNumber} sudah dibatalkan (HANGUS).`);
    }
    if (inv.approvalStatus === 'APPROVED') {
      throw new AppError(409, 'ALREADY_APPROVED', `Invoice ${inv.docNumber} sudah disetujui sebelumnya.`);
    }
    if (inv.approvalStatus !== 'PENDING_APPROVAL') {
      throw new AppError(409, 'INVALID_APPROVAL_STATE', `Invoice ${inv.docNumber} berstatus ${inv.approvalStatus}. Ajukan ulang terlebih dahulu sebelum disetujui.`);
    }
    if (inv.customer?.dataComplete === false) {
      throw new AppError(
        409,
        'CUSTOMER_DATA_INCOMPLETE',
        `Data pelanggan ${inv.customer.name} belum lengkap. Lengkapi data pelanggan terlebih dahulu sebelum invoice disetujui Bendahara.`
      );
    }

    const updated = await prisma.$transaction((tx) =>
      approveCustomerInvoiceInTx(tx, inv, {
        userId: req.user!.userId,
        fullName: req.user!.fullName,
        roleCode: req.user!.roleCode,
        requestId: req.requestId,
      })
    );

    res.json({ success: true, data: updated, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// Reject / Request Revision on Invoice (Manager Finance)
penerimaanRouter.post('/customer-invoices/:id/reject', requirePermission('payment:approve'), async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 4) {
      throw new AppError(400, 'REJECT_REASON_REQUIRED', 'Catatan alasan revisi / penolakan wajib diisi minimal 4 karakter.');
    }
    const inv = await prisma.customerInvoice.findUnique({
      where: { id: req.params.id },
      include: { customer: true, businessUnit: true },
    });
    if (!inv) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice tidak ditemukan.');
    if (inv.approvalStatus !== 'PENDING_APPROVAL') {
      throw new AppError(409, 'INVALID_APPROVAL_STATE', `Invoice ${inv.docNumber} tidak sedang menunggu approval.`);
    }

    const updated = await prisma.$transaction(async (tx) => {
      const nextInv = await tx.customerInvoice.update({
        where: { id: inv.id },
        data: {
          status: 'REJECTED',
          approvalStatus: 'REJECTED',
          rejectedById: req.user!.userId,
          rejectedByName: req.user!.fullName,
          rejectedAt: new Date(),
          rejectionReason: reason,
        },
      });

      await resolveEntityNotifications(tx, 'CustomerInvoice', inv.id);

      if (inv.createdById && inv.createdById !== req.user!.userId) {
        await pushNotification(tx, {
          userId: inv.createdById,
          category: 'REVISION_REQUIRED',
          title: `Invoice ${inv.docNumber}`,
          message: `${shortActorName(req.user!.fullName)}: "${reason}"`,
          severity: 'WARNING',
          targetUrl: '/revenue?tab=invoices&status=REJECTED',
          entityType: 'CustomerInvoice',
          entityId: inv.id,
        });
      }

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'OFFICIAL_INVOICE_REJECTED',
          module: 'REVENUE',
          entityType: 'CustomerInvoice',
          entityId: inv.id,
          entityCode: inv.docNumber,
          summary: `Meminta revisi Invoice ${inv.docNumber} (${inv.customer.name}): ${reason}`,
          afterData: { status: 'REJECTED', approvalStatus: 'REJECTED', rejectionReason: reason },
          requestId: req.requestId,
        },
        tx as any
      );

      return nextInv;
    });

    res.json({ success: true, data: updated, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// Remind Manager Finance to Approve Pending Invoice (PIC Nudge Button)
penerimaanRouter.post('/customer-invoices/:id/remind', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const perms = req.user?.permissions || [];
    if (perms.includes('payment:approve') && !perms.includes('*')) {
      throw new AppError(
        400,
        'APPROVER_CANNOT_REMIND_SELF',
        'Sebagai Bendahara, Anda dapat langsung menyetujui atau meminta revisi tanpa perlu mengirim pengingat ke diri sendiri.'
      );
    }
    const inv = await prisma.customerInvoice.findUnique({
      where: { id: req.params.id },
      include: { customer: true, businessUnit: true },
    });
    if (!inv) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice tidak ditemukan.');
    if (inv.approvalStatus !== 'PENDING_APPROVAL') {
      throw new AppError(409, 'NOT_PENDING_APPROVAL', `Invoice ${inv.docNumber} tidak sedang menunggu persetujuan.`);
    }
    if (inv.customer?.dataComplete === false) {
      throw new AppError(
        409,
        'CUSTOMER_DATA_INCOMPLETE',
        `Data pelanggan ${inv.customer.name} belum lengkap. Lengkapi data pelanggan dulu supaya invoice diserahkan ke Bendahara.`
      );
    }
    if (inv.lastRemindedAt) {
      const elapsed = Date.now() - inv.lastRemindedAt.getTime();
      if (elapsed < REMIND_COOLDOWN_MS) {
        const waitSec = Math.ceil((REMIND_COOLDOWN_MS - elapsed) / 1000);
        throw new AppError(429, 'REMIND_COOLDOWN', `Pengingat baru saja dikirim. Tunggu ${waitSec} detik sebelum mengingatkan kembali.`);
      }
    }

    const note = typeof req.body?.note === 'string' && req.body.note.trim() ? ` Catatan: ${req.body.note.trim()}` : '';
    const updated = await prisma.$transaction(async (tx) => {
      const nextInv = await tx.customerInvoice.update({
        where: { id: inv.id },
        data: {
          lastRemindedAt: new Date(),
          reminderCount: { increment: 1 },
        },
      });

      await pushNotification(tx, {
        roleCode: REVENUE_APPROVER_ROLE,
        category: 'APPROVAL_REMINDER',
        title: `Invoice ${inv.docNumber}`,
        message: compactParts([
          `${shortActorName(req.user!.fullName)} mengingatkan (${nextInv.reminderCount}x)`,
          shortUnitCode(inv.businessUnit.code),
          inv.customer.name,
          formatIdrCompact(inv.totalAmount),
          note ? note.trim() : null,
        ]),
        severity: 'WARNING',
        targetUrl: '/revenue?tab=invoices&status=PENDING_APPROVAL',
        entityType: 'CustomerInvoice',
        entityId: inv.id,
        supersedePending: true,
      });

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'OFFICIAL_INVOICE_REMINDED',
          module: 'REVENUE',
          entityType: 'CustomerInvoice',
          entityId: inv.id,
          entityCode: inv.docNumber,
          summary: `Mengirim pengingat ke-${nextInv.reminderCount} kepada Bendahara untuk approval Invoice ${inv.docNumber}`,
          requestId: req.requestId,
        },
        tx as any
      );

      return nextInv;
    });

    res.json({ success: true, data: updated, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// Resubmit Rejected Invoice back to PENDING_APPROVAL
penerimaanRouter.post('/customer-invoices/:id/resubmit', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const schema = z.object({
      activityTitle: z.string().min(3).optional(),
      activityDate: z.string().nullable().optional(),
      rincianLabel: z.string().min(2).optional(),
      revenueAccountCode: z.string().min(4).optional(),
      notes: z.string().nullable().optional(),
    });
    const parsed = schema.parse(req.body || {});
    const inv = await prisma.customerInvoice.findUnique({
      where: { id: req.params.id },
      include: { customer: true, businessUnit: true },
    });
    if (!inv) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice tidak ditemukan.');
    if (inv.approvalStatus !== 'REJECTED') {
      throw new AppError(409, 'NOT_REJECTED', `Hanya Invoice berstatus Perlu Revisi yang dapat diajukan ulang.`);
    }

    const updated = await prisma.$transaction(async (tx) => {
      const nextInv = await tx.customerInvoice.update({
        where: { id: inv.id },
        data: {
          ...(parsed.activityTitle ? { activityTitle: parsed.activityTitle.trim() } : {}),
          ...(parsed.activityDate !== undefined ? { activityDate: parsed.activityDate?.trim() || null } : {}),
          ...(parsed.rincianLabel ? { rincianLabel: parsed.rincianLabel.trim() } : {}),
          ...(parsed.revenueAccountCode ? { revenueAccountCode: parsed.revenueAccountCode.trim() } : {}),
          ...(parsed.notes !== undefined ? { notes: parsed.notes?.trim() || null } : {}),
          status: 'PENDING_APPROVAL',
          approvalStatus: 'PENDING_APPROVAL',
          rejectedById: null,
          rejectedByName: null,
          rejectedAt: null,
          rejectionReason: null,
        },
      });

      if (inv.customer?.dataComplete !== false) {
        await pushNotification(tx, {
          roleCode: REVENUE_APPROVER_ROLE,
          category: 'APPROVAL_RESUBMIT',
          title: `Invoice ${inv.docNumber}`,
          message: compactParts([
            `Diajukan ulang ${shortActorName(req.user!.fullName)}`,
            shortUnitCode(inv.businessUnit.code),
            inv.customer.name,
            formatIdrCompact(inv.totalAmount),
          ]),
          severity: 'INFO',
          targetUrl: '/revenue?tab=invoices&status=PENDING_APPROVAL',
          entityType: 'CustomerInvoice',
          entityId: inv.id,
          supersedePending: true,
        });
      }

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'OFFICIAL_INVOICE_RESUBMITTED',
          module: 'REVENUE',
          entityType: 'CustomerInvoice',
          entityId: inv.id,
          entityCode: inv.docNumber,
          summary: `Mengajukan ulang Invoice ${inv.docNumber} setelah revisi`,
          requestId: req.requestId,
        },
        tx as any
      );

      return nextInv;
    });

    res.json({ success: true, data: updated, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// Upload & Retrieve Supporting Proof Document for Invoice
penerimaanRouter.post('/customer-invoices/:id/proof', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const schema = z.object({
      dataUrl: z.string().min(20, 'File bukti pendukung wajib diunggah.'),
      fileName: z.string().optional(),
    });
    const parsed = schema.parse(req.body);
    const inv = await prisma.customerInvoice.findUnique({ where: { id: req.params.id } });
    if (!inv) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice tidak ditemukan.');

    const saved = await saveInvoiceProofFromDataUrl({
      invoiceId: inv.id,
      docNumber: inv.docNumber,
      dataUrl: parsed.dataUrl,
      fileName: parsed.fileName,
      uploadedById: req.user!.userId,
      uploadedByName: req.user!.fullName,
    });

    await recordAuditLog({
      actorId: req.user!.userId,
      actorName: req.user!.fullName,
      actorRole: req.user!.roleCode,
      action: 'INVOICE_PROOF_UPLOADED',
      module: 'REVENUE',
      entityType: 'CustomerInvoice',
      entityId: inv.id,
      entityCode: inv.docNumber,
      summary: `Mengunggah bukti pendukung (${saved.displayName}) untuk Invoice ${inv.docNumber}`,
      requestId: req.requestId,
    });

    res.status(201).json({ success: true, data: saved, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

penerimaanRouter.get('/customer-invoices/:id/proof', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const { attachment, buffer } = await loadInvoiceProofBinary(req.params.id);
    res.setHeader('Content-Type', attachment.mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${attachment.displayName.replace(/"/g, '')}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// 5. DIRECT RECEIPT WITHOUT INVOICE (WISMA, LAUNDRY, KLINIK, BPJS, INHEALTH)
// ============================================================================
const directReceiptSchema = z.object({
  businessUnitId: z.string().min(1),
  productServiceId: z.string().optional().nullable(),
  customerId: z.string().optional().nullable(),
  receiptType: z.enum(['LANGSUNG', 'KUITANSI', 'KUITANSI_UM', 'TANDA_TERIMA']).default('LANGSUNG'),
  paymentStage: z.enum(['UANG_MUKA', 'TERMIN', 'PELUNASAN']).default('PELUNASAN'),
  paymentDate: z.string().optional(),
  depositDate: z.string().optional(),
  method: z.enum(['BANK_TRANSFER', 'CASH', 'QRIS_SIMULATED', 'VIRTUAL_ACCOUNT_SIMULATED', 'EDC_CARD']).default('BANK_TRANSFER'),
  bankAccountId: z.string().optional().nullable(),
  payerName: z.string().min(2, 'Nama pembayar / unit / pasien wajib diisi.'),
  payerTaxId: z.string().optional(),
  payerAddress: z.string().optional(),
  picName: z.string().optional(),
  subCategory: z.string().optional(),
  activityTitle: z.string().min(3, 'Uraian kegiatan / transaksi wajib diisi.'),
  activityDate: z.string().optional(),
  rincianLabel: z.string().min(2),
  revenueAccountCode: z.string().optional(),
  externalInvoiceNo: z.string().optional(),
  taxScheme: z.enum(['PB1_10', 'PPN12_PMK131', 'PPN12_PPH4_2', 'PPN12_PPH23', 'PPN12_PPH23_15', 'PPH21_5', 'BEBAS_PAJAK']).optional(),
  taxInclusive: z.boolean().default(true),
  taxCollectorProfile: z
    .enum(['FP_040_UMUM', 'FP_020_INSTANSI', 'FP_030_BUMN', 'BADAN_POTONG_PPH', 'INTERNAL_UT'])
    .default('FP_040_UMUM'),
  autoFitTax: z.boolean().optional().default(false),
  grossAmount: z.number().positive('Nominal masuk wajib lebih dari 0.'),
  feeAmount: z.number().nonnegative().default(0),
  overpaymentAmount: z.number().nonnegative().default(0),
  refundBankName: z.string().optional(),
  refundAccountNumber: z.string().optional(),
  refundAccountHolder: z.string().optional(),
  withholdingSlipNo: z.string().optional(),
  taxAlreadyProcessed: z.boolean().default(false),
  referenceNo: z.string().min(2),
  proofImageDataUrl: z.string().optional().nullable(),
  proofFileName: z.string().optional().nullable(),
  notes: z.string().optional(),
});

async function recordSingleDirectReceipt(tx: any, parsed: z.infer<typeof directReceiptSchema>, req: any) {
  const unit = await tx.businessUnit.findUnique({ where: { id: parsed.businessUnitId } });
  if (!unit) throw new AppError(404, 'UNIT_NOT_FOUND', 'Unit bisnis tidak ditemukan.');
  await assertActiveBusinessUnit(tx, unit.id); // FIN-38

  const [prod, customer] = await Promise.all([
    parsed.productServiceId
      ? tx.productService.findUnique({ where: { id: parsed.productServiceId } })
      : Promise.resolve(null),
    parsed.customerId
      ? tx.customer.findUnique({ where: { id: parsed.customerId } })
      : Promise.resolve(null),
  ]);

  const coaCode =
    (parsed.autoFitTax && prod?.revenueAccountCode) ||
    parsed.revenueAccountCode?.trim() ||
    prod?.revenueAccountCode ||
    getDefaultRevenueCoaForUnit(unit.code);
  const taxScheme = parsed.autoFitTax
    ? normalizeTaxScheme(prod?.taxScheme || getDefaultTaxSchemeForCoa(coaCode, unit.code))
    : normalizeTaxScheme(parsed.taxScheme || prod?.taxScheme || getDefaultTaxSchemeForCoa(coaCode, unit.code));
  const taxInclusive = parsed.autoFitTax ? (prod ? prod.taxInclusive !== false : true) : parsed.taxInclusive;
  const collector = parsed.autoFitTax
    ? normalizeCollectorProfile(
        parsed.receiptType === 'TANDA_TERIMA'
          ? 'INTERNAL_UT'
          : customer?.taxCollectorProfile || customer?.organizationType || 'FP_040_UMUM'
      )
    : normalizeCollectorProfile(parsed.taxCollectorProfile);

  const overpayNum = Math.min(parsed.grossAmount, Math.round(parsed.overpaymentAmount || 0));
  const docBrutoBasis = Math.max(0, Math.round(parsed.grossAmount) - overpayNum);

  const tax = computePtnbhRevenueTax({
    amountAfterDiscount: docBrutoBasis,
    taxScheme,
    taxInclusive,
    taxCollectorProfile: collector,
    taxAlreadyProcessed: parsed.taxAlreadyProcessed,
  });

  const payDate = parsed.paymentDate ? new Date(parsed.paymentDate) : new Date();
  const depDate = parsed.depositDate ? new Date(parsed.depositDate) : payDate;
  const grossStr = fromCents(toCents(parsed.grossAmount));
  const feeStr = fromCents(toCents(parsed.feeAmount || 0));
  const netStr = subMoney(grossStr, feeStr);

  // Auto-route Bank Mandiri Final (164-00-2022-999-5) vs Mandiri Kelolaan (164-00-2022-8989 for Klinik/Laundry)
  let bankAccId = parsed.bankAccountId || null;
  if (!bankAccId && parsed.method !== 'CASH') {
    bankAccId = await resolveDefaultPenerimaanBankAccount(tx, unit.code, `${parsed.rincianLabel} ${parsed.activityTitle}`);
  }

  const receiptKind =
    parsed.receiptType === 'LANGSUNG'
      ? 'BH'
      : parsed.receiptType === 'KUITANSI_UM' || parsed.paymentStage === 'UANG_MUKA'
        ? 'KU-UM'
        : parsed.receiptType === 'TANDA_TERIMA'
          ? 'TT'
          : 'KU';
  const receiptNumber = await generateOfficialDocNo(tx, receiptKind, payDate);
  const idempKey = `DIRECT_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const customerIncomplete = customer?.dataComplete === false;
  // Held in PENDING_APPROVAL until Manager Finance approves -> GL journal & BKU posting happen strictly on approval
  const payment = await tx.payment.create({
    data: {
      receiptNumber,
      receiptType: parsed.receiptType,
      customerDataPending: customerIncomplete,
      paymentStage: parsed.paymentStage,
      customerInvoiceId: null,
      businessUnitId: unit.id,
      customerId: parsed.customerId || null,
      bankAccountId: bankAccId,
      paymentDate: payDate,
      depositDate: depDate,
      method: parsed.method,
      payerName: parsed.payerName.trim(),
      payerTaxId: parsed.payerTaxId?.trim() || null,
      payerAddress: parsed.payerAddress?.trim() || null,
      picName: parsed.picName?.trim() || null,
      subCategory: parsed.subCategory?.trim() || (parsed.taxCollectorProfile === 'INTERNAL_UT' ? 'Internal UT' : 'Umum'),
      activityTitle: parsed.activityTitle.trim(),
      activityDate: parsed.activityDate?.trim() || null,
      rincianLabel: parsed.rincianLabel.trim(),
      revenueAccountCode: coaCode,
      externalInvoiceNo: parsed.externalInvoiceNo?.trim() || null,
      taxScheme: tax.taxScheme,
      taxInclusive: tax.taxInclusive,
      taxCollectorProfile: tax.taxCollectorProfile,
      brutoDocumentAmount: fromCents(toCents(tax.brutoDocumentAmount)),
      nilaiJual: fromCents(toCents(tax.nilaiJual)),
      dppPb1: fromCents(toCents(tax.dppPb1)),
      dppPpn: fromCents(toCents(tax.dppPpn)),
      dppPph: fromCents(toCents(tax.dppPph)),
      ppnAmount: fromCents(toCents(tax.ppnAmount)),
      pph42Amount: fromCents(toCents(tax.pph42Amount)),
      pph23Amount: fromCents(toCents(tax.pph23Amount)),
      pph23Rate15Amount: fromCents(toCents(tax.pph23Rate15Amount)),
      pph21Amount: fromCents(toCents(tax.pph21Amount)),
      pb1Amount: fromCents(toCents(tax.pb1Amount)),
      grossAmount: grossStr,
      feeAmount: feeStr,
      netAmount: netStr,
      overpaymentAmount: fromCents(toCents(overpayNum)),
      refundBankName: parsed.refundBankName?.trim() || null,
      refundAccountNumber: parsed.refundAccountNumber?.trim() || null,
      refundAccountHolder: parsed.refundAccountHolder?.trim() || null,
      withholdingSlipNo: parsed.withholdingSlipNo?.trim() || null,
      taxAlreadyProcessed: parsed.taxAlreadyProcessed,
      referenceNo: parsed.referenceNo.trim(),
      idempotencyKey: idempKey,
      status: 'PENDING_APPROVAL',
      approvalStatus: 'PENDING_APPROVAL',
      journalEntryId: null,
      receivedById: req.user!.userId,
      receivedByName: req.user!.fullName,
      notes: parsed.notes?.trim() || null,
    },
    include: { businessUnit: true, bankAccount: true },
  });

  const docKindLabel = paymentShortDocLabel(parsed.receiptType);
  if (!customerIncomplete) {
    await pushNotification(tx, {
      roleCode: REVENUE_APPROVER_ROLE,
      category: 'APPROVAL_REQUIRED',
      title: `${docKindLabel} ${payment.receiptNumber}`,
      message: compactParts([
        `Diajukan ${shortActorName(req.user!.fullName)}`,
        shortUnitCode(unit.code),
        parsed.payerName.trim(),
        formatIdrCompact(grossStr),
      ]),
      severity: 'INFO',
      targetUrl: paymentTabUrl(parsed.receiptType, 'PENDING_APPROVAL'),
      entityType: 'Payment',
      entityId: payment.id,
    });
  }

  await recordAuditLog(
    {
      actorId: req.user!.userId,
      actorName: req.user!.fullName,
      actorRole: req.user!.roleCode,
      action: 'DIRECT_RECEIPT_SUBMITTED',
      module: 'REVENUE',
      entityType: 'Payment',
      entityId: payment.id,
      entityCode: payment.receiptNumber,
      summary: `Mengajukan ${docKindLabel} ${payment.receiptNumber} (${unit.code} - ${parsed.rincianLabel}) sebesar Rp ${Number(grossStr).toLocaleString('id-ID')} untuk persetujuan Bendahara`,
      afterData: { receiptNumber: payment.receiptNumber, gross: grossStr, coaCode, taxScheme: tax.taxScheme, approvalStatus: 'PENDING_APPROVAL' },
      requestId: req.requestId,
    },
    tx as any
  );

  return payment;
}

penerimaanRouter.post('/direct-receipts', requirePermission('payment:create'), async (req, res, next) => {
  try {
    const parsed = directReceiptSchema.parse(req.body);
    if (parsed.receiptType === 'LANGSUNG') {
      // FIN-30: Buku Harian dicatat per sumber bayar dengan status Draft lewat /revenue/daily-revenues.
      throw new AppError(400, 'USE_DAILY_REVENUE', 'Pendapatan harian dicatat lewat menu Input Pendapatan Harian (rincian per sumber bayar).');
    }
    enforceUnitScope(req.user, parsed.businessUnitId);

    const payment = await prisma.$transaction((tx) => recordSingleDirectReceipt(tx, parsed, req));

    let paymentProof: any = null;
    if (parsed.proofImageDataUrl && parsed.proofImageDataUrl.trim()) {
      paymentProof = await savePaymentProofFromDataUrl({
        paymentId: payment.id,
        receiptNumber: payment.receiptNumber,
        dataUrl: parsed.proofImageDataUrl,
        fileName: parsed.proofFileName || undefined,
        uploadedById: req.user!.userId,
        uploadedByName: req.user!.fullName,
      });
    }

    res.status(201).json({
      success: true,
      data: {
        ...payment,
        grossAmount: Number(payment.grossAmount),
        feeAmount: Number(payment.feeAmount),
        netAmount: Number(payment.netAmount),
        brutoDocumentAmount: Number(payment.brutoDocumentAmount),
        ppnAmount: Number(payment.ppnAmount),
        pph42Amount: Number(payment.pph42Amount),
        pph23Amount: Number(payment.pph23Amount),
        pb1Amount: Number(payment.pb1Amount),
        overpaymentAmount: Number(payment.overpaymentAmount),
        paymentProof,
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

// FIN-30: import CSV Buku Harian dipindah ke POST /revenue/daily-revenues/import-csv (menghasilkan Draft per sumber).

penerimaanRouter.post('/payments/:id/issue-receipt', requirePermission('payment:create'), async (req, res, next) => {
  try {
    const schema = z.object({
      receiptType: z.enum(['KUITANSI', 'KUITANSI_UM']).default('KUITANSI'),
    });
    const parsed = schema.parse(req.body || {});
    const existing = await prisma.payment.findUnique({
      where: { id: req.params.id },
      include: { businessUnit: true, bankAccount: true, customer: true, customerInvoice: { include: { customer: true } } },
    });
    if (!existing) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Data Buku Harian tidak ditemukan.');
    enforceUnitScope(req.user, existing.businessUnitId);
    if (existing.status === 'VOID') {
      throw new AppError(400, 'PAYMENT_VOID', 'Transaksi yang sudah dibatalkan tidak dapat diterbitkan Kwitansi.');
    }
    if (existing.approvalStatus === 'DRAFT') {
      throw new AppError(409, 'PAYMENT_DRAFT', 'Catatan masih Draft. Kirim catatan dulu sebelum menerbitkan Kwitansi.');
    }
    // Pendapatan harian: Kwitansi terbit begitu catatan Final (otomatis saat finalisasi), termasuk DP dan termin.
    if (existing.revenueType && existing.approvalStatus !== 'APPROVED') {
      throw new AppError(409, 'RECEIPT_NOT_SETTLED', 'Kwitansi baru bisa dibuat setelah pendapatan Final.');
    }
    const receiptType = parsed.receiptType;
    if (existing.receiptType === 'KUITANSI' || existing.receiptType === 'KUITANSI_UM' || existing.kwitansiNumber) {
      throw new AppError(409, 'RECEIPT_ALREADY_ISSUED', `Kwitansi resmi (${existing.kwitansiNumber || existing.receiptNumber}) sudah pernah diterbitkan untuk transaksi ini.`);
    }
    // Pendapatan harian Final sebelum Kwitansi otomatis berlaku: terbitkan dengan nomor sendiri, nomor BH tetap.
    if (existing.revenueType) {
      const issued = await prisma.$transaction(async (tx) => {
        const row = await issueDailyKwitansi(tx, existing);
        await recordAuditLog(
          {
            actorId: req.user!.userId,
            actorName: req.user!.fullName,
            actorRole: req.user!.roleCode,
            action: 'RECEIPT_ISSUED_FROM_BUKU_HARIAN',
            module: 'REVENUE',
            entityType: 'Payment',
            entityId: row.id,
            entityCode: row.kwitansiNumber || row.receiptNumber,
            summary: `Menerbitkan Kwitansi ${row.kwitansiNumber} untuk Buku Harian ${row.receiptNumber}`,
            afterData: { kwitansiNumber: row.kwitansiNumber, kwitansiType: row.kwitansiType },
          },
          tx as typeof prisma
        );
        return row;
      });
      return res.json({ success: true, data: issued, meta: { requestId: req.requestId } });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const kind = receiptType === 'KUITANSI_UM' ? 'KU-UM' : 'KU';
      const newReceiptNo = await generateOfficialDocNo(tx, kind, existing.paymentDate || new Date());
      const nextStage = receiptType === 'KUITANSI_UM' ? 'UANG_MUKA' : 'PELUNASAN';
      const row = await tx.payment.update({
        where: { id: existing.id },
        data: {
          receiptNumber: newReceiptNo,
          receiptType,
          paymentStage: nextStage,
        },
        include: { businessUnit: true, bankAccount: true },
      });

      const customerIncomplete =
        Boolean(existing.customerDataPending) ||
        existing.customer?.dataComplete === false ||
        existing.customerInvoice?.customer?.dataComplete === false;
      if (row.approvalStatus === 'PENDING_APPROVAL' && !customerIncomplete) {
        const docLabel = paymentShortDocLabel(receiptType);
        await pushNotification(tx, {
          roleCode: REVENUE_APPROVER_ROLE,
          category: 'APPROVAL_REQUIRED',
          title: `${docLabel} ${row.receiptNumber}`,
          message: compactParts([
            `Diajukan ${shortActorName(req.user!.fullName)}`,
            shortUnitCode(row.businessUnit?.code),
            row.payerName || 'Pelanggan',
            formatIdrCompact(row.grossAmount),
          ]),
          severity: 'INFO',
          targetUrl: paymentTabUrl(receiptType, 'PENDING_APPROVAL'),
          entityType: 'Payment',
          entityId: row.id,
          supersedePending: true,
        });
      }

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'RECEIPT_ISSUED_FROM_BUKU_HARIAN',
          module: 'REVENUE',
          entityType: 'Payment',
          entityId: row.id,
          entityCode: row.receiptNumber,
          summary: `Menerbitkan ${receiptType === 'KUITANSI_UM' ? 'Kwitansi Uang Muka (DP)' : 'Kwitansi Pelunasan'} ${row.receiptNumber} dari catatan Buku Harian ${existing.receiptNumber}`,
          beforeData: { receiptNumber: existing.receiptNumber, receiptType: existing.receiptType, paymentStage: existing.paymentStage },
          afterData: { receiptNumber: row.receiptNumber, receiptType: row.receiptType, paymentStage: row.paymentStage },
          requestId: req.requestId,
        },
        tx as any
      );
      return row;
    });

    res.json({
      success: true,
      data: {
        ...updated,
        grossAmount: Number(updated.grossAmount),
        feeAmount: Number(updated.feeAmount),
        netAmount: Number(updated.netAmount),
        brutoDocumentAmount: Number(updated.brutoDocumentAmount),
        ppnAmount: Number(updated.ppnAmount),
        pph42Amount: Number(updated.pph42Amount),
        pph23Amount: Number(updated.pph23Amount),
        pb1Amount: Number(updated.pb1Amount),
        overpaymentAmount: Number(updated.overpaymentAmount),
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

// Toggle taxAlreadyProcessed (Tampungan/Kelolaan), withholdingSlipNo (Bukti Potong), refund bank details, or depositDate
penerimaanRouter.patch('/payments/:id/tax-meta', async (req, res, next) => {
  try {
    const perms = req.user?.permissions || [];
    if (!perms.includes('*') && !perms.includes('payment:create') && !perms.includes('accounting:manage')) {
      throw new AppError(403, 'FORBIDDEN_PERMISSION', 'Akses ditolak. Memerlukan izin payment:create atau accounting:manage.');
    }
    const schema = z.object({
      taxAlreadyProcessed: z.boolean().optional(),
      withholdingSlipNo: z.string().nullable().optional(),
      depositDate: z.string().nullable().optional(),
      overpaymentAmount: z.number().nonnegative().optional(),
      refundBankName: z.string().nullable().optional(),
      refundAccountNumber: z.string().nullable().optional(),
      refundAccountHolder: z.string().nullable().optional(),
      notes: z.string().nullable().optional(),
    });
    const parsed = schema.parse(req.body);
    const existing = await prisma.payment.findUnique({
      where: { id: req.params.id },
      include: { customer: true, customerInvoice: { include: { customer: true } } },
    });
    if (!existing) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Data penerimaan tidak ditemukan.');

    const updated = await prisma.payment.update({
      where: { id: existing.id },
      data: {
        ...(parsed.taxAlreadyProcessed !== undefined ? { taxAlreadyProcessed: parsed.taxAlreadyProcessed } : {}),
        ...(parsed.withholdingSlipNo !== undefined ? { withholdingSlipNo: parsed.withholdingSlipNo?.trim() || null } : {}),
        ...(parsed.depositDate !== undefined ? { depositDate: parsed.depositDate ? new Date(parsed.depositDate) : null } : {}),
        ...(parsed.overpaymentAmount !== undefined ? { overpaymentAmount: fromCents(toCents(parsed.overpaymentAmount)) } : {}),
        ...(parsed.refundBankName !== undefined ? { refundBankName: parsed.refundBankName?.trim() || null } : {}),
        ...(parsed.refundAccountNumber !== undefined ? { refundAccountNumber: parsed.refundAccountNumber?.trim() || null } : {}),
        ...(parsed.refundAccountHolder !== undefined ? { refundAccountHolder: parsed.refundAccountHolder?.trim() || null } : {}),
        ...(parsed.notes !== undefined ? { notes: parsed.notes?.trim() || null } : {}),
      },
    });
    res.json({ success: true, data: updated, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// 5B. APPROVAL, REMINDER, REJECT, RESUBMIT & VOID FOR PAYMENTS (KWITANSI / TT)
// ============================================================================
penerimaanRouter.post('/payments/:id/approve', requirePermission('payment:approve'), async (req, res, next) => {
  try {
    const payment = await prisma.payment.findUnique({
      where: { id: req.params.id },
      include: {
        businessUnit: true,
        bankAccount: true,
        customer: true,
        customerInvoice: { include: { customer: true, businessUnit: true } },
      },
    });
    if (!payment) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Data penerimaan tidak ditemukan.');
    if (payment.revenueType) {
      // FIN-34: catatan pendapatan harian memakai verifikasi dua level di /revenue/daily-revenues.
      throw new AppError(409, 'USE_DAILY_REVENUE_VERIFICATION', `Dokumen ${payment.receiptNumber} diverifikasi lewat menu Pendapatan Harian (Manager Unit lalu Bendahara).`);
    }
    if (payment.status === 'VOID') {
      throw new AppError(409, 'PAYMENT_VOIDED', `Dokumen ${payment.receiptNumber} sudah dibatalkan.`);
    }
    if (payment.approvalStatus === 'APPROVED' && payment.status === 'CONFIRMED') {
      throw new AppError(409, 'ALREADY_APPROVED', `Dokumen ${payment.receiptNumber} sudah disetujui sebelumnya.`);
    }
    if (payment.approvalStatus !== 'PENDING_APPROVAL') {
      throw new AppError(409, 'INVALID_APPROVAL_STATE', `Dokumen ${payment.receiptNumber} berstatus ${payment.approvalStatus}. Ajukan ulang terlebih dahulu sebelum disetujui.`);
    }
    if (payment.customerDataPending || payment.customer?.dataComplete === false || payment.customerInvoice?.customer?.dataComplete === false) {
      throw new AppError(
        409,
        'CUSTOMER_DATA_INCOMPLETE',
        'Data pelanggan belum lengkap. Lengkapi data pelanggan terlebih dahulu sebelum dokumen disetujui Bendahara.'
      );
    }

    const updated = await prisma.$transaction(async (tx) => {
      let journalId = payment.journalEntryId;

      if (!payment.customerInvoiceId) {
        // Direct receipt (Kwitansi / Tanda Terima tanpa Invoice)
        const journal = await postDirectReceiptJournal(tx, payment, {
          userId: req.user!.userId,
          fullName: req.user!.fullName,
        });
        journalId = journal.id;
      } else {
        // Payment settling an approved CustomerInvoice
        const inv = await tx.customerInvoice.findUnique({
          where: { id: payment.customerInvoiceId },
          include: { customer: true, businessUnit: true },
        });
        if (!inv) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice terkait pembayaran ini tidak ditemukan.');
        if (inv.status === 'VOID') {
          throw new AppError(409, 'INVOICE_VOIDED', `Invoice ${inv.docNumber} sudah HANGUS sehingga pembayaran tidak dapat disetujui.`);
        }
        if (inv.approvalStatus !== 'APPROVED') {
          throw new AppError(409, 'INVOICE_NOT_APPROVED', `Invoice ${inv.docNumber} belum disetujui Bendahara.`);
        }

        const gross = fromCents(toCents(payment.grossAmount));
        const fee = fromCents(toCents(payment.feeAmount));
        const net = fromCents(toCents(payment.netAmount));
        const storedOverpay = fromCents(toCents(payment.overpaymentAmount || 0));
        let appliedToInvoice = subMoney(gross, storedOverpay);
        let overpayment = storedOverpay;

        if (toCents(appliedToInvoice) > toCents(inv.balanceDue)) {
          appliedToInvoice = fromCents(toCents(inv.balanceDue));
          overpayment = subMoney(gross, appliedToInvoice);
        }

        const newPaid = addMoney(inv.paidAmount, appliedToInvoice);
        const newBalance = subMoney(inv.totalAmount, newPaid);
        const newInvoiceStatus = toCents(newBalance) === 0n ? 'PAID' : 'PARTIALLY_PAID';

        await tx.customerInvoice.update({
          where: { id: inv.id },
          data: {
            paidAmount: newPaid,
            balanceDue: newBalance,
            status: newInvoiceStatus,
          },
        });

        if (inv.salesOrderId) {
          await tx.salesOrder.update({
            where: { id: inv.salesOrderId },
            data: { status: newInvoiceStatus },
          });
        }

        if (payment.method === 'CASH' && payment.cashierSessionId) {
          const session = await tx.cashierSession.findUnique({ where: { id: payment.cashierSessionId } });
          if (session && session.status === 'OPEN') {
            const nextCashIn = addMoney(session.totalCashIn, net);
            const nextTheoretical = subMoney(addMoney(session.openingFloat, nextCashIn), session.totalCashOut);
            await tx.cashierSession.update({
              where: { id: session.id },
              data: { totalCashIn: nextCashIn, theoreticalBalance: nextTheoretical },
            });
          }
        }

        const cashOrBankCoa =
          payment.method === 'CASH'
            ? await resolveSafeCoa(tx, '110101010100', '1-1110')
            : await resolveSafeCoa(tx, '110102010100', '1-1120');
        const arCoa = await resolveSafeCoa(tx, '110302030100', '1-1210');
        const feeCoa = await resolveSafeCoa(tx, '590101010300', '5-1500');
        const overpayCoa = await resolveSafeCoa(tx, '210101010200', '210301010200');

        const journalLines: Array<{ accountCode: string; description: string; debit: string; credit: string }> = [
          {
            accountCode: cashOrBankCoa,
            description: `Penerimaan bersih pembayaran ${inv.docNumber} (${payment.method})`,
            debit: net,
            credit: '0.00',
          },
        ];
        if (toCents(appliedToInvoice) > 0n) {
          journalLines.push({
            accountCode: arCoa,
            description: `Pelunasan piutang ${inv.docNumber} (${inv.customer.name})`,
            debit: '0.00',
            credit: appliedToInvoice,
          });
        }
        if (toCents(fee) > 0n) {
          journalLines.push({
            accountCode: feeCoa,
            description: `Potongan merchant/provider fee atas pembayaran ${inv.docNumber}`,
            debit: fee,
            credit: '0.00',
          });
        }
        if (toCents(overpayment) > 0n) {
          journalLines.push({
            accountCode: overpayCoa,
            description: `Kelebihan bayar / pengembalian dana atas ${inv.docNumber} (${inv.customer.name})`,
            debit: '0.00',
            credit: overpayment,
          });
        }

        const journal = await createOrGetBalancedJournal(
          {
            entryDate: new Date(payment.paymentDate),
            businessUnitId: inv.businessUnitId,
            sourceType: 'PAYMENT',
            sourceId: inv.id,
            sourceDocNumber: inv.docNumber,
            idempotencyKey: `PAYMENT_APPROVE_JRN_${payment.id}`,
            description: `Penerimaan Pembayaran Invoice ${inv.docNumber} dari ${inv.customer.name} (${payment.receiptNumber})`,
            createdById: req.user!.userId,
            createdByName: req.user!.fullName,
            lines: journalLines,
          },
          tx
        );
        journalId = journal.id;

        if (overpayment !== storedOverpay) {
          await tx.payment.update({
            where: { id: payment.id },
            data: { overpaymentAmount: overpayment },
          });
        }
      }

      const nextPay = await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: 'CONFIRMED',
          approvalStatus: 'APPROVED',
          approvedById: req.user!.userId,
          approvedByName: req.user!.fullName,
          approvedAt: new Date(),
          rejectedById: null,
          rejectedByName: null,
          rejectedAt: null,
          rejectionReason: null,
          journalEntryId: journalId,
        },
        include: { businessUnit: true, bankAccount: true, customerInvoice: true },
      });

      await resolveEntityNotifications(tx, 'Payment', payment.id);

      const docLabel = paymentShortDocLabel(payment.receiptType);
      if (payment.receivedById && payment.receivedById !== req.user!.userId) {
        await pushNotification(tx, {
          userId: payment.receivedById,
          category: 'APPROVAL_APPROVED',
          title: `${docLabel} ${payment.receiptNumber}`,
          message: compactParts([
            `Disetujui ${shortActorName(req.user!.fullName)}`,
            payment.payerName || 'Pelanggan',
            formatIdrCompact(payment.grossAmount),
            payment.receiptType === 'LANGSUNG' ? 'Tercatat di BKU.' : 'Siap dicetak.',
          ]),
          severity: 'INFO',
          targetUrl: paymentTabUrl(payment.receiptType),
          entityType: 'Payment',
          entityId: payment.id,
        });
      }

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'PAYMENT_APPROVED',
          module: 'REVENUE',
          entityType: 'Payment',
          entityId: payment.id,
          entityCode: payment.receiptNumber,
          summary: `Menyetujui penerbitan ${docLabel} ${payment.receiptNumber} (${payment.payerName || 'Pelanggan'}) sebesar Rp ${Number(payment.grossAmount).toLocaleString('id-ID')}`,
          afterData: { status: 'CONFIRMED', approvalStatus: 'APPROVED', journalEntryId: journalId },
          requestId: req.requestId,
        },
        tx as any
      );

      return nextPay;
    });

    res.json({
      success: true,
      data: {
        ...updated,
        grossAmount: Number(updated.grossAmount),
        feeAmount: Number(updated.feeAmount),
        netAmount: Number(updated.netAmount),
        overpaymentAmount: Number(updated.overpaymentAmount),
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

penerimaanRouter.post('/payments/:id/reject', requirePermission('payment:approve'), async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 4) {
      throw new AppError(400, 'REJECT_REASON_REQUIRED', 'Catatan alasan revisi / penolakan wajib diisi minimal 4 karakter.');
    }
    const payment = await prisma.payment.findUnique({ where: { id: req.params.id } });
    if (!payment) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Data penerimaan tidak ditemukan.');
    if (payment.revenueType) {
      // FIN-34: catatan pendapatan harian memakai verifikasi dua level di /revenue/daily-revenues.
      throw new AppError(409, 'USE_DAILY_REVENUE_VERIFICATION', `Dokumen ${payment.receiptNumber} diverifikasi lewat menu Pendapatan Harian (Manager Unit lalu Bendahara).`);
    }
    if (payment.approvalStatus !== 'PENDING_APPROVAL') {
      throw new AppError(409, 'INVALID_APPROVAL_STATE', `Dokumen ${payment.receiptNumber} tidak sedang menunggu approval.`);
    }

    const updated = await prisma.$transaction(async (tx) => {
      const nextPay = await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: 'REJECTED',
          approvalStatus: 'REJECTED',
          rejectedById: req.user!.userId,
          rejectedByName: req.user!.fullName,
          rejectedAt: new Date(),
          rejectionReason: reason,
        },
      });

      await resolveEntityNotifications(tx, 'Payment', payment.id);

      const docLabel = paymentShortDocLabel(payment.receiptType);
      if (payment.receivedById && payment.receivedById !== req.user!.userId) {
        await pushNotification(tx, {
          userId: payment.receivedById,
          category: 'REVISION_REQUIRED',
          title: `${docLabel} ${payment.receiptNumber}`,
          message: `${shortActorName(req.user!.fullName)}: "${reason}"`,
          severity: 'WARNING',
          targetUrl: paymentTabUrl(payment.receiptType, 'REJECTED'),
          entityType: 'Payment',
          entityId: payment.id,
        });
      }

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'PAYMENT_REJECTED',
          module: 'REVENUE',
          entityType: 'Payment',
          entityId: payment.id,
          entityCode: payment.receiptNumber,
          summary: `Meminta revisi ${docLabel} ${payment.receiptNumber}: ${reason}`,
          afterData: { status: 'REJECTED', approvalStatus: 'REJECTED', rejectionReason: reason },
          requestId: req.requestId,
        },
        tx as any
      );

      return nextPay;
    });

    res.json({ success: true, data: updated, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

penerimaanRouter.post('/payments/:id/remind', async (req, res, next) => {
  try {
    const perms = req.user?.permissions || [];
    if (perms.includes('payment:approve') && !perms.includes('*')) {
      throw new AppError(
        400,
        'APPROVER_CANNOT_REMIND_SELF',
        'Sebagai Bendahara, Anda dapat langsung menyetujui atau meminta revisi tanpa perlu mengirim pengingat ke diri sendiri.'
      );
    }
    if (!perms.includes('*') && !perms.includes('payment:create') && !perms.includes('revenue:create')) {
      throw new AppError(403, 'FORBIDDEN_PERMISSION', 'Akses ditolak. Memerlukan izin input penerimaan untuk mengirim pengingat.');
    }
    const payment = await prisma.payment.findUnique({
      where: { id: req.params.id },
      include: { businessUnit: true, customer: true, customerInvoice: { include: { customer: true } } },
    });
    if (!payment) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Data penerimaan tidak ditemukan.');
    if (payment.approvalStatus !== 'PENDING_APPROVAL') {
      throw new AppError(409, 'NOT_PENDING_APPROVAL', `Dokumen ${payment.receiptNumber} tidak sedang menunggu persetujuan.`);
    }
    if (payment.customerDataPending || payment.customer?.dataComplete === false || payment.customerInvoice?.customer?.dataComplete === false) {
      throw new AppError(
        409,
        'CUSTOMER_DATA_INCOMPLETE',
        'Data pelanggan belum lengkap. Lengkapi data pelanggan dulu supaya dokumen diserahkan ke Bendahara.'
      );
    }
    if (payment.lastRemindedAt) {
      const elapsed = Date.now() - payment.lastRemindedAt.getTime();
      if (elapsed < REMIND_COOLDOWN_MS) {
        const waitSec = Math.ceil((REMIND_COOLDOWN_MS - elapsed) / 1000);
        throw new AppError(429, 'REMIND_COOLDOWN', `Pengingat baru saja dikirim. Tunggu ${waitSec} detik sebelum mengingatkan kembali.`);
      }
    }

    const note = typeof req.body?.note === 'string' && req.body.note.trim() ? req.body.note.trim() : null;
    const docLabel = paymentShortDocLabel(payment.receiptType);

    const updated = await prisma.$transaction(async (tx) => {
      const nextPay = await tx.payment.update({
        where: { id: payment.id },
        data: {
          lastRemindedAt: new Date(),
          reminderCount: { increment: 1 },
        },
      });

      await pushNotification(tx, {
        roleCode: REVENUE_APPROVER_ROLE,
        category: 'APPROVAL_REMINDER',
        title: `${docLabel} ${payment.receiptNumber}`,
        message: compactParts([
          `${shortActorName(req.user!.fullName)} mengingatkan (${nextPay.reminderCount}x)`,
          shortUnitCode(payment.businessUnit?.code),
          payment.payerName || 'Pelanggan',
          formatIdrCompact(payment.grossAmount),
          note,
        ]),
        severity: 'WARNING',
        targetUrl: paymentTabUrl(payment.receiptType, 'PENDING_APPROVAL'),
        entityType: 'Payment',
        entityId: payment.id,
        supersedePending: true,
      });

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'PAYMENT_REMINDED',
          module: 'REVENUE',
          entityType: 'Payment',
          entityId: payment.id,
          entityCode: payment.receiptNumber,
          summary: `Mengirim pengingat ke-${nextPay.reminderCount} kepada Bendahara untuk approval ${docLabel} ${payment.receiptNumber}`,
          requestId: req.requestId,
        },
        tx as any
      );

      return nextPay;
    });

    res.json({ success: true, data: updated, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

penerimaanRouter.post('/payments/:id/resubmit', requirePermission('payment:create'), async (req, res, next) => {
  try {
    const schema = z.object({
      payerName: z.string().min(2).optional(),
      activityTitle: z.string().min(3).optional(),
      activityDate: z.string().nullable().optional(),
      rincianLabel: z.string().min(2).optional(),
      revenueAccountCode: z.string().min(4).optional(),
      grossAmount: z.number().positive().optional(),
      taxScheme: z.enum(['PB1_10', 'PPN12_PMK131', 'PPN12_PPH4_2', 'PPN12_PPH23', 'PPN12_PPH23_15', 'PPH21_5', 'BEBAS_PAJAK']).optional(),
      taxCollectorProfile: z.enum(['FP_040_UMUM', 'FP_020_INSTANSI', 'FP_030_BUMN', 'BADAN_POTONG_PPH', 'INTERNAL_UT']).optional(),
      taxInclusive: z.boolean().optional(),
      notes: z.string().nullable().optional(),
    });
    const parsed = schema.parse(req.body || {});
    const existing = await prisma.payment.findUnique({
      where: { id: req.params.id },
      include: { customer: true, customerInvoice: { include: { customer: true } } },
    });
    if (!existing) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Data penerimaan tidak ditemukan.');
    if (existing.approvalStatus !== 'REJECTED') {
      throw new AppError(409, 'NOT_REJECTED', 'Hanya transaksi berstatus Perlu Revisi yang dapat diajukan ulang.');
    }

    const nextGross = parsed.grossAmount !== undefined ? parsed.grossAmount : Number(existing.grossAmount);
    const feeNum = Number(existing.feeAmount || 0);
    const overpayNum = Math.min(nextGross, Math.round(Number(existing.overpaymentAmount || 0)));
    const nextScheme = normalizeTaxScheme(parsed.taxScheme || existing.taxScheme);
    const nextCollector = normalizeCollectorProfile(parsed.taxCollectorProfile || existing.taxCollectorProfile);
    const nextInclusive = parsed.taxInclusive !== undefined ? parsed.taxInclusive : existing.taxInclusive !== false;
    const tax = computePtnbhRevenueTax({
      amountAfterDiscount: Math.max(0, Math.round(nextGross) - overpayNum),
      taxScheme: nextScheme,
      taxInclusive: nextInclusive,
      taxCollectorProfile: nextCollector,
      taxAlreadyProcessed: existing.taxAlreadyProcessed,
    });

    const updated = await prisma.$transaction(async (tx) => {
      const nextPay = await tx.payment.update({
        where: { id: existing.id },
        data: {
          ...(parsed.payerName ? { payerName: parsed.payerName.trim() } : {}),
          ...(parsed.activityTitle ? { activityTitle: parsed.activityTitle.trim() } : {}),
          ...(parsed.activityDate !== undefined ? { activityDate: parsed.activityDate?.trim() || null } : {}),
          ...(parsed.rincianLabel ? { rincianLabel: parsed.rincianLabel.trim() } : {}),
          ...(parsed.revenueAccountCode ? { revenueAccountCode: parsed.revenueAccountCode.trim() } : {}),
          ...(parsed.notes !== undefined ? { notes: parsed.notes?.trim() || null } : {}),
          grossAmount: fromCents(toCents(nextGross)),
          netAmount: subMoney(fromCents(toCents(nextGross)), fromCents(toCents(feeNum))),
          taxScheme: tax.taxScheme,
          taxInclusive: tax.taxInclusive,
          taxCollectorProfile: tax.taxCollectorProfile,
          brutoDocumentAmount: fromCents(toCents(tax.brutoDocumentAmount)),
          nilaiJual: fromCents(toCents(tax.nilaiJual)),
          dppPb1: fromCents(toCents(tax.dppPb1)),
          dppPpn: fromCents(toCents(tax.dppPpn)),
          dppPph: fromCents(toCents(tax.dppPph)),
          ppnAmount: fromCents(toCents(tax.ppnAmount)),
          pph42Amount: fromCents(toCents(tax.pph42Amount)),
          pph23Amount: fromCents(toCents(tax.pph23Amount)),
          pph23Rate15Amount: fromCents(toCents(tax.pph23Rate15Amount)),
          pph21Amount: fromCents(toCents(tax.pph21Amount)),
          pb1Amount: fromCents(toCents(tax.pb1Amount)),
          status: 'PENDING_APPROVAL',
          approvalStatus: 'PENDING_APPROVAL',
          rejectedById: null,
          rejectedByName: null,
          rejectedAt: null,
          rejectionReason: null,
        },
      });

      const docLabel = paymentShortDocLabel(existing.receiptType);
      const customerIncomplete =
        Boolean(existing.customerDataPending) ||
        existing.customer?.dataComplete === false ||
        existing.customerInvoice?.customer?.dataComplete === false;
      if (!customerIncomplete) {
        await pushNotification(tx, {
          roleCode: REVENUE_APPROVER_ROLE,
          category: 'APPROVAL_RESUBMIT',
          title: `${docLabel} ${existing.receiptNumber}`,
          message: compactParts([
            `Diajukan ulang ${shortActorName(req.user!.fullName)}`,
            nextPay.payerName || 'Pelanggan',
            formatIdrCompact(nextPay.grossAmount),
          ]),
          severity: 'INFO',
          targetUrl: paymentTabUrl(existing.receiptType, 'PENDING_APPROVAL'),
          entityType: 'Payment',
          entityId: existing.id,
          supersedePending: true,
        });
      }

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'PAYMENT_RESUBMITTED',
          module: 'REVENUE',
          entityType: 'Payment',
          entityId: existing.id,
          entityCode: existing.receiptNumber,
          summary: `Mengajukan ulang ${docLabel} ${existing.receiptNumber} setelah revisi`,
          requestId: req.requestId,
        },
        tx as any
      );

      return nextPay;
    });

    res.json({ success: true, data: updated, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

penerimaanRouter.post('/payments/:id/void', async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 4) {
      throw new AppError(400, 'VOID_REASON_REQUIRED', 'Alasan pembatalan dokumen wajib diisi minimal 4 karakter.');
    }
    const payment = await prisma.payment.findUnique({
      where: { id: req.params.id },
      include: { customerInvoice: true },
    });
    if (!payment) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Data penerimaan tidak ditemukan.');
    if (payment.status === 'VOID') {
      throw new AppError(409, 'ALREADY_VOID', `Dokumen ${payment.receiptNumber} sudah dibatalkan.`);
    }

    const perms = req.user?.permissions || [];
    const isApprover = perms.includes('*') || perms.includes('payment:approve');
    const isCreatorPerm = perms.includes('*') || perms.includes('payment:create');

    if (payment.status === 'CONFIRMED' && !isApprover) {
      throw new AppError(403, 'FORBIDDEN_PERMISSION', 'Pembatalan dokumen yang sudah disetujui hanya dapat dilakukan oleh Bendahara.');
    }
    if (!isCreatorPerm && !isApprover) {
      throw new AppError(403, 'FORBIDDEN_PERMISSION', 'Anda tidak memiliki izin untuk membatalkan transaksi ini.');
    }

    const matchedLine = await prisma.bankStatementLine.findFirst({
      where: { matchedEntityType: 'Payment', matchedEntityId: payment.id, matchStatus: 'MATCHED' },
      include: { statementImport: true },
    });
    if (matchedLine?.statementImport?.status === 'FINALIZED') {
      throw new AppError(409, 'RECONCILIATION_FINALIZED', `Dokumen ${payment.receiptNumber} sudah difinalisasi pada rekonsiliasi bank ${matchedLine.statementImport.importNumber} dan tidak dapat dibatalkan.`);
    }

    const updated = await prisma.$transaction(async (tx) => {
      // Unmatch non-finalized bank line if any
      if (matchedLine) {
        await tx.bankStatementLine.update({
          where: { id: matchedLine.id },
          data: { matchStatus: 'UNMATCHED', matchedEntityType: null, matchedEntityId: null, matchedDocNumber: null, reconciledAt: null },
        });
      }

      // Reverse GL journal if already posted
      if (payment.journalEntryId) {
        const origJournal = await tx.journalEntry.findUnique({
          where: { id: payment.journalEntryId },
          include: { lines: true },
        });
        if (origJournal && origJournal.status === 'POSTED' && origJournal.lines.length > 0) {
          await createOrGetBalancedJournal(
            {
              entryDate: new Date(),
              businessUnitId: origJournal.businessUnitId,
              sourceType: 'PAYMENT_VOID',
              sourceId: payment.id,
              sourceDocNumber: payment.receiptNumber,
              idempotencyKey: `PAYMENT_VOID_${payment.id}`,
              description: `Jurnal Pembalik Pembatalan ${payment.receiptNumber}: ${reason}`,
              createdById: req.user!.userId,
              createdByName: req.user!.fullName,
              lines: origJournal.lines.map((l) => ({
                accountCode: l.accountCode,
                costCenterId: l.costCenterId,
                description: `Pembalik Batal ${payment.receiptNumber}: ${l.description}`,
                debit: l.credit.toString(),
                credit: l.debit.toString(),
              })),
            },
            tx
          );
        }
      }

      // Restore invoice balance if this confirmed payment had settled an invoice
      if (payment.status === 'CONFIRMED' && payment.customerInvoiceId && payment.customerInvoice) {
        const applied = subMoney(fromCents(toCents(payment.grossAmount)), fromCents(toCents(payment.overpaymentAmount || 0)));
        const restoredPaidCents = toCents(payment.customerInvoice.paidAmount) - toCents(applied);
        const safePaid = fromCents(restoredPaidCents > 0n ? restoredPaidCents : 0n);
        const safeBalance = subMoney(payment.customerInvoice.totalAmount, safePaid);
        await tx.customerInvoice.update({
          where: { id: payment.customerInvoiceId },
          data: {
            paidAmount: safePaid,
            balanceDue: safeBalance,
            status: toCents(safePaid) === 0n ? 'ISSUED' : 'PARTIALLY_PAID',
          },
        });
      }

      const nextPay = await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: 'VOID',
          voidReason: reason,
          voidedAt: new Date(),
        },
      });

      await resolveEntityNotifications(tx, 'Payment', payment.id);

      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'PAYMENT_VOIDED',
          module: 'REVENUE',
          entityType: 'Payment',
          entityId: payment.id,
          entityCode: payment.receiptNumber,
          summary: `Membatalkan dokumen ${payment.receiptNumber} (${payment.payerName || 'Pelanggan'}). Alasan: ${reason}`,
          afterData: { status: 'VOID', voidReason: reason },
          requestId: req.requestId,
        },
        tx as any
      );

      return nextPay;
    });

    res.json({ success: true, data: updated, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// Upload or replace Payment Proof (image/PDF) for any Buku Harian payment
penerimaanRouter.post('/payments/:id/proof', requirePermission('payment:create'), async (req, res, next) => {
  try {
    const schema = z.object({
      dataUrl: z.string().min(20, 'File bukti pembayaran wajib diunggah.'),
      fileName: z.string().optional(),
    });
    const parsed = schema.parse(req.body);
    const payment = await prisma.payment.findUnique({ where: { id: req.params.id } });
    if (!payment) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Data penerimaan tidak ditemukan.');

    const saved = await savePaymentProofFromDataUrl({
      paymentId: payment.id,
      receiptNumber: payment.receiptNumber,
      dataUrl: parsed.dataUrl,
      fileName: parsed.fileName,
      uploadedById: req.user!.userId,
      uploadedByName: req.user!.fullName,
    });

    await recordAuditLog({
      actorId: req.user!.userId,
      actorName: req.user!.fullName,
      actorRole: req.user!.roleCode,
      action: 'PAYMENT_PROOF_UPLOADED',
      module: 'REVENUE',
      entityType: 'Payment',
      entityId: payment.id,
      entityCode: payment.receiptNumber,
      summary: `Mengunggah bukti pembayaran (${saved.displayName}) untuk ${payment.receiptNumber}`,
      requestId: req.requestId,
    });

    res.status(201).json({ success: true, data: saved, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// Retrieve Payment Proof binary (JWT protected)
penerimaanRouter.get('/payments/:id/proof', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const { attachment, buffer } = await loadPaymentProofBinary(req.params.id);
    res.setHeader('Content-Type', attachment.mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${attachment.displayName.replace(/"/g, '')}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// 6. SHARED HELPER FOR BUKU HARIAN & PERINCIAN PAJAK + BKU + SURAT PENARIKAN
// ============================================================================
/**
 * Semua jenis jurnal yang dibuat alur Pendapatan, untuk Pembukuan > Jurnal Umum.
 * Pelunasan invoice dari Buku Harian, penyesuaian selisih rekonsiliasi, pembatalan, dan refund
 * ikut ditampilkan supaya Jurnal Umum sama dengan yang masuk Buku Besar.
 */
const REVENUE_JOURNAL_SOURCE_TYPES = [
  'CUSTOMER_INVOICE',
  'CUSTOMER_INVOICE_VOID',
  'PAYMENT',
  'PAYMENT_VOID',
  'DIRECT_RECEIPT',
  'DAILY_REVENUE_SETTLEMENT',
  'DAILY_REVENUE_RECON_ADJ',
  'CASH_DEPOSIT',
  'REFUND',
] as const;

async function loadMonthlyBukuHarianData(params: {
  month?: string;
  businessUnitId?: string;
  bankAccountCode?: string;
  paymentStage?: string;
  receiptType?: string;
  approvalStatus?: string;
  coa?: string;
  search?: string;
  reconciledOnly?: boolean;
  includeJournals?: boolean;
  includeUnapproved?: boolean;
  user: any;
}) {
  const { start, end, label, ym } = formatMonthPeriodLabel(params.month);
  const where: any = params.includeUnapproved
    ? {
        // DRAFT dan UNIT_VERIFIED dari pendapatan harian (FIN-30, FIN-34) ikut tampil di tabel Buku Harian.
        status: { in: ['DRAFT', 'PENDING_APPROVAL', 'UNIT_VERIFIED', 'CONFIRMED', 'REJECTED', 'VOID'] },
        paymentDate: { gte: start, lt: end },
        ...notYetForReviewerWhere(params.user?.roleCode),
      }
    : {
        status: 'CONFIRMED',
        approvalStatus: 'APPROVED',
        paymentDate: { gte: start, lt: end },
      };

  let scopedUnitId: string | undefined;
  if (params.user?.businessUnitId && isUnitScopedRole(params.user.roleCode)) {
    scopedUnitId = params.user.businessUnitId;
  } else if (params.businessUnitId) {
    scopedUnitId = params.businessUnitId;
  }

  const [payments, coaList, matchedBankLines, allBanks] = await Promise.all([
    prisma.payment.findMany({
      where,
      include: {
        businessUnit: true,
        customer: true,
        bankAccount: true,
        invoiceInstallment: true,
        customerInvoice: {
          include: {
            customer: true,
            businessUnit: true,
            lines: true,
            payments: {
              where: { status: 'CONFIRMED' },
              select: {
                id: true,
                grossAmount: true,
                createdAt: true,
                paymentDate: true,
                paymentStage: true,
                approvalStatus: true,
                receiptNumber: true,
                kwitansiNumber: true,
                invoiceInstallment: { select: { stage: true, terminNo: true } },
              },
              orderBy: [{ paymentDate: 'asc' }, { createdAt: 'asc' }],
            },
          },
        },
        sourceLines: { select: { id: true, source: true, cashCheckStatus: true } },
      },
      orderBy: [{ paymentDate: 'asc' }, { createdAt: 'asc' }],
    }),
    prisma.chartOfAccount.findMany({ select: { code: true, name: true } }),
    prisma.bankStatementLine.findMany({
      where: {
        // FIN-32: rekonsiliasi tiga sumber memasangkan mutasi ke sumber bayar (PaymentSourceLine), bukan ke Payment.
        matchedEntityType: { in: ['Payment', 'PaymentSourceLine'] },
        matchStatus: 'MATCHED',
        matchedEntityId: { not: null },
      },
      include: {
        statementImport: { select: { importNumber: true, periodLabel: true, status: true } },
      },
    }),
    prisma.bankAccount.findMany({ where: { isActive: true }, orderBy: { code: 'asc' } }),
  ]);

  const bankByCode = new Map(allBanks.map((b) => [b.code, b]));
  const coaNameMap = new Map(coaList.map((c) => [c.code, c.name]));
  const reconByPaymentId = new Map<string, (typeof matchedBankLines)[number]>();
  const cashOnlyReconciled = new Set<string>();
  const bankLineBySourceLine = new Map<string, (typeof matchedBankLines)[number]>();
  for (const ml of matchedBankLines) {
    if (!ml.matchedEntityId) continue;
    if (ml.matchedEntityType === 'PaymentSourceLine') bankLineBySourceLine.set(ml.matchedEntityId, ml);
    else reconByPaymentId.set(ml.matchedEntityId, ml);
  }
  // Sudah rekon kalau setiap sumber bayar sudah dicek: non-Tunai cocok dengan mutasi bank, Tunai sudah dicek manual.
  for (const p of payments) {
    if (reconByPaymentId.has(p.id) || !p.sourceLines.length) continue;
    const bankLines = p.sourceLines.map((l) => bankLineBySourceLine.get(l.id));
    const allChecked = p.sourceLines.every((l, i) => (l.source === 'TUNAI' ? Boolean(l.cashCheckStatus) : Boolean(bankLines[i])));
    const firstBank = bankLines.find(Boolean);
    if (allChecked && firstBank) reconByPaymentId.set(p.id, firstBank);
    else if (allChecked) cashOnlyReconciled.add(p.id);
  }
  const proofMap = await getPaymentProofMap(payments.map((p) => p.id));

  const rows: BukuHarianRowExport[] = [];
  const rawRecords: any[] = [];
  let rowNo = 0;
  let allScopeCount = 0;
  let allScopeReconciledCount = 0;
  let allScopeUnreconciledCount = 0;
  let allScopeReconciledAmount = 0;
  let allScopeUnreconciledAmount = 0;
  let pendingApprovalCount = 0;
  let rejectedCount = 0;
  let approvedCount = 0;
  let voidCount = 0;

  for (const p of payments) {
    const inv = p.customerInvoice;
    const bu = p.businessUnit || inv?.businessUnit;
    if (scopedUnitId && bu?.id !== scopedUnitId) continue;

    const effectiveBankCode =
      p.bankAccount?.code || inferPreferredMandiriCode(bu?.code, `${p.rincianLabel || ''} ${p.activityTitle || ''}`);
    if (params.bankAccountCode && effectiveBankCode !== params.bankAccountCode) continue;

    const stage = p.paymentStage || (inv?.invoiceType === 'UANG_MUKA' ? 'UANG_MUKA' : 'PELUNASAN');
    if (params.paymentStage && stage !== params.paymentStage) continue;

    const recType = p.receiptType || 'KUITANSI';
    if (params.receiptType && recType !== params.receiptType) continue;

    const coaCode = p.revenueAccountCode || inv?.revenueAccountCode || getDefaultRevenueCoaForUnit(bu?.code);
    if (params.coa && coaCode !== params.coa) continue;

    const isApprovedConfirmed = p.status === 'CONFIRMED' && p.approvalStatus === 'APPROVED';
    if (p.status === 'VOID') voidCount++;
    else if (p.approvalStatus === 'PENDING_APPROVAL') pendingApprovalCount++;
    else if (p.approvalStatus === 'REJECTED') rejectedCount++;
    else if (isApprovedConfirmed) approvedCount++;

    if (params.approvalStatus) {
      if (params.approvalStatus === 'VOID' && p.status !== 'VOID') continue;
      if (params.approvalStatus !== 'VOID' && (p.status === 'VOID' || p.approvalStatus !== params.approvalStatus)) continue;
    }

    const payerName = p.payerName || p.customer?.name || inv?.customer?.name || 'Pelanggan Umum';
    const activityTitle = p.activityTitle || inv?.activityTitle || inv?.lines?.[0]?.description || p.notes || 'Penerimaan Layanan PMO';
    const rincianLabel = p.rincianLabel || inv?.rincianLabel || inv?.lines?.[0]?.description || 'Layanan Unit';
    const invoiceDocNumber = inv?.docNumber || p.externalInvoiceNo || '';

    if (params.search && params.search.trim()) {
      const q = params.search.trim().toLowerCase();
      const hay = `${p.receiptNumber} ${invoiceDocNumber} ${payerName} ${activityTitle} ${rincianLabel} ${coaCode} ${p.picName || ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const bankReceivedAmount = Number(p.grossAmount);
    const reconLine = reconByPaymentId.get(p.id) || null;
    const isReconciled = Boolean(reconLine) || cashOnlyReconciled.has(p.id);

    if (isApprovedConfirmed) {
      allScopeCount++;
      if (isReconciled) {
        allScopeReconciledCount++;
        allScopeReconciledAmount += bankReceivedAmount;
      } else {
        allScopeUnreconciledCount++;
        allScopeUnreconciledAmount += bankReceivedAmount;
      }
    }

    if (params.reconciledOnly && !isReconciled) continue;

    const feeAmount = Number(p.feeAmount);
    const overpaymentAmount = Number(p.overpaymentAmount || 0);
    const taxScheme = normalizeTaxScheme(p.taxScheme || inv?.taxScheme || 'PPN12_PMK131');
    const taxCollectorProfile = normalizeCollectorProfile(p.taxCollectorProfile || inv?.taxCollectorProfile || 'FP_040_UMUM');

    // Recompute or read stored PTNBH tax breakdown (handles legacy payments that had 0 in new columns)
    const hasStoredBreakdown =
      Number(p.nilaiJual) > 0 || Number(p.dppPb1) > 0 || Number(p.ppnAmount) > 0 || Number(p.pb1Amount) > 0;
    const computed = hasStoredBreakdown
      ? computePtnbhRevenueTax({
        amountAfterDiscount: Math.max(0, Number(p.brutoDocumentAmount) || bankReceivedAmount - overpaymentAmount),
        taxScheme,
        taxInclusive: true,
        taxCollectorProfile,
        taxAlreadyProcessed: p.taxAlreadyProcessed,
      })
      : computePtnbhRevenueTax({
        amountAfterDiscount: Math.max(0, bankReceivedAmount - overpaymentAmount),
        taxScheme: inv ? taxScheme : 'PPN12_PMK131',
        taxInclusive: true,
        taxCollectorProfile,
        taxAlreadyProcessed: p.taxAlreadyProcessed,
      });

    const brutoDocumentAmount = Number(p.brutoDocumentAmount) > 0 ? Number(p.brutoDocumentAmount) : computed.brutoDocumentAmount;
    const nilaiJual = Number(p.nilaiJual) > 0 ? Number(p.nilaiJual) : computed.nilaiJual;
    const dppPb1 = Number(p.dppPb1) > 0 ? Number(p.dppPb1) : computed.dppPb1;
    const dppPpn = Number(p.dppPpn) > 0 ? Number(p.dppPpn) : computed.dppPpn;
    const dppPph = Number(p.dppPph) > 0 ? Number(p.dppPph) : computed.dppPph;
    const ppnAmount = Number(p.ppnAmount) > 0 ? Number(p.ppnAmount) : computed.ppnAmount;
    const pph42Amount = Number(p.pph42Amount) > 0 ? Number(p.pph42Amount) : computed.pph42Amount;
    const pph23Amount = Number(p.pph23Amount) > 0 ? Number(p.pph23Amount) : computed.pph23Amount;
    const pph23Rate15Amount = Number(p.pph23Rate15Amount || 0) > 0 ? Number(p.pph23Rate15Amount) : computed.pph23Rate15Amount;
    const pph21Amount = Number(p.pph21Amount || 0) > 0 ? Number(p.pph21Amount) : computed.pph21Amount;
    const pb1Amount = Number(p.pb1Amount) > 0 ? Number(p.pb1Amount) : computed.pb1Amount;

    // Keterangan kwitansi: riwayat pembayaran invoice (DP, Termin, Pelunasan) yang sudah Final sampai kwitansi ini,
    // dan sisa tagihan setelah kwitansi ini. Bukan sisa tagihan invoice sekarang, supaya kwitansi DP yang dicetak
    // ulang setelah invoice lunas tetap menunjukkan sisa saat DP dibayar.
    const invoicePaymentHistory: Array<{ id: string; label: string; date: string; amount: number; documentNo: string; current: boolean }> = [];
    let invoicePreviousPaidAmount = 0;
    let invoiceBalanceAfter = 0;
    if (inv) {
      const finals = (inv.payments || []).filter((o) => o.approvalStatus === 'APPROVED' || o.id === p.id);
      const upTo = finals.findIndex((o) => o.id === p.id);
      const chain = upTo >= 0 ? finals.slice(0, upTo + 1) : finals;
      let terminSeq = 0;
      for (const o of chain) {
        const stage = o.invoiceInstallment?.stage || o.paymentStage || 'PELUNASAN';
        if (stage === 'TERMIN') terminSeq++;
        const label = stageLabel(stage, o.invoiceInstallment?.terminNo ?? (stage === 'TERMIN' ? terminSeq : null));
        invoicePaymentHistory.push({
          id: o.id,
          label,
          date: o.paymentDate.toISOString().slice(0, 10),
          amount: Number(o.grossAmount || 0),
          documentNo: o.kwitansiNumber || o.receiptNumber,
          current: o.id === p.id,
        });
        if (o.id !== p.id) invoicePreviousPaidAmount += Number(o.grossAmount || 0);
      }
      const paidThroughHere = invoicePaymentHistory.reduce((sum, h) => sum + h.amount, 0);
      invoiceBalanceAfter = Math.max(0, Math.round((Number(inv.totalAmount) - paidThroughHere) * 100) / 100);
    }
    const resolvedBankObj = p.bankAccount || bankByCode.get(effectiveBankCode);

    rowNo++;
    const item: BukuHarianRowExport & {
      id: string;
      createdAt: string;
      customerInvoiceId: string | null;
      customerId: string | null;
      businessUnitId: string | null;
      bankAccountId: string | null;
      bankAccountNumber: string;
      bankAccountHolder: string;
      invoiceTotalAmount: number;
      invoicePaidAmount: number;
      invoicePreviousPaidAmount: number;
      invoicePaymentHistory: typeof invoicePaymentHistory;
      invoiceBalanceAfter: number;
      invoiceTaxBreakdown: {
        taxScheme: string;
        brutoDocumentAmount: number;
        nilaiJual: number;
        dppPb1: number;
        dppPpn: number;
        dppPph: number;
        ppnAmount: number;
        pph42Amount: number;
        pph23Amount: number;
        pph23Rate15Amount: number;
        pph21Amount: number;
        pb1Amount: number;
        taxWithheldByCustomer: boolean;
      } | null;
      invoiceLines: Array<{
        id: string;
        description: string;
        quantity: number;
        quantityUnit: string | null;
        duration: number;
        durationUnit: string | null;
        unitPrice: number;
        lineTotal: number;
      }>;
      refundBankName: string;
      refundAccountNumber: string;
      refundAccountHolder: string;
      isReconciled: boolean;
      reconciliationStatus: 'RECONCILED' | 'UNRECONCILED';
      reconciledAt: string | null;
      reconciledBankRef: string | null;
      reconciledImportNumber: string | null;
      reconciledImportFinalized: boolean;
      status: string;
      approvalStatus: string;
      approvedByName: string | null;
      approvedAt: string | null;
      rejectedByName: string | null;
      rejectedAt: string | null;
      rejectionReason: string | null;
      lastRemindedAt: string | null;
      reminderCount: number;
      voidReason: string | null;
      receivedByName: string;
      taxInclusive: boolean;
      paymentProof: { id: string; displayName: string; mimeType: string; sizeBytes: number } | null;
      revenueType: string | null;
      isAdhoc: boolean;
      kwitansiNumber: string | null;
      kwitansiType: string | null;
      customerDataPending: boolean;
      invoiceCustomerId: string | null;
      invoiceInstallmentId: string | null;
      installmentLabel: string | null;
      installmentAmount: number | null;
    } = {
      id: p.id,
      createdAt: p.createdAt.toISOString(),
      customerInvoiceId: p.customerInvoiceId,
      customerId: p.customerId || null,
      businessUnitId: bu?.id || null,
      bankAccountId: p.bankAccountId || resolvedBankObj?.id || null,
      bankAccountCode: effectiveBankCode,
      bankAccountNumber: resolvedBankObj?.accountNumberMasked || '164-00-2022-999-5',
      bankAccountHolder: resolvedBankObj?.accountHolder || 'PTNBH UT .USAHA NON AKADEMIK',
      no: rowNo,
      paymentDate: p.paymentDate.toISOString().slice(0, 10),
      receiptNumber: p.receiptNumber,
      receiptType: recType,
      kwitansiNumber: p.kwitansiNumber || null,
      kwitansiType: p.kwitansiType || null,
      picName: p.picName || inv?.picName || '',
      subCategory: p.subCategory || inv?.subCategory || (taxCollectorProfile === 'INTERNAL_UT' ? 'Internal UT' : 'Umum'),
      businessUnitCode: bu?.code || 'PMO',
      businessUnitName: bu?.name || 'PMO UTama',
      payerName,
      payerTaxId: p.payerTaxId || p.customer?.taxIdNpwp || inv?.customer?.taxIdNpwp || '',
      payerAddress: p.payerAddress || p.customer?.address || inv?.customer?.address || '',
      invoiceDocNumber,
      invoiceDate: inv?.issueDate ? inv.issueDate.toISOString().slice(0, 10) : '',
      paymentStage: stage,
      activityTitle,
      activityDate: p.activityDate || inv?.activityDate || '',
      rincianLabel,
      revenueAccountCode: coaCode,
      revenueAccountName: coaNameMap.get(coaCode) || 'Pendapatan Unit Bisnis',
      taxScheme,
      taxCollectorProfile,
      fakturPajakCode: inv?.fakturPajakCode || computed.fakturPajakCode,
      bankReceivedAmount,
      brutoDocumentAmount,
      nilaiJual,
      dppPb1,
      dppPpn,
      dppPph,
      ppnAmount,
      pph42Amount,
      pph23Amount,
      pph23Rate15Amount,
      pph21Amount,
      pb1Amount,
      // FIN-70: pajak yang disetor UT dari rincian tersimpan (porsi invoice), bukan hitung ulang dari bruto.
      ...utRemitFromAmounts({
        taxScheme,
        taxCollectorProfile,
        taxAlreadyProcessed: p.taxAlreadyProcessed,
        ppnAmount,
        pph42Amount,
        pph23Rate15Amount,
        pph21Amount,
        pb1Amount,
      }),
      feeAmount,
      overpaymentAmount,
      refundBankName: p.refundBankName || '',
      refundAccountNumber: p.refundAccountNumber || '',
      refundAccountHolder: p.refundAccountHolder || '',
      withholdingSlipNo: p.withholdingSlipNo || '',
      taxAlreadyProcessed: Boolean(p.taxAlreadyProcessed),
      depositDate: (p.depositDate || p.paymentDate).toISOString().slice(0, 10),
      method: p.method,
      referenceNo: p.referenceNo,
      notes: p.notes || '',
      bankName: resolvedBankObj?.bankName || 'Bank Mandiri (Final) - Penerimaan Usaha Non Akademik',
      invoiceTotalAmount: inv ? Number(inv.totalAmount) : bankReceivedAmount,
      invoicePaidAmount: inv ? Number(inv.paidAmount) : bankReceivedAmount,
      invoicePreviousPaidAmount,
      invoicePaymentHistory,
      invoiceBalanceAfter,
      invoiceTaxBreakdown: inv
        ? {
            taxScheme: normalizeTaxScheme(inv.taxScheme),
            brutoDocumentAmount:
              Number(inv.nilaiJual) + Number(inv.ppnAmount) + Number(inv.pb1Amount) + Number(inv.roundingAmount || 0) ||
              Number(inv.totalAmount),
            nilaiJual: Number(inv.nilaiJual),
            dppPb1: Number(inv.dppPb1),
            dppPpn: Number(inv.dppPpn),
            dppPph: Number(inv.dppPph),
            ppnAmount: Number(inv.ppnAmount),
            pph42Amount: Number(inv.pph42Amount),
            pph23Amount: Number(inv.pph23Amount),
            pph23Rate15Amount: Number(inv.pph23Rate15Amount || 0),
            pph21Amount: Number(inv.pph21Amount || 0),
            pb1Amount: Number(inv.pb1Amount),
            taxWithheldByCustomer: Boolean(inv.taxWithheldByCustomer),
          }
        : null,
      invoiceLines: inv
        ? (inv.lines || []).map((l) => ({
            id: l.id,
            description: l.description,
            quantity: Number(l.quantity),
            quantityUnit: l.quantityUnit || null,
            duration: Number(l.duration || 1),
            durationUnit: l.durationUnit || null,
            unitPrice: Number(l.unitPrice),
            lineTotal: Number(l.lineTotal),
          }))
        : [],
      invoiceBalanceDue: inv ? Number(inv.balanceDue) : 0,
      isReconciled,
      reconciliationStatus: isReconciled ? 'RECONCILED' : 'UNRECONCILED',
      reconciledAt: reconLine?.reconciledAt ? reconLine.reconciledAt.toISOString().slice(0, 10) : null,
      reconciledBankRef: reconLine?.referenceNo || null,
      reconciledImportNumber: reconLine?.statementImport?.importNumber || null,
      reconciledImportFinalized: reconLine?.statementImport?.status === 'FINALIZED',
      status: p.status,
      // Lengkapi Data Pelanggan: pelanggan Bisnis baru belum dilengkapi Staf Unit.
      customerDataPending:
        Boolean(p.customerDataPending) ||
        (p.approvalStatus === 'PENDING_APPROVAL' && (p.customer?.dataComplete === false || inv?.customer?.dataComplete === false)),
      isAdhoc: Boolean(p.isAdhoc),
      invoiceCustomerId: inv?.customerId || p.customerId || null,
      // Item jadwal invoice yang dibayar catatan ini (DP / Termin ke-n / Pelunasan).
      invoiceInstallmentId: p.invoiceInstallmentId || null,
      installmentLabel: p.invoiceInstallment ? stageLabel(p.invoiceInstallment.stage, p.invoiceInstallment.terminNo) : null,
      installmentAmount: p.invoiceInstallment ? Number(p.invoiceInstallment.amount) : null,
      approvalStatus: p.approvalStatus || 'APPROVED',
      approvedByName: p.approvedByName || null,
      approvedAt: p.approvedAt ? p.approvedAt.toISOString() : null,
      rejectedByName: p.rejectedByName || null,
      rejectedAt: p.rejectedAt ? p.rejectedAt.toISOString() : null,
      rejectionReason: p.rejectionReason || null,
      lastRemindedAt: p.lastRemindedAt ? p.lastRemindedAt.toISOString() : null,
      reminderCount: p.reminderCount || 0,
      voidReason: p.voidReason || null,
      receivedByName: p.receivedByName || '',
      taxInclusive: p.taxInclusive !== false,
      paymentProof: proofMap.get(p.id) || null,
      revenueType: p.revenueType || null, // FIN-30: catatan pendapatan harian per sumber
    };
    if (isApprovedConfirmed) {
      rows.push(item);
    }
    rawRecords.push(item);
  }

  // Pivot by COA & Breakdown by 4 Business Units (with official RAB Pendapatan 2027 targets)
  const pivotMap = new Map<string, { coa: string; coaName: string; count: number; totalReceived: number; totalBruto: number; totalTaxUt: number }>();
  const unitMap = new Map<
    string,
    {
      unitCode: string;
      unitName: string;
      count: number;
      reconciledCount: number;
      totalReceived: number;
      totalBruto: number;
      totalTaxUt: number;
      totalOverpayment: number;
      netClean: number;
      targetRabAnnual: number;
      targetRabMonthly: number;
      receivedEksternal: number;
      receivedInternalUt: number;
      realizationPercentAnnual: number;
      realizationPercentMonthly: number;
    }
  >();
  const masterConfig = await loadPenerimaanMasterConfig();

  // FIN-29: target per unit per bulan per jenis dari RevenueTarget (ditetapkan GM PMO).
  const [targetYear, targetMonth] = ym.split('-').map(Number);
  // FIN-36: angka target hanya untuk pemegang revenuetarget:view.
  const userPerms: string[] = params.user?.permissions ?? [];
  const canSeeTarget = userPerms.includes('revenuetarget:view') || userPerms.includes('*');
  const targetsByUnit = canSeeTarget ? await loadRevenueTargetsForPeriod(targetYear, targetMonth) : new Map();
  const newUnitRow = (unitCode: string, unitName: string) => {
    const t = targetsByUnit.get(unitCode);
    return {
      unitCode,
      unitName,
      count: 0,
      reconciledCount: 0,
      totalReceived: 0,
      totalBruto: 0,
      totalTaxUt: 0,
      totalOverpayment: 0,
      netClean: 0,
      targetRabAnnual: t?.annualTotal ?? 0,
      targetRabMonthly: t?.monthTotal ?? 0,
      receivedEksternal: 0,
      receivedInternalUt: 0,
      realizationPercentAnnual: 0,
      realizationPercentMonthly: 0,
    };
  };

  // Pre-seed all 4 official operational units so Target vs Realisasi is always visible when unfiltered
  if (!scopedUnitId) {
    for (const [uCode, meta] of Object.entries(OFFICIAL_REVENUE_UNITS)) {
      unitMap.set(uCode, newUnitRow(uCode, meta.unitName));
    }
  }
  const coaTaxMatrix: Record<string, { ppn: number; pph42: number; pph23: number; pph23Rate15: number; pph21: number; pb1: number }> = {};
  let excludedCount = 0;
  const overpaymentItems: Array<{
    receiptNumber: string;
    payerName: string;
    activityTitle: string;
    amount: number;
    refundBankName: string;
    refundAccountNumber: string;
    refundAccountHolder: string;
  }> = [];

  for (const r of rawRecords) {
    if (r.status !== 'CONFIRMED' || r.approvalStatus !== 'APPROVED') continue;
    const taxUt = r.utRemitPpn + r.utRemitPph42 + r.utRemitPph23Rate15 + r.utRemitPph21 + r.utRemitPb1;
    if (!pivotMap.has(r.revenueAccountCode)) {
      pivotMap.set(r.revenueAccountCode, {
        coa: r.revenueAccountCode,
        coaName: r.revenueAccountName,
        count: 0,
        totalReceived: 0,
        totalBruto: 0,
        totalTaxUt: 0,
      });
    }
    const pv = pivotMap.get(r.revenueAccountCode)!;
    pv.count += 1;
    pv.totalReceived += r.bankReceivedAmount;
    pv.totalBruto += r.brutoDocumentAmount;
    pv.totalTaxUt += taxUt;

    if (!unitMap.has(r.businessUnitCode)) {
      unitMap.set(r.businessUnitCode, newUnitRow(r.businessUnitCode, r.businessUnitName));
    }
    const uv = unitMap.get(r.businessUnitCode)!;
    uv.count += 1;
    if (r.isReconciled) uv.reconciledCount += 1;
    uv.totalReceived += r.bankReceivedAmount;
    // Jenis pendapatan FIN-30; catatan lama tanpa jenis memakai profil pemungut Internal UT.
    if (r.revenueType === 'INTERNAL_UT' || (!r.revenueType && r.taxCollectorProfile === 'INTERNAL_UT')) {
      uv.receivedInternalUt += r.bankReceivedAmount;
    } else {
      uv.receivedEksternal += r.bankReceivedAmount;
    }
    uv.totalBruto += r.brutoDocumentAmount;
    uv.totalTaxUt += taxUt;
    uv.totalOverpayment += r.overpaymentAmount;
    uv.netClean += r.bankReceivedAmount - taxUt - r.overpaymentAmount;

    if (r.taxAlreadyProcessed || ['FP_020_INSTANSI', 'FP_030_BUMN'].includes(r.taxCollectorProfile)) {
      excludedCount++;
    }

    if (taxUt > 0) {
      if (!coaTaxMatrix[r.revenueAccountCode]) {
        coaTaxMatrix[r.revenueAccountCode] = { ppn: 0, pph42: 0, pph23: 0, pph23Rate15: 0, pph21: 0, pb1: 0 };
      }
      coaTaxMatrix[r.revenueAccountCode].ppn += r.utRemitPpn;
      coaTaxMatrix[r.revenueAccountCode].pph42 += r.utRemitPph42;
      coaTaxMatrix[r.revenueAccountCode].pph23Rate15 += r.utRemitPph23Rate15;
      coaTaxMatrix[r.revenueAccountCode].pph21 += r.utRemitPph21;
      coaTaxMatrix[r.revenueAccountCode].pb1 += r.utRemitPb1;
    }

    if (r.overpaymentAmount > 0) {
      overpaymentItems.push({
        receiptNumber: r.receiptNumber,
        payerName: r.payerName,
        activityTitle: r.activityTitle,
        amount: r.overpaymentAmount,
        refundBankName: r.refundBankName || '',
        refundAccountNumber: r.refundAccountNumber || '',
        refundAccountHolder: r.refundAccountHolder || r.payerName,
      });
    }
  }

  for (const uv of unitMap.values()) {
    uv.realizationPercentAnnual = uv.targetRabAnnual > 0 ? Math.round((uv.totalReceived / uv.targetRabAnnual) * 10000) / 100 : 0;
    uv.realizationPercentMonthly = uv.targetRabMonthly > 0 ? Math.round((uv.totalReceived / uv.targetRabMonthly) * 10000) / 100 : 0;
  }

  const unitOrder = ['BU-MICE', 'BU-KLINIK', 'BU-ITS', 'BU-TCI'];
  const pivotByCoa = Array.from(pivotMap.values()).sort((a, b) => b.totalReceived - a.totalReceived);
  const byUnit = Array.from(unitMap.values()).sort((a, b) => {
    const ia = unitOrder.indexOf(a.unitCode);
    const ib = unitOrder.indexOf(b.unitCode);
    if (ia !== -1 && ib !== -1) return ia - ib;
    return b.totalReceived - a.totalReceived;
  });
  const coaColumns = Object.keys(coaTaxMatrix).sort();
  const makeRow = (rowLabel: string, key: 'ppn' | 'pph42' | 'pph23' | 'pph23Rate15' | 'pph21' | 'pb1', refundAmount = 0) => {
    const byCoa: Record<string, number> = {};
    let total = 0;
    for (const c of coaColumns) {
      const v = coaTaxMatrix[c]?.[key] || 0;
      byCoa[c] = v;
      total += v;
    }
    return { label: rowLabel, refundAmount, byCoa, total };
  };

  const totalOverpaymentRefund = overpaymentItems.reduce((s, x) => s + x.amount, 0);
  const withdrawalRows = [
    makeRow('Total Pajak PPN 12% (DPP Nilai Lain 11/12)', 'ppn', 0),
    makeRow('Total Pajak PPh Pasal 4 Ayat (2) (10%)', 'pph42', totalOverpaymentRefund),
    makeRow('Total Pajak PPh Pasal 23 (2%)', 'pph23', 0),
    makeRow('Total Pajak Daerah 10% (PB1 Wisma)', 'pb1', 0),
  ];
  const pph2315Row = makeRow('Total Pajak PPh Pasal 23 (15%)', 'pph23Rate15', 0);
  if (pph2315Row.total > 0) withdrawalRows.push(pph2315Row);
  const pph21Row = makeRow('Total Pajak PPh Pasal 21 (2.5% / 5%)', 'pph21', 0);
  if (pph21Row.total > 0) withdrawalRows.push(pph21Row);

  const totalTaxWithdrawal = withdrawalRows.reduce((s, x) => s + x.total, 0);
  const totalReceived = rows.reduce((s, r) => s + r.bankReceivedAmount, 0);
  const totalNetClean = totalReceived - totalTaxWithdrawal - totalOverpaymentRefund;

  const activeBankObj = params.bankAccountCode ? bankByCode.get(params.bankAccountCode) : bankByCode.get('BNK-MDR-01');
  const bankFilterLabel =
    params.bankAccountCode === 'BNK-MDR-02'
      ? 'Rekening Kelolaan Bank Mandiri'
      : params.bankAccountCode === 'BNK-MDR-01'
        ? 'Rekening Final Bank Mandiri'
        : 'Seluruh Rekening Bank Mandiri';

  let journals: any[] = [];
  if (params.includeJournals) {
    const jWhere: any = {
      status: 'POSTED',
      entryDate: { gte: start, lt: end },
      sourceType: { in: [...REVENUE_JOURNAL_SOURCE_TYPES] },
    };
    if (scopedUnitId) jWhere.businessUnitId = scopedUnitId;
    const jList = await prisma.journalEntry.findMany({
      where: jWhere,
      include: { businessUnit: true, lines: true },
      orderBy: [{ entryDate: 'desc' }, { createdAt: 'desc' }],
      take: 500,
    });
    journals = jList.map((j) => ({
      id: j.id,
      journalNumber: j.journalNumber,
      entryDate: j.entryDate.toISOString().slice(0, 10),
      sourceType: j.sourceType,
      sourceDocNumber: j.sourceDocNumber,
      description: j.description,
      businessUnitCode: j.businessUnit?.code || 'PMO',
      totalDebit: Number(j.totalDebit),
      totalCredit: Number(j.totalCredit),
      lines: j.lines.map((l) => ({
        accountCode: l.accountCode,
        accountName: coaNameMap.get(l.accountCode) || l.accountCode,
        description: l.description,
        debit: Number(l.debit),
        credit: Number(l.credit),
      })),
    }));
  }

  return {
    period: { ym, label },
    bankAccountCode: params.bankAccountCode || '',
    reconciledOnly: Boolean(params.reconciledOnly),
    summary: {
      totalTransactions: rows.length,
      totalReceived,
      totalBrutoDocument: rows.reduce((s, r) => s + r.brutoDocumentAmount, 0),
      totalTaxWithdrawal,
      totalOverpaymentRefund,
      totalNetClean,
      totalRabAnnualTarget: byUnit.reduce((s, u) => s + u.targetRabAnnual, 0),
      totalRabMonthlyTarget: byUnit.reduce((s, u) => s + u.targetRabMonthly, 0),
      totalReceivedEksternal: byUnit.reduce((s, u) => s + u.receivedEksternal, 0),
      totalReceivedInternalUt: byUnit.reduce((s, u) => s + u.receivedInternalUt, 0),
      totalUangMuka: rows.filter((r) => r.paymentStage === 'UANG_MUKA').reduce((s, r) => s + r.bankReceivedAmount, 0),
      totalPelunasan: rows.filter((r) => r.paymentStage !== 'UANG_MUKA').reduce((s, r) => s + r.bankReceivedAmount, 0),
      directReceiptCount: rawRecords.filter((r) => !r.customerInvoiceId && r.status === 'CONFIRMED' && r.approvalStatus === 'APPROVED').length,
      invoicedReceiptCount: rawRecords.filter((r) => Boolean(r.customerInvoiceId) && r.status === 'CONFIRMED' && r.approvalStatus === 'APPROVED').length,
      pendingApprovalCount,
      rejectedCount,
      approvedCount,
      voidCount,
      allScopeCount,
      reconciledCount: allScopeReconciledCount,
      unreconciledCount: allScopeUnreconciledCount,
      reconciledAmount: allScopeReconciledAmount,
      unreconciledAmount: allScopeUnreconciledAmount,
    },
    rows: rawRecords,
    byUnit,
    pivotByCoa,
    journals,
    withdrawal: {
      periodLabel: label,
      bankFilterLabel,
      sourceBankLabel: activeBankObj?.bankName || 'Bank Mandiri (Final) - Penerimaan Usaha Non Akademik',
      sourceBankAccountNo: activeBankObj?.accountNumberMasked || '164-00-2022-999-5',
      sourceBankAccountHolder: activeBankObj?.accountHolder || 'PTNBH UT .USAHA NON AKADEMIK',
      targetTaxBankLabel: masterConfig.taxRemittanceBank.bankLabel,
      targetTaxAccountNo: masterConfig.taxRemittanceBank.accountNo,
      targetTaxAccountHolder: masterConfig.taxRemittanceBank.accountHolder,
      signatory: masterConfig.signatory,
      coaColumns,
      rows: withdrawalRows,
      totalTaxWithdrawal,
      terbilangTaxWithdrawal: terbilangRupiah(totalTaxWithdrawal),
      totalOverpaymentRefund,
      overpaymentItems,
      excludedCount,
    },
  };
}

penerimaanRouter.get('/buku-harian', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const data = await loadMonthlyBukuHarianData({
      month: typeof req.query.month === 'string' ? req.query.month : undefined,
      businessUnitId: typeof req.query.businessUnitId === 'string' ? req.query.businessUnitId : undefined,
      bankAccountCode: typeof req.query.bankAccountCode === 'string' ? req.query.bankAccountCode : undefined,
      paymentStage: typeof req.query.paymentStage === 'string' ? req.query.paymentStage : undefined,
      receiptType: typeof req.query.receiptType === 'string' ? req.query.receiptType : undefined,
      approvalStatus: typeof req.query.approvalStatus === 'string' ? req.query.approvalStatus : undefined,
      coa: typeof req.query.coa === 'string' ? req.query.coa : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      reconciledOnly: req.query.reconciledOnly === 'true',
      includeJournals: req.query.includeJournals === 'true',
      includeUnapproved: true,
      user: req.user,
    });
    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

penerimaanRouter.get('/tax-recap', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const data = await loadMonthlyBukuHarianData({
      month: typeof req.query.month === 'string' ? req.query.month : undefined,
      businessUnitId: typeof req.query.businessUnitId === 'string' ? req.query.businessUnitId : undefined,
      bankAccountCode: typeof req.query.bankAccountCode === 'string' ? req.query.bankAccountCode : undefined,
      reconciledOnly: req.query.reconciledOnly === 'true',
      includeJournals: req.query.includeJournals === 'true',
      user: req.user,
    });
    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

penerimaanRouter.get('/tax-recap/export.xlsx', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const data = await loadMonthlyBukuHarianData({
      month: typeof req.query.month === 'string' ? req.query.month : undefined,
      businessUnitId: typeof req.query.businessUnitId === 'string' ? req.query.businessUnitId : undefined,
      bankAccountCode: typeof req.query.bankAccountCode === 'string' ? req.query.bankAccountCode : undefined,
      reconciledOnly: req.query.reconciledOnly === 'true',
      user: req.user,
    });
    const buffer = await buildPenerimaanMonthlyWorkbook({
      periodLabel: data.period.label,
      rows: data.rows,
      pivotByCoa: data.pivotByCoa,
      withdrawal: data.withdrawal,
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const suffix = data.bankAccountCode ? `-${data.bankAccountCode}` : '';
    res.setHeader('Content-Disposition', `attachment; filename="Penerimaan-BKU-Pajak-${data.period.ym}${suffix}.xlsx"`);
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// 7. AGING PENERIMAAN (UMUR PIUTANG) + EXCEL EXPORT
// ============================================================================
async function computeAgingReceivables(params: { businessUnitId?: string; bucket?: string; search?: string; jenis?: ReceivableKind; user: any }) {
  const where: any = {
    ...receivableKindWhere(params.jenis),
    status: { in: ['ISSUED', 'PARTIALLY_PAID'] },
    approvalStatus: 'APPROVED',
  };
  if (params.user?.businessUnitId && isUnitScopedRole(params.user.roleCode)) {
    where.businessUnitId = params.user.businessUnitId;
  } else if (params.businessUnitId) {
    where.businessUnitId = params.businessUnitId;
  }

  const openInvoices = await prisma.customerInvoice.findMany({
    where,
    include: { customer: true, businessUnit: true, lines: true },
    orderBy: { dueDate: 'asc' },
  });

  const nowMs = Date.now();
  const buckets = { current: 0, days31to60: 0, days61to90: 0, over90: 0, totalOutstanding: 0, openCount: 0, totalEksternal: 0, totalInternal: 0, countEksternal: 0, countInternal: 0 };
  const unitMap = new Map<string, { unitId: string; unitCode: string; unitName: string; count: number; current: number; days31to60: number; days61to90: number; over90: number; total: number }>();
  const custMap = new Map<string, { customerId: string; customerCode: string; customerName: string; organizationType: string; count: number; current: number; days31to60: number; days61to90: number; over90: number; total: number }>();
  const detailedInvoices: any[] = [];

  for (const inv of openInvoices) {
    const balance = Number(inv.balanceDue);
    if (balance <= 0) continue;

    const activityTitle = inv.activityTitle || inv.lines?.[0]?.description || inv.notes || 'Tagihan Layanan';
    if (params.search && params.search.trim()) {
      const q = params.search.trim().toLowerCase();
      if (!`${inv.docNumber} ${inv.customer.name} ${activityTitle} ${inv.businessUnit.code}`.toLowerCase().includes(q)) {
        continue;
      }
    }

    const daysOverdue = Math.floor((nowMs - new Date(inv.dueDate).getTime()) / 86400000);
    let bucketKey: 'current' | 'days31to60' | 'days61to90' | 'over90' = 'current';
    let bucketLabel = '0-30 Hari';
    if (daysOverdue > 90) {
      bucketKey = 'over90';
      bucketLabel = '> 90 Hari';
    } else if (daysOverdue > 60) {
      bucketKey = 'days61to90';
      bucketLabel = '61-90 Hari';
    } else if (daysOverdue > 30) {
      bucketKey = 'days31to60';
      bucketLabel = '31-60 Hari';
    }

    buckets[bucketKey] += balance;
    buckets.totalOutstanding += balance;
    buckets.openCount += 1;
    const kind = receivableKindOf(inv);
    if (kind === 'INTERNAL_UT') {
      buckets.totalInternal += balance;
      buckets.countInternal += 1;
    } else {
      buckets.totalEksternal += balance;
      buckets.countEksternal += 1;
    }

    if (!unitMap.has(inv.businessUnitId)) {
      unitMap.set(inv.businessUnitId, {
        unitId: inv.businessUnitId,
        unitCode: inv.businessUnit.code,
        unitName: inv.businessUnit.name,
        count: 0,
        current: 0,
        days31to60: 0,
        days61to90: 0,
        over90: 0,
        total: 0,
      });
    }
    const uEntry = unitMap.get(inv.businessUnitId)!;
    uEntry.count += 1;
    uEntry[bucketKey] += balance;
    uEntry.total += balance;

    if (!custMap.has(inv.customerId)) {
      custMap.set(inv.customerId, {
        customerId: inv.customerId,
        customerCode: inv.customer.code,
        customerName: inv.customer.name,
        organizationType: inv.customer.organizationType,
        count: 0,
        current: 0,
        days31to60: 0,
        days61to90: 0,
        over90: 0,
        total: 0,
      });
    }
    const cEntry = custMap.get(inv.customerId)!;
    cEntry.count += 1;
    cEntry[bucketKey] += balance;
    cEntry.total += balance;

    if (!params.bucket || params.bucket === bucketKey) {
      detailedInvoices.push({
        id: inv.id,
        docNumber: inv.docNumber,
        invoiceType: inv.invoiceType,
        businessUnitId: inv.businessUnitId,
        businessUnitCode: inv.businessUnit.code,
        businessUnitName: inv.businessUnit.name,
        customerId: inv.customerId,
        customerName: inv.customer.name,
        activityTitle,
        issueDate: inv.issueDate.toISOString().slice(0, 10),
        dueDate: inv.dueDate.toISOString().slice(0, 10),
        daysOverdue,
        bucketKey,
        bucketLabel,
        status: inv.status,
        totalAmount: Number(inv.totalAmount),
        paidAmount: Number(inv.paidAmount),
        balanceDue: balance,
        kind,
        collectionReminderCount: inv.collectionReminderCount,
        lastCollectionRemindedAt: inv.lastCollectionRemindedAt ? inv.lastCollectionRemindedAt.toISOString() : null,
      });
    }
  }

  return {
    asOfDate: new Date().toISOString().slice(0, 10),
    buckets,
    byUnit: Array.from(unitMap.values()).sort((a, b) => b.total - a.total),
    byCustomer: Array.from(custMap.values()).sort((a, b) => b.total - a.total),
    invoices: detailedInvoices,
  };
}

// FIN-35: piutang hanya dipantau Manajer Keuangan.
penerimaanRouter.get('/aging', requirePermission('receivable:view'), async (req, res, next) => {
  try {
    const data = await computeAgingReceivables({
      businessUnitId: typeof req.query.businessUnitId === 'string' ? req.query.businessUnitId : undefined,
      bucket: typeof req.query.bucket === 'string' ? req.query.bucket : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      jenis: parseReceivableKind(req.query.jenis),
      user: req.user,
    });
    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

penerimaanRouter.get('/aging/export.xlsx', requirePermission('receivable:view'), async (req, res, next) => {
  try {
    const data = await computeAgingReceivables({
      businessUnitId: typeof req.query.businessUnitId === 'string' ? req.query.businessUnitId : undefined,
      jenis: parseReceivableKind(req.query.jenis),
      user: req.user,
    });
    const buffer = await buildAgingReceivablesWorkbook(data);
    const kind = parseReceivableKind(req.query.jenis);
    const kindTag = kind === 'INTERNAL_UT' ? 'Internal-UT' : kind === 'EKSTERNAL' ? 'Eksternal' : 'Semua';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Aging-Piutang-${kindTag}-${data.asOfDate}.xlsx"`);
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// 9. MASTER DATA PENERIMAAN OVERVIEW & PERSISTENT CONFIG (COA, PAJAK, BANK, PEJABAT, TARGET RAB)
// ============================================================================
const PENERIMAAN_TAX_SCHEMES_CATALOG = [
  {
    code: 'PB1_10',
    label: 'PB1 10% (Kamar Wisma)',
    formula: 'DPP = 10/11 × Bruto; PB1 = 10% × DPP',
    appliesTo: 'Sewa Kamar Wisma (MICE)',
  },
  {
    code: 'PPN12_PPH4_2',
    label: 'PPN 12% (PMK 131) + PPh 4(2) 10%',
    formula: 'Nilai Jual = 100/111 × Bruto; PPN = 12% × (11/12 × NJ); PPh 4(2) = 10% × NJ',
    appliesTo: 'Sewa Gedung, UTCC, Ballroom, Ruang & Kios (MICE)',
  },
  {
    code: 'PPN12_PMK131',
    label: 'PPN 12% (DPP Nilai Lain PMK 131)',
    formula: 'Nilai Jual = 100/111 × Bruto; DPP = 11/12 × NJ; PPN = 12% × DPP',
    appliesTo: 'Sewa Peralatan, F&B, Catering & Pendapatan Lainnya (MICE)',
  },
  {
    code: 'PPN12_PPH23',
    label: 'PPN 12% + PPh 23 (2%)',
    formula: 'PPN 12% (PMK 131) + PPh 23 = 2% × NJ (khusus pemotong badan/instansi/BUMN)',
    appliesTo: 'Jasa TI / Hosting / Promise (ITS) & Pelatihan / Sertifikasi (TCI)',
  },
  {
    code: 'PPN12_PPH23_15',
    label: 'PPN 12% + PPh 23 (15%)',
    formula: 'PPN 12% (PMK 131) + PPh 23 = 15% × NJ',
    appliesTo: 'Royalti / Hadiah / Penghargaan (khusus)',
  },
  {
    code: 'PPH21_5',
    label: 'PPh 21 (5%)',
    formula: 'PPh 21 = 5% × Bruto',
    appliesTo: 'Honorarium / Jasa Perorangan tertentu',
  },
  {
    code: 'BEBAS_PAJAK',
    label: 'Bebas Pajak (0%)',
    formula: 'Tanpa potongan PPN, PPh, maupun PB1',
    appliesTo: 'Layanan Medis, BPJS, Mandiri Inhealth & MCU (Klinik Pratama)',
  },
];

const PENERIMAAN_COLLECTOR_PROFILES_CATALOG = [
  {
    code: 'FP_040_UMUM',
    fakturCode: '040',
    label: 'Umum / Perorangan (FP 040)',
    withholdingRule: 'PPN & PPh 4(2) dipungut & disetor oleh UT; PPh 23 tidak dipotong perorangan',
  },
  {
    code: 'BADAN_POTONG_PPH',
    fakturCode: '040',
    label: 'Korporasi / Swasta Pemotong PPh (FP 040)',
    withholdingRule: 'PPN dipungut UT; PPh 23 / PPh 4(2) dipotong & disetor klien (bukti potong)',
  },
  {
    code: 'FP_020_INSTANSI',
    fakturCode: '020',
    label: 'Instansi Pemerintah / PTN (FP 020)',
    withholdingRule: 'PPN & PPh dipungut/dipotong langsung oleh Bendahara Instansi',
  },
  {
    code: 'FP_030_BUMN',
    fakturCode: '030',
    label: 'BUMN / WAPU (FP 030)',
    withholdingRule: 'PPN & PPh dipungut/dipotong langsung oleh BUMN sebagai WAPU',
  },
  {
    code: 'INTERNAL_UT',
    fakturCode: 'INTERNAL',
    label: 'Internal Satker Universitas Terbuka',
    withholdingRule: 'Transaksi internal antar unit UT (Tanda Terima / non-pemungutan eksternal)',
  },
];

function inferCoaUnitScope(code: string): string {
  if (code.startsWith('42030107') || code === '420301090100') return 'MICE';
  if (code.startsWith('42030106')) return 'KLINIK';
  if (code.startsWith('42030104') || code.startsWith('42030105')) return 'ITS';
  if (code.startsWith('42030101') || code.startsWith('42030102') || code.startsWith('42030103')) return 'TCI';
  return 'UMUM';
}

penerimaanRouter.get('/master/overview', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const [config, coas, bankAccounts, units] = await Promise.all([
      loadPenerimaanMasterConfig(),
      prisma.chartOfAccount.findMany({
        where: {
          isActive: true,
          OR: [
            { type: 'REVENUE' },
            { code: { in: ['110102010100', '110302030100', '110502020100', '210202010100', '210203010100', '210201010500', '210401020500', '210401020900'] } },
          ],
        },
        orderBy: { code: 'asc' },
      }),
      // FIN-39: rekening Pendapatan dibaca dari peruntukan (domain), bukan dari kode atau akun GL.
      prisma.bankAccount.findMany({
        where: { isActive: true, domain: 'PENERIMAAN' },
        include: { businessUnit: true },
        orderBy: { code: 'asc' },
      }),
      prisma.businessUnit.findMany({
        where: { code: { in: ['BU-MICE', 'BU-KLINIK', 'BU-ITS', 'BU-TCI'] } },
        orderBy: { code: 'asc' },
      }),
    ]);

    const unitOrder = ['BU-MICE', 'BU-KLINIK', 'BU-ITS', 'BU-TCI'];
    const orderedUnits = [...units].sort((a, b) => unitOrder.indexOf(a.code) - unitOrder.indexOf(b.code));
    const nowPeriod = currentJakartaPeriod();
    // FIN-36: angka target hanya untuk pemegang revenuetarget:view.
    const perms = req.user!.permissions;
    const currentTargets =
      perms.includes('revenuetarget:view') || perms.includes('*')
        ? await loadRevenueTargetsForPeriod(nowPeriod.year, nowPeriod.month)
        : new Map<string, never>();

    res.json({
      success: true,
      data: {
        config,
        bankAccounts: bankAccounts.map((b) => ({
          id: b.id,
          code: b.code,
          bankName: b.bankName,
          accountNumberMasked: b.accountNumberMasked,
          accountHolder: b.accountHolder,
          glAccountCode: b.glAccountCode,
          currentBalance: Number(b.currentBalance),
          businessUnitCode: b.businessUnit?.code || 'PMO',
          isActive: b.isActive,
        })),
        coaAccounts: coas.map((c) => ({
          id: c.id,
          code: c.code,
          name: c.name,
          type: c.type,
          normalBalance: c.normalBalance,
          unitScope: c.type === 'REVENUE' ? inferCoaUnitScope(c.code) : 'PENDUKUNG',
          defaultTaxScheme: c.type === 'REVENUE' ? getDefaultTaxSchemeForCoa(c.code, null) : null,
        })),
        taxSchemes: PENERIMAAN_TAX_SCHEMES_CATALOG,
        collectorProfiles: PENERIMAAN_COLLECTOR_PROFILES_CATALOG,
        businessUnits: orderedUnits.map((u) => {
          // FIN-29: target tahun berjalan dari RevenueTarget, bulan berjalan sebagai target bulanan.
          const t = currentTargets.get(u.code);
          return {
            id: u.id,
            code: u.code,
            name: u.name,
            annualTarget: t?.annualTotal ?? 0,
            monthlyTarget: t?.monthTotal ?? 0,
          };
        }),
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

const updateMasterConfigSchema = z.object({
  taxRemittanceBank: z
    .object({
      bankLabel: z.string().min(2),
      accountNo: z.string().min(5),
      accountHolder: z.string().min(3),
    })
    .optional(),
  signatory: z
    .object({
      managerTitle: z.string().min(3),
      managerName: z.string().min(3),
      managerNip: z.string().min(3),
      headTitle: z.string().min(3),
      headName: z.string().min(3),
      headNip: z.string().min(3),
      recipientTitle: z.string().min(3),
      letterPrefix: z.string().min(2),
    })
    .optional(),
});

penerimaanRouter.put('/master/config', requirePermission('payment:approve'), async (req, res, next) => {
  try {
    const parsed = updateMasterConfigSchema.parse(req.body);
    const current = await loadPenerimaanMasterConfig();

    const nextConfig: PenerimaanMasterConfig = {
      taxRemittanceBank: parsed.taxRemittanceBank
        ? {
            bankLabel: parsed.taxRemittanceBank.bankLabel.trim(),
            accountNo: parsed.taxRemittanceBank.accountNo.trim(),
            accountHolder: parsed.taxRemittanceBank.accountHolder.trim(),
          }
        : current.taxRemittanceBank,
      signatory: parsed.signatory
        ? {
            managerTitle: parsed.signatory.managerTitle.trim(),
            managerName: parsed.signatory.managerName.trim(),
            managerNip: parsed.signatory.managerNip.trim(),
            headTitle: parsed.signatory.headTitle.trim(),
            headName: parsed.signatory.headName.trim(),
            headNip: parsed.signatory.headNip.trim(),
            recipientTitle: parsed.signatory.recipientTitle.trim(),
            letterPrefix: parsed.signatory.letterPrefix.trim(),
          }
        : current.signatory,
    };

    await prisma.$transaction(async (tx) => {
      await tx.systemSetting.upsert({
        where: { key: PENERIMAAN_MASTER_SETTING_KEY },
        update: {
          value: JSON.stringify(nextConfig),
          updatedById: req.user!.userId,
        },
        create: {
          key: PENERIMAAN_MASTER_SETTING_KEY,
          value: JSON.stringify(nextConfig),
          category: 'PENERIMAAN',
          description: 'Master Data Penerimaan: Rekening Tujuan Pajak dan Pejabat Penandatangan',
          updatedById: req.user!.userId,
        },
      });


      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'PENERIMAAN_MASTER_CONFIG_UPDATED',
          module: 'REVENUE',
          entityType: 'SystemSetting',
          entityId: PENERIMAAN_MASTER_SETTING_KEY,
          entityCode: PENERIMAAN_MASTER_SETTING_KEY,
          summary: 'Memperbarui Master Data Penerimaan (Rekening Bank, Pejabat Penandatangan, atau Target RAB Pendapatan)',
          beforeData: current,
          afterData: nextConfig,
          requestId: req.requestId,
        },
        tx as any
      );
    });

    res.json({ success: true, data: nextConfig, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});
