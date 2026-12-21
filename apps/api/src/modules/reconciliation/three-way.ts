import { READY_FOR_TREASURER_WHERE, isReadyForTreasurerPayment } from '../revenue/review-visibility.js';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { registerAttachmentTarget } from '../attachments/registry.js';
import { linkInvoiceToDailyRevenue } from '../revenue/daily-revenue.js';
import { scheduleView, stageLabel } from '../revenue/installments.js';
import { customerWithheldTax } from '../revenue/tax-engine.js';

/**
 * FIN-32 Rekonsiliasi Tiga Sumber Data (three way matching).
 *
 * Satu baris rekonsiliasi = satu catatan pendapatan harian (Payment dengan revenueType). Aturan yang
 * dikonfirmasi Nafis (2026-12-09):
 * - Tiga sumber: mutasi rekening koran, invoice di sistem yang ditautkan Staf Unit, dan faktur pajak
 *   yang diisi Bendahara per invoice.
 * - Mutasi bank dicocokkan per sumber bayar (Transfer, QRIS, Debit, Kredit). Nominal harus persis sama,
 *   tanggal mutasi boleh sama atau H+1. Potongan MDR tidak ditoleransi: jadi Selisih untuk FIN-33.
 * - Tunai tidak dicocokkan ke bank. Bendahara memeriksa bukti Tunai yang diunggah lalu menandai Cocok atau Selisih.
 * - Invoice atau faktur yang tidak ada dihitung Selisih (belum lengkap).
 * - Hasil Cocok hanya kalau semua komponen Cocok. Finalisasi (FIN-34) mensyaratkan hasil Cocok.
 */
export const threeWayRouter = Router();

const UNIT_VERIFIED = 'UNIT_VERIFIED';
const FINAL = 'APPROVED';
const RECONCILABLE_STATUSES = [UNIT_VERIFIED, FINAL];
const SOURCE_LINE_ENTITY = 'PaymentSourceLine';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Mutasi bank boleh tercatat pada tanggal yang sama atau sehari setelah tanggal pendapatan (pencairan H+1). */
const MAX_BANK_LAG_DAYS = 1;

const SOURCE_LABEL: Record<string, string> = {
  TRANSFER: 'Transfer',
  QRIS: 'QRIS',
  DEBIT: 'Debit',
  KREDIT: 'Kredit',
  TUNAI: 'Tunai',
};

export type ComponentStatus = 'COCOK' | 'SELISIH' | 'BELUM_ADA';
// BELUM_LENGKAP: masih ada bagian yang belum diisi (mutasi, Tunai, invoice, faktur). SELISIH: ada beda angka.
export type ThreeWayResult = 'COCOK' | 'SELISIH' | 'BELUM_LENGKAP';

const dayIndex = (d: Date) => Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / DAY_MS);
const isoDate = (d: Date) => d.toISOString().slice(0, 10);
const rupiah = (cents: bigint) => {
  const neg = cents < 0n;
  const abs = neg ? -cents : cents;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const frac = abs % 100n;
  return `${neg ? '-' : ''}Rp ${whole}${frac ? `,${frac.toString().padStart(2, '0')}` : ''}`;
};

const paymentInclude = {
  businessUnit: { select: { id: true, code: true, name: true } },
  sourceLines: { orderBy: { createdAt: 'asc' as const } },
  invoiceInstallment: true,
  customerInvoice: {
    select: {
      id: true,
      docNumber: true,
      status: true,
      approvalStatus: true,
      totalAmount: true,
      balanceDue: true,
      // Pembayaran bertahap: catatan harian Final lain di invoice yang sama, untuk menghitung sisa tagihan saat itu.
      payments: {
        where: { revenueType: { not: null }, status: { not: 'VOID' }, approvalStatus: 'APPROVED' },
        select: { id: true, grossAmount: true, approvedAt: true, journalEntryId: true },
      },
      dppPpn: true,
      ppnAmount: true,
      // FIN-70: pajak yang dipotong pelanggan menentukan wajib tidaknya bukti potong.
      taxScheme: true,
      taxCollectorProfile: true,
      pph42Amount: true,
      pph23Amount: true,
      pph23Rate15Amount: true,
      businessUnitId: true,
      customer: { select: { name: true } },
      fakturPajak: true,
    },
  },
} satisfies Prisma.PaymentInclude;

type ReconPayment = Prisma.PaymentGetPayload<{ include: typeof paymentInclude }>;
type BankLine = Prisma.BankStatementLineGetPayload<{ include: { bankAccount: { select: { code: true } } } }>;

function evaluate(
  p: ReconPayment,
  bankBySourceLine: Map<string, BankLine>,
  tunaiProofIds: Set<string>,
  discrepancy: DiscrepancyInfo | null,
  buktiPotongFiles: number
) {
  const reasons: string[] = [];
  const grossCents = toCents(p.grossAmount);

  // 1. Invoice
  const inv = p.customerInvoice;
  let invoice: Record<string, unknown>;
  if (!inv) {
    reasons.push('Invoice belum ditautkan.');
    invoice = { status: 'BELUM_ADA' as ComponentStatus };
  } else {
    const totalCents = toCents(inv.totalAmount);
    // Satu invoice bisa dibayar bertahap. Pembanding catatan ini adalah sisa tagihan sebelum catatan ini dibayar:
    // catatan yang belum Final memakai sisa tagihan sekarang, catatan Final menambahkan kembali dirinya
    // dan catatan Final sesudahnya.
    // Sisa tagihan invoice baru berkurang saat jurnal pelunasan catatan ini diposting (journalEntryId terisi).
    const isFinal = p.approvalStatus === 'APPROVED' && Boolean(p.journalEntryId);
    const myApprovedAt = p.approvedAt?.getTime() ?? 0;
    const paidFromHere = isFinal
      ? (inv.payments ?? [])
          .filter((o) => o.journalEntryId && (o.id === p.id || (o.approvedAt?.getTime() ?? 0) > myApprovedAt))
          .reduce((sum, o) => sum + toCents(o.grossAmount), 0n)
      : 0n;
    const balanceBeforeCents = toCents(inv.balanceDue) + paidFromHere;
    // Jadwal invoice: catatan membayar satu item (DP / Termin ke-n / Pelunasan) dan nominalnya harus sama persis.
    const inst = p.invoiceInstallment;
    const instLabel = inst ? stageLabel(inst.stage, inst.terminNo) : null;
    const partial = !inst && (p.paymentStage === 'UANG_MUKA' || p.paymentStage === 'TERMIN');
    const expectedCents = inst
      ? toCents(inst.amount)
      : partial
        ? grossCents <= balanceBeforeCents
          ? grossCents
          : balanceBeforeCents
        : balanceBeforeCents;
    const diff = grossCents - expectedCents;
    let status: ComponentStatus = 'COCOK';
    if (inv.status === 'VOID') {
      status = 'SELISIH';
      reasons.push(`Invoice ${inv.docNumber} sudah dibatalkan.`);
    } else if (inst && diff !== 0n) {
      status = 'SELISIH';
      reasons.push(`Nominal pendapatan ${rupiah(grossCents)} berbeda dengan ${instLabel} invoice ${inv.docNumber} ${rupiah(expectedCents)}.`);
    } else if (diff !== 0n) {
      status = 'SELISIH';
      reasons.push(
        partial
          ? `Nominal pendapatan ${rupiah(grossCents)} melebihi sisa tagihan invoice ${inv.docNumber} ${rupiah(balanceBeforeCents)}.`
          : balanceBeforeCents === totalCents
            ? `Nominal pendapatan ${rupiah(grossCents)} berbeda dengan invoice ${inv.docNumber} ${rupiah(totalCents)}.`
            : `Nominal pelunasan ${rupiah(grossCents)} berbeda dengan sisa tagihan invoice ${inv.docNumber} ${rupiah(balanceBeforeCents)}.`
      );
    }
    invoice = {
      status,
      id: inv.id,
      docNumber: inv.docNumber,
      customerName: inv.customer?.name ?? null,
      totalAmount: fromCents(totalCents),
      dppPpn: fromCents(toCents(inv.dppPpn)),
      ppnAmount: fromCents(toCents(inv.ppnAmount)),
      balanceBefore: fromCents(balanceBeforeCents),
      // Nominal yang ditagih untuk catatan ini: seluruh sisa tagihan, atau nominal DP/termin.
      expectedAmount: fromCents(expectedCents),
      paymentStage: p.paymentStage,
      installmentId: inst?.id ?? null,
      installmentLabel: instLabel,
      installmentDueDate: inst ? isoDate(inst.dueDate) : null,
      difference: fromCents(diff),
    };
  }

  // 2. Faktur pajak (per invoice)
  let faktur: Record<string, unknown>;
  if (!inv) {
    faktur = { status: 'BELUM_ADA' as ComponentStatus };
  } else if (!inv.fakturPajak) {
    reasons.push(`Faktur pajak untuk invoice ${inv.docNumber} belum diisi.`);
    faktur = { status: 'BELUM_ADA' as ComponentStatus, invoiceId: inv.id };
  } else {
    const f = inv.fakturPajak;
    const dppDiff = toCents(f.dpp) - toCents(inv.dppPpn);
    const ppnDiff = toCents(f.ppn) - toCents(inv.ppnAmount);
    const status: ComponentStatus = dppDiff === 0n && ppnDiff === 0n ? 'COCOK' : 'SELISIH';
    if (dppDiff !== 0n) reasons.push(`DPP faktur ${f.nomorFaktur} ${rupiah(toCents(f.dpp))} berbeda dengan invoice ${rupiah(toCents(inv.dppPpn))}.`);
    if (ppnDiff !== 0n) reasons.push(`PPN faktur ${f.nomorFaktur} ${rupiah(toCents(f.ppn))} berbeda dengan invoice ${rupiah(toCents(inv.ppnAmount))}.`);
    faktur = {
      status,
      invoiceId: inv.id,
      id: f.id,
      nomorFaktur: f.nomorFaktur,
      tanggalFaktur: isoDate(f.tanggalFaktur),
      dpp: fromCents(toCents(f.dpp)),
      ppn: fromCents(toCents(f.ppn)),
      dppDifference: fromCents(dppDiff),
      ppnDifference: fromCents(ppnDiff),
    };
  }

  // FIN-70: invoice dengan PPN/PPh yang dipotong pelanggan wajib dilampiri bukti potong per pendapatan harian.
  const withheld = inv ? customerWithheldTax(inv) : { ppn: 0, pph: 0, total: 0 };
  const buktiPotongRequired = withheld.total > 0;
  const buktiPotong = {
    status: (!buktiPotongRequired || buktiPotongFiles > 0 ? 'COCOK' : 'BELUM_ADA') as ComponentStatus,
    required: buktiPotongRequired,
    withheldPpn: fromCents(toCents(withheld.ppn)),
    withheldPph: fromCents(toCents(withheld.pph)),
    withheldTotal: fromCents(toCents(withheld.total)),
    fileCount: buktiPotongFiles,
  };
  if (buktiPotong.status === 'BELUM_ADA') {
    reasons.push(`Bukti potong pajak ${rupiah(toCents(withheld.total))} dari pelanggan belum diunggah.`);
  }

  // 3. Mutasi bank per sumber bayar; Tunai diperiksa manual.
  const sources = p.sourceLines.map((l) => {
    const label = SOURCE_LABEL[l.source] ?? l.source;
    const amountCents = toCents(l.amount);
    if (l.source === 'TUNAI') {
      const status: ComponentStatus =
        l.cashCheckStatus === 'COCOK' ? 'COCOK' : l.cashCheckStatus === 'SELISIH' ? 'SELISIH' : 'BELUM_ADA';
      if (status === 'BELUM_ADA') reasons.push('Bukti Tunai belum diperiksa Bendahara.');
      if (status === 'SELISIH') reasons.push(`Tunai ditandai Selisih: ${l.cashCheckNote ?? '-'}`);
      return {
        id: l.id,
        source: l.source,
        label,
        amount: fromCents(amountCents),
        kind: 'MANUAL' as const,
        status,
        hasProof: tunaiProofIds.has(l.id),
        cashCheckNote: l.cashCheckNote,
        cashCheckedByName: l.cashCheckedByName,
        cashCheckedAt: l.cashCheckedAt ? l.cashCheckedAt.toISOString() : null,
      };
    }
    const bank = bankBySourceLine.get(l.id);
    if (!bank) {
      reasons.push(`Mutasi bank untuk ${label} ${rupiah(amountCents)} belum ditemukan.`);
      return { id: l.id, source: l.source, label, amount: fromCents(amountCents), kind: 'BANK' as const, status: 'BELUM_ADA' as ComponentStatus, bank: null, mdrFee: null, mdrRecordedByName: null };
    }
    const diff = toCents(bank.amount) - amountCents;
    // FIN-33: potongan MDR yang dicatat Bendahara menutup selisih kurang sebesar nominalnya.
    const mdrCents = l.mdrFeeAmount ? toCents(l.mdrFeeAmount) : 0n;
    const lag = dayIndex(bank.transactionDate) - dayIndex(p.paymentDate);
    let status: ComponentStatus = 'COCOK';
    if (diff + mdrCents !== 0n) {
      status = 'SELISIH';
      reasons.push(
        mdrCents > 0n
          ? `Mutasi ${label} ${rupiah(toCents(bank.amount))} ditambah MDR ${rupiah(mdrCents)} tidak sama dengan pendapatan ${rupiah(amountCents)}.`
          : `Mutasi ${label} ${rupiah(toCents(bank.amount))} berbeda ${rupiah(diff)} dari pendapatan ${rupiah(amountCents)}.`
      );
    }
    // Batas tanggal H sampai H+1 hanya dipakai pencocokan otomatis. Mutasi yang dipilih Bendahara sendiri
    // dinilai dari nominalnya saja; tanggal di luar batas hanya ditandai sebagai info.
    const outsideWindow = lag < 0 || lag > MAX_BANK_LAG_DAYS;
    return {
      id: l.id,
      source: l.source,
      label,
      amount: fromCents(amountCents),
      kind: 'BANK' as const,
      status,
      bank: {
        id: bank.id,
        transactionDate: isoDate(bank.transactionDate),
        referenceNo: bank.referenceNo,
        description: bank.description,
        amount: fromCents(toCents(bank.amount)),
        difference: fromCents(diff),
        bankAccountCode: bank.bankAccount.code,
        outsideWindow,
      },
      mdrFee: mdrCents > 0n ? fromCents(mdrCents) : null,
      mdrRecordedByName: l.mdrRecordedByName,
    };
  });

  const allCocok =
    (invoice.status as ComponentStatus) === 'COCOK' &&
    (faktur.status as ComponentStatus) === 'COCOK' &&
    buktiPotong.status === 'COCOK' &&
    sources.length > 0 &&
    sources.every((s) => s.status === 'COCOK');
  const anySelisih =
    (invoice.status as ComponentStatus) === 'SELISIH' ||
    (faktur.status as ComponentStatus) === 'SELISIH' ||
    sources.some((s) => s.status === 'SELISIH');
  const result: ThreeWayResult = allCocok ? 'COCOK' : anySelisih ? 'SELISIH' : 'BELUM_LENGKAP';

  // Nominal selisih resmi otomatis: selisih invoice dibanding total selisih mutasi (sudah dikurangi MDR),
  // diambil yang terbesar supaya satu salah catat Buku Harian tidak terhitung dua kali di invoice dan mutasi.
  const invoiceDiffCents = (invoice.status as ComponentStatus) === 'SELISIH' && invoice.difference ? abs(toCents(invoice.difference as string)) : 0n;
  const bankDiffCents = sources.reduce((sum, s) => {
    if (s.kind !== 'BANK' || !s.bank || s.status !== 'SELISIH') return sum;
    return sum + abs(toCents(s.bank.difference) + (s.mdrFee ? toCents(s.mdrFee) : 0n));
  }, 0n);
  const discrepancyAmount = {
    invoice: fromCents(invoiceDiffCents),
    bank: fromCents(bankDiffCents),
    total: fromCents(invoiceDiffCents > bankDiffCents ? invoiceDiffCents : bankDiffCents),
  };

  return {
    paymentId: p.id,
    receiptNumber: p.receiptNumber,
    status: p.approvalStatus,
    locked: p.approvalStatus === FINAL,
    revenueType: p.revenueType,
    paymentDate: isoDate(p.paymentDate),
    payerName: p.payerName,
    activityTitle: p.activityTitle,
    businessUnitCode: p.businessUnit?.code ?? null,
    businessUnitName: p.businessUnit?.name ?? null,
    grossAmount: fromCents(grossCents),
    result,
    rincianLabel: p.rincianLabel,
    // Adhoc (di luar DRAUK): Bendahara mengecek skema pajak terhadap COA; kalau salah, dikembalikan ke Staf Unit.
    isAdhoc: p.isAdhoc,
    revenueAccountCode: p.revenueAccountCode,
    taxScheme: p.taxScheme,
    receivedByName: p.receivedByName,
    paymentStage: p.paymentStage,
    reasons,
    invoice,
    faktur,
    buktiPotong,
    sources,
    discrepancy,
    discrepancyAmount,
  };
}

function abs(v: bigint) {
  return v < 0n ? -v : v;
}

export type ThreeWayRow = ReturnType<typeof evaluate>;

/** FIN-33: selisih terakhir milik pendapatan, ditampilkan di baris rekonsiliasi. */
export interface DiscrepancyInfo {
  id: string;
  docNumber: string;
  status: string;
  resolvedAt: string | null;
  amount: string;
  cause: string;
  createdByName: string | null;
  createdAt: string;
}

/** Menghitung hasil rekonsiliasi untuk pembayaran yang dicari dengan filter. */
export async function computeThreeWay(db: Prisma.TransactionClient | typeof prisma, where: Prisma.PaymentWhereInput, take?: number) {
  const payments = await db.payment.findMany({
    where,
    include: paymentInclude,
    orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }],
    take,
  });
  const lineIds = payments.flatMap((p) => p.sourceLines.map((l) => l.id));
  const [bankLines, proofs] = await Promise.all([
    lineIds.length
      ? db.bankStatementLine.findMany({
          where: { matchedEntityType: SOURCE_LINE_ENTITY, matchedEntityId: { in: lineIds }, matchStatus: 'MATCHED' },
          include: { bankAccount: { select: { code: true } } },
        })
      : Promise.resolve([] as BankLine[]),
    lineIds.length
      ? db.fileAttachment.findMany({
          where: { module: 'REVENUE_PAYMENT', documentType: 'PAYMENT_PROOF', entityId: { in: lineIds } },
          select: { entityId: true },
        })
      : Promise.resolve([] as Array<{ entityId: string }>),
  ]);
  const bankBySourceLine = new Map(bankLines.map((b) => [b.matchedEntityId!, b]));
  const buktiPotong = payments.length
    ? await db.fileAttachment.groupBy({
        by: ['entityId'],
        where: { module: BUKTI_POTONG_MODULE, entityId: { in: payments.map((p) => p.id) } },
        _count: { _all: true },
      })
    : [];
  const buktiPotongCount = new Map(buktiPotong.map((b) => [b.entityId, b._count._all]));
  const proofIds = new Set(proofs.map((a) => a.entityId));
  const discrepancies = payments.length
    ? await db.revenueDiscrepancy.findMany({
        where: { paymentId: { in: payments.map((p) => p.id) } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, docNumber: true, status: true, paymentId: true, resolvedAt: true, amount: true, cause: true, createdByName: true, createdAt: true },
      })
    : [];
  const latest = new Map<string, DiscrepancyInfo>();
  for (const d of discrepancies) {
    if (!latest.has(d.paymentId)) {
      latest.set(d.paymentId, {
        id: d.id,
        docNumber: d.docNumber,
        status: d.status,
        resolvedAt: d.resolvedAt ? d.resolvedAt.toISOString() : null,
        amount: fromCents(toCents(d.amount)),
        cause: d.cause,
        createdByName: d.createdByName,
        createdAt: d.createdAt.toISOString(),
      });
    }
  }
  return payments.map((p) => evaluate(p, bankBySourceLine, proofIds, latest.get(p.id) ?? null, buktiPotongCount.get(p.id) ?? 0));
}

/** Hasil rekonsiliasi satu pendapatan harian. Dipakai finalisasi FIN-34. */
export async function threeWayForPayment(db: Prisma.TransactionClient | typeof prisma, paymentId: string) {
  const [row] = await computeThreeWay(db, { id: paymentId });
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Pencocokan otomatis mutasi bank ke sumber bayar pendapatan harian
// ---------------------------------------------------------------------------

/**
 * Mencocokkan mutasi kredit yang belum cocok ke sumber bayar non-Tunai dari pendapatan harian yang sudah
 * diverifikasi Manager Unit. Syarat: nominal persis sama dan tanggal mutasi H atau H+1. Kalau ada beberapa
 * kandidat, yang berita/referensinya memuat nomor BH didahulukan, lalu yang tanggalnya paling dekat.
 */
export async function autoMatchDailyRevenueLines(
  tx: Prisma.TransactionClient,
  bankLineWhere: Prisma.BankStatementLineWhereInput,
  actor: { userId: string; fullName: string }
): Promise<{ matched: number; importIds: string[] }> {
  const bankLines = await tx.bankStatementLine.findMany({
    where: {
      ...bankLineWhere,
      direction: 'CREDIT',
      // Mutasi yang ditandai Exception di Mutasi Bank sengaja dikecualikan, jangan ikut dipasangkan.
      matchStatus: { notIn: ['MATCHED', 'EXCEPTION'] },
      bankAccount: { domain: 'PENERIMAAN' },
      statementImport: { status: { not: 'FINALIZED' } },
    },
    orderBy: { transactionDate: 'asc' },
  });
  if (!bankLines.length) return { matched: 0, importIds: [] };

  const minDay = Math.min(...bankLines.map((b) => dayIndex(b.transactionDate)));
  const maxDay = Math.max(...bankLines.map((b) => dayIndex(b.transactionDate)));
  const sourceLines = await tx.paymentSourceLine.findMany({
    where: {
      source: { not: 'TUNAI' },
      payment: {
        revenueType: { not: null },
        ...READY_FOR_TREASURER_WHERE,
        status: { not: 'VOID' },
        paymentDate: { gte: new Date((minDay - MAX_BANK_LAG_DAYS) * DAY_MS), lt: new Date((maxDay + 1) * DAY_MS) },
      },
    },
    include: { payment: { select: { receiptNumber: true, paymentDate: true } } },
    orderBy: { createdAt: 'asc' },
  });
  if (!sourceLines.length) return { matched: 0, importIds: [] };

  const alreadyMatched = new Set(
    (
      await tx.bankStatementLine.findMany({
        where: { matchedEntityType: SOURCE_LINE_ENTITY, matchedEntityId: { in: sourceLines.map((s) => s.id) }, matchStatus: 'MATCHED' },
        select: { matchedEntityId: true },
      })
    ).map((b) => b.matchedEntityId!)
  );

  const usedBank = new Set<string>();
  const importIds = new Set<string>();
  let matched = 0;
  for (const sl of sourceLines) {
    if (alreadyMatched.has(sl.id)) continue;
    const amount = toCents(sl.amount);
    const payDay = dayIndex(sl.payment.paymentDate);
    const receipt = sl.payment.receiptNumber.toUpperCase();
    const candidates = bankLines.filter((b) => {
      if (usedBank.has(b.id) || toCents(b.amount) !== amount) return false;
      const lag = dayIndex(b.transactionDate) - payDay;
      return lag >= 0 && lag <= MAX_BANK_LAG_DAYS;
    });
    if (!candidates.length) continue;
    const mentions = (b: (typeof bankLines)[number]) =>
      `${b.referenceNo} ${b.description}`.toUpperCase().includes(receipt) ? 0 : 1;
    candidates.sort(
      (a, b) => mentions(a) - mentions(b) || dayIndex(a.transactionDate) - dayIndex(b.transactionDate)
    );
    const pick = candidates[0];
    const changed = await tx.bankStatementLine.updateMany({
      where: { id: pick.id, matchStatus: { not: 'MATCHED' } },
      data: {
        matchStatus: 'MATCHED',
        matchedEntityType: SOURCE_LINE_ENTITY,
        matchedEntityId: sl.id,
        matchedDocNumber: `${sl.payment.receiptNumber} ${SOURCE_LABEL[sl.source] ?? sl.source}`,
        exceptionNote: null,
        reconciledById: actor.userId,
        reconciledByName: actor.fullName,
        reconciledAt: new Date(),
      },
    });
    if (changed.count !== 1) continue;
    usedBank.add(pick.id);
    importIds.add(pick.importId);
    matched++;
  }
  for (const importId of importIds) await refreshImportCounts(tx, importId);
  return { matched, importIds: [...importIds] };
}

export async function refreshImportCounts(tx: Prisma.TransactionClient, importId: string) {
  const [total, matchedCount] = await Promise.all([
    tx.bankStatementLine.count({ where: { importId } }),
    tx.bankStatementLine.count({ where: { importId, matchStatus: 'MATCHED' } }),
  ]);
  await tx.bankStatementImport.update({ where: { id: importId }, data: { matchedCount, unmatchedCount: total - matchedCount } });
}

// ---------------------------------------------------------------------------
// Validasi
// ---------------------------------------------------------------------------
const idSchema = z.string().trim().min(1).max(64);
const dateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal harus berformat YYYY-MM-DD.')
  .refine((v) => !Number.isNaN(new Date(`${v}T00:00:00.000Z`).getTime()) && new Date(`${v}T00:00:00.000Z`).toISOString().slice(0, 10) === v, 'Tanggal tidak valid.');
const moneySchema = z
  .string()
  .trim()
  .regex(/^\d{1,15}(\.\d{1,2})?$/, 'Nominal harus angka positif dengan maksimal 2 angka desimal.');

const listQuerySchema = z
  .object({
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    businessUnitId: idSchema.optional(),
    result: z.enum(['ALL', 'COCOK', 'SELISIH', 'BELUM_LENGKAP']).default('ALL'),
  })
  .strict();

const rangeSchema = z.object({ from: dateSchema, to: dateSchema }).strict();

function resolveRange(from?: string, to?: string) {
  const now = new Date(Date.now() + 7 * 60 * 60 * 1000); // Asia/Jakarta
  const defFrom = `${now.toISOString().slice(0, 7)}-01`;
  const f = from ?? defFrom;
  const t = to ?? now.toISOString().slice(0, 10);
  const start = new Date(`${f}T00:00:00.000Z`);
  const end = new Date(`${t}T00:00:00.000Z`);
  if (end < start) throw new AppError(400, 'INVALID_RANGE', 'Tanggal akhir tidak boleh sebelum tanggal awal.');
  if ((end.getTime() - start.getTime()) / DAY_MS > 366) throw new AppError(400, 'RANGE_TOO_LONG', 'Rentang maksimal 366 hari.');
  return { from: f, to: t, start, endExclusive: new Date(end.getTime() + DAY_MS) };
}

const bankMatchSchema = z.object({ bankLineId: idSchema }).strict();
const cashCheckSchema = z
  .object({
    result: z.enum(['COCOK', 'SELISIH']),
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine((v) => v.result === 'COCOK' || (v.note && v.note.length >= 5), {
    message: 'Alasan selisih wajib diisi minimal 5 karakter.',
    path: ['note'],
  });

const fakturSchema = z
  .object({
    nomorFaktur: z
      .string()
      .trim()
      .regex(/^[0-9][0-9.\-]{9,29}$/, 'Nomor faktur hanya berisi angka, titik, atau tanda hubung (10 sampai 30 karakter).'),
    tanggalFaktur: dateSchema,
    dpp: moneySchema,
    ppn: moneySchema,
  })
  .strict();

function audit(req: Request, data: { action: string; entityType: string; entityId: string; entityCode?: string | null; summary: string; beforeData?: unknown; afterData?: unknown }) {
  return {
    actorId: req.user!.userId,
    actorName: req.user!.fullName,
    actorRole: req.user!.roleCode,
    module: 'RECONCILIATION',
    ipAddress: req.ip ?? null,
    requestId: req.requestId,
    ...data,
  };
}

/** Sumber bayar yang hanya boleh diubah saat pendapatan berstatus Terverifikasi Manager Unit (belum Final). */
async function loadEditableSourceLine(db: Prisma.TransactionClient | typeof prisma, id: string) {
  const line = await db.paymentSourceLine.findUnique({
    where: { id },
    include: { payment: { select: { id: true, receiptNumber: true, approvalStatus: true, customerInvoiceId: true, customerDataPending: true, revenueType: true, status: true, paymentDate: true } } },
  });
  if (!line || !line.payment.revenueType || line.payment.status === 'VOID') {
    throw new AppError(404, 'SOURCE_LINE_NOT_FOUND', 'Sumber bayar pendapatan tidak ditemukan.');
  }
  if (line.payment.approvalStatus === FINAL) {
    throw new AppError(409, 'LOCKED_FINAL', `Pendapatan ${line.payment.receiptNumber} sudah Final dan terkunci.`);
  }
  if (!isReadyForTreasurerPayment(line.payment)) {
    throw new AppError(409, 'NOT_READY_FOR_RECONCILIATION', `Pendapatan ${line.payment.receiptNumber} belum sampai di Bendahara (invoice belum dilengkapi).`);
  }
  return line;
}

// ---------------------------------------------------------------------------
// Endpoint
// ---------------------------------------------------------------------------
threeWayRouter.get('/', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const q = listQuerySchema.parse(req.query);
    const range = resolveRange(q.from, q.to);
    const rows = await computeThreeWay(prisma, {
      revenueType: { not: null },
      OR: [...READY_FOR_TREASURER_WHERE.OR, { approvalStatus: FINAL }],
      status: { not: 'VOID' },
      paymentDate: { gte: range.start, lt: range.endExclusive },
      ...(q.businessUnitId ? { businessUnitId: q.businessUnitId } : {}),
    }, 1000);
    const summary = {
      total: rows.length,
      cocok: rows.filter((r) => r.result === 'COCOK').length,
      selisih: rows.filter((r) => r.result === 'SELISIH').length,
      belumLengkap: rows.filter((r) => r.result === 'BELUM_LENGKAP').length,
    };
    const data = q.result === 'ALL' ? rows : rows.filter((r) => r.result === q.result);
    res.json({ success: true, data: { range: { from: range.from, to: range.to }, summary, rows: data }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

threeWayRouter.post('/auto-match', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const body = rangeSchema.parse(req.body);
    const range = resolveRange(body.from, body.to);
    const result = await prisma.$transaction(async (tx) => {
      const r = await autoMatchDailyRevenueLines(
        tx,
        { transactionDate: { gte: range.start, lt: new Date(range.endExclusive.getTime() + MAX_BANK_LAG_DAYS * DAY_MS) } },
        { userId: req.user!.userId, fullName: req.user!.fullName }
      );
      if (r.matched > 0) {
        await recordAuditLog(
          audit(req, {
            action: 'THREE_WAY_AUTO_MATCH',
            entityType: 'BankStatementLine',
            entityId: `${range.from}..${range.to}`,
            summary: `Mencocokkan otomatis ${r.matched} mutasi bank ke sumber bayar pendapatan harian (${range.from} s.d. ${range.to})`,
          }),
          tx as typeof prisma
        );
      }
      return r;
    });
    res.json({ success: true, data: { matched: result.matched }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

threeWayRouter.get('/source-lines/:id/bank-candidates', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const line = await loadEditableSourceLine(prisma, idSchema.parse(req.params.id));
    if (line.source === 'TUNAI') throw new AppError(400, 'CASH_NOT_BANK_MATCHED', 'Tunai tidak dicocokkan ke mutasi bank.');
    const payDay = dayIndex(line.payment.paymentDate);
    // ?all=1: semua mutasi masuk yang belum dicocokkan (untuk dropdown pencarian), bukan hanya sekitar tanggal transaksi.
    const all = req.query.all === '1';
    const rows = await prisma.bankStatementLine.findMany({
      where: {
        direction: 'CREDIT',
        matchStatus: { notIn: ['MATCHED', 'EXCEPTION'] }, // Exception (jasa giro, biaya admin) bukan pendapatan
        bankAccount: { domain: 'PENERIMAAN' },
        statementImport: { status: { not: 'FINALIZED' } },
        ...(all ? {} : { transactionDate: { gte: new Date((payDay - 3) * DAY_MS), lt: new Date((payDay + 4) * DAY_MS) } }),
      },
      include: { bankAccount: { select: { code: true } } },
      orderBy: { transactionDate: 'desc' },
      take: all ? 1000 : 200,
    });
    const amount = toCents(line.amount);
    const abs = (v: bigint) => (v < 0n ? -v : v);
    rows.sort((a, b) => {
      const da = abs(toCents(a.amount) - amount);
      const db = abs(toCents(b.amount) - amount);
      return da === db ? a.transactionDate.getTime() - b.transactionDate.getTime() : da < db ? -1 : 1;
    });
    res.json({
      success: true,
      data: (all ? rows : rows.slice(0, 20)).map((b) => ({
        id: b.id,
        transactionDate: isoDate(b.transactionDate),
        referenceNo: b.referenceNo,
        description: b.description,
        amount: fromCents(toCents(b.amount)),
        difference: fromCents(toCents(b.amount) - amount),
        bankAccountCode: b.bankAccount.code,
      })),
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

threeWayRouter.post('/source-lines/:id/bank-match', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const body = bankMatchSchema.parse(req.body);
    await prisma.$transaction(async (tx) => {
      const line = await loadEditableSourceLine(tx, id);
      if (line.source === 'TUNAI') throw new AppError(400, 'CASH_NOT_BANK_MATCHED', 'Tunai tidak dicocokkan ke mutasi bank.');
      const existing = await tx.bankStatementLine.count({
        where: { matchedEntityType: SOURCE_LINE_ENTITY, matchedEntityId: line.id, matchStatus: 'MATCHED' },
      });
      if (existing > 0) throw new AppError(409, 'SOURCE_ALREADY_MATCHED', 'Sumber bayar ini sudah punya mutasi bank. Lepaskan dulu sebelum memilih yang lain.');

      const bank = await tx.bankStatementLine.findUnique({
        where: { id: body.bankLineId },
        include: { bankAccount: true, statementImport: { select: { status: true } } },
      });
      if (!bank || bank.direction !== 'CREDIT' || bank.bankAccount.domain !== 'PENERIMAAN') {
        throw new AppError(404, 'BANK_LINE_NOT_FOUND', 'Mutasi masuk rekening Pendapatan tidak ditemukan.');
      }
      if (bank.statementImport.status === 'FINALIZED') {
        throw new AppError(409, 'RECONCILIATION_FINALIZED', 'Sesi rekening koran mutasi ini sudah difinalisasi.');
      }
      const changed = await tx.bankStatementLine.updateMany({
        where: { id: bank.id, matchStatus: { not: 'MATCHED' } },
        data: {
          matchStatus: 'MATCHED',
          matchedEntityType: SOURCE_LINE_ENTITY,
          matchedEntityId: line.id,
          matchedDocNumber: `${line.payment.receiptNumber} ${SOURCE_LABEL[line.source] ?? line.source}`,
          exceptionNote: null,
          reconciledById: req.user!.userId,
          reconciledByName: req.user!.fullName,
          reconciledAt: new Date(),
        },
      });
      if (changed.count !== 1) throw new AppError(409, 'BANK_LINE_ALREADY_MATCHED', 'Mutasi ini sudah dicocokkan ke transaksi lain.');
      await refreshImportCounts(tx, bank.importId);
      await recordAuditLog(
        audit(req, {
          action: 'THREE_WAY_BANK_MATCHED',
          entityType: 'BankStatementLine',
          entityId: bank.id,
          entityCode: line.payment.receiptNumber,
          summary: `Mutasi ${bank.referenceNo} dicocokkan ke ${SOURCE_LABEL[line.source] ?? line.source} ${line.payment.receiptNumber}`,
          afterData: { sourceLineId: line.id, bankAmount: fromCents(toCents(bank.amount)), sourceAmount: fromCents(toCents(line.amount)) },
        }),
        tx as typeof prisma
      );
    });
    const row = await threeWayForPaymentOfLine(id);
    res.json({ success: true, data: row, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

threeWayRouter.delete('/source-lines/:id/bank-match', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    await prisma.$transaction(async (tx) => {
      const line = await loadEditableSourceLine(tx, id);
      const bank = await tx.bankStatementLine.findFirst({
        where: { matchedEntityType: SOURCE_LINE_ENTITY, matchedEntityId: line.id, matchStatus: 'MATCHED' },
        include: { statementImport: { select: { status: true } } },
      });
      if (!bank) throw new AppError(404, 'BANK_MATCH_NOT_FOUND', 'Sumber bayar ini belum punya mutasi bank.');
      if (bank.statementImport.status === 'FINALIZED') {
        throw new AppError(409, 'RECONCILIATION_FINALIZED', 'Sesi rekening koran mutasi ini sudah difinalisasi.');
      }
      await tx.bankStatementLine.update({
        where: { id: bank.id },
        data: {
          matchStatus: 'UNMATCHED',
          matchedEntityType: null,
          matchedEntityId: null,
          matchedDocNumber: null,
          reconciledById: null,
          reconciledByName: null,
          reconciledAt: null,
        },
      });
      // FIN-33: potongan MDR hanya berlaku untuk mutasi yang dipasangkan.
      await tx.paymentSourceLine.update({
        where: { id: line.id },
        data: { mdrFeeAmount: null, mdrRecordedById: null, mdrRecordedByName: null, mdrRecordedAt: null },
      });
      await refreshImportCounts(tx, bank.importId);
      await recordAuditLog(
        audit(req, {
          action: 'THREE_WAY_BANK_UNMATCHED',
          entityType: 'BankStatementLine',
          entityId: bank.id,
          entityCode: line.payment.receiptNumber,
          summary: `Mutasi ${bank.referenceNo} dilepas dari ${SOURCE_LABEL[line.source] ?? line.source} ${line.payment.receiptNumber}`,
        }),
        tx as typeof prisma
      );
    });
    const row = await threeWayForPaymentOfLine(id);
    res.json({ success: true, data: row, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

threeWayRouter.post('/source-lines/:id/cash-check', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const body = cashCheckSchema.parse(req.body);
    await prisma.$transaction(async (tx) => {
      const line = await loadEditableSourceLine(tx, id);
      if (line.source !== 'TUNAI') throw new AppError(400, 'NOT_CASH_SOURCE', 'Pemeriksaan manual hanya untuk sumber Tunai.');
      const changed = await tx.paymentSourceLine.updateMany({
        where: { id: line.id, payment: READY_FOR_TREASURER_WHERE },
        data: {
          cashCheckStatus: body.result,
          cashCheckNote: body.result === 'SELISIH' ? body.note! : body.note || null,
          cashCheckedById: req.user!.userId,
          cashCheckedByName: req.user!.fullName,
          cashCheckedAt: new Date(),
        },
      });
      if (changed.count !== 1) throw new AppError(409, 'STATUS_CHANGED', 'Status pendapatan sudah berubah. Muat ulang halaman.');
      await recordAuditLog(
        audit(req, {
          action: 'THREE_WAY_CASH_CHECKED',
          entityType: 'PaymentSourceLine',
          entityId: line.id,
          entityCode: line.payment.receiptNumber,
          summary: `Tunai ${line.payment.receiptNumber} ditandai ${body.result === 'COCOK' ? 'Cocok' : 'Selisih'}`,
          beforeData: { cashCheckStatus: line.cashCheckStatus, cashCheckNote: line.cashCheckNote },
          afterData: { cashCheckStatus: body.result, cashCheckNote: body.note ?? null },
        }),
        tx as typeof prisma
      );
    });
    const row = await threeWayForPaymentOfLine(id);
    res.json({ success: true, data: row, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Invoice saat Periksa: Bendahara memilih atau mengganti invoice catatan dari daftar invoice unit yang sama.
// ---------------------------------------------------------------------------
const INVOICE_CANDIDATE_STATUSES = ['ISSUED', 'PARTIALLY_PAID', 'OVERDUE', 'SENT'];

threeWayRouter.get('/payments/:id/invoice-candidates', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const id = z.string().uuid().parse(req.params.id);
    const payment = await prisma.payment.findUnique({ where: { id }, select: { id: true, businessUnitId: true, customerInvoiceId: true, revenueType: true } });
    if (!payment || !payment.revenueType) throw new AppError(404, 'DAILY_REVENUE_NOT_FOUND', 'Catatan pendapatan harian tidak ditemukan.');
    const invoices = await prisma.customerInvoice.findMany({
      where: {
        businessUnitId: payment.businessUnitId ?? undefined,
        OR: [
          { id: payment.customerInvoiceId ?? '00000000-0000-0000-0000-000000000000' },
          { approvalStatus: 'APPROVED', status: { in: INVOICE_CANDIDATE_STATUSES }, balanceDue: { gt: 0 } },
        ],
      },
      include: {
        customer: { select: { name: true } },
        installments: true,
        payments: {
          where: { status: { not: 'VOID' } },
          select: {
            id: true,
            receiptNumber: true,
            status: true,
            approvalStatus: true,
            revenueType: true,
            invoiceInstallmentId: true,
            grossAmount: true,
            paymentStage: true,
            paymentDate: true,
            createdAt: true,
          },
        },
      },
      orderBy: { issueDate: 'desc' },
      take: 500,
    });
    const data = invoices
      .map((inv) => ({ inv, schedule: scheduleView(inv) }))
      // Invoice ditawarkan kalau masih punya item jadwal yang belum dibayar (atau item milik catatan ini).
      .filter(({ inv, schedule }) => inv.id === payment.customerInvoiceId || schedule.some((it) => it.state === 'BELUM'))
      .map(({ inv, schedule }) => ({
        id: inv.id,
        docNumber: inv.docNumber,
        customerName: inv.customer?.name ?? null,
        activityTitle: inv.activityTitle,
        invoiceType: inv.invoiceType,
        status: inv.status,
        approvalStatus: inv.approvalStatus,
        issueDate: isoDate(inv.issueDate),
        totalAmount: fromCents(toCents(inv.totalAmount)),
        paidAmount: fromCents(toCents(inv.paidAmount)),
        balanceDue: fromCents(toCents(inv.balanceDue)),
        current: inv.id === payment.customerInvoiceId,
        schedule: schedule.map((it) => ({ ...it, mine: it.paymentId === payment.id })),
      }));
    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

threeWayRouter.put('/payments/:id/invoice', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const id = z.string().uuid().parse(req.params.id);
    const body = z.object({ customerInvoiceId: z.string().uuid(), invoiceInstallmentId: z.string().uuid().optional().nullable() }).strict().parse(req.body);
    const payment = await prisma.payment.findUnique({ where: { id }, select: { approvalStatus: true, customerInvoiceId: true, customerDataPending: true, receiptNumber: true } });
    if (!payment) throw new AppError(404, 'DAILY_REVENUE_NOT_FOUND', 'Catatan pendapatan harian tidak ditemukan.');
    if (!isReadyForTreasurerPayment(payment)) {
      throw new AppError(409, 'NOT_READY_FOR_RECONCILIATION', `Pendapatan ${payment.receiptNumber} belum sampai di Bendahara atau sudah Final.`);
    }
    await linkInvoiceToDailyRevenue(req, id, body.customerInvoiceId, { byTreasurer: true }, body.invoiceInstallmentId);
    res.json({ success: true, data: await threeWayForPayment(prisma, id), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

threeWayRouter.put('/invoices/:id/faktur', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const invoiceId = idSchema.parse(req.params.id);
    const body = fakturSchema.parse(req.body);
    const saved = await prisma.$transaction(async (tx) => {
      const inv = await tx.customerInvoice.findUnique({ where: { id: invoiceId }, include: { fakturPajak: true } });
      if (!inv) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice tidak ditemukan.');
      if (inv.status === 'VOID') throw new AppError(409, 'INVOICE_VOIDED', `Invoice ${inv.docNumber} sudah dibatalkan.`);
      const finalLinked = await tx.payment.count({
        where: { customerInvoiceId: inv.id, revenueType: { not: null }, approvalStatus: FINAL },
      });
      if (finalLinked > 0) throw new AppError(409, 'LOCKED_FINAL', `Pendapatan untuk invoice ${inv.docNumber} sudah Final; faktur tidak bisa diubah.`);
      // File faktur pajak dari Coretax wajib diunggah sebelum data faktur disimpan.
      const files = await tx.fileAttachment.count({ where: { module: 'FAKTUR_PAJAK', entityId: inv.id } });
      if (files === 0) throw new AppError(400, 'FAKTUR_FILE_REQUIRED', 'Unggah file faktur pajak dulu sebelum menyimpan data faktur.');

      const duplicate = await tx.fakturPajak.findUnique({ where: { nomorFaktur: body.nomorFaktur } });
      if (duplicate && duplicate.customerInvoiceId !== inv.id) {
        throw new AppError(409, 'DUPLICATE_FAKTUR', `Nomor faktur ${body.nomorFaktur} sudah dipakai invoice lain.`);
      }
      const data = {
        nomorFaktur: body.nomorFaktur,
        tanggalFaktur: new Date(`${body.tanggalFaktur}T00:00:00.000Z`),
        dpp: fromCents(toCents(body.dpp)),
        ppn: fromCents(toCents(body.ppn)),
        updatedById: req.user!.userId,
        updatedByName: req.user!.fullName,
      };
      const f = await tx.fakturPajak.upsert({
        where: { customerInvoiceId: inv.id },
        update: data,
        create: { ...data, customerInvoiceId: inv.id, createdById: req.user!.userId, createdByName: req.user!.fullName },
      });
      await recordAuditLog(
        audit(req, {
          action: inv.fakturPajak ? 'FAKTUR_PAJAK_UPDATED' : 'FAKTUR_PAJAK_CREATED',
          entityType: 'FakturPajak',
          entityId: f.id,
          entityCode: inv.docNumber,
          summary: `Faktur pajak ${f.nomorFaktur} untuk invoice ${inv.docNumber} ${inv.fakturPajak ? 'diubah' : 'dicatat'}`,
          beforeData: inv.fakturPajak
            ? { nomorFaktur: inv.fakturPajak.nomorFaktur, dpp: fromCents(toCents(inv.fakturPajak.dpp)), ppn: fromCents(toCents(inv.fakturPajak.ppn)) }
            : undefined,
          afterData: { nomorFaktur: f.nomorFaktur, tanggalFaktur: body.tanggalFaktur, dpp: data.dpp, ppn: data.ppn },
        }),
        tx as typeof prisma
      );
      return f;
    });
    res.json({
      success: true,
      data: {
        id: saved.id,
        invoiceId: saved.customerInvoiceId,
        nomorFaktur: saved.nomorFaktur,
        tanggalFaktur: isoDate(saved.tanggalFaktur),
        dpp: fromCents(toCents(saved.dpp)),
        ppn: fromCents(toCents(saved.ppn)),
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// FIN-33: potongan MDR
// ---------------------------------------------------------------------------
const MDR_SOURCES = ['QRIS', 'DEBIT', 'KREDIT'];
const mdrSchema = z.object({ feeAmount: moneySchema }).strict();

threeWayRouter.post('/source-lines/:id/mdr', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const body = mdrSchema.parse(req.body);
    await prisma.$transaction(async (tx) => {
      const line = await loadEditableSourceLine(tx, id);
      if (!MDR_SOURCES.includes(line.source)) {
        throw new AppError(400, 'MDR_NOT_APPLICABLE', 'Potongan MDR hanya untuk QRIS, Debit, dan Kredit.');
      }
      const bank = await tx.bankStatementLine.findFirst({
        where: { matchedEntityType: SOURCE_LINE_ENTITY, matchedEntityId: line.id, matchStatus: 'MATCHED' },
      });
      if (!bank) throw new AppError(409, 'BANK_MATCH_REQUIRED', 'Pasangkan mutasi bank dulu sebelum mencatat potongan MDR.');
      const fee = toCents(body.feeAmount);
      const shortfall = toCents(line.amount) - toCents(bank.amount);
      if (fee <= 0n || fee !== shortfall) {
        throw new AppError(
          400,
          'MDR_AMOUNT_MISMATCH',
          `Potongan MDR harus sama dengan selisih pendapatan dan mutasi bank (${rupiah(shortfall > 0n ? shortfall : 0n)}).`
        );
      }
      const changed = await tx.paymentSourceLine.updateMany({
        where: { id: line.id, payment: READY_FOR_TREASURER_WHERE },
        data: { mdrFeeAmount: fromCents(fee), mdrRecordedById: req.user!.userId, mdrRecordedByName: req.user!.fullName, mdrRecordedAt: new Date() },
      });
      if (changed.count !== 1) throw new AppError(409, 'STATUS_CHANGED', 'Status pendapatan sudah berubah. Muat ulang halaman.');
      await recordAuditLog(
        audit(req, {
          action: 'THREE_WAY_MDR_RECORDED',
          entityType: 'PaymentSourceLine',
          entityId: line.id,
          entityCode: line.payment.receiptNumber,
          summary: `Potongan MDR ${SOURCE_LABEL[line.source] ?? line.source} ${line.payment.receiptNumber} ${rupiah(fee)} dicatat`,
          beforeData: { mdrFeeAmount: line.mdrFeeAmount ? fromCents(toCents(line.mdrFeeAmount)) : null },
          afterData: { mdrFeeAmount: fromCents(fee) },
        }),
        tx as typeof prisma
      );
    });
    res.json({ success: true, data: await threeWayForPaymentOfLine(id), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

threeWayRouter.delete('/source-lines/:id/mdr', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    await prisma.$transaction(async (tx) => {
      const line = await loadEditableSourceLine(tx, id);
      if (!line.mdrFeeAmount) throw new AppError(404, 'MDR_NOT_FOUND', 'Belum ada potongan MDR untuk sumber ini.');
      await tx.paymentSourceLine.update({
        where: { id: line.id },
        data: { mdrFeeAmount: null, mdrRecordedById: null, mdrRecordedByName: null, mdrRecordedAt: null },
      });
      await recordAuditLog(
        audit(req, {
          action: 'THREE_WAY_MDR_REMOVED',
          entityType: 'PaymentSourceLine',
          entityId: line.id,
          entityCode: line.payment.receiptNumber,
          summary: `Potongan MDR ${SOURCE_LABEL[line.source] ?? line.source} ${line.payment.receiptNumber} dihapus`,
          beforeData: { mdrFeeAmount: fromCents(toCents(line.mdrFeeAmount)) },
        }),
        tx as typeof prisma
      );
    });
    res.json({ success: true, data: await threeWayForPaymentOfLine(id), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/**
 * FIN-33: baris jurnal penyesuaian saat Final.
 * - Potongan MDR: Beban Administrasi Rekening di debit, Bank di kredit.
 * - Kalau selisih diterima Bendahara (Belum Terverifikasi), sisa selisih nominal mutasi bank ikut dijurnal:
 *   uang masuk kurang ke Beban Administrasi Rekening, uang masuk lebih ke Pendapatan Lainnya dari Unit Bisnis.
 * Sumber tanpa mutasi bank atau Tunai tidak punya angka pembanding, jadi tidak disesuaikan.
 */
export function reconAdjustmentCents(row: ThreeWayRow, acceptedDifference: boolean) {
  let mdr = 0n;
  let shortfall = 0n;
  let excess = 0n;
  for (const s of row.sources) {
    if (s.kind !== 'BANK' || !s.bank) continue;
    const fee = s.mdrFee ? toCents(s.mdrFee) : 0n;
    mdr += fee;
    if (!acceptedDifference) continue;
    const rest = toCents(s.bank.difference) + fee;
    if (rest < 0n) shortfall += -rest;
    if (rest > 0n) excess += rest;
  }
  return { mdr, shortfall, excess };
}

async function threeWayForPaymentOfLine(sourceLineId: string) {
  const line = await prisma.paymentSourceLine.findUnique({ where: { id: sourceLineId }, select: { paymentId: true } });
  return line ? threeWayForPayment(prisma, line.paymentId) : null;
}

// File faktur pajak memakai komponen lampiran FIN-41, satu dokumen per invoice.
registerAttachmentTarget({
  module: 'FAKTUR_PAJAK',
  label: 'Pendapatan: Faktur Pajak',
  documentTypes: ['FAKTUR_PAJAK'],
  uploadPermission: 'revenue:reconcile',
  viewPermission: 'revenue:reconcile',
  loadOwner: async (invoiceId) =>
    prisma.customerInvoice.findUnique({ where: { id: invoiceId }, select: { businessUnitId: true, docNumber: true } }),
});

// FIN-70: bukti potong/pungut pajak dari pelanggan, per pendapatan harian. Diunggah Bendahara di Periksa
// Rekonsiliasi; tidak bisa diubah setelah pendapatan Final.
export const BUKTI_POTONG_MODULE = 'BUKTI_POTONG';
registerAttachmentTarget({
  module: BUKTI_POTONG_MODULE,
  label: 'Pendapatan: Bukti Potong Pajak',
  documentTypes: ['BUKTI_POTONG'],
  uploadPermission: 'revenue:reconcile',
  viewPermission: 'revenue:reconcile',
  loadOwner: async (paymentId) => {
    const p = await prisma.payment.findUnique({ where: { id: paymentId }, select: { businessUnitId: true, receiptNumber: true } });
    return p ? { businessUnitId: p.businessUnitId, docNumber: p.receiptNumber } : null;
  },
  canModify: async ({ entityId }) => {
    const p = await prisma.payment.findUnique({ where: { id: entityId }, select: { approvalStatus: true } });
    return p?.approvalStatus === FINAL ? 'Pendapatan sudah Final; bukti potong tidak bisa diubah.' : null;
  },
});
