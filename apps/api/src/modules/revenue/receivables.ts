import { Router } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { pushNotification, shortActorName, compactParts, formatIdrCompact } from '../../shared/notifications.js';
import { AppError, requirePermission } from '../../middleware/auth.js';

/**
 * FIN-35 Piutang. Aturan yang dikonfirmasi Nafis (2026-12-09, diubah 2026-12-14):
 * - Piutang = invoice Eksternal yang sudah disetujui dan belum lunas.
 * - Pendapatan Internal UT hanya dicatat: tidak menjadi piutang dan tidak ditagih (keputusan 13 Desember 2026).
 * - Pelunasan dicatat lewat pendapatan harian yang ditautkan ke invoice: Staf Unit input, Bendahara
 *   finalisasi, invoice otomatis berkurang sisa tagihannya dan menjadi Lunas (FIN-32).
 * - Manajer Keuangan memantau dan mengirim pengingat penagihan ke Staf Unit dan Manajer Unit pemilik invoice.
 */
export const receivablesRouter = Router();

/** Profil pemungut pajak yang menandai invoice Internal UT. */
export const INTERNAL_UT_PROFILE = 'INTERNAL_UT';
/**
 * Filter Prisma: invoice yang ditagih (Eksternal). Dipakai untuk pengingat penagihan dan jatuh tempo.
 * Total piutang (keputusan 20 Desember 2026, pilihan 1) memakai semua invoice, Eksternal + Internal UT, supaya
 * sama dengan saldo akun piutang di buku besar.
 */
export const RECEIVABLE_INVOICE_WHERE = {
  taxCollectorProfile: { not: INTERNAL_UT_PROFILE },
} satisfies Prisma.CustomerInvoiceWhereInput;

/**
 * Jenis piutang: Semua, Eksternal (ditagih, ada pengingat) atau Internal UT (invoice Satker UT yang belum dibayar,
 * hanya dilihat dan tidak ditagih). Keputusan 20 Desember 2026.
 */
export const RECEIVABLE_KINDS = ['SEMUA', 'EKSTERNAL', 'INTERNAL_UT'] as const;
export type ReceivableKind = (typeof RECEIVABLE_KINDS)[number];
export function receivableKindWhere(kind: ReceivableKind | undefined): Prisma.CustomerInvoiceWhereInput {
  if (kind === 'INTERNAL_UT') return { taxCollectorProfile: INTERNAL_UT_PROFILE };
  if (kind === 'EKSTERNAL') return RECEIVABLE_INVOICE_WHERE;
  return {};
}
export function parseReceivableKind(v: unknown): ReceivableKind {
  return v === 'INTERNAL_UT' || v === 'EKSTERNAL' ? v : 'SEMUA';
}
/** Label jenis untuk baris piutang. */
export function receivableKindOf(inv: { taxCollectorProfile?: string | null }): 'EKSTERNAL' | 'INTERNAL_UT' {
  return inv.taxCollectorProfile === INTERNAL_UT_PROFILE ? 'INTERNAL_UT' : 'EKSTERNAL';
}

export function isInternalUtInvoice(inv: { taxCollectorProfile?: string | null }): boolean {
  return inv.taxCollectorProfile === INTERNAL_UT_PROFILE;
}

const OPEN_STATUSES = ['ISSUED', 'PARTIALLY_PAID', 'OVERDUE', 'SENT'];
const PAID = 'PAID';
/** Jeda minimal antar pengingat penagihan untuk invoice yang sama. */
const REMIND_COOLDOWN_MS = 60 * 60 * 1000;

const idSchema = z.string().trim().min(1).max(64);
const listQuerySchema = z
  .object({
    status: z.enum(['OPEN', 'PAID', 'ALL']).default('OPEN'),
    jenis: z.enum(RECEIVABLE_KINDS).default('SEMUA'),
    businessUnitId: idSchema.optional(),
    search: z.string().trim().max(80).optional(),
  })
  .strict();
const remindSchema = z.object({ note: z.string().trim().max(300).optional() }).strict();

const STATUS_LABEL: Record<string, string> = {
  ISSUED: 'Belum Lunas',
  SENT: 'Belum Lunas',
  OVERDUE: 'Belum Lunas',
  PARTIALLY_PAID: 'Lunas Sebagian',
  PAID: 'Lunas',
};

receivablesRouter.get('/', requirePermission('receivable:view'), async (req, res, next) => {
  try {
    const q = listQuerySchema.parse(req.query);
    const statuses = q.status === 'OPEN' ? OPEN_STATUSES : q.status === 'PAID' ? [PAID] : [...OPEN_STATUSES, PAID];
    const where: Prisma.CustomerInvoiceWhereInput = {
      ...receivableKindWhere(q.jenis),
      approvalStatus: 'APPROVED',
      status: { in: statuses },
      ...(q.businessUnitId ? { businessUnitId: q.businessUnitId } : {}),
      ...(q.search
        ? {
            OR: [
              { docNumber: { contains: q.search, mode: 'insensitive' } },
              { customer: { name: { contains: q.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };
    const rows = await prisma.customerInvoice.findMany({
      where,
      include: {
        customer: { select: { name: true } },
        businessUnit: { select: { code: true, name: true } },
        payments: {
          where: { revenueType: { not: null }, approvalStatus: 'APPROVED' },
          select: { id: true, receiptNumber: true, grossAmount: true, approvedAt: true, approvedByName: true },
          orderBy: { approvedAt: 'asc' },
        },
      },
      orderBy: [{ dueDate: 'asc' }],
      take: 500,
    });
    const now = Date.now();
    const data = rows
      .filter((inv) => inv.status === PAID || toCents(inv.balanceDue) > 0n)
      .map((inv) => {
        const settlements = inv.payments.map((p) => ({
          paymentId: p.id,
          receiptNumber: p.receiptNumber,
          amount: fromCents(toCents(p.grossAmount)),
          finalizedAt: p.approvedAt ? p.approvedAt.toISOString() : null,
          finalizedByName: p.approvedByName,
        }));
        const lastPaid = settlements.length ? settlements[settlements.length - 1].finalizedAt : null;
        return {
          id: inv.id,
          docNumber: inv.docNumber,
          customerName: inv.customer?.name ?? null,
          businessUnitCode: inv.businessUnit?.code ?? null,
          businessUnitName: inv.businessUnit?.name ?? null,
          activityTitle: inv.activityTitle,
          issueDate: inv.issueDate.toISOString().slice(0, 10),
          dueDate: inv.dueDate.toISOString().slice(0, 10),
          daysOverdue: inv.status === PAID ? 0 : Math.max(0, Math.floor((now - inv.dueDate.getTime()) / 86400000)),
          totalAmount: fromCents(toCents(inv.totalAmount)),
          paidAmount: fromCents(toCents(inv.paidAmount)),
          balanceDue: fromCents(toCents(inv.balanceDue)),
          status: inv.status,
          statusLabel: STATUS_LABEL[inv.status] ?? inv.status,
          paidAt: inv.status === PAID ? lastPaid : null,
          settlements,
          collectionReminderCount: inv.collectionReminderCount,
          lastCollectionRemindedAt: inv.lastCollectionRemindedAt ? inv.lastCollectionRemindedAt.toISOString() : null,
        };
      });
    const outstanding = data.filter((d) => d.status !== PAID).reduce((s, d) => s + toCents(d.balanceDue), 0n);
    res.json({
      success: true,
      data,
      meta: {
        total: data.length,
        openCount: data.filter((d) => d.status !== PAID).length,
        paidCount: data.filter((d) => d.status === PAID).length,
        totalOutstanding: fromCents(outstanding),
        requestId: req.requestId,
      },
    });
  } catch (err) {
    next(err);
  }
});

receivablesRouter.post('/:id/remind', requirePermission('receivable:remind'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const body = remindSchema.parse(req.body ?? {});
    const updated = await prisma.$transaction(async (tx) => {
      const inv = await tx.customerInvoice.findUnique({
        where: { id },
        include: { customer: { select: { name: true } }, businessUnit: { select: { code: true } } },
      });
      if (!inv || inv.approvalStatus !== 'APPROVED') throw new AppError(404, 'INVOICE_NOT_FOUND', 'Piutang tidak ditemukan.');
      if (isInternalUtInvoice(inv)) {
        throw new AppError(409, 'INTERNAL_UT_NOT_RECEIVABLE', `Invoice ${inv.docNumber} adalah pendapatan Internal UT dan tidak ditagih.`);
      }
      if (!OPEN_STATUSES.includes(inv.status) || toCents(inv.balanceDue) <= 0n) {
        throw new AppError(409, 'INVOICE_NOT_OPEN', `Invoice ${inv.docNumber} sudah lunas atau tidak aktif.`);
      }
      const now = new Date();
      // Atomik: hanya satu pengingat dalam jeda waktu meskipun tombol ditekan bersamaan.
      const changed = await tx.customerInvoice.updateMany({
        where: {
          id,
          OR: [{ lastCollectionRemindedAt: null }, { lastCollectionRemindedAt: { lt: new Date(now.getTime() - REMIND_COOLDOWN_MS) } }],
        },
        data: { lastCollectionRemindedAt: now, collectionReminderCount: { increment: 1 } },
      });
      if (changed.count !== 1) {
        throw new AppError(429, 'REMIND_COOLDOWN', 'Pengingat untuk invoice ini baru saja dikirim. Coba lagi dalam satu jam.');
      }
      const recipients = await tx.user.findMany({
        where: { businessUnitId: inv.businessUnitId, roleCode: { in: ['STAFF_UNIT', 'UNIT_MANAGER'] }, isActive: true },
        select: { id: true },
      });
      for (const r of recipients) {
        await pushNotification(tx, {
          userId: r.id,
          category: 'APPROVAL_REMINDER',
          title: `Tagihan ${inv.docNumber}`,
          message: compactParts([
            `Pengingat dari ${shortActorName(req.user!.fullName)}`,
            inv.customer?.name ?? null,
            `Sisa ${formatIdrCompact(inv.balanceDue)}`,
            body.note || null,
          ]),
          severity: 'WARNING',
          targetUrl: '/revenue?tab=invoices',
          entityType: 'CustomerInvoice',
          entityId: inv.id,
        });
      }
      await recordAuditLog(
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'RECEIVABLE_REMINDED',
          module: 'REVENUE',
          entityType: 'CustomerInvoice',
          entityId: inv.id,
          entityCode: inv.docNumber,
          summary: `Pengingat penagihan ${inv.docNumber} (sisa ${fromCents(toCents(inv.balanceDue))}) dikirim ke ${recipients.length} pengguna unit ${inv.businessUnit?.code ?? ''}`,
          afterData: { note: body.note ?? null, recipients: recipients.length },
          ipAddress: req.ip ?? null,
          requestId: req.requestId,
        },
        tx as typeof prisma
      );
      return { id: inv.id, docNumber: inv.docNumber, recipients: recipients.length, remindedAt: now.toISOString() };
    });
    res.json({ success: true, data: updated, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});
