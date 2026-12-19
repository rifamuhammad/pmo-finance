import { READY_FOR_TREASURER_WHERE, isReadyForTreasurerPayment } from './review-visibility.js';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { pushNotification, shortActorName, compactParts } from '../../shared/notifications.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { isUnitScopedRole } from '../master/syncRoles.js';
import { registerAttachmentTarget } from '../attachments/registry.js';
import { threeWayForPayment } from '../reconciliation/three-way.js';

/**
 * FIN-33 Pencatatan Selisih. Aturan yang dikonfirmasi Nafis (2026-12-09):
 * 1. Bendahara mencatat selisih pendapatan yang hasil rekonsiliasinya Selisih: nominal, penyebab, bukti.
 *    Selisih langsung dikirim ke Manager Unit unit tersebut (status SELISIH).
 * 2. Manager Unit memberi penjelasan dan bukti (DIKONFIRMASI_MU). Kalau data perlu dikoreksi, pendapatan
 *    dikembalikan ke Staf Unit (Draft). Setelah dikirim ulang dan diverifikasi lagi, selisih menjadi DIKOREKSI
 *    dan pendapatan muncul lagi di rekonsiliasi Bendahara.
 * 3. Jalan keluar selisih yang tidak bisa diselesaikan: Bendahara menerima selisih dengan alasan
 *    (BELUM_TERVERIFIKASI). Pendapatan boleh difinalisasi dan selisih nominalnya dijurnal.
 * Manager Unit hanya melihat selisih unitnya sendiri; data unit lain dibalas 404.
 */
export const discrepancyRouter = Router();

export const DISCREPANCY_STATUS = {
  OPEN: 'SELISIH',
  CONFIRMED: 'DIKONFIRMASI_MU',
  CORRECTED: 'DIKOREKSI',
  ACCEPTED: 'BELUM_TERVERIFIKASI',
} as const;
const UNIT_VERIFIED = 'UNIT_VERIFIED';
const DRAFT = 'DRAFT';

const idSchema = z.string().trim().min(1).max(64);
const moneySchema = z
  .string()
  .trim()
  .regex(/^\d{1,15}(\.\d{1,2})?$/, 'Nominal harus angka positif dengan maksimal 2 angka desimal.');

const createSchema = z
  .object({
    paymentId: idSchema,
    // Diisi otomatis dari hasil rekonsiliasi; hanya dipakai kalau selisihnya tidak punya angka (Tunai atau faktur).
    amount: moneySchema.optional(),
    cause: z.string().trim().min(5, 'Penyebab selisih minimal 5 karakter.').max(1000),
  })
  .strict();
const respondSchema = z
  .object({
    explanation: z.string().trim().min(5, 'Penjelasan minimal 5 karakter.').max(1000),
    returnForCorrection: z.boolean(),
  })
  .strict();
const acceptSchema = z.object({ note: z.string().trim().min(5, 'Alasan menerima selisih minimal 5 karakter.').max(1000) }).strict();
const listQuerySchema = z
  .object({
    status: z.enum(['ALL', 'SELISIH', 'DIKONFIRMASI_MU', 'DIKOREKSI', 'BELUM_TERVERIFIKASI']).default('ALL'),
    paymentId: idSchema.optional(),
  })
  .strict();

const NOT_FOUND = () => new AppError(404, 'DISCREPANCY_NOT_FOUND', 'Catatan selisih tidak ditemukan.');

const include = {
  payment: {
    select: {
      id: true,
      receiptNumber: true,
      approvalStatus: true,
      paymentDate: true,
      payerName: true,
      activityTitle: true,
      grossAmount: true,
      receivedById: true,
      businessUnit: { select: { code: true, name: true } },
    },
  },
} satisfies Prisma.RevenueDiscrepancyInclude;
type Row = Prisma.RevenueDiscrepancyGetPayload<{ include: typeof include }>;

function serialize(d: Row) {
  return {
    id: d.id,
    docNumber: d.docNumber,
    status: d.status,
    amount: fromCents(toCents(d.amount)),
    cause: d.cause,
    reasons: Array.isArray(d.reasonsSnapshot) ? d.reasonsSnapshot : [],
    createdByName: d.createdByName,
    createdAt: d.createdAt.toISOString(),
    unitExplanation: d.unitExplanation,
    unitRespondedByName: d.unitRespondedByName,
    unitRespondedAt: d.unitRespondedAt ? d.unitRespondedAt.toISOString() : null,
    returnedForCorrection: d.returnedForCorrection,
    correctedAt: d.correctedAt ? d.correctedAt.toISOString() : null,
    resolutionNote: d.resolutionNote,
    resolvedByName: d.resolvedByName,
    resolvedAt: d.resolvedAt ? d.resolvedAt.toISOString() : null,
    payment: {
      id: d.payment.id,
      receiptNumber: d.payment.receiptNumber,
      status: d.payment.approvalStatus,
      paymentDate: d.payment.paymentDate.toISOString().slice(0, 10),
      payerName: d.payment.payerName,
      activityTitle: d.payment.activityTitle,
      grossAmount: fromCents(toCents(d.payment.grossAmount)),
      businessUnitCode: d.payment.businessUnit?.code ?? null,
      businessUnitName: d.payment.businessUnit?.name ?? null,
    },
  };
}

function unitScope(req: Request): Prisma.RevenueDiscrepancyWhereInput {
  return isUnitScopedRole(req.user!.roleCode) ? { businessUnitId: req.user!.businessUnitId ?? '__none__' } : {};
}

async function loadScoped(req: Request, id: string, db: Prisma.TransactionClient | typeof prisma = prisma) {
  const d = await db.revenueDiscrepancy.findUnique({ where: { id }, include });
  if (!d) throw NOT_FOUND();
  if (isUnitScopedRole(req.user!.roleCode) && d.businessUnitId !== req.user!.businessUnitId) throw NOT_FOUND();
  return d;
}

function audit(req: Request, data: { action: string; entityId: string; entityCode: string; summary: string; beforeData?: unknown; afterData?: unknown }) {
  return {
    actorId: req.user!.userId,
    actorName: req.user!.fullName,
    actorRole: req.user!.roleCode,
    module: 'REVENUE',
    entityType: 'RevenueDiscrepancy',
    ipAddress: req.ip ?? null,
    requestId: req.requestId,
    ...data,
  };
}

async function notifyUnitManagers(tx: any, businessUnitId: string, params: Record<string, unknown>) {
  const managers = await tx.user.findMany({ where: { roleCode: 'UNIT_MANAGER', businessUnitId, isActive: true }, select: { id: true } });
  for (const m of managers) await pushNotification(tx, { ...params, userId: m.id } as any);
}

// ---------------------------------------------------------------------------
// Endpoint. `discrepancy:create` dipegang Bendahara dan Manager Unit (security.md FIN-33).
// Langkah yang khusus satu peran memakai permission peran itu: Bendahara `revenue:reconcile`,
// Manager Unit `revenue:verify`.
// ---------------------------------------------------------------------------
discrepancyRouter.get('/', requirePermission('discrepancy:create'), async (req, res, next) => {
  try {
    const q = listQuerySchema.parse(req.query);
    const rows = await prisma.revenueDiscrepancy.findMany({
      where: {
        ...unitScope(req),
        ...(q.status !== 'ALL' ? { status: q.status } : {}),
        ...(q.paymentId ? { paymentId: q.paymentId } : {}),
      },
      include,
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    res.json({ success: true, data: rows.map(serialize), meta: { total: rows.length, requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

discrepancyRouter.get('/:id', requirePermission('discrepancy:create'), async (req, res, next) => {
  try {
    const d = await loadScoped(req, idSchema.parse(req.params.id));
    const recon = await threeWayForPayment(prisma, d.paymentId);
    res.json({
      success: true,
      data: { ...serialize(d), currentResult: recon?.result ?? null, currentReasons: recon?.reasons ?? [] },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

discrepancyRouter.post('/', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const body = createSchema.parse(req.body);
    const created = await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({ where: { id: body.paymentId } });
      if (!payment || !payment.revenueType || payment.status === 'VOID') {
        throw new AppError(404, 'DAILY_REVENUE_NOT_FOUND', 'Catatan pendapatan harian tidak ditemukan.');
      }
      if (!isReadyForTreasurerPayment(payment)) {
        throw new AppError(409, 'NOT_READY_FOR_RECONCILIATION', 'Selisih hanya dicatat untuk pendapatan yang sudah sampai di Bendahara dan belum Final.');
      }
      const recon = await threeWayForPayment(tx, payment.id);
      if (!recon || recon.result !== 'SELISIH') {
        throw new AppError(409, 'NO_DIFFERENCE', 'Hasil rekonsiliasi pendapatan ini Cocok; tidak ada selisih untuk dicatat.');
      }
      const autoCents = toCents(recon.discrepancyAmount.total);
      const amountCents = autoCents > 0n ? autoCents : body.amount ? toCents(body.amount) : 0n;
      if (amountCents <= 0n) {
        throw new AppError(400, 'AMOUNT_REQUIRED', 'Nominal selisih wajib diisi karena selisih ini tidak punya angka pembanding.');
      }
      const open = await tx.revenueDiscrepancy.count({ where: { paymentId: payment.id, status: DISCREPANCY_STATUS.OPEN } });
      if (open > 0) throw new AppError(409, 'DISCREPANCY_OPEN', 'Masih ada selisih yang menunggu jawaban Manager Unit.');
      const seq = (await tx.revenueDiscrepancy.count({ where: { paymentId: payment.id } })) + 1;

      const d = await tx.revenueDiscrepancy.create({
        data: {
          docNumber: `SLS-${payment.receiptNumber}-${seq}`,
          paymentId: payment.id,
          businessUnitId: payment.businessUnitId!,
          status: DISCREPANCY_STATUS.OPEN,
          amount: fromCents(amountCents),
          cause: body.cause,
          reasonsSnapshot: recon.reasons,
          createdById: req.user!.userId,
          createdByName: req.user!.fullName,
        },
        include,
      });
      await notifyUnitManagers(tx, d.businessUnitId, {
        category: 'REVISION_REQUIRED',
        title: `Selisih ${payment.receiptNumber}`,
        message: compactParts([`Dicatat ${shortActorName(req.user!.fullName)}`, body.cause.slice(0, 80), 'Mohon penjelasan dan bukti.']),
        severity: 'WARNING',
        targetUrl: `/penerimaan/selisih?no=${encodeURIComponent(d.docNumber)}`,
        entityType: 'RevenueDiscrepancy',
        entityId: d.id,
      });
      await recordAuditLog(
        audit(req, {
          action: 'DISCREPANCY_CREATED',
          entityId: d.id,
          entityCode: d.docNumber,
          summary: `Selisih ${d.docNumber} dicatat untuk ${payment.receiptNumber} dan dikirim ke Manager Unit`,
          afterData: { amount: fromCents(amountCents), cause: body.cause, reasons: recon.reasons },
        }),
        tx as typeof prisma
      );
      return d;
    });
    res.status(201).json({ success: true, data: serialize(created), meta: { requestId: req.requestId } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      next(new AppError(409, 'DISCREPANCY_OPEN', 'Selisih untuk pendapatan ini baru saja dicatat. Muat ulang halaman.'));
      return;
    }
    next(err);
  }
});

discrepancyRouter.post('/:id/respond', requirePermission('revenue:verify'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const body = respondSchema.parse(req.body);
    const updated = await prisma.$transaction(async (tx) => {
      const d = await loadScoped(req, id, tx);
      if (d.status !== DISCREPANCY_STATUS.OPEN) throw new AppError(409, 'INVALID_STATUS', 'Selisih ini sudah dijawab.');
      const now = new Date();
      const changed = await tx.revenueDiscrepancy.updateMany({
        where: { id, status: DISCREPANCY_STATUS.OPEN },
        data: {
          status: DISCREPANCY_STATUS.CONFIRMED,
          unitExplanation: body.explanation,
          unitRespondedById: req.user!.userId,
          unitRespondedByName: req.user!.fullName,
          unitRespondedAt: now,
          returnedForCorrection: body.returnForCorrection,
        },
      });
      if (changed.count !== 1) throw new AppError(409, 'STATUS_CHANGED', 'Status selisih sudah berubah. Muat ulang halaman.');

      if (body.returnForCorrection) {
        // Koreksi data lewat Staf Unit: pendapatan kembali ke Draft dengan alasan selisih.
        const back = await tx.payment.updateMany({
          where: { id: d.paymentId, ...READY_FOR_TREASURER_WHERE },
          data: {
            approvalStatus: DRAFT,
            status: DRAFT,
            unitVerifiedById: null,
            unitVerifiedByName: null,
            unitVerifiedAt: null,
            rejectionReason: `Koreksi selisih ${d.docNumber}: ${body.explanation}`.slice(0, 500),
            rejectedById: req.user!.userId,
            rejectedByName: req.user!.fullName,
            rejectedAt: now,
          },
        });
        if (back.count !== 1) {
          throw new AppError(409, 'PAYMENT_STATUS_CHANGED', 'Pendapatan sudah tidak berstatus Terverifikasi. Muat ulang halaman.');
        }
        await tx.paymentSourceLine.updateMany({
          where: { paymentId: d.paymentId },
          data: { cashCheckStatus: null, cashCheckNote: null, cashCheckedById: null, cashCheckedByName: null, cashCheckedAt: null },
        });
        if (d.payment.receivedById) {
          await pushNotification(tx, {
            userId: d.payment.receivedById,
            category: 'REVISION_REQUIRED',
            title: `Koreksi ${d.payment.receiptNumber}`,
            message: compactParts([`Dikembalikan ${shortActorName(req.user!.fullName)}`, body.explanation.slice(0, 80)]),
            severity: 'WARNING',
            targetUrl: '/revenue?tab=buku_harian&status=DRAFT',
            entityType: 'Payment',
            entityId: d.paymentId,
          });
        }
      }
      await pushNotification(tx, {
        roleCode: 'BENDAHARA',
        category: 'APPROVAL_RESUBMIT',
        title: `Selisih ${d.docNumber}`,
        message: compactParts([
          `Dijawab ${shortActorName(req.user!.fullName)}`,
          body.returnForCorrection ? 'Dikembalikan ke Staf Unit untuk koreksi.' : 'Tanpa koreksi data.',
        ]),
        severity: 'INFO',
        targetUrl: `/penerimaan/selisih?no=${encodeURIComponent(d.docNumber)}`,
        entityType: 'RevenueDiscrepancy',
        entityId: d.id,
      });
      await recordAuditLog(
        audit(req, {
          action: 'DISCREPANCY_CONFIRMED_BY_UNIT',
          entityId: d.id,
          entityCode: d.docNumber,
          summary: `Manager Unit menjawab selisih ${d.docNumber}${body.returnForCorrection ? ' dan mengembalikan pendapatan ke Staf Unit' : ''}`,
          beforeData: { status: d.status },
          afterData: { status: DISCREPANCY_STATUS.CONFIRMED, explanation: body.explanation, returnForCorrection: body.returnForCorrection },
        }),
        tx as typeof prisma
      );
      return loadScoped(req, id, tx);
    });
    res.json({ success: true, data: serialize(updated), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

discrepancyRouter.post('/:id/accept', requirePermission('revenue:reconcile'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const body = acceptSchema.parse(req.body);
    const updated = await prisma.$transaction(async (tx) => {
      const d = await loadScoped(req, id, tx);
      if (d.status !== DISCREPANCY_STATUS.CONFIRMED && d.status !== DISCREPANCY_STATUS.CORRECTED) {
        throw new AppError(409, 'INVALID_STATUS', 'Selisih hanya bisa diterima setelah dijawab Manager Unit.');
      }
      if (!isReadyForTreasurerPayment(d.payment)) {
        throw new AppError(409, 'NOT_READY_FOR_RECONCILIATION', 'Pendapatan harus sudah sampai di Bendahara dan belum Final.');
      }
      const changed = await tx.revenueDiscrepancy.updateMany({
        where: { id, status: d.status },
        data: {
          status: DISCREPANCY_STATUS.ACCEPTED,
          resolutionNote: body.note,
          resolvedById: req.user!.userId,
          resolvedByName: req.user!.fullName,
          resolvedAt: new Date(),
        },
      });
      if (changed.count !== 1) throw new AppError(409, 'STATUS_CHANGED', 'Status selisih sudah berubah. Muat ulang halaman.');
      await recordAuditLog(
        audit(req, {
          action: 'DISCREPANCY_ACCEPTED',
          entityId: d.id,
          entityCode: d.docNumber,
          summary: `Selisih ${d.docNumber} diterima Bendahara (Belum Terverifikasi); ${d.payment.receiptNumber} boleh difinalisasi`,
          beforeData: { status: d.status },
          afterData: { status: DISCREPANCY_STATUS.ACCEPTED, note: body.note },
        }),
        tx as typeof prisma
      );
      return loadScoped(req, id, tx);
    });
    res.json({ success: true, data: serialize(updated), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/**
 * Dipanggil verifikasi Manager Unit (FIN-34): kalau pendapatan tadinya dikembalikan untuk koreksi selisih,
 * selisihnya menjadi DIKOREKSI dan pendapatan kembali ke rekonsiliasi Bendahara.
 */
export async function markDiscrepancyCorrected(tx: Prisma.TransactionClient, paymentId: string) {
  const pending = await tx.revenueDiscrepancy.findMany({
    where: { paymentId, status: DISCREPANCY_STATUS.CONFIRMED, returnedForCorrection: true, correctedAt: null },
    select: { id: true },
  });
  if (!pending.length) return [];
  await tx.revenueDiscrepancy.updateMany({
    where: { id: { in: pending.map((p) => p.id) } },
    data: { status: DISCREPANCY_STATUS.CORRECTED, correctedAt: new Date() },
  });
  return pending.map((p) => p.id);
}

/**
 * Selisih yang diterima Bendahara untuk pendapatan ini dan masih berlaku: diterima setelah verifikasi
 * Manager Unit terakhir. Kalau pendapatan dikoreksi lalu diverifikasi ulang, penerimaan lama tidak berlaku.
 */
export async function acceptedDiscrepancyFor(tx: Prisma.TransactionClient, paymentId: string, unitVerifiedAt: Date | null) {
  const d = await tx.revenueDiscrepancy.findFirst({
    where: { paymentId, status: DISCREPANCY_STATUS.ACCEPTED },
    orderBy: { resolvedAt: 'desc' },
  });
  if (!d || !d.resolvedAt) return null;
  if (unitVerifiedAt && d.resolvedAt < unitVerifiedAt) return null;
  return d;
}

// Bukti pendukung dari Bendahara dan Manager Unit memakai komponen lampiran FIN-41.
registerAttachmentTarget({
  module: 'REVENUE_DISCREPANCY',
  label: 'Pendapatan: Selisih Rekonsiliasi',
  documentTypes: ['BUKTI_BENDAHARA', 'BUKTI_UNIT'],
  uploadPermission: 'discrepancy:create',
  viewPermission: 'discrepancy:create',
  loadOwner: async (id) => prisma.revenueDiscrepancy.findUnique({ where: { id }, select: { businessUnitId: true, docNumber: true } }),
  // Bukti Bendahara hanya dikelola Bendahara, bukti unit hanya oleh Manager Unit, dan hanya selama selisih menunggu jawaban.
  canModify: async ({ roleCode, documentType, entityId }) => {
    const owners: Record<string, { role: string; label: string }> = {
      BUKTI_BENDAHARA: { role: 'BENDAHARA', label: 'Bukti Bendahara' },
      BUKTI_UNIT: { role: 'UNIT_MANAGER', label: 'Bukti Manajer Unit' },
    };
    const rule = owners[documentType];
    if (!rule || rule.role !== roleCode) return `${rule?.label ?? 'Lampiran ini'} hanya bisa diunggah atau dihapus oleh pemiliknya.`;
    const d = await prisma.revenueDiscrepancy.findUnique({ where: { id: entityId }, select: { status: true } });
    if (d?.status !== DISCREPANCY_STATUS.OPEN) return 'Lampiran hanya bisa diubah selama selisih menunggu jawaban Manajer Unit.';
    return null;
  },
});
