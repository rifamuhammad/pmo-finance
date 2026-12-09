import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { pushNotification, formatIdrCompact, compactParts, shortActorName } from '../../shared/notifications.js';
import { AppError, requireAuth, requirePermission, enforceUnitScope, enforceSeparationOfDuties } from '../../middleware/auth.js';
import { releasedCentsForBudget } from '../budget/blockGrantAllocation.js';
import { DRAUK_ACTIVE_STATUSES } from '../budget/drauk.js';

/**
 * FIN-25 Pengajuan Cost.
 * Staff Unit mengajukan kebutuhan biaya dari pos DRAUK unitnya. Manager Unit menyetujui, mengembalikan untuk revisi,
 * atau menolak. Pengajuan yang disetujui diteruskan ke Purchasing (FIN-26).
 *
 * Batas dana: dana block grant yang sudah diterima unit (FIN-24), dikurangi yang sudah terpakai dan pengajuan
 * disetujui yang belum diproses Purchasing. Saat diajukan, kelebihan hanya ditandai sebagai peringatan.
 * Saat disetujui, kelebihan ditolak (usulan, TODO FIN-25).
 */
export const costRequestRouter = Router();
costRequestRouter.use(requireAuth);

export const CR_STATUS = {
  DRAFT: 'DRAFT',
  DIAJUKAN: 'DIAJUKAN',
  DIKEMBALIKAN: 'DIKEMBALIKAN',
  DISETUJUI: 'DISETUJUI',
  DITOLAK: 'DITOLAK',
} as const;
const EDITABLE = [CR_STATUS.DRAFT, CR_STATUS.DIKEMBALIKAN] as string[];
const COST_TYPES = ['FIXED', 'VARIABLE'] as const;
// Role yang melihat pengajuan semua unit. User lain yang terikat ke unit hanya melihat unitnya.
const GLOBAL_ROLES = ['SUPER_ADMIN', 'GM_PMO', 'FINANCE_MANAGER', 'BENDAHARA', 'PROCUREMENT', 'ACCOUNTING', 'AUDITOR'];
const MODULE = 'COST_REQUEST';
const ENTITY_TYPE = 'CostRequest';

type Db = Prisma.TransactionClient | typeof prisma;
type User = NonNullable<Express.Request['user']>;
const money = (c: bigint) => Number(fromCents(c));
const rp = (c: bigint) => `Rp ${money(c).toLocaleString('id-ID')}`;
const isUnitScoped = (u: User) => Boolean(u.businessUnitId) && !GLOBAL_ROLES.includes(u.roleCode);

// -------------------------------------------------------------
// Dana tersedia
// -------------------------------------------------------------
/** Pengajuan disetujui yang belum diproses Purchasing: dananya sudah dipesan. */
async function reservedItems(db: Db, where: Prisma.CostRequestItemWhereInput, excludeRequestId?: string) {
  return db.costRequestItem.findMany({
    where: {
      ...where,
      costRequest: {
        status: CR_STATUS.DISETUJUI,
        processedAt: null,
        ...(excludeRequestId ? { id: { not: excludeRequestId } } : {}),
      },
    },
    select: { budgetLineId: true, totalAmount: true },
  });
}

/** Dana unit untuk satu DRAUK: diterima dari block grant, terpakai, dipesan, dan yang masih tersedia. */
export async function unitFunds(db: Db, budgetId: string, excludeRequestId?: string) {
  const budget = await db.budget.findUniqueOrThrow({ where: { id: budgetId }, select: { totalCommitted: true, totalActual: true } });
  const released = await releasedCentsForBudget(db, budgetId);
  const used = toCents(budget.totalCommitted) + toCents(budget.totalActual);
  const reserved = (await reservedItems(db, { budgetLine: { budgetId } }, excludeRequestId)).reduce((s, i) => s + toCents(i.totalAmount), 0n);
  return { released, used, reserved, available: released - used - reserved };
}

/** Sisa pagu tiap pos DRAUK, setelah terpakai dan dipesan. */
export async function lineFunds(db: Db, lineIds: string[], excludeRequestId?: string) {
  const lines = await db.budgetLine.findMany({ where: { id: { in: lineIds } } });
  const reserved = await reservedItems(db, { budgetLineId: { in: lineIds } }, excludeRequestId);
  const map = new Map<string, { pagu: bigint; used: bigint; reserved: bigint; available: bigint }>();
  for (const l of lines) {
    const res = reserved.filter((r) => r.budgetLineId === l.id).reduce((s, r) => s + toCents(r.totalAmount), 0n);
    const used = toCents(l.committedAmount) + toCents(l.actualAmount);
    const pagu = toCents(l.allocatedAmount);
    map.set(l.id, { pagu, used, reserved: res, available: pagu - used - res });
  }
  return map;
}

/** Cek kecukupan dana. Mengembalikan daftar masalah, kosong kalau cukup. */
async function fundProblems(db: Db, cr: { id: string; budgetId: string; items: { budgetLineId: string; totalAmount: Prisma.Decimal; name: string }[] }) {
  const problems: string[] = [];
  const total = cr.items.reduce((s, i) => s + toCents(i.totalAmount), 0n);
  const unit = await unitFunds(db, cr.budgetId, cr.id);
  if (total > unit.available) {
    problems.push(`Total ${rp(total)} melebihi dana unit yang tersedia ${rp(unit.available > 0n ? unit.available : 0n)}.`);
  }
  const lines = await lineFunds(db, [...new Set(cr.items.map((i) => i.budgetLineId))], cr.id);
  const perLine = new Map<string, bigint>();
  for (const i of cr.items) perLine.set(i.budgetLineId, (perLine.get(i.budgetLineId) ?? 0n) + toCents(i.totalAmount));
  const lineRows = await db.budgetLine.findMany({ where: { id: { in: [...perLine.keys()] } }, select: { id: true, description: true } });
  for (const [lineId, amount] of perLine) {
    const f = lines.get(lineId);
    if (f && amount > f.available) {
      const name = lineRows.find((l) => l.id === lineId)?.description ?? 'pos DRAUK';
      problems.push(`Pos "${name}" hanya tersisa ${rp(f.available > 0n ? f.available : 0n)}, diajukan ${rp(amount)}.`);
    }
  }
  return problems;
}

// -------------------------------------------------------------
// Bantuan umum
// -------------------------------------------------------------
const include = {
  businessUnit: { select: { id: true, code: true, name: true } },
  budget: { select: { id: true, docNumber: true, title: true } },
  items: { include: { budgetLine: { select: { id: true, description: true, subActivity: true, accountCode: true } } } },
} satisfies Prisma.CostRequestInclude;

type CrFull = Prisma.CostRequestGetPayload<{ include: typeof include }>;

function serialize(cr: CrFull, user: User) {
  const isCreator = cr.createdById === user.userId;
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
      canDecide: cr.status === CR_STATUS.DIAJUKAN && !isCreator && Boolean(can('costrequest:approve')),
      canDuplicate: Boolean(can('costrequest:create')),
    },
  };
}

async function loadOrThrow(db: Db, id: string, user: User) {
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

async function notifyUnitManagers(db: Db, unitId: string, input: { title: string; message: string; entityId: string; severity?: 'INFO' | 'WARNING' }) {
  const managers = await db.user.findMany({ where: { roleCode: 'UNIT_MANAGER', businessUnitId: unitId, isActive: true }, select: { id: true } });
  for (const m of managers) {
    await pushNotification(db, {
      userId: m.id,
      category: 'APPROVAL_REQUIRED',
      title: input.title,
      message: input.message,
      severity: input.severity ?? 'INFO',
      targetUrl: '/pengeluaran/pengajuan',
      entityType: ENTITY_TYPE,
      entityId: input.entityId,
      supersedePending: true,
    });
  }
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
  neededDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  notes: z.string().trim().max(1000).optional(),
  items: z.array(itemSchema).min(1, 'Isi minimal satu item.').max(100),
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
  return { budget, items: items.map(({ totalCents: _t, ...rest }) => rest), totalCents };
}

// -------------------------------------------------------------
// Rute
// -------------------------------------------------------------
costRequestRouter.get('/options', requirePermission('costrequest:view'), async (req, res, next) => {
  try {
    const user = req.user!;
    const requested = typeof req.query.businessUnitId === 'string' ? req.query.businessUnitId : '';
    const unitId = isUnitScoped(user) ? user.businessUnitId! : requested;

    const units = isUnitScoped(user)
      ? await prisma.businessUnit.findMany({ where: { id: unitId }, select: { id: true, code: true, name: true } })
      : await prisma.businessUnit.findMany({ select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } });

    let drauks: unknown[] = [];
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
            funds: { released: money(funds.released), used: money(funds.used), reserved: money(funds.reserved), available: money(funds.available) },
            lines: d.lines.map((l) => ({
              id: l.id,
              description: l.description,
              subActivity: l.subActivity,
              accountCode: l.accountCode,
              pagu: money(lf.get(l.id)!.pagu),
              available: money(lf.get(l.id)!.available),
            })),
          };
        })
      );
    }
    res.json({ success: true, data: { units, businessUnitId: unitId || null, drauks }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

costRequestRouter.get('/', requirePermission('costrequest:view'), async (req, res, next) => {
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

costRequestRouter.get('/:id', requirePermission('costrequest:view'), async (req, res, next) => {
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
      cr.status === CR_STATUS.DIAJUKAN ? fundProblems(prisma, cr) : Promise.resolve([]),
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

costRequestRouter.post('/', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const body = bodySchema.parse(req.body);
    const { budget, items, totalCents } = await resolveBody(user, body);
    const year = new Date().getFullYear();

    const created = await prisma.$transaction(async (tx) => {
      const count = await tx.costRequest.count({ where: { docNumber: { startsWith: `PGJ-${year}-` } } });
      const cr = await tx.costRequest.create({
        data: {
          docNumber: `PGJ-${year}-${String(count + 1).padStart(4, '0')}`,
          businessUnitId: budget.businessUnitId,
          budgetId: budget.id,
          title: body.title,
          neededDate: body.neededDate ? new Date(`${body.neededDate}T00:00:00.000Z`) : null,
          notes: body.notes || null,
          totalAmount: fromCents(totalCents),
          createdById: user.userId,
          createdByName: user.fullName,
          items: { create: items },
        },
      });
      await audit(tx, user, req.requestId, cr, 'COST_REQUEST_CREATED', `Membuat draft pengajuan ${cr.docNumber} senilai ${rp(totalCents)}`);
      return cr;
    });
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
    const { budget, items, totalCents } = await resolveBody(user, body);
    if (budget.businessUnitId !== cr.businessUnitId) throw new AppError(400, 'UNIT_CHANGED', 'Unit pengajuan tidak bisa diganti.');

    await prisma.$transaction(async (tx) => {
      await tx.costRequestItem.deleteMany({ where: { costRequestId: cr.id } });
      await tx.costRequest.update({
        where: { id: cr.id },
        data: {
          budgetId: budget.id,
          title: body.title,
          neededDate: body.neededDate ? new Date(`${body.neededDate}T00:00:00.000Z`) : null,
          notes: body.notes || null,
          totalAmount: fromCents(totalCents),
          items: { create: items },
        },
      });
      await audit(tx, user, req.requestId, cr, 'COST_REQUEST_UPDATED', `Mengubah pengajuan ${cr.docNumber}, total ${rp(totalCents)}`);
    });
    res.json({ success: true, data: serialize(await loadOrThrow(prisma, cr.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

costRequestRouter.post('/:id/submit', requirePermission('costrequest:submit'), async (req, res, next) => {
  try {
    const user = req.user!;
    const result = await prisma.$transaction(async (tx) => {
      const cr = await loadOrThrow(tx, req.params.id, user);
      if (cr.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat pengajuan yang bisa mengajukannya.');
      if (!EDITABLE.includes(cr.status)) throw new AppError(409, 'INVALID_STATE', 'Pengajuan ini sudah diajukan atau sudah diputuskan.');
      const problems = await fundProblems(tx, cr);
      const updated = await tx.costRequest.update({
        where: { id: cr.id },
        data: { status: CR_STATUS.DIAJUKAN, submittedAt: new Date(), overBudgetAtSubmit: problems.length > 0, returnNote: null },
      });
      await audit(
        tx,
        user,
        req.requestId,
        cr,
        cr.status === CR_STATUS.DIKEMBALIKAN ? 'COST_REQUEST_RESUBMITTED' : 'COST_REQUEST_SUBMITTED',
        `${cr.status === CR_STATUS.DIKEMBALIKAN ? 'Mengajukan ulang' : 'Mengajukan'} ${cr.docNumber} ke Manager Unit`,
        { problems }
      );
      await notifyUnitManagers(tx, cr.businessUnitId, {
        title: `Pengajuan ${cr.docNumber} menunggu persetujuan`,
        message: compactParts([cr.title, formatIdrCompact(Number(cr.totalAmount)), problems.length ? 'Melebihi dana tersedia' : null, `Dari ${shortActorName(cr.createdByName)}`]),
        entityId: cr.id,
        severity: problems.length ? 'WARNING' : 'INFO',
      });
      return { updated, problems };
    });
    res.json({
      success: true,
      data: { ...serialize(await loadOrThrow(prisma, result.updated.id, user), user), fundProblems: result.problems },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

const decisionSchema = z.object({ note: z.string().trim().max(1000).optional() });

async function decide(req: Express.Request & { params: { id: string }; body: unknown; requestId?: string }, kind: 'approve' | 'return' | 'reject') {
  const user = req.user!;
  const { note } = decisionSchema.parse(req.body ?? {});
  if (kind !== 'approve' && (!note || note.length < 5)) {
    throw new AppError(400, 'NOTE_REQUIRED', kind === 'return' ? 'Tulis apa yang perlu diperbaiki, minimal 5 karakter.' : 'Tulis alasan penolakan, minimal 5 karakter.');
  }
  return prisma.$transaction(async (tx) => {
    // Kunci baris DRAUK supaya dua persetujuan bersamaan tidak bisa melewati dana unit.
    const head = await tx.costRequest.findUnique({ where: { id: req.params.id }, select: { budgetId: true } });
    if (head) await tx.$queryRaw`SELECT id FROM "Budget" WHERE id = ${head.budgetId} FOR UPDATE`;
    const cr = await loadOrThrow(tx, req.params.id, user);
    enforceUnitScope(user, cr.businessUnitId);
    if (cr.status !== CR_STATUS.DIAJUKAN) throw new AppError(409, 'INVALID_STATE', 'Pengajuan ini tidak sedang menunggu persetujuan.');
    if (cr.createdById === user.userId) {
      enforceSeparationOfDuties(cr.createdById, user.userId);
    }

    const now = new Date();
    if (kind === 'approve') {
      const problems = await fundProblems(tx, cr);
      if (problems.length) throw new AppError(409, 'COST_REQUEST_EXCEEDS_FUNDS', `Belum bisa disetujui. ${problems.join(' ')}`);
    }
    const status = kind === 'approve' ? CR_STATUS.DISETUJUI : kind === 'return' ? CR_STATUS.DIKEMBALIKAN : CR_STATUS.DITOLAK;
    const updated = await tx.costRequest.update({
      where: { id: cr.id },
      data: {
        status,
        decidedById: user.userId,
        decidedByName: user.fullName,
        decidedAt: now,
        returnNote: kind === 'return' ? note : null,
        rejectReason: kind === 'reject' ? note : null,
      },
    });
    const label = kind === 'approve' ? 'Menyetujui' : kind === 'return' ? 'Mengembalikan' : 'Menolak';
    await audit(tx, user, req.requestId, cr, `COST_REQUEST_${kind === 'approve' ? 'APPROVED' : kind === 'return' ? 'RETURNED' : 'REJECTED'}`, `${label} ${cr.docNumber}${note ? `: ${note}` : ''}`);

    await pushNotification(tx, {
      userId: cr.createdById,
      category: kind === 'approve' ? 'APPROVAL_APPROVED' : 'REVISION_REQUIRED',
      title:
        kind === 'approve'
          ? `Pengajuan ${cr.docNumber} disetujui`
          : kind === 'return'
            ? `Pengajuan ${cr.docNumber} dikembalikan`
            : `Pengajuan ${cr.docNumber} ditolak`,
      message: compactParts([cr.title, note ?? null, `Oleh ${shortActorName(user.fullName)}`]),
      severity: kind === 'reject' ? 'WARNING' : 'INFO',
      targetUrl: '/pengeluaran/pengajuan',
      entityType: ENTITY_TYPE,
      entityId: cr.id,
    });
    await tx.notification.updateMany({
      where: { entityType: ENTITY_TYPE, entityId: cr.id, category: 'APPROVAL_REQUIRED', isRead: false },
      data: { isRead: true },
    });
    if (kind === 'approve') {
      await pushNotification(tx, {
        roleCode: 'PROCUREMENT',
        category: 'PROCUREMENT_READY',
        title: `Pengajuan ${cr.docNumber} siap diproses`,
        message: compactParts([cr.businessUnit.code, cr.title, formatIdrCompact(Number(cr.totalAmount))]),
        severity: 'INFO',
        targetUrl: '/pengeluaran/pengajuan',
        entityType: ENTITY_TYPE,
        entityId: cr.id,
      });
    }
    return updated;
  });
}

for (const kind of ['approve', 'return', 'reject'] as const) {
  costRequestRouter.post(`/:id/${kind}`, requirePermission('costrequest:approve'), async (req, res, next) => {
    try {
      const updated = await decide(req as any, kind);
      res.json({ success: true, data: serialize(await loadOrThrow(prisma, updated.id, req.user!), req.user!), meta: { requestId: req.requestId } });
    } catch (err) {
      next(err);
    }
  });
}

/** Salin pengajuan, misalnya fixed cost yang diajukan ulang tiap bulan. */
costRequestRouter.post('/:id/duplicate', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const src = await loadOrThrow(prisma, req.params.id, user);
    const year = new Date().getFullYear();
    const created = await prisma.$transaction(async (tx) => {
      const count = await tx.costRequest.count({ where: { docNumber: { startsWith: `PGJ-${year}-` } } });
      const cr = await tx.costRequest.create({
        data: {
          docNumber: `PGJ-${year}-${String(count + 1).padStart(4, '0')}`,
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
    });
    res.status(201).json({ success: true, data: serialize(await loadOrThrow(prisma, created.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});
