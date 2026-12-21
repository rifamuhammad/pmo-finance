/**
 * Jadwal pembayaran invoice. Invoice selalu bernilai total; jadwalnya DP (opsional), Termin 1..n, lalu
 * Pelunasan (sisa tagihan). Buku Harian memilih jenis pembayarannya sendiri (DP, Termin, Pelunasan) dan
 * membayar tepat satu item jadwal. Saat rekon, nominal Buku Harian harus sama persis dengan nominal itemnya.
 *
 * Invoice lama tanpa jadwal dianggap punya jadwal virtual: satu item per pembayaran yang sudah tertaut,
 * lalu Pelunasan untuk sisa tagihannya. Jadwal itu disimpan saat invoice pertama kali ditautkan atau diubah.
 */
import { z } from 'zod';
import { AppError } from '../../middleware/auth.js';
import { fromCents, toCents } from '../../shared/decimal.js';

export const PAYMENT_STAGES = ['UANG_MUKA', 'TERMIN', 'PELUNASAN'] as const;
export type PaymentStage = (typeof PAYMENT_STAGES)[number];
export const paymentStageSchema = z.enum(PAYMENT_STAGES);

/** Catatan pembayaran yang belum Final dan belum batal: itemnya sedang diproses. */
const IN_PROGRESS_APPROVAL = ['DRAFT', 'PENDING_APPROVAL', 'UNIT_VERIFIED'];

const isoDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal jadwal wajib diisi (YYYY-MM-DD).');

/**
 * Input jadwal dari form invoice. Nominal item Pelunasan diabaikan: server menghitungnya dari sisa total
 * dikurangi DP dan termin, supaya pembulatan pajak di layar tidak membuat totalnya meleset.
 */
export const scheduleInputSchema = z
  .array(
    z
      .object({
        id: z.string().uuid().optional(),
        stage: paymentStageSchema,
        amount: z.number().nonnegative().optional(),
        dueDate: isoDate,
      })
      .strict()
  )
  .min(1)
  .max(24);
export type ScheduleInput = z.infer<typeof scheduleInputSchema>;

export type ScheduleRow = { id?: string; seq: number; stage: PaymentStage; terminNo: number | null; amountCents: bigint; dueDate: Date };

type Money = Parameters<typeof toCents>[0];

/**
 * Susun dan periksa jadwal: DP paling depan (maksimal satu), lalu termin, lalu satu Pelunasan di akhir.
 * Pelunasan = total dikurangi DP dan termin; kalau sisanya 0 item Pelunasan tidak dibuat (termin terakhir melunasi).
 */
export function buildSchedule(input: ScheduleInput, totalCents: bigint): ScheduleRow[] {
  const dp = input.filter((i) => i.stage === 'UANG_MUKA');
  const pel = input.filter((i) => i.stage === 'PELUNASAN');
  if (dp.length > 1) throw new AppError(400, 'SCHEDULE_INVALID', 'Jadwal hanya boleh punya satu DP.');
  if (pel.length > 1) throw new AppError(400, 'SCHEDULE_INVALID', 'Jadwal hanya boleh punya satu Pelunasan.');
  if (dp.length && input[0].stage !== 'UANG_MUKA') throw new AppError(400, 'SCHEDULE_INVALID', 'DP harus menjadi item pertama jadwal.');
  if (pel.length && input[input.length - 1].stage !== 'PELUNASAN') {
    throw new AppError(400, 'SCHEDULE_INVALID', 'Pelunasan harus menjadi item terakhir jadwal.');
  }

  const rows: ScheduleRow[] = [];
  let terminNo = 0;
  let paidCents = 0n;
  for (const item of input) {
    if (item.stage === 'PELUNASAN') continue;
    const cents = toCents(item.amount ?? 0);
    if (cents <= 0n) {
      throw new AppError(400, 'SCHEDULE_INVALID', `Nominal ${item.stage === 'UANG_MUKA' ? 'DP' : `Termin ${terminNo + 1}`} wajib lebih dari 0.`);
    }
    if (item.stage === 'TERMIN') terminNo += 1;
    paidCents += cents;
    rows.push({ id: item.id, seq: 0, stage: item.stage, terminNo: item.stage === 'TERMIN' ? terminNo : null, amountCents: cents, dueDate: new Date(`${item.dueDate}T00:00:00.000Z`) });
  }
  const remainder = totalCents - paidCents;
  if (remainder < 0n) {
    throw new AppError(400, 'SCHEDULE_EXCEEDS_TOTAL', `Jumlah DP dan termin (${fromCents(paidCents)}) melebihi total invoice (${fromCents(totalCents)}).`);
  }
  if (remainder > 0n) {
    const p = pel[0];
    if (!p) throw new AppError(400, 'SCHEDULE_INVALID', 'Isi tanggal Pelunasan untuk sisa tagihan.');
    rows.push({ id: p.id, seq: 0, stage: 'PELUNASAN', terminNo: null, amountCents: remainder, dueDate: new Date(`${p.dueDate}T00:00:00.000Z`) });
  }
  if (!rows.length) throw new AppError(400, 'SCHEDULE_INVALID', 'Jadwal pembayaran kosong.');
  if (rows.length === 1 && rows[0].stage === 'UANG_MUKA') {
    throw new AppError(400, 'SCHEDULE_INVALID', 'DP tidak boleh sebesar total invoice. Pilih Pelunasan.');
  }
  rows.forEach((r, i) => (r.seq = i + 1));
  return rows;
}

export function stageLabel(stage: string | null | undefined, terminNo?: number | null): string {
  if (stage === 'UANG_MUKA') return 'DP';
  if (stage === 'TERMIN') return terminNo ? `Termin ${terminNo}` : 'Termin';
  return 'Pelunasan';
}

type PaymentLite = {
  id: string;
  status: string;
  approvalStatus: string;
  revenueType?: string | null;
  invoiceInstallmentId?: string | null;
  grossAmount: Money;
  paymentStage?: string | null;
  paymentDate: Date;
  createdAt: Date;
  receiptNumber?: string | null;
};
type InstallmentLite = { id: string; seq: number; stage: string; terminNo: number | null; amount: Money; dueDate: Date };
type InvoiceLite = { totalAmount: Money; dueDate: Date; installments?: InstallmentLite[]; payments?: PaymentLite[] };

export type InstallmentState = 'LUNAS' | 'DIPROSES' | 'BELUM';

export type InstallmentView = {
  id: string | null;
  seq: number;
  stage: string;
  terminNo: number | null;
  label: string;
  amount: string;
  dueDate: string;
  state: InstallmentState;
  /** Catatan pembayaran yang membayar item ini (Final atau sedang diproses). */
  paymentId: string | null;
  receiptNumber: string | null;
};

function activePayments(payments: PaymentLite[] | undefined) {
  return (payments ?? [])
    .filter((p) => p.status !== 'VOID' && (p.approvalStatus === 'APPROVED' || IN_PROGRESS_APPROVAL.includes(p.approvalStatus)))
    .sort((a, b) => a.paymentDate.getTime() - b.paymentDate.getTime() || a.createdAt.getTime() - b.createdAt.getTime());
}

/**
 * Jadwal untuk ditampilkan. Invoice yang belum punya jadwal tersimpan memakai jadwal virtual
 * (pembayaran yang sudah tertaut, lalu Pelunasan untuk sisa total); id item virtual null.
 */
export function scheduleView(inv: InvoiceLite): InstallmentView[] {
  const pays = activePayments(inv.payments);
  const stateFor = (p: PaymentLite | undefined): InstallmentState => (!p ? 'BELUM' : p.approvalStatus === 'APPROVED' ? 'LUNAS' : 'DIPROSES');
  if (inv.installments && inv.installments.length) {
    return [...inv.installments]
      .sort((a, b) => a.seq - b.seq)
      .map((it) => {
        const p = pays.find((x) => x.invoiceInstallmentId === it.id && x.approvalStatus === 'APPROVED') ?? pays.find((x) => x.invoiceInstallmentId === it.id);
        return {
          id: it.id,
          seq: it.seq,
          stage: it.stage,
          terminNo: it.terminNo,
          label: stageLabel(it.stage, it.terminNo),
          amount: fromCents(toCents(it.amount)),
          dueDate: it.dueDate.toISOString().slice(0, 10),
          state: stateFor(p),
          paymentId: p?.id ?? null,
          receiptNumber: p?.receiptNumber ?? null,
        };
      });
  }
  return virtualRows(inv, pays).map((r) => ({
    id: null,
    seq: r.seq,
    stage: r.stage,
    terminNo: r.terminNo,
    label: stageLabel(r.stage, r.terminNo),
    amount: fromCents(r.amountCents),
    dueDate: r.dueDate.toISOString().slice(0, 10),
    state: stateFor(r.payment),
    paymentId: r.payment?.id ?? null,
    receiptNumber: r.payment?.receiptNumber ?? null,
  }));
}

function virtualRows(inv: InvoiceLite, pays: PaymentLite[]) {
  const totalCents = toCents(inv.totalAmount);
  const rows: Array<ScheduleRow & { payment?: PaymentLite }> = [];
  let used = 0n;
  let terminNo = 0;
  for (const p of pays) {
    const cents = toCents(p.grossAmount);
    const stage: PaymentStage = p.paymentStage === 'UANG_MUKA' && rows.length === 0 ? 'UANG_MUKA' : used + cents >= totalCents ? 'PELUNASAN' : 'TERMIN';
    if (stage === 'TERMIN') terminNo += 1;
    rows.push({ seq: rows.length + 1, stage, terminNo: stage === 'TERMIN' ? terminNo : null, amountCents: cents, dueDate: p.paymentDate, payment: p });
    used += cents;
  }
  if (used < totalCents) {
    rows.push({ seq: rows.length + 1, stage: 'PELUNASAN', terminNo: null, amountCents: totalCents - used, dueDate: inv.dueDate });
  }
  return rows;
}

/**
 * Pastikan invoice punya jadwal tersimpan (dipanggil di dalam transaksi setelah invoice dikunci).
 * Invoice lama: simpan jadwal virtualnya dan tautkan pembayaran yang sudah ada ke itemnya.
 */
export async function ensureInstallments(tx: any, invoiceId: string, excludePaymentId?: string) {
  const existing = await tx.invoiceInstallment.findMany({ where: { customerInvoiceId: invoiceId }, orderBy: { seq: 'asc' } });
  if (existing.length) return existing;
  const inv = await tx.customerInvoice.findUnique({
    where: { id: invoiceId },
    include: { payments: { select: { id: true, status: true, approvalStatus: true, grossAmount: true, paymentStage: true, paymentDate: true, createdAt: true } } },
  });
  if (!inv) return [];
  // Catatan yang sedang ditautkan tidak ikut membentuk jadwal lama: ia akan memilih itemnya sendiri.
  const rows = virtualRows(inv, activePayments(inv.payments.filter((p: PaymentLite) => p.id !== excludePaymentId)));
  const created = [];
  for (const r of rows) {
    const it = await tx.invoiceInstallment.create({
      data: { customerInvoiceId: invoiceId, seq: r.seq, stage: r.stage, terminNo: r.terminNo, amount: fromCents(r.amountCents), dueDate: r.dueDate },
    });
    if (r.payment) await tx.payment.update({ where: { id: r.payment.id }, data: { invoiceInstallmentId: it.id } });
    created.push(it);
  }
  return created;
}

/** Simpan jadwal baru untuk invoice yang baru dibuat. Tanpa input: satu item Pelunasan sebesar total. */
export async function createSchedule(tx: any, invoice: { id: string; totalAmount: Money; dueDate: Date }, input?: ScheduleInput | null) {
  const totalCents = toCents(invoice.totalAmount);
  const rows = input?.length
    ? buildSchedule(input, totalCents)
    : [{ seq: 1, stage: 'PELUNASAN' as const, terminNo: null, amountCents: totalCents, dueDate: invoice.dueDate }];
  for (const r of rows) {
    await tx.invoiceInstallment.create({
      data: { customerInvoiceId: invoice.id, seq: r.seq, stage: r.stage, terminNo: r.terminNo, amount: fromCents(r.amountCents), dueDate: r.dueDate },
    });
  }
}

/**
 * Ubah jadwal invoice. Item yang sudah dibayar (Final) atau sedang diproses Buku Harian dikunci: harus
 * tetap ada dengan jenis dan nominal yang sama. Item lain boleh diubah, ditambah, atau dihapus selama
 * totalnya tetap sama dengan total invoice.
 */
export async function replaceSchedule(tx: any, invoice: { id: string; totalAmount: Money }, input: ScheduleInput) {
  const current = await tx.invoiceInstallment.findMany({
    where: { customerInvoiceId: invoice.id },
    include: { payments: { where: { status: { not: 'VOID' } }, select: { id: true, approvalStatus: true, receiptNumber: true } } },
  });
  const rows = buildSchedule(input, toCents(invoice.totalAmount));
  const locked = current.filter((c: any) => c.payments.some((p: any) => p.approvalStatus === 'APPROVED' || IN_PROGRESS_APPROVAL.includes(p.approvalStatus)));
  // Jadwal virtual invoice lama dikirim tanpa id: cocokkan item terkunci ke baris dengan jenis dan nominal yang sama.
  for (const c of locked) {
    if (rows.some((r) => r.id === c.id)) continue;
    const match = rows.find((r) => !r.id && r.stage === c.stage && r.amountCents === toCents(c.amount));
    if (match) match.id = c.id;
  }
  for (const c of locked) {
    const row = rows.find((r) => r.id === c.id);
    if (!row || row.stage !== c.stage || row.amountCents !== toCents(c.amount)) {
      throw new AppError(
        409,
        'INSTALLMENT_LOCKED',
        `${stageLabel(c.stage, c.terminNo)} sudah dibayar atau sedang diproses (${c.payments[0]?.receiptNumber ?? ''}). Jenis dan nominalnya tidak bisa diubah.`
      );
    }
  }
  const ids = new Set(current.map((c: any) => c.id));
  for (const r of rows) if (r.id && !ids.has(r.id)) throw new AppError(400, 'INSTALLMENT_NOT_FOUND', 'Item jadwal tidak ditemukan di invoice ini.');
  const keep = new Set(rows.filter((r) => r.id).map((r) => r.id));
  await tx.invoiceInstallment.deleteMany({ where: { customerInvoiceId: invoice.id, id: { notIn: [...keep] } } });
  // Geser seq sementara supaya unique (invoice, seq) tidak bentrok saat diurutkan ulang.
  await tx.invoiceInstallment.updateMany({ where: { customerInvoiceId: invoice.id }, data: { seq: { increment: 1000 } } });
  for (const r of rows) {
    const data = { seq: r.seq, stage: r.stage, terminNo: r.terminNo, amount: fromCents(r.amountCents), dueDate: r.dueDate };
    if (r.id) await tx.invoiceInstallment.update({ where: { id: r.id }, data });
    else await tx.invoiceInstallment.create({ data: { ...data, customerInvoiceId: invoice.id } });
  }
}

/**
 * Pilih item jadwal yang dibayar catatan ini. `installmentId` kosong: item pertama yang belum dibayar dan
 * jenisnya sama dengan jenis pembayaran catatan. Item yang sudah Final atau sedang diproses catatan lain ditolak.
 * `anyStage` (Bendahara saat Periksa): boleh memilih item dengan jenis lain.
 */
export async function pickInstallment(
  tx: any,
  invoice: { id: string; docNumber: string },
  paymentId: string,
  stage: string,
  installmentId?: string | null,
  opts: { anyStage?: boolean } = {}
) {
  await ensureInstallments(tx, invoice.id, paymentId);
  const withPays = await tx.invoiceInstallment.findMany({
    where: { customerInvoiceId: invoice.id },
    orderBy: { seq: 'asc' },
    include: { payments: { where: { status: { not: 'VOID' }, id: { not: paymentId } }, select: { receiptNumber: true, approvalStatus: true } } },
  });
  const taken = (it: any) => it.payments.find((p: any) => p.approvalStatus === 'APPROVED' || IN_PROGRESS_APPROVAL.includes(p.approvalStatus));
  if (installmentId) {
    const it = withPays.find((x: any) => x.id === installmentId);
    if (!it) throw new AppError(400, 'INSTALLMENT_NOT_FOUND', `Item jadwal tidak ditemukan di invoice ${invoice.docNumber}.`);
    const by = taken(it);
    if (by) {
      throw new AppError(
        409,
        by.approvalStatus === 'APPROVED' ? 'INSTALLMENT_PAID' : 'INSTALLMENT_ALREADY_PENDING',
        by.approvalStatus === 'APPROVED'
          ? `${stageLabel(it.stage, it.terminNo)} invoice ${invoice.docNumber} sudah dibayar lewat ${by.receiptNumber}.`
          : `${stageLabel(it.stage, it.terminNo)} invoice ${invoice.docNumber} sedang dibayar lewat ${by.receiptNumber}.`
      );
    }
    if (!opts.anyStage && it.stage !== stage) {
      throw new AppError(400, 'INSTALLMENT_STAGE_MISMATCH', `Catatan ini ${stageLabel(stage)}, tidak bisa membayar ${stageLabel(it.stage, it.terminNo)}.`);
    }
    return it;
  }
  const it = withPays.find((x: any) => x.stage === stage && !taken(x)) ?? (opts.anyStage ? withPays.find((x: any) => !taken(x)) : undefined);
  if (!it) {
    throw new AppError(
      409,
      'INSTALLMENT_NOT_AVAILABLE',
      `Invoice ${invoice.docNumber} tidak punya ${stageLabel(stage)} yang belum dibayar. Ubah jadwal invoice atau pilih invoice lain.`
    );
  }
  return it;
}
