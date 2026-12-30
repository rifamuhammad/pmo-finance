import { notYetForReviewerWhere } from './review-visibility.js';
import { findOrCreateManualCustomer, newCustomerSchema } from './customer-manual.js';
import { paymentStageSchema, pickInstallment, stageLabel } from './installments.js';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { addMoney, fromCents, toCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import {
  pushNotification,
  resolveEntityNotifications,
  shortActorName,
  shortUnitCode,
  formatIdrCompact,
  compactParts,
} from '../../shared/notifications.js';
import { AppError, requirePermission, enforceSeparationOfDuties } from '../../middleware/auth.js';
import { isUnitScopedRole } from '../master/syncRoles.js';
import { computePtnbhRevenueTax, normalizeTaxScheme, normalizeCollectorProfile, customerWithheldTax } from './tax-engine.js';
import { savePaymentProofFromDataUrl, loadPaymentProofBinary } from './payment-proof.js';
import { deleteStoredFiles, saveAttachment, removeAttachments, readAttachmentFile, attachmentHeaders } from '../../shared/file-upload.js';
import { threeWayForPayment, refreshImportCounts, reconAdjustmentCents } from '../reconciliation/three-way.js';
import { markDiscrepancyCorrected, acceptedDiscrepancyFor } from './discrepancy.js';
import {
  REVENUE_APPROVER_ROLE,
  postDirectReceiptJournal,
  postDailyRevenueInvoiceSettlement,
  approveCustomerInvoiceInTx,
  postReconAdjustmentJournal,
  generateOfficialDocNo,
  issueDailyKwitansi,
  getDefaultRevenueCoaForUnit,
  getDefaultTaxSchemeForCoa,
  resolveDefaultPenerimaanBankAccount,
} from './penerimaan-routes.js';

/**
 * FIN-30 Input Pendapatan Harian dan FIN-34 Verifikasi Pendapatan.
 *
 * Satu catatan pendapatan harian = satu Payment (receiptType LANGSUNG, nomor BH) dengan rincian nominal
 * per sumber bayar (PaymentSourceLine).
 *
 * Status (approvalStatus):
 *   DRAFT > PENDING_APPROVAL (Dikirim) > UNIT_VERIFIED (Terverifikasi Manager Unit) > APPROVED (Final)
 * Dikirim dan Terverifikasi bisa dikembalikan ke DRAFT dengan alasan. Jurnal diposting saat Final.
 * Data Final terkunci: tidak bisa diubah lewat endpoint mana pun di modul ini.
 */
export const dailyRevenueRouter = Router();

export const REVENUE_SOURCES = ['TRANSFER', 'QRIS', 'DEBIT', 'KREDIT', 'TUNAI'] as const;
export type RevenueSource = (typeof REVENUE_SOURCES)[number];
export const REVENUE_TYPES = ['EKSTERNAL', 'INTERNAL_UT'] as const;

const SOURCE_TO_METHOD: Record<RevenueSource, string> = {
  TRANSFER: 'BANK_TRANSFER',
  QRIS: 'QRIS',
  DEBIT: 'EDC_DEBIT',
  KREDIT: 'EDC_CREDIT',
  TUNAI: 'CASH',
};

export const SOURCE_LABEL: Record<RevenueSource, string> = {
  TRANSFER: 'Transfer',
  QRIS: 'QRIS',
  DEBIT: 'Debit',
  KREDIT: 'Kredit',
  TUNAI: 'Tunai',
};

const DRAFT = 'DRAFT';
const SUBMITTED = 'PENDING_APPROVAL';
const UNIT_VERIFIED = 'UNIT_VERIFIED';
const FINAL = 'APPROVED';

/**
 * FIN-34: urutan verifikasi. TODO konfirmasi (pendapatan.md FIN-34): Manager Unit dulu baru Bendahara.
 * Status yang boleh difinalisasi Bendahara diatur di sini supaya mudah diubah kalau urutannya berbeda.
 */
const FINALIZABLE_FROM = UNIT_VERIFIED;

/**
 * Alur Staf Unit (10 Desember 2026): Kirim tanpa invoice berarti menunggu Lengkapi Invoice. Setelah invoice
 * dilengkapi, catatan langsung masuk antrean Bendahara tanpa verifikasi Manager Unit. Catatan lama yang sudah
 * Terverifikasi tetap bisa difinalisasi.
 */
function isReadyForTreasurer(p: { approvalStatus: string; customerInvoiceId: string | null; customerDataPending?: boolean }): boolean {
  return p.approvalStatus === FINALIZABLE_FROM || (p.approvalStatus === SUBMITTED && Boolean(p.customerInvoiceId) && !p.customerDataPending);
}

/** Pelanggan invoice belum lengkap datanya (Bisnis yang diketik manual): catatan menunggu Lengkapi Data Pelanggan. */
async function invoiceCustomerIncomplete(tx: any, customerInvoiceId: string | null | undefined): Promise<boolean> {
  if (!customerInvoiceId) return false;
  const inv = await tx.customerInvoice.findUnique({ where: { id: customerInvoiceId }, select: { customer: { select: { dataComplete: true } } } });
  return inv?.customer?.dataComplete === false;
}

/**
 * Data pelanggan sudah dilengkapi Staf Unit: catatan harian, kwitansi, dan invoice yang menunggu pelanggan ini
 * dilepas dan yang sudah berstatus PENDING_APPROVAL langsung masuk antrean Bendahara.
 */
export async function releaseCustomerPendingRevenues(tx: any, customerId: string, actor: TreasurerActor) {
  const [pendingPayments, pendingInvoices] = await Promise.all([
    tx.payment.findMany({
      where: {
        OR: [
          { customerDataPending: true, customerInvoice: { is: { customerId } } },
          { customerDataPending: true, customerId },
          { approvalStatus: SUBMITTED, status: { not: 'VOID' }, customerId, revenueType: null },
        ],
      },
      include: { businessUnit: true },
    }),
    tx.customerInvoice.findMany({
      where: { customerId, approvalStatus: SUBMITTED, status: SUBMITTED },
      include: { businessUnit: true, customer: true },
    }),
  ]);
  if (pendingPayments.length > 0) {
    await tx.payment.updateMany({ where: { id: { in: pendingPayments.map((p: any) => p.id) } }, data: { customerDataPending: false } });
    for (const p of pendingPayments) {
      if (p.approvalStatus === SUBMITTED && p.status !== 'VOID') {
        if (p.revenueType) {
          await notifyTreasurer(tx, p, actor);
        } else {
          const docLabel = p.receiptType === 'KUITANSI_UM' ? 'Kwitansi DP' : p.receiptType === 'LANGSUNG' ? 'Buku Harian' : 'Kwitansi';
          await pushNotification(tx, {
            roleCode: REVENUE_APPROVER_ROLE,
            category: 'APPROVAL_REQUIRED',
            title: `${docLabel} ${p.receiptNumber}`,
            message: compactParts([
              `Diajukan ${shortActorName(actor.fullName)}`,
              shortUnitCode(p.businessUnit?.code),
              p.payerName || 'Pelanggan',
              formatIdrCompact(p.grossAmount),
            ]),
            severity: 'INFO',
            targetUrl: `/revenue?tab=${p.receiptType === 'LANGSUNG' ? 'buku_harian' : 'kwitansi'}&status=PENDING_APPROVAL`,
            entityType: 'Payment',
            entityId: p.id,
            supersedePending: true,
          } as any);
        }
      }
    }
  }
  for (const inv of pendingInvoices) {
    await pushNotification(tx, {
      roleCode: REVENUE_APPROVER_ROLE,
      category: 'APPROVAL_REQUIRED',
      title: `Invoice ${inv.docNumber}`,
      message: compactParts([
        `Diajukan ${shortActorName(actor.fullName)}`,
        shortUnitCode(inv.businessUnit?.code),
        inv.customer?.name || 'Pelanggan',
        formatIdrCompact(inv.totalAmount),
      ]),
      severity: 'INFO',
      targetUrl: '/revenue?tab=invoices&status=PENDING_APPROVAL',
      entityType: 'CustomerInvoice',
      entityId: inv.id,
      supersedePending: true,
    } as any);
  }
  return { releasedPayments: pendingPayments.length, releasedInvoices: pendingInvoices.length };
}

/**
 * Catatan masuk antrean Bendahara. FIN-33: Manager Unit tidak lagi memverifikasi ulang, jadi selisih yang
 * dikembalikan untuk koreksi menjadi Dikoreksi saat catatan hasil koreksi sampai lagi di Bendahara.
 */
type TreasurerActor = { userId?: string | null; fullName: string; roleCode?: string | null };

async function notifyTreasurer(tx: any, payment: any, actor: TreasurerActor) {
  const corrected = await markDiscrepancyCorrected(tx, payment.id);
  if (corrected.length) {
    await recordAuditLog(
      {
        actorId: actor.userId ?? null,
        actorName: actor.fullName,
        actorRole: actor.roleCode ?? 'STAFF_UNIT',
        module: 'REVENUE',
        action: 'DISCREPANCY_CORRECTED',
        entityType: 'RevenueDiscrepancy',
        entityId: corrected[0],
        entityCode: payment.receiptNumber,
        summary: `Pendapatan ${payment.receiptNumber} dikoreksi Staf Unit; selisih kembali ke rekonsiliasi Bendahara`,
      },
      tx as typeof prisma
    );
  }
  await pushNotification(tx, {
    roleCode: REVENUE_APPROVER_ROLE,
    category: 'APPROVAL_REQUIRED',
    title: `Pendapatan Harian ${payment.receiptNumber}`,
    message: compactParts([
      `Dikirim ${shortActorName(actor.fullName)}`,
      shortUnitCode(payment.businessUnit?.code),
      payment.revenueType === 'INTERNAL_UT' ? 'Internal UT' : 'Eksternal',
      formatIdrCompact(payment.grossAmount),
    ]),
    severity: 'INFO',
    targetUrl: '/revenue?tab=buku_harian&status=WAIT_TREASURER',
    entityType: 'Payment',
    entityId: payment.id,
    supersedePending: true,
  } as any);
}

// ---------------------------------------------------------------------------
// Validasi
// ---------------------------------------------------------------------------
const idSchema = z.string().trim().min(1).max(64);
const moneySchema = z
  .string()
  .trim()
  .regex(/^\d{1,15}(\.\d{1,2})?$/, 'Nominal harus angka positif dengan maksimal 2 angka desimal.');

const dateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal harus berformat YYYY-MM-DD.')
  .refine((v) => {
    const d = new Date(`${v}T00:00:00.000Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) return false;
    const tomorrow = new Date();
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    return d.getUTCFullYear() >= 2020 && d <= tomorrow;
  }, 'Tanggal tidak valid atau berada di masa depan.');

const lineSchema = z
  .object({
    source: z.enum(REVENUE_SOURCES),
    amount: moneySchema,
  })
  .strict();

const dailyRevenueBodySchema = z
  .object({
    revenueType: z.enum(REVENUE_TYPES),
    paymentDate: dateSchema,
    payerName: z.string().trim().min(2, 'Nama pembayar wajib diisi.').max(200),
    activityTitle: z.string().trim().min(3, 'Uraian kegiatan wajib diisi.').max(300),
    rincianLabel: z.string().trim().min(2, 'Rincian wajib diisi.').max(120),
    productServiceId: idSchema.optional().nullable(),
    // Pendapatan adhoc (di luar DRAUK/RAB): tanpa layanan Tarif Layanan, rincian diketik dan Akun COA dipilih dari master.
    isAdhoc: z.boolean().optional(),
    adhocAccountCode: z.string().trim().max(20).optional().nullable(),
    customerId: idSchema.optional().nullable(),
    // Nama pembayar yang belum ada di Master Pelanggan: diketik manual dengan kategori, langsung tersimpan ke master.
    newCustomer: newCustomerSchema.optional().nullable(),
    // FIN-32: invoice di sistem yang dibayar lewat pendapatan ini (dipilih Staf Unit).
    customerInvoiceId: idSchema.optional().nullable(),
    // Jenis pembayaran dipilih Staf Unit saat input: DP, Termin, atau Pelunasan. Menentukan item jadwal invoice.
    paymentStage: paymentStageSchema.default('PELUNASAN'),
    externalInvoiceNo: z.string().trim().max(100).optional(),
    referenceNo: z.string().trim().max(100).optional(),
    notes: z.string().trim().max(1000).optional(),
    lines: z.array(lineSchema).min(1, 'Isi minimal satu sumber pembayaran.').max(REVENUE_SOURCES.length),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.isAdhoc) {
      if (val.revenueType !== 'EKSTERNAL') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['isAdhoc'], message: 'Pendapatan adhoc hanya untuk jenis Eksternal.' });
      }
      if (val.productServiceId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['productServiceId'], message: 'Pendapatan adhoc tidak memakai layanan dari Tarif Layanan.' });
      }
      if (!val.adhocAccountCode) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['adhocAccountCode'], message: 'Pilih Akun COA pendapatan untuk layanan adhoc.' });
      }
    }
    const seen = new Set<string>();
    val.lines.forEach((line, i) => {
      if (seen.has(line.source)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lines', i, 'source'], message: `Sumber ${line.source} diisi lebih dari sekali.` });
      }
      seen.add(line.source);
      if (toCents(line.amount) <= 0n) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lines', i, 'amount'], message: 'Nominal per sumber harus lebih dari 0.' });
      }
    });
  });

export type DailyRevenueInput = z.infer<typeof dailyRevenueBodySchema>;

const proofBodySchema = z
  .object({
    dataUrl: z.string().min(10).max(6 * 1024 * 1024),
    fileName: z.string().trim().max(140).optional(),
  })
  .strict();

const listQuerySchema = z
  .object({
    status: z.enum([DRAFT, SUBMITTED, UNIT_VERIFIED, FINAL]).optional(),
    revenueType: z.enum(REVENUE_TYPES).optional(),
    dateFrom: dateSchema.optional(),
    dateTo: dateSchema.optional(),
    businessUnitId: idSchema.optional(),
    // Cek Bukti dari invoice: catatan harian yang tertaut ke invoice ini.
    customerInvoiceId: idSchema.optional(),
    page: z.coerce.number().int().min(1).max(10000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

const sourceParamSchema = z.enum(REVENUE_SOURCES);

const SUPPORTING_DOC = 'SUPPORTING_DOC';
const MAX_SUPPORTING_DOCS = 10;

const supportingDocBodySchema = z
  .object({
    name: z.string().trim().min(2, 'Nama dokumen wajib diisi.').max(100),
    dataUrl: z.string().min(10).max(6 * 1024 * 1024),
    fileName: z.string().trim().max(140).optional(),
  })
  .strict();

const linkInvoiceBodySchema = z.object({ customerInvoiceId: idSchema, invoiceInstallmentId: idSchema.optional().nullable() }).strict();

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------
/**
 * Nama pembayar mengikuti Master Pelanggan: dipilih dari master (customerId) atau diketik manual (newCustomer)
 * lalu tersimpan ke master. Catatan lama tanpa pelanggan tetap memakai payerName teks.
 */
async function resolvePayerCustomer(req: Request, input: DailyRevenueInput): Promise<DailyRevenueInput> {
  if (input.customerId && input.newCustomer) {
    throw new AppError(400, 'CUSTOMER_AMBIGUOUS', 'Pilih salah satu: pelanggan dari master atau pelanggan baru.');
  }
  const { newCustomer, ...rest } = input;
  if (newCustomer) {
    const created = await findOrCreateManualCustomer(req, newCustomer);
    return { ...rest, customerId: created.id, payerName: created.name };
  }
  if (rest.customerId) {
    const customer = await prisma.customer.findUnique({ where: { id: rest.customerId }, select: { name: true } });
    if (!customer) throw new AppError(400, 'CUSTOMER_NOT_FOUND', 'Pelanggan tidak ditemukan.');
    return { ...rest, payerName: customer.name };
  }
  return rest;
}

function requireOwnUnitId(req: Request): string {
  const unitId = req.user?.businessUnitId;
  if (!unitId) {
    throw new AppError(403, 'BUSINESS_UNIT_REQUIRED', 'Akun Anda belum terikat ke unit bisnis. Hubungi admin.');
  }
  return unitId;
}

const NOT_FOUND = () => new AppError(404, 'DAILY_REVENUE_NOT_FOUND', 'Catatan pendapatan harian tidak ditemukan.');

/** Status invoice yang masih bisa dibayar lewat pendapatan harian. */
const LINKABLE_INVOICE_STATUSES = ['ISSUED', 'PARTIALLY_PAID', 'OVERDUE', 'SENT'];

/**
 * FIN-32: invoice yang ditautkan harus milik unit yang sama, sudah disetujui, dan belum lunas atau batal.
 * `allowPending`: invoice yang dibuat lewat Lengkapi Invoice boleh tertaut walau belum disetujui Bendahara.
 * Invoice yang masih menunggu persetujuan ikut disetujui saat catatan difinalisasi Bendahara.
 */
async function loadLinkableInvoice(tx: any, unitId: string, invoiceId: string, opts?: { allowPending?: boolean }) {
  const inv = await tx.customerInvoice.findUnique({ where: { id: invoiceId } });
  if (!inv || inv.businessUnitId !== unitId) throw new AppError(400, 'INVOICE_NOT_FOUND', 'Invoice tidak ditemukan di unit ini.');
  const approvalOk = inv.approvalStatus === 'APPROVED' || (opts?.allowPending && inv.approvalStatus === 'PENDING_APPROVAL');
  if (!approvalOk) throw new AppError(400, 'INVOICE_NOT_APPROVED', `Invoice ${inv.docNumber} belum disetujui.`);
  const statusOk = LINKABLE_INVOICE_STATUSES.includes(inv.status) || (opts?.allowPending && inv.status === 'PENDING_APPROVAL');
  if (!statusOk) {
    throw new AppError(400, 'INVOICE_NOT_PAYABLE', `Invoice ${inv.docNumber} berstatus ${inv.status} dan tidak bisa ditautkan.`);
  }
  return inv;
}

export function assertRevenueTypeMatchesInvoice(revenueType: string | null | undefined, inv: { docNumber: string; taxCollectorProfile: string | null }) {
  const bhInternal = revenueType === 'INTERNAL_UT';
  const invInternal = inv.taxCollectorProfile === 'INTERNAL_UT';
  if (bhInternal === invInternal) return;
  throw new AppError(
    400,
    'REVENUE_TYPE_MISMATCH',
    bhInternal
      ? `Pendapatan Internal UT hanya bisa ditautkan ke invoice Satker Internal UT. ${inv.docNumber} adalah invoice Eksternal.`
      : `Pendapatan Eksternal tidak bisa ditautkan ke invoice Satker Internal UT ${inv.docNumber}. Ubah jenis pendapatan menjadi Internal UT.`
  );
}

/** Ambil catatan pendapatan harian. Data unit lain dibalas 404 supaya tidak memberi petunjuk bahwa datanya ada. */
async function loadDailyRevenue(req: Request, id: string) {
  const payment = await prisma.payment.findUnique({
    where: { id },
    include: { sourceLines: { orderBy: { createdAt: 'asc' } }, businessUnit: true, customerInvoice: { select: { docNumber: true, customerId: true } }, invoiceInstallment: true, productService: { select: { sku: true, name: true } } },
  });
  if (!payment || !payment.revenueType) throw NOT_FOUND();
  if (isUnitScopedRole(req.user?.roleCode) && payment.businessUnitId !== req.user?.businessUnitId) throw NOT_FOUND();
  return payment;
}

function methodForLines(lines: Array<{ source: string }>): string {
  if (lines.length === 1) return SOURCE_TO_METHOD[lines[0].source as RevenueSource] ?? 'BANK_TRANSFER';
  return 'MULTI';
}

const TAX_SHARE_FIELDS = [
  'nilaiJual',
  'dppPb1',
  'dppPpn',
  'dppPph',
  'ppnAmount',
  'pph42Amount',
  'pph23Amount',
  'pph23Rate15Amount',
  'pph21Amount',
  'pb1Amount',
] as const;

/**
 * FIN-70: rincian pajak satu catatan harian = porsi pajak invoice sebesar nominal catatan / total invoice.
 * Catatan yang membuat invoice terbayar penuh mengambil sisanya, supaya jumlah semua tahap sama dengan invoice.
 * Bruto = nominal bersih + porsi pajak yang dipotong/dipungut pelanggan.
 */
async function invoiceTaxShare(tx: any, invoice: any, grossStr: string, paymentId?: string) {
  const totalCents = toCents(invoice.totalAmount);
  const grossCents = toCents(grossStr);
  const others = await tx.payment.findMany({
    where: {
      customerInvoiceId: invoice.id,
      revenueType: { not: null },
      status: { not: 'VOID' },
      ...(paymentId ? { id: { not: paymentId } } : {}),
    },
    select: { grossAmount: true, brutoDocumentAmount: true, ...Object.fromEntries(TAX_SHARE_FIELDS.map((k) => [k, true])) },
  });
  const othersGross = others.reduce((sum: bigint, o: any) => sum + toCents(o.grossAmount), 0n);
  const isLast = totalCents > 0n && othersGross + grossCents >= totalCents;
  const withheld = customerWithheldTax(invoice);
  const invoiceValue: Record<string, bigint> = {
    brutoDocumentAmount: totalCents + toCents(withheld.total),
    ...Object.fromEntries(TAX_SHARE_FIELDS.map((k) => [k, toCents(invoice[k])])),
  };
  const share = (key: string): number => {
    const full = invoiceValue[key];
    let cents: bigint;
    if (totalCents === 0n) cents = 0n;
    else if (isLast) {
      const used = others.reduce((sum: bigint, o: any) => sum + toCents(o[key]), 0n);
      cents = full - used > 0n ? full - used : 0n;
    } else {
      // Porsi dalam sen, dibulatkan ke rupiah seperti mesin pajak.
      cents = (((full * grossCents) / totalCents + 50n) / 100n) * 100n;
    }
    return Number(cents) / 100;
  };
  const scheme = normalizeTaxScheme(invoice.taxScheme);
  const collectorProfile = normalizeCollectorProfile(invoice.taxCollectorProfile);
  return {
    taxScheme: scheme,
    taxInclusive: invoice.taxInclusive !== false,
    taxCollectorProfile: collectorProfile,
    brutoDocumentAmount: share('brutoDocumentAmount'),
    nilaiJual: share('nilaiJual'),
    dppPb1: share('dppPb1'),
    dppPpn: share('dppPpn'),
    dppPph: share('dppPph'),
    ppnAmount: share('ppnAmount'),
    pph42Amount: share('pph42Amount'),
    pph23Amount: share('pph23Amount'),
    pph23Rate15Amount: share('pph23Rate15Amount'),
    pph21Amount: share('pph21Amount'),
    pb1Amount: share('pb1Amount'),
  };
}

/** Akun COA yang boleh dipilih untuk pendapatan adhoc: akun pendapatan resmi 12 digit berawalan 4, aktif, bukan akun induk. */
const ADHOC_COA_WHERE = { type: 'REVENUE', isActive: true, isControlAccount: false, code: { startsWith: '4' } } as const;
const isOfficialRevenueCode = (code: string) => /^4\d{11}$/.test(code);

async function assertAdhocRevenueAccount(tx: any, code: string | null | undefined): Promise<string> {
  const c = String(code ?? '').trim();
  const coa = c && isOfficialRevenueCode(c) ? await tx.chartOfAccount.findFirst({ where: { ...ADHOC_COA_WHERE, code: c } }) : null;
  if (!coa) throw new AppError(400, 'ADHOC_COA_INVALID', `Akun COA ${c || '-'} bukan akun pendapatan aktif. Pilih dari daftar Akun COA pendapatan.`);
  return coa.code;
}

/** Hitung semua kolom turunan (total, pajak, metode, rekening) dari input. Dipakai saat buat dan ubah Draft. */
async function buildDerivedFields(
  tx: any,
  unit: { id: string; code: string },
  input: DailyRevenueInput,
  overrides?: { revenueAccountCode?: string; taxScheme?: string; allowPendingInvoice?: boolean; paymentId?: string }
) {
  const [prod, customer] = await Promise.all([
    input.productServiceId ? tx.productService.findUnique({ where: { id: input.productServiceId } }) : null,
    input.customerId ? tx.customer.findUnique({ where: { id: input.customerId } }) : null,
  ]);
  if (input.productServiceId && !prod) throw new AppError(400, 'PRODUCT_NOT_FOUND', 'Produk atau layanan tidak ditemukan.');
  // Rincian dipilih dari master Tarif Layanan unit itu sendiri.
  if (prod && prod.businessUnitId !== unit.id) {
    throw new AppError(400, 'PRODUCT_UNIT_MISMATCH', `Layanan ${prod.sku} bukan milik unit ${unit.code}. Pilih layanan dari Tarif Layanan unit ini.`);
  }
  if (input.customerId && !customer) throw new AppError(400, 'CUSTOMER_NOT_FOUND', 'Pelanggan tidak ditemukan.');
  const isAdhoc = Boolean(input.isAdhoc);
  // Sudah berinvoice: COA mengikuti invoice, jadi COA adhoc tidak perlu diperiksa lagi.
  const adhocCoa = isAdhoc && !input.customerInvoiceId ? await assertAdhocRevenueAccount(tx, input.adhocAccountCode) : null;
  const invoice = input.customerInvoiceId
    ? await loadLinkableInvoice(tx, unit.id, input.customerInvoiceId, { allowPending: overrides?.allowPendingInvoice })
    : null;
  // Jenis pendapatan harus sama dengan jenis invoice: Internal UT hanya ke invoice Satker UT, Eksternal ke invoice Eksternal.
  if (invoice) assertRevenueTypeMatchesInvoice(input.revenueType, invoice);

  const grossStr = addMoney(...input.lines.map((l) => l.amount));
  // Kalau sudah ada invoice, COA dan skema pajak mengikuti invoice (Lengkapi Invoice).
  const coaCode =
    overrides?.revenueAccountCode?.trim() ||
    invoice?.revenueAccountCode ||
    prod?.revenueAccountCode ||
    adhocCoa ||
    getDefaultRevenueCoaForUnit(unit.code);
  const taxScheme = normalizeTaxScheme(
    overrides?.taxScheme || (invoice ? invoice.taxScheme : null) || prod?.taxScheme || getDefaultTaxSchemeForCoa(coaCode, unit.code)
  );
  const taxInclusive = prod ? prod.taxInclusive !== false : true;

  // Jenis pendapatan menentukan profil pemungut pajak, bukan sebaliknya.
  let collector: string;
  if (input.revenueType === 'INTERNAL_UT') {
    collector = 'INTERNAL_UT';
  } else {
    const fromCustomer = normalizeCollectorProfile(customer?.taxCollectorProfile || customer?.organizationType || 'FP_040_UMUM');
    collector = fromCustomer === 'INTERNAL_UT' ? 'FP_040_UMUM' : fromCustomer;
  }

  const ownTax = computePtnbhRevenueTax({
    amountAfterDiscount: Number(grossStr),
    taxScheme,
    taxInclusive,
    taxCollectorProfile: collector,
    taxAlreadyProcessed: false,
  });
  // FIN-70: nominal Buku Harian adalah uang bersih. Kalau sudah berinvoice, rincian pajaknya porsi dari pajak invoice,
  // bukan dihitung ulang dari uang masuk (yang membuat PPN exclude terhitung dua kali).
  const tax = invoice ? await invoiceTaxShare(tx, invoice, grossStr, overrides?.paymentId) : ownTax;

  const needsBank = input.lines.some((l) => l.source !== 'TUNAI');
  const bankAccountId = needsBank
    ? await resolveDefaultPenerimaanBankAccount(tx, unit.code, `${input.rincianLabel} ${input.activityTitle}`)
    : null;

  const m = (n: number) => fromCents(toCents(n));
  return {
    method: methodForLines(input.lines),
    bankAccountId,
    paymentDate: new Date(`${input.paymentDate}T00:00:00.000Z`),
    depositDate: new Date(`${input.paymentDate}T00:00:00.000Z`),
    payerName: input.payerName,
    activityTitle: input.activityTitle,
    // Kalau layanan dipilih, rincian = nama layanan di master supaya laporan per layanan konsisten.
    rincianLabel: prod ? prod.name : input.rincianLabel,
    productServiceId: prod?.id ?? null,
    isAdhoc,
    customerId: input.customerId || invoice?.customerId || null,
    customerInvoiceId: invoice?.id ?? null,
    externalInvoiceNo: input.externalInvoiceNo || null,
    notes: input.notes || null,
    revenueType: input.revenueType,
    subCategory: input.revenueType === 'INTERNAL_UT' ? 'Internal UT' : 'Eksternal',
    revenueAccountCode: coaCode,
    taxScheme: tax.taxScheme,
    taxInclusive: tax.taxInclusive,
    taxCollectorProfile: tax.taxCollectorProfile,
    brutoDocumentAmount: m(tax.brutoDocumentAmount),
    nilaiJual: m(tax.nilaiJual),
    dppPb1: m(tax.dppPb1),
    dppPpn: m(tax.dppPpn),
    dppPph: m(tax.dppPph),
    ppnAmount: m(tax.ppnAmount),
    pph42Amount: m(tax.pph42Amount),
    pph23Amount: m(tax.pph23Amount),
    pph23Rate15Amount: m(tax.pph23Rate15Amount),
    pph21Amount: m(tax.pph21Amount),
    pb1Amount: m(tax.pb1Amount),
    grossAmount: grossStr,
    feeAmount: '0.00',
    netAmount: grossStr,
  };
}

async function proofMapForLines(lineIds: string[]) {
  if (lineIds.length === 0) return new Map<string, { id: string; displayName: string; mimeType: string; sizeBytes: number }>();
  const list = await prisma.fileAttachment.findMany({
    where: { module: 'REVENUE_PAYMENT', documentType: 'PAYMENT_PROOF', entityId: { in: lineIds } },
    orderBy: { createdAt: 'desc' },
  });
  const map = new Map<string, { id: string; displayName: string; mimeType: string; sizeBytes: number }>();
  for (const a of list) {
    if (!map.has(a.entityId)) map.set(a.entityId, { id: a.id, displayName: a.displayName, mimeType: a.mimeType, sizeBytes: a.sizeBytes });
  }
  return map;
}

export interface SupportingDocMeta {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  uploadedByName: string;
  createdAt: string;
}

/** Dokumen pendukung pendapatan harian (bisa lebih dari satu), nama diisi manual oleh Staf Unit. */
async function supportingDocsFor(paymentIds: string[]) {
  const map = new Map<string, SupportingDocMeta[]>();
  if (paymentIds.length === 0) return map;
  const list = await prisma.fileAttachment.findMany({
    where: { module: 'REVENUE_PAYMENT', documentType: SUPPORTING_DOC, entityId: { in: paymentIds } },
    orderBy: { createdAt: 'asc' },
  });
  for (const a of list) {
    const arr = map.get(a.entityId) ?? [];
    arr.push({
      id: a.id,
      name: a.displayName,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      uploadedByName: a.uploadedByName,
      createdAt: a.createdAt.toISOString(),
    });
    map.set(a.entityId, arr);
  }
  return map;
}

function serialize(payment: any, proofs: Map<string, any>, docs?: Map<string, SupportingDocMeta[]>) {
  return {
    id: payment.id,
    receiptNumber: payment.receiptNumber,
    kwitansiNumber: payment.kwitansiNumber ?? null,
    kwitansiType: payment.kwitansiType ?? null,
    status: payment.approvalStatus,
    revenueType: payment.revenueType,
    businessUnitId: payment.businessUnitId,
    businessUnitCode: payment.businessUnit?.code ?? null,
    businessUnitName: payment.businessUnit?.name ?? null,
    paymentDate: payment.paymentDate.toISOString().slice(0, 10),
    payerName: payment.payerName,
    activityTitle: payment.activityTitle,
    rincianLabel: payment.rincianLabel,
    productServiceId: payment.productServiceId ?? null,
    isAdhoc: Boolean(payment.isAdhoc),
    serviceSku: payment.productService?.sku ?? null,
    serviceName: payment.productService?.name ?? null,
    customerId: payment.customerId,
    customerInvoiceId: payment.customerInvoiceId ?? null,
    invoiceDocNumber: payment.customerInvoice?.docNumber ?? null,
    paymentStage: payment.paymentStage ?? 'PELUNASAN',
    paymentStageLabel: stageLabel(payment.paymentStage),
    invoiceInstallmentId: payment.invoiceInstallmentId ?? null,
    installmentLabel: payment.invoiceInstallment ? stageLabel(payment.invoiceInstallment.stage, payment.invoiceInstallment.terminNo) : null,
    installmentAmount: payment.invoiceInstallment ? fromCents(toCents(payment.invoiceInstallment.amount)) : null,
    installmentDueDate: payment.invoiceInstallment ? payment.invoiceInstallment.dueDate.toISOString().slice(0, 10) : null,
    customerDataPending: Boolean(payment.customerDataPending),
    invoiceCustomerId: payment.customerInvoice?.customerId ?? null,
    externalInvoiceNo: payment.externalInvoiceNo,
    referenceNo: payment.referenceNo,
    notes: payment.notes,
    method: payment.method,
    revenueAccountCode: payment.revenueAccountCode,
    taxScheme: payment.taxScheme,
    grossAmount: fromCents(toCents(payment.grossAmount)),
    ppnAmount: fromCents(toCents(payment.ppnAmount)),
    pb1Amount: fromCents(toCents(payment.pb1Amount)),
    lines: (payment.sourceLines ?? []).map((l: any) => ({
      id: l.id,
      source: l.source,
      amount: fromCents(toCents(l.amount)),
      proof: proofs.get(l.id) ?? null,
    })),
    documents: docs?.get(payment.id) ?? [],
    // Lengkapi Invoice: COA pendapatan baru dianggap pasti setelah invoice tertaut.
    invoiceCompleted: Boolean(payment.customerInvoiceId),
    receivedByName: payment.receivedByName,
    unitVerifiedByName: payment.unitVerifiedByName ?? null,
    unitVerifiedAt: payment.unitVerifiedAt ? payment.unitVerifiedAt.toISOString() : null,
    approvedByName: payment.approvalStatus === FINAL ? payment.approvedByName ?? null : null,
    approvedAt: payment.approvalStatus === FINAL && payment.approvedAt ? payment.approvedAt.toISOString() : null,
    returnReason: payment.approvalStatus === DRAFT ? payment.rejectionReason ?? null : null,
    returnedByName: payment.approvalStatus === DRAFT ? payment.rejectedByName ?? null : null,
    journalEntryId: payment.journalEntryId ?? null,
    createdAt: payment.createdAt.toISOString(),
  };
}

const reasonSchema = z
  .object({ reason: z.string().trim().min(5, 'Alasan pengembalian minimal 5 karakter.').max(500) })
  .strict();

/**
 * Nomor BH dibuat dengan membaca nomor terbesar lalu menambah satu, jadi dua penyimpanan bersamaan bisa
 * mendapat nomor yang sama. Kalau bentrok di unique receiptNumber (P2002), seluruh transaksi diulang
 * sehingga nomor dihitung ulang. Transaksi yang gagal sudah di-rollback, jadi aman diulang.
 */
async function withDocNumberRetry<T>(run: () => Promise<T>, attempts = 4): Promise<T> {
  for (let i = 1; ; i += 1) {
    try {
      return await run();
    } catch (err: any) {
      const target = err?.meta?.target;
      const isDocNoClash =
        err?.code === 'P2002' &&
        (Array.isArray(target) ? target.includes('receiptNumber') : String(target ?? '').includes('receiptNumber'));
      if (!isDocNoClash || i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 20 * i + Math.floor(Math.random() * 30)));
    }
  }
}

function auditBase(req: Request) {
  return {
    actorId: req.user!.userId,
    actorName: req.user!.fullName,
    actorRole: req.user!.roleCode,
    module: 'REVENUE',
    entityType: 'Payment',
    ipAddress: req.ip ?? null,
    requestId: req.requestId,
  };
}

/**
 * Buat satu Draft pendapatan harian di dalam transaksi. Unit selalu dari token (STAFF_UNIT).
 * `overrides` hanya dipakai import CSV untuk COA dan skema pajak dari file.
 */
export async function createDailyRevenueDraft(
  tx: any,
  req: Request,
  input: DailyRevenueInput,
  overrides?: { revenueAccountCode?: string; taxScheme?: string; action?: string }
) {
  const unitId = requireOwnUnitId(req);
  const unit = await tx.businessUnit.findUnique({ where: { id: unitId } });
  if (!unit || !unit.isActive) throw new AppError(400, 'BUSINESS_UNIT_INVALID', 'Unit bisnis tidak ditemukan atau sudah nonaktif.');

  const derived = await buildDerivedFields(tx, unit, input, overrides);
  const receiptNumber = await generateOfficialDocNo(tx, 'BH', derived.paymentDate);

  const created = await tx.payment.create({
    data: {
      ...derived,
      receiptNumber,
      receiptType: 'LANGSUNG',
      paymentStage: input.paymentStage ?? 'PELUNASAN',
      businessUnitId: unit.id,
      referenceNo: input.referenceNo || receiptNumber,
      idempotencyKey: `DAILY_${receiptNumber}_${Date.now()}`,
      status: DRAFT,
      approvalStatus: DRAFT,
      receivedById: req.user!.userId,
      receivedByName: req.user!.fullName,
      isDemoData: false,
      sourceLines: { create: input.lines.map((l) => ({ source: l.source, amount: fromCents(toCents(l.amount)) })) },
    },
    include: { sourceLines: true, businessUnit: true, customerInvoice: { select: { docNumber: true, customerId: true } }, invoiceInstallment: true, productService: { select: { sku: true, name: true } } },
  });
  // Invoice dipilih langsung saat input: catatan membayar item jadwal pertama yang jenisnya sama.
  if (created.customerInvoiceId && created.customerInvoice) {
    await tx.$executeRaw`SELECT id FROM "CustomerInvoice" WHERE id = ${created.customerInvoiceId} FOR UPDATE`;
    const it = await pickInstallment(tx, { id: created.customerInvoiceId, docNumber: created.customerInvoice.docNumber }, created.id, created.paymentStage);
    created.invoiceInstallmentId = it.id;
    created.invoiceInstallment = it;
    await tx.payment.update({ where: { id: created.id }, data: { invoiceInstallmentId: it.id } });
  }

  await recordAuditLog(
    {
      ...auditBase(req),
      action: overrides?.action ?? 'DAILY_REVENUE_CREATED',
      entityId: created.id,
      entityCode: created.receiptNumber,
      summary: `Draft pendapatan harian ${created.receiptNumber} (${unit.code}) sebesar Rp ${Number(derived.grossAmount).toLocaleString('id-ID')}`,
      afterData: serialize(created, new Map()),
    },
    tx
  );
  return created;
}

// ---------------------------------------------------------------------------
// Endpoint
// ---------------------------------------------------------------------------
dailyRevenueRouter.get('/', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const q = listQuerySchema.parse(req.query);
    const where: any = { revenueType: { not: null }, ...notYetForReviewerWhere(req.user!.roleCode) };
    if (isUnitScopedRole(req.user!.roleCode)) {
      where.businessUnitId = requireOwnUnitId(req); // query businessUnitId diabaikan untuk role unit
    } else if (q.businessUnitId) {
      where.businessUnitId = q.businessUnitId;
    }
    if (q.status) where.approvalStatus = q.status;
    if (q.revenueType) where.revenueType = q.revenueType;
    if (q.customerInvoiceId) where.customerInvoiceId = q.customerInvoiceId;
    if (q.dateFrom || q.dateTo) {
      where.paymentDate = {
        ...(q.dateFrom ? { gte: new Date(`${q.dateFrom}T00:00:00.000Z`) } : {}),
        ...(q.dateTo ? { lte: new Date(`${q.dateTo}T23:59:59.999Z`) } : {}),
      };
    }

    const [total, rows] = await Promise.all([
      prisma.payment.count({ where }),
      prisma.payment.findMany({
        where,
        include: { sourceLines: { orderBy: { createdAt: 'asc' } }, businessUnit: true, customerInvoice: { select: { docNumber: true, customerId: true } }, invoiceInstallment: true, productService: { select: { sku: true, name: true } } },
        orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
    ]);
    const proofs = await proofMapForLines(rows.flatMap((r) => r.sourceLines.map((l) => l.id)));
    const docs = await supportingDocsFor(rows.map((r) => r.id));

    res.json({
      success: true,
      data: rows.map((r) => serialize(r, proofs, docs)),
      meta: { page: q.page, pageSize: q.pageSize, total, requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * FIN-32: invoice yang bisa ditautkan ke pendapatan harian. Staf Unit hanya melihat invoice unitnya.
 */
const invoiceOptionsQuerySchema = z.object({ businessUnitId: idSchema.optional(), search: z.string().trim().max(60).optional() }).strict();

dailyRevenueRouter.get('/invoice-options', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const q = invoiceOptionsQuerySchema.parse(req.query);
    const unitId = isUnitScopedRole(req.user!.roleCode) ? req.user!.businessUnitId : q.businessUnitId;
    if (!unitId) throw new AppError(400, 'UNIT_REQUIRED', 'Pilih unit bisnis terlebih dahulu.');
    const rows = await prisma.customerInvoice.findMany({
      where: {
        businessUnitId: unitId,
        approvalStatus: 'APPROVED',
        status: { in: LINKABLE_INVOICE_STATUSES },
        ...(q.search ? { docNumber: { contains: q.search, mode: 'insensitive' as const } } : {}),
      },
      include: { customer: { select: { name: true } } },
      orderBy: { issueDate: 'desc' },
      take: 100,
    });
    res.json({
      success: true,
      data: rows.map((i) => ({
        id: i.id,
        docNumber: i.docNumber,
        customerName: i.customer?.name ?? null,
        activityTitle: i.activityTitle,
        issueDate: i.issueDate.toISOString().slice(0, 10),
        totalAmount: fromCents(toCents(i.totalAmount)),
        balanceDue: fromCents(toCents(i.balanceDue)),
        status: i.status,
      })),
      meta: { total: rows.length, requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Pilihan Rincian Buku Harian: layanan aktif dari master Tarif Layanan milik unit. Staf Unit hanya unitnya sendiri.
 * Akun COA ikut layanan.
 */
const serviceOptionsQuerySchema = z.object({ businessUnitId: idSchema.optional() }).strict();

dailyRevenueRouter.get('/service-options', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const q = serviceOptionsQuerySchema.parse(req.query);
    const unitId = isUnitScopedRole(req.user!.roleCode) ? req.user!.businessUnitId : q.businessUnitId;
    if (!unitId) throw new AppError(400, 'UNIT_REQUIRED', 'Pilih unit bisnis terlebih dahulu.');
    const rows = await prisma.productService.findMany({
      where: { businessUnitId: unitId, isActive: true },
      select: { id: true, sku: true, name: true, category: true, unit: true, unitPrice: true, revenueAccountCode: true },
      orderBy: [{ category: 'asc' }, { name: 'asc' }],
    });
    const coa = await prisma.chartOfAccount.findMany({
      where: { code: { in: [...new Set(rows.map((r) => r.revenueAccountCode))] } },
      select: { code: true, name: true },
    });
    const coaName = new Map(coa.map((c) => [c.code, c.name]));
    res.json({
      success: true,
      data: rows.map((r) => ({
        id: r.id,
        sku: r.sku,
        name: r.name,
        category: r.category,
        unit: r.unit,
        unitPrice: fromCents(toCents(r.unitPrice)),
        revenueAccountCode: r.revenueAccountCode,
        revenueAccountName: coaName.get(r.revenueAccountCode) ?? null,
      })),
      meta: { total: rows.length, requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/** Akun COA pendapatan untuk layanan adhoc (di luar DRAUK). COA baru tidak bisa dibuat dari sini. */
dailyRevenueRouter.get('/adhoc-coa-options', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    z.object({}).strict().parse(req.query);
    const rows = await prisma.chartOfAccount.findMany({ where: ADHOC_COA_WHERE, select: { code: true, name: true }, orderBy: { code: 'asc' } });
    const data = rows.filter((r) => isOfficialRevenueCode(r.code));
    res.json({ success: true, data, meta: { total: data.length, requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

dailyRevenueRouter.get('/:id', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const payment = await loadDailyRevenue(req, idSchema.parse(req.params.id));
    const proofs = await proofMapForLines(payment.sourceLines.map((l) => l.id));
    const docs = await supportingDocsFor([payment.id]);
    res.json({ success: true, data: serialize(payment, proofs, docs), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

dailyRevenueRouter.post('/', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const input = await resolvePayerCustomer(req, dailyRevenueBodySchema.parse(req.body));
    const created = await withDocNumberRetry(() => prisma.$transaction((tx) => createDailyRevenueDraft(tx, req, input)));
    res.status(201).json({ success: true, data: serialize(created, new Map()), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

dailyRevenueRouter.put('/:id', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const parsed = dailyRevenueBodySchema.parse(req.body);
    const before = await loadDailyRevenue(req, id);
    if (before.approvalStatus !== DRAFT) {
      throw new AppError(409, 'NOT_DRAFT', 'Hanya catatan berstatus Draft yang bisa diubah.');
    }
    const input = await resolvePayerCustomer(req, parsed);

    // FIN-41: file bukti sumber yang dibuang dihapus dari penyimpanan setelah transaksi berhasil.
    let orphanKeys: string[] = [];
    const updated = await prisma.$transaction(async (tx) => {
      const unit = before.businessUnit!;
      // Invoice dari Lengkapi Invoice tetap tertaut kalau form tidak mengirim customerInvoiceId.
      const keepInvoice = input.customerInvoiceId === undefined && before.customerInvoiceId;
      const effective = keepInvoice ? { ...input, customerInvoiceId: before.customerInvoiceId } : input;
      const derived = await buildDerivedFields(tx, unit, effective, {
        allowPendingInvoice: Boolean(effective.customerInvoiceId && effective.customerInvoiceId === before.customerInvoiceId),
        paymentId: before.id,
      });
      // Nominal tidak boleh melebihi sisa tagihan invoice yang tertaut. Jenis pembayaran berubah atau invoice
      // berganti: item jadwal dipilih ulang (item pertama yang belum dibayar dengan jenis yang sama).
      let invoiceInstallmentId: string | null = null;
      if (effective.customerInvoiceId) {
        await tx.$executeRaw`SELECT id FROM "CustomerInvoice" WHERE id = ${effective.customerInvoiceId} FOR UPDATE`;
        const linkedInv = await tx.customerInvoice.findUnique({ where: { id: effective.customerInvoiceId } });
        if (linkedInv && toCents(derived.grossAmount) > toCents(linkedInv.balanceDue)) {
          throw new AppError(400, 'AMOUNT_EXCEEDS_BALANCE', `Nominal melebihi sisa tagihan invoice ${linkedInv.docNumber} (${fromCents(toCents(linkedInv.balanceDue))}).`);
        }
        const sameSlot =
          before.invoiceInstallmentId &&
          before.customerInvoiceId === effective.customerInvoiceId &&
          before.invoiceInstallment?.stage === input.paymentStage;
        invoiceInstallmentId = sameSlot
          ? before.invoiceInstallmentId
          : linkedInv
            ? (await pickInstallment(tx, linkedInv, id, input.paymentStage)).id
            : null;
      }
      const changed = await tx.payment.updateMany({
        where: { id, approvalStatus: DRAFT },
        data: { ...derived, paymentStage: input.paymentStage, invoiceInstallmentId, referenceNo: input.referenceNo || before.receiptNumber },
      });
      if (changed.count !== 1) {
        throw new AppError(409, 'STATUS_CHANGED', 'Status catatan sudah berubah. Muat ulang halaman.');
      }

      const keep = new Set(input.lines.map((l) => l.source));
      const removed = before.sourceLines.filter((l) => !keep.has(l.source as RevenueSource));
      if (removed.length > 0) {
        const removedIds = removed.map((l) => l.id);
        const proofWhere = { module: 'REVENUE_PAYMENT', documentType: 'PAYMENT_PROOF', entityId: { in: removedIds } };
        orphanKeys = (await tx.fileAttachment.findMany({ where: proofWhere, select: { storageKey: true } })).map((a) => a.storageKey);
        await tx.fileAttachment.deleteMany({ where: proofWhere });
        // FIN-32: mutasi bank yang tadinya dicocokkan ke sumber yang dibuang dilepas lagi.
        const releasedImports = await tx.bankStatementLine.findMany({
          where: { matchedEntityType: 'PaymentSourceLine', matchedEntityId: { in: removedIds } },
          select: { importId: true },
        });
        await tx.bankStatementLine.updateMany({
          where: { matchedEntityType: 'PaymentSourceLine', matchedEntityId: { in: removedIds } },
          data: { matchStatus: 'UNMATCHED', matchedEntityType: null, matchedEntityId: null, matchedDocNumber: null, reconciledById: null, reconciledByName: null, reconciledAt: null },
        });
        for (const importId of new Set(releasedImports.map((r) => r.importId))) await refreshImportCounts(tx, importId);
        await tx.paymentSourceLine.deleteMany({ where: { id: { in: removedIds } } });
      }
      for (const line of input.lines) {
        await tx.paymentSourceLine.upsert({
          where: { paymentId_source: { paymentId: id, source: line.source } },
          // FIN-32: data diubah, jadi pemeriksaan Tunai oleh Bendahara harus diulang.
          update: { amount: fromCents(toCents(line.amount)), cashCheckStatus: null, cashCheckNote: null, cashCheckedById: null, cashCheckedByName: null, cashCheckedAt: null, mdrFeeAmount: null, mdrRecordedById: null, mdrRecordedByName: null, mdrRecordedAt: null },
          create: { paymentId: id, source: line.source, amount: fromCents(toCents(line.amount)) },
        });
      }

      const after = await tx.payment.findUniqueOrThrow({
        where: { id },
        include: { sourceLines: { orderBy: { createdAt: 'asc' } }, businessUnit: true, customerInvoice: { select: { docNumber: true, customerId: true } }, invoiceInstallment: true, productService: { select: { sku: true, name: true } } },
      });
      await recordAuditLog(
        {
          ...auditBase(req),
          action: 'DAILY_REVENUE_UPDATED',
          entityId: id,
          entityCode: after.receiptNumber,
          summary: `Draft pendapatan harian ${after.receiptNumber} diubah`,
          beforeData: serialize(before, new Map()),
          afterData: serialize(after, new Map()),
        },
        tx as typeof prisma
      );
      return after;
    });

    const proofs = await proofMapForLines(updated.sourceLines.map((l) => l.id));
    const docs = await supportingDocsFor([updated.id]);
    deleteStoredFiles('payment-proofs', orphanKeys);
    res.json({ success: true, data: serialize(updated, proofs, docs), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

dailyRevenueRouter.post('/:id/lines/:source/proof', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const source = sourceParamSchema.parse(req.params.source);
    const body = proofBodySchema.parse(req.body);
    const payment = await loadDailyRevenue(req, id);
    if (payment.approvalStatus !== DRAFT) {
      throw new AppError(409, 'NOT_DRAFT', 'Bukti hanya bisa diunggah selama catatan berstatus Draft.');
    }
    const line = payment.sourceLines.find((l) => l.source === source);
    if (!line) throw new AppError(404, 'SOURCE_LINE_NOT_FOUND', `Sumber ${SOURCE_LABEL[source]} tidak ada di catatan ini.`);

    const proof = await savePaymentProofFromDataUrl({
      paymentId: line.id,
      receiptNumber: `${payment.receiptNumber}-${source}`,
      dataUrl: body.dataUrl,
      fileName: body.fileName,
      uploadedById: req.user!.userId,
      uploadedByName: req.user!.fullName,
    });

    await recordAuditLog({
      ...auditBase(req),
      action: 'DAILY_REVENUE_PROOF_UPLOADED',
      entityId: payment.id,
      entityCode: payment.receiptNumber,
      summary: `Bukti ${SOURCE_LABEL[source]} diunggah untuk ${payment.receiptNumber}`,
      afterData: { source, attachmentId: proof.id, displayName: proof.displayName, mimeType: proof.mimeType, sizeBytes: proof.sizeBytes },
    });

    res.status(201).json({ success: true, data: { source, proof }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

dailyRevenueRouter.get('/:id/lines/:source/proof', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const source = sourceParamSchema.parse(req.params.source);
    const payment = await loadDailyRevenue(req, id);
    const line = payment.sourceLines.find((l) => l.source === source);
    if (!line) throw new AppError(404, 'SOURCE_LINE_NOT_FOUND', `Sumber ${SOURCE_LABEL[source]} tidak ada di catatan ini.`);
    const { attachment, buffer } = await loadPaymentProofBinary(line.id);
    res.setHeader('Content-Type', attachment.mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${attachment.displayName.replace(/"/g, '')}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Hapus Draft: hanya catatan yang belum dikirim dan belum dilengkapi invoice.
// ---------------------------------------------------------------------------
dailyRevenueRouter.delete('/:id', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const payment = await loadDailyRevenue(req, id);
    if (payment.approvalStatus !== DRAFT && payment.approvalStatus !== SUBMITTED) {
      throw new AppError(409, 'NOT_DELETABLE', 'Catatan pada status ini tidak bisa dihapus.');
    }
    if (payment.customerInvoiceId) {
      throw new AppError(409, 'INVOICE_LINKED', `Catatan ${payment.receiptNumber} sudah dilengkapi invoice dan tidak bisa dihapus.`);
    }
    const lineIds = payment.sourceLines.map((l) => l.id);
    let storageKeys: string[] = [];
    await prisma.$transaction(async (tx) => {
      const attWhere = {
        OR: [
          { module: 'REVENUE_PAYMENT', documentType: 'PAYMENT_PROOF', entityId: { in: lineIds } },
          { module: 'REVENUE_PAYMENT', documentType: SUPPORTING_DOC, entityId: id },
        ],
      };
      storageKeys = (await tx.fileAttachment.findMany({ where: attWhere, select: { storageKey: true } })).map((a) => a.storageKey);
      await tx.fileAttachment.deleteMany({ where: attWhere });
      const released = await tx.bankStatementLine.findMany({
        where: { matchedEntityType: 'PaymentSourceLine', matchedEntityId: { in: lineIds } },
        select: { importId: true },
      });
      await tx.bankStatementLine.updateMany({
        where: { matchedEntityType: 'PaymentSourceLine', matchedEntityId: { in: lineIds } },
        data: { matchStatus: 'UNMATCHED', matchedEntityType: null, matchedEntityId: null, matchedDocNumber: null, reconciledById: null, reconciledByName: null, reconciledAt: null },
      });
      for (const importId of new Set(released.map((r) => r.importId))) await refreshImportCounts(tx, importId);
      await resolveEntityNotifications(tx, 'Payment', id);
      const removed = await tx.payment.deleteMany({ where: { id, approvalStatus: payment.approvalStatus, customerInvoiceId: null } });
      if (removed.count !== 1) throw new AppError(409, 'STATUS_CHANGED', 'Status catatan sudah berubah. Muat ulang halaman.');
      await recordAuditLog(
        {
          ...auditBase(req),
          action: 'DAILY_REVENUE_DELETED',
          entityId: id,
          entityCode: payment.receiptNumber,
          summary: `Pendapatan harian ${payment.receiptNumber} (belum dilengkapi invoice) dihapus`,
          beforeData: serialize(payment, new Map()),
        },
        tx as typeof prisma
      );
    });
    deleteStoredFiles('payment-proofs', storageKeys);
    res.json({ success: true, data: { id }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Lengkapi Invoice: tautkan invoice ke catatan harian, COA dan skema pajak ikut invoice.
// ---------------------------------------------------------------------------
dailyRevenueRouter.post('/:id/link-invoice', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const body = linkInvoiceBodySchema.parse(req.body);
    res.json({ success: true, data: await linkInvoiceToDailyRevenue(req, id, body.customerInvoiceId, {}, body.invoiceInstallmentId), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/**
 * Tautkan invoice ke catatan harian. Dipakai Staf Unit (Lengkapi Invoice) dan Bendahara saat Periksa
 * rekonsiliasi (`byTreasurer`: boleh mengganti invoice yang sudah tertaut, tanpa notifikasi ke Bendahara).
 */
export async function linkInvoiceToDailyRevenue(
  req: Request,
  id: string,
  customerInvoiceId: string,
  opts: { byTreasurer?: boolean } = {},
  invoiceInstallmentId?: string | null
) {
  const body = { customerInvoiceId };
  {
    const before = await loadDailyRevenue(req, id);
    if (before.approvalStatus === FINAL) {
      throw new AppError(409, 'LOCKED_FINAL', `Pendapatan ${before.receiptNumber} sudah Final dan tidak bisa diubah.`);
    }
    if (![DRAFT, SUBMITTED, UNIT_VERIFIED].includes(before.approvalStatus)) {
      throw new AppError(409, 'NOT_EDITABLE', 'Status catatan ini tidak bisa dilengkapi invoice.');
    }
    if (!opts.byTreasurer && before.customerInvoiceId && before.customerInvoiceId !== body.customerInvoiceId) {
      throw new AppError(409, 'INVOICE_ALREADY_LINKED', `Catatan ${before.receiptNumber} sudah tertaut ke invoice ${before.customerInvoice?.docNumber ?? ''}.`.trim());
    }

    const updated = await prisma.$transaction(async (tx) => {
      // Satu invoice dibayar bertahap sesuai jadwalnya (DP, Termin ke-n, Pelunasan). Catatan ini membayar tepat
      // satu item jadwal; item yang sudah dibayar atau sedang diproses catatan lain tidak bisa dipilih lagi,
      // jadi beberapa Buku Harian boleh berjalan bersamaan di invoice yang sama tanpa memakai item yang sama.
      await tx.$executeRaw`SELECT id FROM "CustomerInvoice" WHERE id = ${body.customerInvoiceId} FOR UPDATE`;
      const target = await tx.customerInvoice.findUnique({ where: { id: body.customerInvoiceId } });
      let installment: { id: string; stage: string } | null = null;
      if (target) {
        installment = await pickInstallment(tx, target, id, before.paymentStage, invoiceInstallmentId, { anyStage: opts.byTreasurer });
        if (toCents(before.grossAmount) > toCents(target.balanceDue)) {
          throw new AppError(
            400,
            'AMOUNT_EXCEEDS_BALANCE',
            `Nominal ${before.receiptNumber} melebihi sisa tagihan invoice ${target.docNumber} (${fromCents(toCents(target.balanceDue))}).`
          );
        }
      }
      // Bendahara boleh memilih item dengan jenis lain saat Periksa: jenis pembayaran catatan ikut item itu.
      const paymentStage = installment?.stage ?? before.paymentStage;
      const input: DailyRevenueInput = {
        revenueType: before.revenueType as DailyRevenueInput['revenueType'],
        paymentDate: before.paymentDate.toISOString().slice(0, 10),
        payerName: before.payerName ?? '',
        activityTitle: before.activityTitle ?? '',
        rincianLabel: before.rincianLabel ?? '',
        productServiceId: before.productServiceId ?? null,
        isAdhoc: before.isAdhoc,
        adhocAccountCode: before.revenueAccountCode,
        // Pelanggan mengikuti invoice.
        customerId: null,
        customerInvoiceId: body.customerInvoiceId,
        paymentStage: paymentStage as DailyRevenueInput['paymentStage'],
        externalInvoiceNo: before.externalInvoiceNo ?? undefined,
        notes: before.notes ?? undefined,
        lines: before.sourceLines.map((l) => ({ source: l.source as RevenueSource, amount: fromCents(toCents(l.amount)) })),
      };
      const derived = await buildDerivedFields(tx, before.businessUnit!, input, { allowPendingInvoice: true, paymentId: before.id });
      // Pelanggan Bisnis baru yang datanya belum lengkap: tahan dulu di Staf Unit (Lengkapi Data Pelanggan).
      const customerDataPending = !opts.byTreasurer && (await invoiceCustomerIncomplete(tx, body.customerInvoiceId));
      const changed = await tx.payment.updateMany({
        where: { id, approvalStatus: before.approvalStatus },
        data: { ...derived, paymentStage, invoiceInstallmentId: installment?.id ?? null, customerDataPending },
      });
      if (changed.count !== 1) {
        throw new AppError(409, 'STATUS_CHANGED', 'Status catatan sudah berubah. Muat ulang halaman.');
      }
      const after = await reloadDailyRevenue(tx, id);
      // Sudah dikirim Staf Unit: setelah invoice lengkap langsung masuk antrean Bendahara.
      if (after.approvalStatus === SUBMITTED && !opts.byTreasurer && !after.customerDataPending) await notifyTreasurer(tx, after, req.user!);
      await recordAuditLog(
        {
          ...auditBase(req),
          action: 'DAILY_REVENUE_INVOICE_LINKED',
          entityId: id,
          entityCode: after.receiptNumber,
          summary: `Invoice ${after.customerInvoice?.docNumber ?? ''} dilengkapi untuk ${after.receiptNumber}`,
          beforeData: { customerInvoiceId: before.customerInvoiceId, invoiceInstallmentId: before.invoiceInstallmentId, revenueAccountCode: before.revenueAccountCode, taxScheme: before.taxScheme },
          afterData: { customerInvoiceId: after.customerInvoiceId, invoiceInstallmentId: after.invoiceInstallmentId, paymentStage: after.paymentStage, revenueAccountCode: after.revenueAccountCode, taxScheme: after.taxScheme },
        },
        tx as typeof prisma
      );
      return after;
    });

    const proofs = await proofMapForLines(updated.sourceLines.map((l: { id: string }) => l.id));
    const docs = await supportingDocsFor([updated.id]);
    return serialize(updated, proofs, docs);
  }
}

// ---------------------------------------------------------------------------
// Dokumen pendukung (lebih dari satu, nama diisi manual). Hanya bisa ditambah atau dihapus selama Draft.
// ---------------------------------------------------------------------------
const docIdSchema = z.string().trim().uuid();

dailyRevenueRouter.post('/:id/documents', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const body = supportingDocBodySchema.parse(req.body);
    const payment = await loadDailyRevenue(req, id);
    if (payment.approvalStatus !== DRAFT) {
      throw new AppError(409, 'NOT_DRAFT', 'Dokumen pendukung hanya bisa ditambah selama catatan berstatus Draft.');
    }
    const count = await prisma.fileAttachment.count({ where: { module: 'REVENUE_PAYMENT', documentType: SUPPORTING_DOC, entityId: id } });
    if (count >= MAX_SUPPORTING_DOCS) {
      throw new AppError(400, 'TOO_MANY_DOCUMENTS', `Maksimal ${MAX_SUPPORTING_DOCS} dokumen pendukung per catatan.`);
    }
    const ext = body.fileName?.match(/\.[A-Za-z0-9]{2,5}$/)?.[0] ?? '';
    const saved = await saveAttachment({
      bucket: 'payment-proofs',
      module: 'REVENUE_PAYMENT',
      entityId: id,
      documentType: SUPPORTING_DOC,
      dataUrl: body.dataUrl,
      fileName: `${body.name}${ext}`,
      fallbackName: `dokumen-${payment.receiptNumber}`,
      storagePrefix: 'doc',
      uploadedById: req.user!.userId,
      uploadedByName: req.user!.fullName,
    });
    await recordAuditLog({
      ...auditBase(req),
      action: 'DAILY_REVENUE_DOCUMENT_UPLOADED',
      entityId: id,
      entityCode: payment.receiptNumber,
      summary: `Dokumen pendukung ${saved.displayName} diunggah untuk ${payment.receiptNumber}`,
      afterData: { attachmentId: saved.id, displayName: saved.displayName, mimeType: saved.mimeType, sizeBytes: saved.sizeBytes },
    });
    const doc: SupportingDocMeta = {
      id: saved.id,
      name: saved.displayName,
      mimeType: saved.mimeType,
      sizeBytes: saved.sizeBytes,
      uploadedByName: saved.uploadedByName,
      createdAt: saved.createdAt.toISOString(),
    };
    res.status(201).json({ success: true, data: doc, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

async function loadSupportingDoc(paymentId: string, docId: string) {
  const att = await prisma.fileAttachment.findFirst({
    where: { id: docId, module: 'REVENUE_PAYMENT', documentType: SUPPORTING_DOC, entityId: paymentId },
  });
  if (!att) throw new AppError(404, 'DOCUMENT_NOT_FOUND', 'Dokumen pendukung tidak ditemukan.');
  return att;
}

dailyRevenueRouter.get('/:id/documents/:docId', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const docId = docIdSchema.parse(req.params.docId);
    const payment = await loadDailyRevenue(req, id);
    const att = await loadSupportingDoc(payment.id, docId);
    const buffer = readAttachmentFile('payment-proofs', att.storageKey);
    res.set(attachmentHeaders(att));
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

dailyRevenueRouter.delete('/:id/documents/:docId', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const docId = docIdSchema.parse(req.params.docId);
    const payment = await loadDailyRevenue(req, id);
    if (payment.approvalStatus !== DRAFT) {
      throw new AppError(409, 'NOT_DRAFT', 'Dokumen pendukung hanya bisa dihapus selama catatan berstatus Draft.');
    }
    const att = await loadSupportingDoc(payment.id, docId);
    await removeAttachments('payment-proofs', { id: att.id });
    await recordAuditLog({
      ...auditBase(req),
      action: 'DAILY_REVENUE_DOCUMENT_DELETED',
      entityId: id,
      entityCode: payment.receiptNumber,
      summary: `Dokumen pendukung ${att.displayName} dihapus dari ${payment.receiptNumber}`,
      beforeData: { attachmentId: att.id, displayName: att.displayName },
    });
    res.json({ success: true, data: { id: att.id }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

dailyRevenueRouter.post('/:id/submit', requirePermission('revenue:submit'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    z.object({}).strict().parse(req.body ?? {});
    const payment = await loadDailyRevenue(req, id);
    if (payment.approvalStatus !== DRAFT) {
      throw new AppError(409, 'NOT_DRAFT', 'Hanya catatan berstatus Draft yang bisa dikirim.');
    }
    if (payment.sourceLines.length === 0) {
      throw new AppError(400, 'SOURCE_LINES_REQUIRED', 'Isi minimal satu sumber pembayaran.');
    }

    // Keputusan 9 Desember 2026: bukti bayar wajib untuk semua sumber, termasuk Tunai.
    const proofs = await proofMapForLines(payment.sourceLines.map((l) => l.id));
    const missing = payment.sourceLines.filter((l) => !proofs.has(l.id)).map((l) => l.source);
    if (missing.length > 0) {
      throw new AppError(
        400,
        'PROOF_REQUIRED',
        `Bukti bayar belum diunggah untuk sumber: ${missing.map((s) => SOURCE_LABEL[s as RevenueSource] ?? s).join(', ')}.`,
        { missingSources: missing }
      );
    }

    const submitted = await prisma.$transaction(async (tx) => {
      const customerDataPending = await invoiceCustomerIncomplete(tx, payment.customerInvoiceId);
      const changed = await tx.payment.updateMany({
        where: { id, approvalStatus: DRAFT },
        data: {
          customerDataPending,
          status: SUBMITTED,
          approvalStatus: SUBMITTED,
          rejectedById: null,
          rejectedByName: null,
          rejectedAt: null,
          rejectionReason: null,
        },
      });
      if (changed.count !== 1) {
        throw new AppError(409, 'STATUS_CHANGED', 'Status catatan sudah berubah. Muat ulang halaman.');
      }

      // Tanpa invoice, catatan menunggu Lengkapi Invoice oleh Staf Unit. Dengan invoice, langsung ke Bendahara.
      if (payment.customerInvoiceId && !customerDataPending) await notifyTreasurer(tx, payment, req.user!);

      await recordAuditLog(
        {
          ...auditBase(req),
          action: 'DAILY_REVENUE_SUBMITTED',
          entityId: id,
          entityCode: payment.receiptNumber,
          summary: `Pendapatan harian ${payment.receiptNumber} dikirim untuk diverifikasi`,
          beforeData: { status: DRAFT },
          afterData: { status: SUBMITTED },
        },
        tx as typeof prisma
      );

      return tx.payment.findUniqueOrThrow({
        where: { id },
        include: { sourceLines: { orderBy: { createdAt: 'asc' } }, businessUnit: true, customerInvoice: { select: { docNumber: true, customerId: true } }, invoiceInstallment: true, productService: { select: { sku: true, name: true } } },
      });
    });

    res.json({ success: true, data: serialize(submitted, proofs), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// FIN-34 Verifikasi Pendapatan
// ---------------------------------------------------------------------------
async function reloadDailyRevenue(tx: any, id: string) {
  return tx.payment.findUniqueOrThrow({
    where: { id },
    include: { sourceLines: { orderBy: { createdAt: 'asc' } }, businessUnit: true, customerInvoice: { select: { docNumber: true, customerId: true } }, invoiceInstallment: true, productService: { select: { sku: true, name: true } } },
  });
}

dailyRevenueRouter.post('/:id/verify', requirePermission('revenue:verify'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    z.object({}).strict().parse(req.body ?? {});
    const payment = await loadDailyRevenue(req, id);
    enforceSeparationOfDuties(payment.receivedById, req.user!.userId);
    if (payment.approvalStatus !== SUBMITTED) {
      throw new AppError(409, 'INVALID_STATUS', 'Hanya catatan berstatus Dikirim yang bisa diverifikasi Manager Unit.');
    }

    const verified = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const changed = await tx.payment.updateMany({
        where: { id, approvalStatus: SUBMITTED },
        data: {
          status: UNIT_VERIFIED,
          approvalStatus: UNIT_VERIFIED,
          unitVerifiedById: req.user!.userId,
          unitVerifiedByName: req.user!.fullName,
          unitVerifiedAt: now,
        },
      });
      if (changed.count !== 1) throw new AppError(409, 'STATUS_CHANGED', 'Status catatan sudah berubah. Muat ulang halaman.');

      // FIN-33: selisih yang dikembalikan untuk koreksi menjadi Dikoreksi; pendapatan kembali ke rekonsiliasi Bendahara.
      const corrected = await markDiscrepancyCorrected(tx, id);
      if (corrected.length) {
        await recordAuditLog(
          {
            ...auditBase(req),
            action: 'DISCREPANCY_CORRECTED',
            entityType: 'RevenueDiscrepancy',
            entityId: corrected[0],
            entityCode: payment.receiptNumber,
            summary: `Pendapatan ${payment.receiptNumber} dikoreksi dan diverifikasi ulang; selisih kembali ke rekonsiliasi Bendahara`,
          },
          tx as typeof prisma
        );
      }

      await resolveEntityNotifications(tx, 'Payment', id);
      await pushNotification(tx, {
        roleCode: REVENUE_APPROVER_ROLE,
        category: 'APPROVAL_REQUIRED',
        title: `Pendapatan Harian ${payment.receiptNumber}`,
        message: compactParts([
          `Diverifikasi ${shortActorName(req.user!.fullName)}`,
          shortUnitCode(payment.businessUnit?.code),
          formatIdrCompact(payment.grossAmount),
          'Menunggu finalisasi',
        ]),
        severity: 'INFO',
        targetUrl: '/revenue?tab=buku_harian&status=WAIT_TREASURER',
        entityType: 'Payment',
        entityId: id,
        supersedePending: true,
      });

      await recordAuditLog(
        {
          ...auditBase(req),
          action: 'DAILY_REVENUE_UNIT_VERIFIED',
          entityId: id,
          entityCode: payment.receiptNumber,
          summary: `Pendapatan harian ${payment.receiptNumber} diverifikasi Manager Unit`,
          beforeData: { status: SUBMITTED },
          afterData: { status: UNIT_VERIFIED, unitVerifiedByName: req.user!.fullName, unitVerifiedAt: now.toISOString() },
        },
        tx as typeof prisma
      );
      return reloadDailyRevenue(tx, id);
    });

    const proofs = await proofMapForLines(verified.sourceLines.map((l: any) => l.id));
    res.json({ success: true, data: serialize(verified, proofs), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

dailyRevenueRouter.post('/:id/finalize', requirePermission('revenue:finalize'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    z.object({}).strict().parse(req.body ?? {});
    const payment = await loadDailyRevenue(req, id);
    enforceSeparationOfDuties(payment.receivedById, req.user!.userId);
    if (payment.unitVerifiedById) enforceSeparationOfDuties(payment.unitVerifiedById, req.user!.userId);
    if (!isReadyForTreasurer(payment)) {
      throw new AppError(409, 'INVALID_STATUS', 'Catatan harus dikirim Staf Unit dan dilengkapi invoice sebelum difinalisasi Bendahara.');
    }

    const finalized = await prisma.$transaction(async (tx) => {
      const now = new Date();
      // Kunci status lebih dulu supaya dua Bendahara tidak memfinalisasi bersamaan.
      const changed = await tx.payment.updateMany({
        where: { id, approvalStatus: payment.approvalStatus },
        data: {
          status: 'CONFIRMED',
          approvalStatus: FINAL,
          approvedById: req.user!.userId,
          approvedByName: req.user!.fullName,
          approvedAt: now,
        },
      });
      if (changed.count !== 1) throw new AppError(409, 'STATUS_CHANGED', 'Status catatan sudah berubah. Muat ulang halaman.');

      // FIN-32: finalisasi hanya kalau rekonsiliasi tiga sumber Cocok. Dicek di dalam transaksi setelah status dikunci.
      // FIN-33: atau selisihnya sudah diterima Bendahara (Belum Terverifikasi) setelah verifikasi terakhir.
      const recon = await threeWayForPayment(tx, id);
      const accepted = recon && recon.result !== 'COCOK' ? await acceptedDiscrepancyFor(tx, id, payment.unitVerifiedAt) : null;
      if (!recon || (recon.result !== 'COCOK' && !accepted)) {
        throw new AppError(409, 'RECONCILIATION_NOT_MATCHED', 'Rekonsiliasi tiga sumber belum Cocok. Selesaikan dulu sebelum finalisasi.', {
          reasons: recon?.reasons ?? [],
        });
      }
      // FIN-70: pajak yang dipotong pelanggan wajib dilampiri bukti potong, juga saat Final dengan selisih diterima.
      if (recon.buktiPotong.required && recon.buktiPotong.fileCount === 0) {
        throw new AppError(409, 'BUKTI_POTONG_REQUIRED', 'Unggah bukti potong pajak dari pelanggan sebelum finalisasi.');
      }
      // FIN-33: selisih yang menunggu koreksi tidak boleh tertinggal terbuka setelah pendapatannya Final.
      if (recon.result === 'COCOK') {
        const corrected = await markDiscrepancyCorrected(tx, id);
        if (corrected.length) {
          await recordAuditLog(
            {
              ...auditBase(req),
              action: 'DISCREPANCY_CORRECTED',
              entityType: 'RevenueDiscrepancy',
              entityId: corrected[0],
              entityCode: payment.receiptNumber,
              summary: `Pendapatan ${payment.receiptNumber} difinalisasi dengan rekonsiliasi Cocok; selisih ditutup sebagai Dikoreksi`,
            },
            tx as typeof prisma
          );
        }
      }

      const actor = { userId: req.user!.userId, fullName: req.user!.fullName };
      // Invoice dari Lengkapi Invoice ikut disetujui saat catatan difinalisasi (satu keputusan Bendahara).
      let approvedLinkedInvoiceNo: string | null = null;
      if (payment.customerInvoiceId) {
        await tx.$executeRaw`SELECT id FROM "CustomerInvoice" WHERE id = ${payment.customerInvoiceId} FOR UPDATE`;
        const inv = await tx.customerInvoice.findUnique({
          where: { id: payment.customerInvoiceId },
          include: { customer: true, businessUnit: true, lines: true },
        });
        if (inv && inv.status !== 'VOID' && inv.approvalStatus === 'PENDING_APPROVAL') {
          await approveCustomerInvoiceInTx(tx, inv, { ...actor, roleCode: req.user!.roleCode, requestId: req.requestId, skipNotification: true });
          approvedLinkedInvoiceNo = inv.docNumber;
        }
      }
      const journal = payment.customerInvoiceId
        ? await postDailyRevenueInvoiceSettlement(tx, payment, actor)
        : await postDirectReceiptJournal(tx, payment, actor);
      await tx.payment.update({ where: { id }, data: { journalEntryId: journal.id } });
      // FIN-33: potongan MDR dan selisih yang diterima dijurnal terpisah.
      const adjustment = await postReconAdjustmentJournal(tx, payment, reconAdjustmentCents(recon, Boolean(accepted)), actor);
      // Kwitansi terbit otomatis dengan nomor sendiri (DP dan Termin = KU-UM, Pelunasan atau yang melunasi invoice = KU). Nomor BH tetap.
      const kwitansi = await issueDailyKwitansi(tx, payment);

      await resolveEntityNotifications(tx, 'Payment', id);
      if (payment.receivedById !== req.user!.userId) {
        await pushNotification(tx, {
          userId: payment.receivedById,
          category: 'APPROVAL_APPROVED',
          title: `Pendapatan Harian ${payment.receiptNumber}`,
          message: compactParts([
            `Difinalisasi ${shortActorName(req.user!.fullName)}`,
            formatIdrCompact(payment.grossAmount),
            approvedLinkedInvoiceNo
              ? `Invoice ${approvedLinkedInvoiceNo} & Kwitansi ${kwitansi.kwitansiNumber} terbit.`
              : `Kwitansi ${kwitansi.kwitansiNumber} terbit.`,
          ]),
          severity: 'INFO',
          targetUrl: '/revenue?tab=buku_harian',
          entityType: 'Payment',
          entityId: id,
        });
      }

      await recordAuditLog(
        {
          ...auditBase(req),
          action: 'DAILY_REVENUE_FINALIZED',
          entityId: id,
          entityCode: payment.receiptNumber,
          summary: `Pendapatan harian ${payment.receiptNumber} difinalisasi Bendahara, jurnal ${journal.id}`,
          beforeData: { status: UNIT_VERIFIED },
          afterData: { status: FINAL, journalEntryId: journal.id, kwitansiNumber: kwitansi.kwitansiNumber, adjustmentJournalId: adjustment?.id ?? null, acceptedDiscrepancy: accepted?.docNumber ?? null, approvedByName: req.user!.fullName, approvedAt: now.toISOString() },
        },
        tx as typeof prisma
      );
      return reloadDailyRevenue(tx, id);
    });

    const proofs = await proofMapForLines(finalized.sourceLines.map((l: any) => l.id));
    res.json({ success: true, data: serialize(finalized, proofs), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/**
 * Kembalikan ke Draft dengan alasan. Manager Unit mengembalikan catatan Dikirim (`/return-by-unit`),
 * Bendahara mengembalikan catatan Terverifikasi (`/return-by-treasurer`). Catatan Final terkunci.
 */
function returnHandler(from: string | ((p: any) => boolean)) {
  return async (req: Request, res: any, next: any) => {
  try {
    const id = idSchema.parse(req.params.id);
    const { reason } = reasonSchema.parse(req.body ?? {});
    const payment = await loadDailyRevenue(req, id);
    enforceSeparationOfDuties(payment.receivedById, req.user!.userId);
    if (payment.approvalStatus === FINAL) throw new AppError(409, 'LOCKED_FINAL', 'Catatan sudah Final dan terkunci.');
    const allowed = typeof from === 'function' ? from(payment) : payment.approvalStatus === from;
    if (!allowed) {
      throw new AppError(409, 'INVALID_STATUS', 'Catatan tidak bisa dikembalikan pada status ini oleh peran Anda.');
    }

    const returned = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const changed = await tx.payment.updateMany({
        where: { id, approvalStatus: payment.approvalStatus },
        data: {
          status: DRAFT,
          approvalStatus: DRAFT,
          unitVerifiedById: null,
          unitVerifiedByName: null,
          unitVerifiedAt: null,
          rejectedById: req.user!.userId,
          rejectedByName: req.user!.fullName,
          rejectedAt: now,
          rejectionReason: reason,
        },
      });
      if (changed.count !== 1) throw new AppError(409, 'STATUS_CHANGED', 'Status catatan sudah berubah. Muat ulang halaman.');

      await resolveEntityNotifications(tx, 'Payment', id);
      await pushNotification(tx, {
        userId: payment.receivedById,
        category: 'REVISION_REQUIRED',
        title: `Pendapatan Harian ${payment.receiptNumber}`,
        message: `${shortActorName(req.user!.fullName)}: "${reason}"`,
        severity: 'WARNING',
        targetUrl: '/revenue?tab=buku_harian&status=DRAFT',
        entityType: 'Payment',
        entityId: id,
      });

      await recordAuditLog(
        {
          ...auditBase(req),
          action: 'DAILY_REVENUE_RETURNED',
          entityId: id,
          entityCode: payment.receiptNumber,
          summary: `Pendapatan harian ${payment.receiptNumber} dikembalikan ke Draft: ${reason}`,
          beforeData: { status: from },
          afterData: { status: DRAFT, rejectionReason: reason },
        },
        tx as typeof prisma
      );
      return reloadDailyRevenue(tx, id);
    });

    const proofs = await proofMapForLines(returned.sourceLines.map((l: any) => l.id));
    res.json({ success: true, data: serialize(returned, proofs), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
};
}

dailyRevenueRouter.post('/:id/return-by-unit', requirePermission('revenue:verify'), returnHandler(SUBMITTED));
dailyRevenueRouter.post('/:id/return-by-treasurer', requirePermission('revenue:finalize'), returnHandler(isReadyForTreasurer));

// Import CSV: setiap baris menjadi Draft dengan satu sumber. Bukti dilengkapi per catatan sebelum dikirim.
const importCsvSchema = z
  .object({
    rawContent: z.string().min(5, 'Isi file CSV tidak boleh kosong.').max(2 * 1024 * 1024),
    defaultTaxScheme: z
      .enum(['PB1_10', 'PPN12_PMK131', 'PPN12_PPH4_2', 'PPN12_PPH23', 'PPN12_PPH23_15', 'PPH21_5', 'BEBAS_PAJAK'])
      .default('PB1_10'),
    defaultRevenueAccountCode: z.string().trim().max(40).optional(),
  })
  .strict();

const CSV_FORMAT =
  'Tanggal(YYYY-MM-DD),Nama,Kegiatan,Rincian,Nominal,[COA],[SkemaPajak],[NoInvEksternal],[Ref],[Sumber: TRANSFER/QRIS/DEBIT/KREDIT/TUNAI],[Jenis: EKSTERNAL/INTERNAL_UT]';

dailyRevenueRouter.post('/import-csv', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const parsed = importCsvSchema.parse(req.body);
    requireOwnUnitId(req);

    const lines = parsed.rawContent
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));
    if (lines.length === 0) throw new AppError(400, 'EMPTY_CSV', 'Data CSV kosong.');

    const sep = (lines[0].match(/;/g) || []).length > (lines[0].match(/,/g) || []).length ? ';' : ',';
    const header = lines[0].toLowerCase();
    const startIdx = header.includes('tanggal') || header.includes('nama') || header.includes('nominal') ? 1 : 0;

    const rowErrors: Array<{ row: number; message: string }> = [];
    const inputs: Array<{ row: number; input: DailyRevenueInput; coa?: string; scheme: string }> = [];
    for (let i = startIdx; i < lines.length; i++) {
      const cols = lines[i].split(sep).map((c) => c.trim().replace(/^"|"$/g, ''));
      const [rawDate, payerName, activityTitle, rincianLabel, rawAmt, optCoa, optScheme, optExtInv, optRef, optSource, optType] = cols;
      const amount = (rawAmt || '').replace(/[^0-9.-]/g, '');
      const candidate = dailyRevenueBodySchema.safeParse({
        revenueType: (optType || 'EKSTERNAL').toUpperCase(),
        paymentDate: (rawDate || '').slice(0, 10),
        payerName: payerName || 'Tamu Umum',
        activityTitle: activityTitle || `Penerimaan Harian ${rincianLabel || 'Unit'}`,
        rincianLabel: rincianLabel || 'Layanan',
        externalInvoiceNo: optExtInv || undefined,
        referenceNo: optRef || undefined,
        lines: [{ source: (optSource || 'TRANSFER').toUpperCase(), amount }],
      });
      if (!candidate.success) {
        rowErrors.push({ row: i + 1, message: candidate.error.issues.map((x) => x.message).join('; ') });
        continue;
      }
      inputs.push({
        row: i + 1,
        input: candidate.data,
        coa: optCoa || parsed.defaultRevenueAccountCode,
        scheme: optScheme ? normalizeTaxScheme(optScheme) : parsed.defaultTaxScheme,
      });
    }

    // Baris rusak membuat seluruh import ditolak, supaya tidak ada import setengah jadi.
    if (rowErrors.length > 0) {
      throw new AppError(400, 'INVALID_CSV_ROWS', `Ada ${rowErrors.length} baris tidak valid. Format kolom: ${CSV_FORMAT}`, { rows: rowErrors });
    }
    if (inputs.length === 0) {
      throw new AppError(400, 'NO_VALID_ROWS', `Tidak ada baris data. Format kolom: ${CSV_FORMAT}`);
    }

    const created = await withDocNumberRetry(() =>
      prisma.$transaction(
        async (tx) => {
          const out: any[] = [];
          for (const item of inputs) {
            out.push(
              await createDailyRevenueDraft(tx, req, item.input, {
                revenueAccountCode: item.coa,
                taxScheme: item.scheme,
                action: 'DAILY_REVENUE_IMPORTED',
              })
            );
          }
          return out;
        },
        { timeout: 60000 }
      )
    );

    res.status(201).json({
      success: true,
      data: { importedCount: created.length, receipts: created.map((r) => r.receiptNumber) },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});
