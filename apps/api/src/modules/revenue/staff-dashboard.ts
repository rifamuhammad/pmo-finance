import { Router, type Request } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { fromCents, toCents } from '../../shared/decimal.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { READY_FOR_TREASURER_WHERE } from './review-visibility.js';
import { computeThreeWay } from '../reconciliation/three-way.js';
import { scheduleView } from './installments.js';
import { DISCREPANCY_STATUS } from './discrepancy.js';

/**
 * FIN-73 (CR-15) Ringkasan Pencatatan untuk Staf Unit: halaman pertama saat login.
 *
 * Isinya hal yang perlu ditindaklanjuti Staf Unit untuk unitnya sendiri (unit dari token, bukan query).
 * Kartu tindakan hanya berisi jumlah dan daftar singkat; nominal hanya di ringkasan bulan ini (unit sendiri),
 * tanpa target dan capaian.
 */
export const staffDashboardRouter = Router();

const DAY_MS = 86_400_000;
const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;
/** Draft dianggap lama kalau belum dikirim lebih dari 3 hari sejak dibuat. */
const STALE_DRAFT_DAYS = 3;
/** Jadwal pembayaran dianggap dekat jatuh tempo dalam 7 hari ke depan. */
const DUE_SOON_DAYS = 7;
/** Batas baris per jenis tindakan di tabel; kwitansi terbaru 5. */
const ROW_LIMIT = 100;
const LIST_LIMIT = 5;
const OPEN_INVOICE_STATUSES = ['ISSUED', 'PARTIALLY_PAID', 'OVERDUE', 'SENT'];
const IN_PROGRESS = ['DRAFT', 'PENDING_APPROVAL', 'UNIT_VERIFIED'];

function requireOwnUnitId(req: Request): string {
  const unitId = req.user?.businessUnitId;
  if (!unitId) throw new AppError(403, 'BUSINESS_UNIT_REQUIRED', 'Akun Anda belum terikat ke unit bisnis. Hubungi admin.');
  return unitId;
}

/** Tanggal hari ini (Asia/Jakarta) sebagai YYYY-MM-DD. */
function todayJakarta(): string {
  return new Date(Date.now() + JAKARTA_OFFSET_MS).toISOString().slice(0, 10);
}
const isoDay = (d: Date) => new Date(d.getTime() + JAKARTA_OFFSET_MS).toISOString().slice(0, 10);
const daysBetween = (fromIso: string, toIso: string) => Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / DAY_MS);

type BhRow = {
  id: string;
  receiptNumber: string;
  paymentDate: Date;
  payerName: string | null;
  rincianLabel: string | null;
  createdAt: Date;
  rejectionReason?: string | null;
};
type Tone = 'bad' | 'warn' | 'info';
/** Satu baris tabel tindakan. Tidak membawa nominal; tautan dibuat di web (hanya membuka menu). */
export type DashboardRow = {
  key: string;
  id: string;
  category: 'BUKU_HARIAN' | 'INVOICE' | 'REKON';
  type: string;
  label: string;
  tone: Tone;
  docNumber: string;
  party: string;
  note: string;
  date: string;
};
const SOURCE_LABEL: Record<string, string> = { TRANSFER: 'Transfer', QRIS: 'QRIS', DEBIT: 'Debit', KREDIT: 'Kredit', TUNAI: 'Tunai' };
function bhRow(p: BhRow, type: string, label: string, tone: Tone, note: string): DashboardRow {
  return {
    key: `${type}-${p.id}`,
    id: p.id,
    category: 'BUKU_HARIAN',
    type,
    label,
    tone,
    docNumber: p.receiptNumber,
    party: p.payerName ?? '-',
    note: p.rincianLabel ? `${note} · ${p.rincianLabel}` : note,
    date: isoDay(p.paymentDate),
  };
}
const BH_SELECT = { id: true, receiptNumber: true, paymentDate: true, payerName: true, rincianLabel: true, createdAt: true, rejectionReason: true } as const;

export async function buildStaffDashboard(req: Request) {
  const unitId = requireOwnUnitId(req);
  const today = todayJakarta();
  const monthStart = new Date(`${today.slice(0, 7)}-01T00:00:00.000Z`);
  monthStart.setTime(monthStart.getTime() - JAKARTA_OFFSET_MS);
  const nextMonth = new Date(monthStart);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const staleBefore = new Date(Date.now() - STALE_DRAFT_DAYS * DAY_MS);

  const bhBase = { businessUnitId: unitId, revenueType: { not: null }, status: { not: 'VOID' } };
  const [unit, drafts, waitInvoice, waitCustomer, waitTreasurer, invoices, monthRows, kwitansi, discrepancies, inProgressRecon] = await Promise.all([
    prisma.businessUnit.findUnique({ where: { id: unitId }, select: { code: true, name: true } }),
    prisma.payment.findMany({ where: { ...bhBase, approvalStatus: 'DRAFT' }, select: BH_SELECT, orderBy: { createdAt: 'asc' } }),
    prisma.payment.findMany({
      where: { ...bhBase, approvalStatus: 'PENDING_APPROVAL', customerInvoiceId: null },
      select: BH_SELECT,
      orderBy: { createdAt: 'asc' },
    }),
    prisma.payment.findMany({
      where: { ...bhBase, approvalStatus: 'PENDING_APPROVAL', customerDataPending: true },
      select: { ...BH_SELECT, customerInvoice: { select: { customer: { select: { id: true, name: true } } } } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.payment.findMany({
      where: { ...bhBase, ...READY_FOR_TREASURER_WHERE },
      select: { ...BH_SELECT, customerInvoice: { select: { docNumber: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.customerInvoice.findMany({
      where: { businessUnitId: unitId, status: { not: 'VOID' }, approvalStatus: { in: ['PENDING_APPROVAL', 'REJECTED', 'APPROVED'] } },
      select: {
        id: true,
        docNumber: true,
        status: true,
        approvalStatus: true,
        rejectionReason: true,
        issueDate: true,
        dueDate: true,
        totalAmount: true,
        balanceDue: true,
        taxCollectorProfile: true,
        customer: { select: { id: true, name: true, dataComplete: true } },
        installments: true,
        payments: {
          where: { revenueType: { not: null } },
          select: {
            id: true,
            status: true,
            approvalStatus: true,
            invoiceInstallmentId: true,
            grossAmount: true,
            paymentStage: true,
            paymentDate: true,
            createdAt: true,
            receiptNumber: true,
          },
        },
      },
    }),
    prisma.payment.findMany({
      where: { ...bhBase, paymentDate: { gte: monthStart, lt: nextMonth } },
      select: { approvalStatus: true, customerInvoiceId: true, customerDataPending: true, grossAmount: true, isAdhoc: true },
    }),
    prisma.payment.findMany({
      where: { ...bhBase, approvalStatus: 'APPROVED', kwitansiNumber: { not: null } },
      select: { id: true, kwitansiNumber: true, receiptNumber: true, payerName: true, paymentDate: true, approvedAt: true, grossAmount: true },
      orderBy: { approvedAt: 'desc' },
      take: LIST_LIMIT,
    }),
    // FIN-33: selisih yang dikembalikan untuk dikoreksi Staf Unit dan belum dikoreksi.
    prisma.revenueDiscrepancy.findMany({
      where: { businessUnitId: unitId, status: DISCREPANCY_STATUS.CONFIRMED, returnedForCorrection: true, correctedAt: null, resolvedAt: null },
      select: { id: true, docNumber: true, cause: true, payment: { select: BH_SELECT } },
      orderBy: { createdAt: 'asc' },
    }),
    // Bukti potong pajak (FIN-70) untuk catatan yang belum Final dan sudah berinvoice.
    computeThreeWay(prisma, { ...bhBase, approvalStatus: { in: IN_PROGRESS }, customerInvoiceId: { not: null } }),
  ]);

  // Bukti bayar per sumber (FIN-41) yang belum diunggah pada catatan yang belum Final.
  const inProgress = await prisma.payment.findMany({
    where: { ...bhBase, approvalStatus: { in: IN_PROGRESS } },
    select: { ...BH_SELECT, sourceLines: { select: { id: true, source: true } } },
    orderBy: { createdAt: 'asc' },
  });
  const lineIds = inProgress.flatMap((p) => p.sourceLines.map((l) => l.id));
  const proofs = lineIds.length
    ? await prisma.fileAttachment.findMany({
        where: { module: 'REVENUE_PAYMENT', documentType: 'PAYMENT_PROOF', entityId: { in: lineIds } },
        select: { entityId: true },
      })
    : [];
  const hasProof = new Set(proofs.map((a) => a.entityId));
  const missingProof = inProgress
    .map((p) => ({ p, missing: p.sourceLines.filter((l) => !hasProof.has(l.id)).map((l) => l.source) }))
    .filter((x) => x.missing.length > 0);
  const missingSlip = inProgressRecon.filter((r) => r.buktiPotong?.required && r.buktiPotong.status !== 'COCOK');

  // Data pelanggan yang perlu dilengkapi: pelanggan Bisnis di catatan yang tertahan, satu baris per pelanggan.
  const customersPending = new Map<string, { id: string; name: string; count: number }>();
  for (const p of waitCustomer) {
    const c = p.customerInvoice?.customer;
    if (!c) continue;
    const row = customersPending.get(c.id) ?? { id: c.id, name: c.name, count: 0 };
    row.count += 1;
    customersPending.set(c.id, row);
  }

  const staleIds = new Set(drafts.filter((d) => d.createdAt < staleBefore).map((d) => d.id));
  const invOpen = invoices.filter((i) => i.approvalStatus === 'APPROVED' && OPEN_INVOICE_STATUSES.includes(i.status) && toCents(i.balanceDue) > 0n);

  // Satu tabel tindakan: setiap baris satu dokumen, dikelompokkan Buku Harian, Invoice & Pelanggan, Rekonsiliasi & Bukti.
  const rows: DashboardRow[] = [];
  const push = (r: DashboardRow, list: DashboardRow[]) => list.length < ROW_LIMIT && list.push(r);
  const bucket = () => [] as DashboardRow[];
  const parts = {
    returned: bucket(), waitInvoice: bucket(), stale: bucket(), draft: bucket(), waitTreasurer: bucket(),
    invRejected: bucket(), customer: bucket(), due: bucket(), invPending: bucket(), invOpen: bucket(),
    selisih: bucket(), proof: bucket(), slip: bucket(),
  };
  const ageDays = (d: Date) => Math.floor((Date.now() - d.getTime()) / DAY_MS);

  for (const p of drafts) {
    if (p.rejectionReason) {
      push(bhRow(p, 'RETURNED', 'Dikembalikan', 'bad', `Alasan: ${p.rejectionReason}`), parts.returned);
    } else if (staleIds.has(p.id)) {
      push(bhRow(p, 'STALE_DRAFT', 'Draft lama', 'bad', `Belum dikirim sejak ${ageDays(p.createdAt)} hari lalu`), parts.stale);
    } else {
      push(bhRow(p, 'DRAFT', 'Draft', 'warn', 'Belum dikirim ke Bendahara'), parts.draft);
    }
  }
  for (const p of waitInvoice) push(bhRow(p, 'WAIT_INVOICE', 'Lengkapi Invoice', 'warn', 'Klik Lengkapi Invoice di Buku Harian'), parts.waitInvoice);
  for (const p of waitTreasurer) {
    push(bhRow(p, 'WAIT_TREASURER', 'Di Bendahara', 'info', p.customerInvoice?.docNumber ? `Invoice ${p.customerInvoice.docNumber}, menunggu Bendahara` : 'Menunggu Bendahara'), parts.waitTreasurer);
  }

  for (const i of invoices) {
    const base = { id: i.id, category: 'INVOICE' as const, docNumber: i.docNumber, party: i.customer?.name ?? '-', date: isoDay(i.issueDate) };
    if (i.approvalStatus === 'REJECTED') {
      push({ ...base, key: `inv-${i.id}`, type: 'INVOICE_REJECTED', label: 'Invoice dikembalikan', tone: 'bad', note: i.rejectionReason ? `Alasan: ${i.rejectionReason}` : 'Perbaiki invoice' }, parts.invRejected);
    } else if (i.approvalStatus === 'PENDING_APPROVAL') {
      if (i.customer?.dataComplete === false) {
        const row = customersPending.get(i.customer.id) ?? { id: i.customer.id, name: i.customer.name, count: 0 };
        row.count += 1;
        customersPending.set(i.customer.id, row);
      } else {
        push({ ...base, key: `inv-${i.id}`, type: 'INVOICE_PENDING', label: 'Invoice di Bendahara', tone: 'info', note: 'Menunggu persetujuan Bendahara' }, parts.invPending);
      }
    }
  }
  // Jadwal pembayaran invoice Eksternal yang belum dibayar: lewat jatuh tempo atau jatuh tempo dalam 7 hari.
  // Hanya informasi follow-up; pengingat resmi tetap oleh Manajer Keuangan (FIN-35).
  const dueInvoiceIds = new Set<string>();
  for (const inv of invOpen) {
    if (inv.taxCollectorProfile === 'INTERNAL_UT') continue;
    for (const it of scheduleView(inv)) {
      if (it.state !== 'BELUM') continue;
      const left = daysBetween(today, it.dueDate);
      if (left > DUE_SOON_DAYS) continue;
      dueInvoiceIds.add(inv.id);
      push(
        {
          key: `due-${inv.id}-${it.seq}`,
          id: inv.id,
          category: 'INVOICE',
          type: left < 0 ? 'DUE_OVERDUE' : 'DUE_SOON',
          label: left < 0 ? 'Lewat jatuh tempo' : 'Segera jatuh tempo',
          tone: left < 0 ? 'bad' : 'warn',
          docNumber: inv.docNumber,
          party: inv.customer?.name ?? '-',
          note: `${it.label} jatuh tempo ${it.dueDate}${left < 0 ? `, lewat ${-left} hari` : left === 0 ? ', hari ini' : `, ${left} hari lagi`}`,
          date: it.dueDate,
        },
        parts.due
      );
    }
  }
  for (const i of invOpen) {
    if (dueInvoiceIds.has(i.id)) continue;
    push(
      {
        key: `open-${i.id}`, id: i.id, category: 'INVOICE', type: 'INVOICE_OPEN', label: 'Belum lunas', tone: 'info',
        docNumber: i.docNumber, party: i.customer?.name ?? '-',
        note: `${i.taxCollectorProfile === 'INTERNAL_UT' ? 'Piutang Internal UT, ' : ''}jatuh tempo ${isoDay(i.dueDate)}`,
        date: isoDay(i.issueDate),
      },
      parts.invOpen
    );
  }
  for (const c of customersPending.values()) {
    push(
      {
        key: `cust-${c.id}`, id: c.id, category: 'INVOICE', type: 'CUSTOMER_INCOMPLETE', label: 'Data pelanggan', tone: 'warn',
        docNumber: '-', party: c.name, note: `${c.count} catatan tertahan sampai data pelanggan dilengkapi`, date: today,
      },
      parts.customer
    );
  }

  for (const d of discrepancies) {
    push({ ...bhRow(d.payment, 'SELISIH', 'Selisih', 'bad', `${d.docNumber}: ${d.cause}`), key: `sel-${d.id}`, category: 'REKON' }, parts.selisih);
  }
  for (const x of missingProof) {
    push({ ...bhRow(x.p, 'PROOF_MISSING', 'Bukti bayar', 'warn', `Belum ada bukti: ${x.missing.map((m) => SOURCE_LABEL[m] ?? m).join(', ')}`), key: `pf-${x.p.id}`, category: 'REKON' }, parts.proof);
  }
  for (const r of missingSlip) {
    push(
      {
        key: `sl-${r.paymentId}`, id: r.paymentId, category: 'REKON', type: 'SLIP_MISSING', label: 'Bukti potong', tone: 'warn',
        docNumber: r.receiptNumber, party: r.payerName ?? '-',
        note: `Unggah bukti potong pajak${r.invoice?.docNumber ? ` invoice ${r.invoice.docNumber}` : ''}`,
        date: String(r.paymentDate).slice(0, 10),
      },
      parts.slip
    );
  }

  const TONE_RANK: Record<Tone, number> = { bad: 0, warn: 1, info: 2 };
  for (const list of Object.values(parts)) rows.push(...list);
  rows.sort((a, b) => TONE_RANK[a.tone] - TONE_RANK[b.tone] || a.date.localeCompare(b.date));

  const countCat = (c: DashboardRow['category']) => ({
    total: rows.filter((r) => r.category === c).length,
    action: rows.filter((r) => r.category === c && r.tone !== 'info').length,
  });

  // Ringkasan bulan ini per status (jumlah dan nominal, unit sendiri).
  type MonthRow = (typeof monthRows)[number];
  const summaryDefs: Array<{ key: string; label: string; match: (r: MonthRow) => boolean }> = [
    { key: 'DRAFT', label: 'Draft', match: (r) => r.approvalStatus === 'DRAFT' },
    { key: 'WAIT_INVOICE', label: 'Lengkapi Invoice / Pelanggan', match: (r) => r.approvalStatus === 'PENDING_APPROVAL' && (!r.customerInvoiceId || r.customerDataPending) },
    {
      key: 'WAIT_TREASURER',
      label: 'Menunggu Bendahara',
      match: (r) => r.approvalStatus === 'UNIT_VERIFIED' || (r.approvalStatus === 'PENDING_APPROVAL' && Boolean(r.customerInvoiceId) && !r.customerDataPending),
    },
    { key: 'APPROVED', label: 'Final', match: (r) => r.approvalStatus === 'APPROVED' },
  ];
  const sumOf = (list: MonthRow[]) => fromCents(list.reduce((acc, r) => acc + toCents(r.grossAmount), 0n));
  const summary = summaryDefs.map((d) => {
    const list = monthRows.filter(d.match);
    return { key: d.key, label: d.label, count: list.length, amount: sumOf(list) };
  });

  return {
    unit: unit ? { code: unit.code, name: unit.name } : null,
    today,
    month: today.slice(0, 7),
    counts: {
      total: rows.length,
      action: rows.filter((r) => r.tone !== 'info').length,
      urgent: rows.filter((r) => r.tone === 'bad').length,
      byCategory: { BUKU_HARIAN: countCat('BUKU_HARIAN'), INVOICE: countCat('INVOICE'), REKON: countCat('REKON') },
      byType: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, v.length])),
    },
    rows,
    summary: {
      items: summary,
      totalCount: monthRows.length,
      totalAmount: sumOf(monthRows),
      adhocCount: monthRows.filter((r) => r.isAdhoc).length,
    },
    recentKwitansi: kwitansi.map((k) => ({
      paymentId: k.id,
      kwitansiNumber: k.kwitansiNumber,
      receiptNumber: k.receiptNumber,
      payerName: k.payerName,
      paymentDate: isoDay(k.paymentDate),
      approvedAt: k.approvedAt ? k.approvedAt.toISOString() : null,
      amount: fromCents(toCents(k.grossAmount)),
    })),
  };
}

staffDashboardRouter.get('/', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    z.object({}).strict().parse(req.query);
    const data = await buildStaffDashboard(req);
    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});
