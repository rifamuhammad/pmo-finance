import { defaultDraukYear } from './draukYear.js';
import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { shiftInclude, serializeSpecial } from './khusus.js';
import { recordAuditLog } from '../../shared/audit.js';
import { AppError, requireAuth, requirePermission, enforceUnitScope, isSelfApprovalAllowed } from '../../middleware/auth.js';
import { DRAUK_ACTIVE_STATUSES } from '../budget/drauk.js';
import { nextDocNumber, withDocNumberRetry } from '../../shared/docNumber.js';
import {
  CR_STATUS,
  EDITABLE_STATUSES as EDITABLE,
  ENTITY_TYPE,
  STAGES,
  TRANSITIONS,
  type CrAction,
  fundProblems,
  hasPermission,
  isFixedCost,
  lineFunds,
  transitionCostRequest,
  unitFunds,
} from './flow.js';
import { dueInfo } from './jatuhTempo.js';

/**
 * FIN-25 Pengajuan Cost.
 * Staff Unit mengajukan kebutuhan biaya dari pos DRAUK unitnya. Manager Unit menyetujui, mengembalikan untuk revisi,
 * atau menolak. Tahap sesudahnya (Purchasing, Cost Control, GM PMO, Bendahara) memakai alur di flow.ts.
 *
 * Batas dana: dana block grant yang sudah diterima unit (FIN-24), dikurangi komitmen, realisasi, dan pengajuan
 * yang dananya sedang dipesan. Saat diajukan, kelebihan hanya ditandai. Saat disetujui, kelebihan ditolak.
 */
export const costRequestRouter = Router();
costRequestRouter.use(requireAuth);

const COST_TYPES = ['FIXED', 'VARIABLE'] as const;
// Role yang melihat pengajuan semua unit. User lain yang terikat ke unit hanya melihat unitnya.
const GLOBAL_ROLES = ['SUPER_ADMIN', 'GM_PMO', 'FINANCE_MANAGER', 'BENDAHARA', 'PROCUREMENT', 'COST_CONTROL', 'ACCOUNTING', 'AUDITOR'];
const MODULE = 'COST_REQUEST';
// Pihak tahap lanjutan juga perlu membuka pengajuan.
const VIEW_PERMISSIONS = ['costrequest:view', 'procurement:view', 'procurement:control'];

type Db = Prisma.TransactionClient | typeof prisma;
type User = NonNullable<Express.Request['user']>;
const money = (c: bigint) => Number(fromCents(c));
const rp = (c: bigint) => `Rp ${money(c).toLocaleString('id-ID')}`;
export const requireView = (req: Express.Request, _res: unknown, next: (e?: unknown) => void) =>
  next(VIEW_PERMISSIONS.some((p) => hasPermission(req.user!, p)) ? undefined : new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki izin untuk membuka pengajuan.'));
const isUnitScoped = (u: User) => Boolean(u.businessUnitId) && !GLOBAL_ROLES.includes(u.roleCode);

// -------------------------------------------------------------
// Bantuan umum
// -------------------------------------------------------------
const include = {
  businessUnit: { select: { id: true, code: true, name: true } },
  budget: { select: { id: true, docNumber: true, title: true } },
  items: { include: { budgetLine: { select: { id: true, description: true, subActivity: true, accountCode: true } } } },
  shifts: shiftInclude,
} satisfies Prisma.CostRequestInclude;

type CrFull = Prisma.CostRequestGetPayload<{ include: typeof include }>;

export function serialize(cr: CrFull, user: User) {
  const isCreator = cr.createdById === user.userId;
  // Pemisahan tugas: pembuat tidak memutuskan pengajuannya sendiri, kecuali di dev (ALLOW_SELF_APPROVAL).
  const blockedAsCreator = isCreator && !isSelfApprovalAllowed();
  const can = (p: string) => user.permissions?.includes('*') || user.permissions?.includes(p);
  return {
    ...cr,
    totalAmount: Number(cr.totalAmount),
    items: cr.items.map((i) => ({
      ...i,
      quantity: Number(i.quantity),
      unitPrice: Number(i.unitPrice),
      totalAmount: Number(i.totalAmount),
    })),
    actions: {
      canEdit: EDITABLE.includes(cr.status) && isCreator && Boolean(can('costrequest:create')),
      canSubmit: EDITABLE.includes(cr.status) && isCreator && Boolean(can('costrequest:submit')),
      canDecide: cr.status === CR_STATUS.DIAJUKAN && !blockedAsCreator && Boolean(can('costrequest:approve')),
      canDuplicate: Boolean(can('costrequest:create')),
      // FIN-53
      canDelete: EDITABLE.includes(cr.status) && isCreator && Boolean(can('costrequest:create')),
      canWithdraw: cr.status === CR_STATUS.DIAJUKAN && isCreator && Boolean(can('costrequest:submit')),
    },
    stage: STAGES.findIndex((st) => (st.statuses as readonly string[]).includes(cr.status)),
    // Fixed cost langsung ke Bendahara, tahap di antaranya dilewati.
    isFixedCost: isFixedCost(cr.items),
    estimatedAmount: Number(cr.estimatedAmount),
    // FIN-52
    ...serializeSpecial(cr),
    // FIN-51
    ...dueInfo(cr),
  };
}

export async function loadOrThrow(db: Db, id: string, user: User) {
  const cr = await db.costRequest.findUnique({ where: { id }, include });
  if (!cr) throw new AppError(404, 'COST_REQUEST_NOT_FOUND', 'Pengajuan tidak ditemukan.');
  if (isUnitScoped(user)) enforceUnitScope(user, cr.businessUnitId);
  return cr;
}

async function audit(db: Db, user: User, requestId: string | undefined, cr: { id: string; docNumber: string }, action: string, summary: string, afterData?: unknown) {
  await recordAuditLog(
    {
      actorId: user.userId,
      actorName: user.fullName,
      actorRole: user.roleCode,
      action,
      module: MODULE,
      entityType: ENTITY_TYPE,
      entityId: cr.id,
      entityCode: cr.docNumber,
      summary,
      afterData: afterData as any,
      requestId,
    },
    db as any
  );
}

// -------------------------------------------------------------
// Validasi isi pengajuan
// -------------------------------------------------------------
const itemSchema = z.object({
  budgetLineId: z.string().min(1, 'Pilih pos DRAUK.'),
  name: z.string().trim().min(2, 'Nama item minimal 2 karakter.').max(200),
  costType: z.enum(COST_TYPES, { errorMap: () => ({ message: 'Pilih Fixed Cost atau Variable Cost.' }) }),
  quantity: z.number().positive('Jumlah harus lebih dari 0.'),
  unit: z.string().trim().max(30).optional(),
  unitPrice: z.number().positive('Estimasi harga harus lebih dari 0.'),
  note: z.string().trim().max(500).optional(),
});
const bodySchema = z.object({
  budgetId: z.string().min(1, 'Pilih DRAUK unit.'),
  title: z.string().trim().min(4, 'Judul pengajuan minimal 4 karakter.').max(200),
  // Wajib (Syah, 17 Des 2026) supaya kebutuhan tiap pengajuan selalu tercatat.
  neededDate: z.string({ required_error: 'Isi tanggal dibutuhkan.' }).regex(/^\d{4}-\d{2}-\d{2}$/, 'Isi tanggal dibutuhkan.'),
  notes: z.string().trim().max(1000).optional(),
  items: z.array(itemSchema).min(1, 'Isi minimal satu item.').max(100),
  // FIN-52: pengajuan khusus, misalnya event, yang menggeser sisa pagu dari pos lain di DRAUK yang sama.
  special: z
    .object({
      reason: z.string().trim().min(10, 'Tulis alasan pengajuan khusus, minimal 10 karakter.').max(1000),
      shifts: z
        .array(z.object({ fromLineId: z.string().min(1), toLineId: z.string().min(1), amount: z.number().positive('Nilai geser harus lebih dari 0.') }))
        .min(1, 'Pilih pos sumber untuk menutup kekurangan pagu.')
        .max(20),
    })
    .optional(),
});

async function resolveBody(user: User, body: z.infer<typeof bodySchema>) {
  const budget = await prisma.budget.findUnique({ where: { id: body.budgetId }, include: { lines: { select: { id: true } } } });
  if (!budget || !budget.isDrauk || !DRAUK_ACTIVE_STATUSES.includes(budget.status)) {
    throw new AppError(400, 'NOT_DRAUK', 'Pengajuan harus memakai DRAUK unit yang aktif.');
  }
  enforceUnitScope(user, budget.businessUnitId);
  if (user.businessUnitId && isUnitScoped(user) && user.businessUnitId !== budget.businessUnitId) {
    throw new AppError(403, 'CROSS_UNIT_FORBIDDEN', 'Anda hanya bisa mengajukan untuk unit Anda sendiri.');
  }
  const lineIds = new Set(budget.lines.map((l) => l.id));
  const items = body.items.map((i) => {
    if (!lineIds.has(i.budgetLineId)) throw new AppError(400, 'LINE_NOT_IN_DRAUK', `Item "${i.name}" memakai pos yang bukan milik DRAUK ini.`);
    const priceCents = toCents(i.unitPrice);
    // Total dihitung server: jumlah x harga, dibulatkan ke sen.
    const totalCents = BigInt(Math.round(i.quantity * Number(priceCents)));
    return {
      budgetLineId: i.budgetLineId,
      name: i.name,
      costType: i.costType,
      quantity: String(i.quantity),
      unit: i.unit || null,
      unitPrice: fromCents(priceCents),
      totalAmount: fromCents(totalCents),
      note: i.note || null,
      totalCents,
    };
  });
  const totalCents = items.reduce((s, i) => s + i.totalCents, 0n);
  const itemLines = new Set(items.map((i) => i.budgetLineId));
  const shifts = (body.special?.shifts ?? []).map((x) => {
    if (!lineIds.has(x.fromLineId) || !lineIds.has(x.toLineId)) throw new AppError(400, 'LINE_NOT_IN_DRAUK', 'Geser pos hanya bisa antarpos di DRAUK yang sama.');
    if (x.fromLineId === x.toLineId) throw new AppError(400, 'SHIFT_SAME_LINE', 'Pos sumber dan pos tujuan harus berbeda.');
    if (!itemLines.has(x.toLineId)) throw new AppError(400, 'SHIFT_TARGET', 'Pos tujuan geser harus dipakai item di pengajuan ini.');
    if (itemLines.has(x.fromLineId)) throw new AppError(400, 'SHIFT_SOURCE', 'Pos sumber tidak boleh dipakai item di pengajuan ini.');
    return { fromLineId: x.fromLineId, toLineId: x.toLineId, amount: fromCents(toCents(x.amount)) };
  });
  const special = { isSpecial: Boolean(body.special), specialReason: body.special?.reason ?? null };
  return { budget, items: items.map(({ totalCents: _t, ...rest }) => rest), totalCents, shifts, special };
}

// -------------------------------------------------------------
// Rute
// -------------------------------------------------------------
costRequestRouter.get('/options', requireView, async (req, res, next) => {
  try {
    const user = req.user!;
    const requested = typeof req.query.businessUnitId === 'string' ? req.query.businessUnitId : '';
    const unitId = isUnitScoped(user) ? user.businessUnitId! : requested;

    const units = isUnitScoped(user)
      ? await prisma.businessUnit.findMany({ where: { id: unitId }, select: { id: true, code: true, name: true } })
      : await prisma.businessUnit.findMany({ select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } });

    let drauks: { fiscalYear: number }[] = [];
    if (unitId) {
      const docs = await prisma.budget.findMany({
        where: { isDrauk: true, status: { in: DRAUK_ACTIVE_STATUSES }, businessUnitId: unitId },
        include: { fiscalPeriod: { select: { code: true } }, lines: { orderBy: { description: 'asc' } } },
        orderBy: { fiscalPeriod: { code: 'desc' } },
      });
      drauks = await Promise.all(
        docs.map(async (d) => {
          const funds = await unitFunds(prisma, d.id);
          const lf = await lineFunds(prisma, d.lines.map((l) => l.id));
          return {
            budgetId: d.id,
            docNumber: d.docNumber,
            fiscalYear: Number(d.fiscalPeriod.code.replace(/\D/g, '')),
            pagu: money(toCents(d.totalAllocated)),
            funds: { released: money(funds.released), used: money(funds.used), reserved: money(funds.reserved), available: money(funds.available) },
            // Pos yang terhapus di antara dua query (misalnya DRAUK sedang diimpor ulang) dilewati, tidak membuat error.
            lines: d.lines.flatMap((l) => {
              const f = lf.get(l.id);
              if (!f) return [];
              return [{ id: l.id, description: l.description, subActivity: l.subActivity, accountCode: l.accountCode, pagu: money(f.pagu), available: money(f.available) }];
            }),
          };
        })
      );
    }
    const defaultYear = defaultDraukYear(drauks.map((d) => d.fiscalYear));
    res.json({ success: true, data: { units, businessUnitId: unitId || null, drauks, defaultYear }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

costRequestRouter.get('/', requireView, async (req, res, next) => {
  try {
    const user = req.user!;
    const where: Prisma.CostRequestWhereInput = {};
    if (isUnitScoped(user)) where.businessUnitId = user.businessUnitId!;
    else if (typeof req.query.businessUnitId === 'string' && req.query.businessUnitId) where.businessUnitId = req.query.businessUnitId;
    if (typeof req.query.status === 'string' && req.query.status) where.status = req.query.status;
    const rows = await prisma.costRequest.findMany({ where, include, orderBy: [{ updatedAt: 'desc' }], take: 300 });
    res.json({ success: true, data: rows.map((r) => serialize(r, user)), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

costRequestRouter.get('/:id', requireView, async (req, res, next) => {
  try {
    const user = req.user!;
    const cr = await loadOrThrow(prisma, req.params.id, user);
    const [history, funds, problems] = await Promise.all([
      prisma.auditLog.findMany({
        where: { entityType: ENTITY_TYPE, entityId: cr.id },
        orderBy: { createdAt: 'asc' },
        select: { id: true, action: true, summary: true, actorName: true, createdAt: true },
      }),
      unitFunds(prisma, cr.budgetId, cr.id),
      [CR_STATUS.DIAJUKAN, CR_STATUS.DISETUJUI_UNIT, CR_STATUS.MENUNGGU_GM].includes(cr.status as never) ? fundProblems(prisma, cr) : Promise.resolve([]),
    ]);
    res.json({
      success: true,
      data: {
        ...serialize(cr, user),
        history,
        funds: { released: money(funds.released), used: money(funds.used), reserved: money(funds.reserved), available: money(funds.available) },
        fundProblems: problems,
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * FIN-50: pengajuan lain dari unit yang sama dalam 30 hari sebelum atau sesudah pengajuan ini, yang memakai
 * pos DRAUK dengan nama item yang sama, atau nominalnya sama. Hanya peringatan, tidak memblokir.
 * Draft dan pengajuan yang ditolak tidak dihitung.
 */
export const SIMILAR_WINDOW_DAYS = 30;
const normName = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

costRequestRouter.get('/:id/serupa', requireView, async (req, res, next) => {
  try {
    const user = req.user!;
    const cr = await loadOrThrow(prisma, req.params.id, user);
    const ref = cr.submittedAt ?? cr.createdAt;
    const span = SIMILAR_WINDOW_DAYS * 86_400_000;
    const others = await prisma.costRequest.findMany({
      where: {
        id: { not: cr.id },
        businessUnitId: cr.businessUnitId,
        status: { notIn: [CR_STATUS.DRAFT, CR_STATUS.DITOLAK] },
        createdAt: { gte: new Date(ref.getTime() - span), lte: new Date(ref.getTime() + span) },
      },
      include: { items: { include: { budgetLine: { select: { description: true } } } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const mine = new Set(cr.items.map((i) => `${i.budgetLineId}|${normName(i.name)}`));
    const myTotal = toCents(cr.totalAmount);
    const data = others.flatMap((o) => {
      const reasons: string[] = [];
      const sameItems = o.items.filter((i) => mine.has(`${i.budgetLineId}|${normName(i.name)}`));
      for (const i of sameItems.slice(0, 3)) reasons.push(`Item "${i.name}" di pos ${i.budgetLine.description}`);
      if (sameItems.length > 3) reasons.push(`dan ${sameItems.length - 3} item sama lainnya`);
      if (myTotal > 0n && toCents(o.totalAmount) === myTotal) reasons.push(`Nominal sama, ${rp(myTotal)}`);
      if (!reasons.length) return [];
      return [{
        id: o.id,
        docNumber: o.docNumber,
        title: o.title,
        status: o.status,
        createdByName: o.createdByName,
        createdAt: o.createdAt,
        submittedAt: o.submittedAt,
        totalAmount: Number(o.totalAmount),
        reasons,
      }];
    });
    res.json({ success: true, data, meta: { requestId: req.requestId, windowDays: SIMILAR_WINDOW_DAYS } });
  } catch (err) {
    next(err);
  }
});

costRequestRouter.post('/', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const body = bodySchema.parse(req.body);
    const { budget, items, totalCents, shifts, special } = await resolveBody(user, body);
    const year = new Date().getFullYear();

    const created = await withDocNumberRetry(() =>
      prisma.$transaction(async (tx) => {
      const prefix = `PGJ-${year}-`;
      const existing = await tx.costRequest.findMany({ where: { docNumber: { startsWith: prefix } }, select: { docNumber: true } });
      const cr = await tx.costRequest.create({
        data: {
          docNumber: nextDocNumber(existing.map((c) => c.docNumber), prefix, 4),
          businessUnitId: budget.businessUnitId,
          budgetId: budget.id,
          title: body.title,
          neededDate: new Date(`${body.neededDate}T00:00:00.000Z`),
          notes: body.notes || null,
          totalAmount: fromCents(totalCents),
          createdById: user.userId,
          createdByName: user.fullName,
          items: { create: items },
          ...special,
          shifts: { create: shifts },
        },
      });
      await audit(tx, user, req.requestId, cr, 'COST_REQUEST_CREATED', `Membuat draft pengajuan ${cr.docNumber} senilai ${rp(totalCents)}`);
      return cr;
    })
    );
    res.status(201).json({ success: true, data: serialize(await loadOrThrow(prisma, created.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

costRequestRouter.put('/:id', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const cr = await loadOrThrow(prisma, req.params.id, user);
    if (cr.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat pengajuan yang bisa mengubahnya.');
    if (!EDITABLE.includes(cr.status)) throw new AppError(409, 'INVALID_STATE', 'Pengajuan yang sudah diajukan atau diputuskan tidak bisa diubah.');
    const body = bodySchema.parse(req.body);
    const { budget, items, totalCents, shifts, special } = await resolveBody(user, body);
    if (budget.businessUnitId !== cr.businessUnitId) throw new AppError(400, 'UNIT_CHANGED', 'Unit pengajuan tidak bisa diganti.');

    await prisma.$transaction(async (tx) => {
      await tx.costRequestItem.deleteMany({ where: { costRequestId: cr.id } });
      await tx.costRequestShift.deleteMany({ where: { costRequestId: cr.id } });
      await tx.costRequest.update({
        where: { id: cr.id },
        data: {
          budgetId: budget.id,
          title: body.title,
          neededDate: new Date(`${body.neededDate}T00:00:00.000Z`),
          notes: body.notes || null,
          totalAmount: fromCents(totalCents),
          items: { create: items },
          ...special,
          shifts: { create: shifts },
        },
      });
      await audit(tx, user, req.requestId, cr, 'COST_REQUEST_UPDATED', `Mengubah pengajuan ${cr.docNumber}, total ${rp(totalCents)}`);
    });
    res.json({ success: true, data: serialize(await loadOrThrow(prisma, cr.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

const decisionSchema = z.object({ note: z.string().trim().max(1000).optional() });

/** Aksi tahap Pengajuan dan Persetujuan Unit. Tahap lanjutan dipasang di modul FIN-26 dan FIN-27. */
const ROUTE_ACTIONS: Record<string, CrAction> = { submit: 'submit', withdraw: 'withdraw', approve: 'unit_approve', return: 'unit_return', reject: 'unit_reject' };

for (const [path, action] of Object.entries(ROUTE_ACTIONS)) {
  costRequestRouter.post(`/:id/${path}`, requirePermission(TRANSITIONS[action].permission), async (req, res, next) => {
    try {
      const user = req.user!;
      await loadOrThrow(prisma, req.params.id, user);
      const { note } = decisionSchema.parse(req.body ?? {});
      const { updated, problems } = await transitionCostRequest({ user, id: req.params.id, action, note, requestId: req.requestId });
      res.json({
        success: true,
        data: { ...serialize(await loadOrThrow(prisma, updated.id, user), user), fundProblems: problems },
        meta: { requestId: req.requestId },
      });
    } catch (err) {
      next(err);
    }
  });
}

/** FIN-53: pembuat menghapus pengajuan yang masih Draft atau Dikembalikan. Jejaknya tetap di log audit. */
costRequestRouter.delete('/:id', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const cr = await loadOrThrow(prisma, req.params.id, user);
    if (cr.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat pengajuan yang bisa menghapusnya.');
    if (!EDITABLE.includes(cr.status)) {
      throw new AppError(409, 'INVALID_STATE', 'Hanya pengajuan Draft atau Dikembalikan yang bisa dihapus. Tarik kembali dulu jika masih menunggu Manager Unit.');
    }
    await prisma.$transaction(async (tx) => {
      await tx.notification.deleteMany({ where: { entityType: 'CostRequest', entityId: cr.id } });
      await tx.costRequest.delete({ where: { id: cr.id } });
      await audit(tx, user, req.requestId, cr, 'COST_REQUEST_DELETED', `Menghapus pengajuan ${cr.docNumber} (${cr.title}), total ${rp(toCents(cr.totalAmount))}`, {
        status: cr.status,
        title: cr.title,
        totalAmount: Number(cr.totalAmount),
        items: cr.items.map((i) => ({ name: i.name, quantity: Number(i.quantity), unitPrice: Number(i.unitPrice) })),
      });
    });
    res.json({ success: true, data: { id: cr.id }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Salin pengajuan, misalnya fixed cost yang diajukan ulang tiap bulan. */
costRequestRouter.post('/:id/duplicate', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const src = await loadOrThrow(prisma, req.params.id, user);
    const year = new Date().getFullYear();
    const created = await withDocNumberRetry(() =>
      prisma.$transaction(async (tx) => {
      const prefix = `PGJ-${year}-`;
      const existing = await tx.costRequest.findMany({ where: { docNumber: { startsWith: prefix } }, select: { docNumber: true } });
      const cr = await tx.costRequest.create({
        data: {
          docNumber: nextDocNumber(existing.map((c) => c.docNumber), prefix, 4),
          businessUnitId: src.businessUnitId,
          budgetId: src.budgetId,
          title: src.title,
          notes: src.notes,
          totalAmount: src.totalAmount,
          createdById: user.userId,
          createdByName: user.fullName,
          items: {
            create: src.items.map((i) => ({
              budgetLineId: i.budgetLineId,
              name: i.name,
              costType: i.costType,
              quantity: i.quantity,
              unit: i.unit,
              unitPrice: i.unitPrice,
              totalAmount: i.totalAmount,
              note: i.note,
            })),
          },
        },
      });
      await audit(tx, user, req.requestId, cr, 'COST_REQUEST_CREATED', `Membuat draft ${cr.docNumber} dari salinan ${src.docNumber}`);
      return cr;
    })
    );
    res.status(201).json({ success: true, data: serialize(await loadOrThrow(prisma, created.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});
