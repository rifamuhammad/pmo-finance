import { Router } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents, toNumber } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { pushNotification, formatIdrCompact, compactParts, shortActorName } from '../../shared/notifications.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { STATUS as BG_STATUS } from '../blockgrant/shared.js';

/**
 * FIN-24 Alokasi Budget Unit.
 * Bendahara membagi dana block grant yang sudah Dikonfirmasi GM PMO ke tiap unit bisnis.
 * Satu alokasi = satu dokumen Budget berstatus APPROVED yang terhubung ke block grant,
 * jadi pengajuan dan pengadaan (FIN-25, FIN-26) memakai mata anggaran yang sama seperti sebelumnya.
 * Aturan: total alokasi satu block grant tidak boleh melebihi nominal block grant.
 */
export const blockGrantAllocationRouter = Router();

export const FUND_SOURCE_CODE = 'FS-BLOCK-GRANT';
// Alokasi yang ditolak tidak lagi memakai dana block grant.
const RELEASED_STATUSES = ['REJECTED'];
const UNIT_SCOPED_ROLES = ['UNIT_MANAGER', 'STAFF_UNIT', 'CASHIER'];

type Db = Prisma.TransactionClient | typeof prisma;

/** Total alokasi yang sudah memakai dana block grant, dalam sen. */
export async function allocatedCentsForBlockGrant(db: Db, blockGrantId: string, excludeBudgetId?: string): Promise<bigint> {
  const budgets = await db.budget.findMany({
    where: {
      blockGrantId,
      status: { notIn: RELEASED_STATUSES },
      ...(excludeBudgetId ? { id: { not: excludeBudgetId } } : {}),
    },
    select: { totalAllocated: true },
  });
  return budgets.reduce((sum, b) => sum + toCents(b.totalAllocated), 0n);
}

/** Kunci baris block grant supaya dua alokasi bersamaan tidak bisa melewati batas dana. */
export async function lockBlockGrant(tx: Prisma.TransactionClient, blockGrantId: string) {
  await tx.$queryRaw`SELECT id FROM "BlockGrant" WHERE id = ${blockGrantId} FOR UPDATE`;
}

function exceedMessage(code: string, remainingCents: bigint, requestedCents: bigint) {
  const remaining = Number(fromCents(remainingCents < 0n ? 0n : remainingCents)).toLocaleString('id-ID');
  const requested = Number(fromCents(requestedCents)).toLocaleString('id-ID');
  return `Alokasi Rp ${requested} melebihi sisa dana ${code}. Sisa yang bisa dialokasikan Rp ${remaining}.`;
}

export async function assertWithinBlockGrant(
  tx: Prisma.TransactionClient,
  blockGrantId: string,
  newTotalCents: bigint,
  excludeBudgetId?: string
) {
  await lockBlockGrant(tx, blockGrantId);
  const bg = await tx.blockGrant.findUnique({ where: { id: blockGrantId }, select: { code: true, amount: true } });
  if (!bg) throw new AppError(404, 'BLOCK_GRANT_NOT_FOUND', 'Block grant tidak ditemukan.');
  const used = await allocatedCentsForBlockGrant(tx, blockGrantId, excludeBudgetId);
  const remaining = toCents(bg.amount) - used;
  if (newTotalCents > remaining) {
    throw new AppError(409, 'ALLOCATION_EXCEEDS_BLOCK_GRANT', exceedMessage(bg.code, remaining, newTotalCents));
  }
}

// -------------------------------------------------------------
// GET: ringkasan dana block grant dan alokasinya per unit
// -------------------------------------------------------------
blockGrantAllocationRouter.get('/', requirePermission('budget:view'), async (req, res, next) => {
  try {
    const user = req.user!;
    const unitScoped = Boolean(user.businessUnitId) && UNIT_SCOPED_ROLES.includes(user.roleCode);

    const grants = await prisma.blockGrant.findMany({
      where: { status: BG_STATUS.DISETUJUI },
      orderBy: [{ fiscalYear: 'desc' }, { receivedDate: 'desc' }],
      include: {
        budgets: {
          where: unitScoped ? { businessUnitId: user.businessUnitId! } : undefined,
          include: { businessUnit: { select: { id: true, code: true, name: true } } },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    const data = await Promise.all(
      grants.map(async (g) => {
        const allocatedCents = await allocatedCentsForBlockGrant(prisma, g.id);
        const amountCents = toCents(g.amount);
        return {
          id: g.id,
          code: g.code,
          fiscalYear: g.fiscalYear,
          stage: g.stage,
          receivedDate: g.receivedDate.toISOString().slice(0, 10),
          approvedAt: g.approvedAt,
          // Manager Unit hanya melihat anggaran unitnya, bukan total dana seluruh PMO.
          amount: unitScoped ? null : toNumber(g.amount),
          allocated: unitScoped ? null : Number(fromCents(allocatedCents)),
          remaining: unitScoped ? null : Number(fromCents(amountCents - allocatedCents)),
          allocations: g.budgets.map((b) => {
            const allocated = toCents(b.totalAllocated);
            const used = toCents(b.totalCommitted) + toCents(b.totalActual);
            return {
              budgetId: b.id,
              docNumber: b.docNumber,
              title: b.title,
              status: b.status,
              businessUnit: b.businessUnit,
              allocated: Number(fromCents(allocated)),
              used: Number(fromCents(used)),
              available: Number(fromCents(allocated - used)),
              createdByName: b.createdByName,
              createdAt: b.createdAt,
            };
          }),
        };
      })
    );

    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// POST: Bendahara mengalokasikan dana block grant ke satu unit
// -------------------------------------------------------------
const allocateSchema = z.object({
  blockGrantId: z.string().min(1, 'Pilih block grant sumber dana.'),
  businessUnitId: z.string().min(1, 'Pilih unit bisnis.'),
  title: z.string().trim().max(200).optional(),
  notes: z.string().trim().max(1000).optional(),
  lines: z
    .array(
      z.object({
        costCenterId: z.string().min(1, 'Pilih cost center.'),
        accountCode: z.string().min(2, 'Pilih akun.'),
        category: z.enum(['CAPEX', 'OPEX', 'MODAL_KERJA', 'PENGADAAN', 'PEGAWAI', 'PAJAK']),
        description: z.string().trim().min(3, 'Uraian minimal 3 karakter.'),
        allocatedAmount: z.number().positive('Nominal alokasi harus lebih dari 0.'),
      })
    )
    .min(1, 'Isi minimal 1 mata anggaran.'),
});

blockGrantAllocationRouter.post('/', requirePermission('budget:allocate'), async (req, res, next) => {
  try {
    const parsed = allocateSchema.parse(req.body);
    const user = req.user!;

    const [bg, unit, costCenters] = await Promise.all([
      prisma.blockGrant.findUnique({ where: { id: parsed.blockGrantId } }),
      prisma.businessUnit.findUnique({ where: { id: parsed.businessUnitId } }),
      prisma.costCenter.findMany({ where: { id: { in: parsed.lines.map((l) => l.costCenterId) } } }),
    ]);
    if (!bg) throw new AppError(404, 'BLOCK_GRANT_NOT_FOUND', 'Block grant tidak ditemukan.');
    if (bg.status !== BG_STATUS.DISETUJUI) {
      throw new AppError(
        409,
        'BLOCK_GRANT_NOT_CONFIRMED',
        `Block grant ${bg.code} belum dikonfirmasi GM PMO, jadi belum bisa dialokasikan ke unit.`
      );
    }
    if (!unit) throw new AppError(404, 'UNIT_NOT_FOUND', 'Unit bisnis tidak ditemukan.');
    for (const l of parsed.lines) {
      const cc = costCenters.find((c) => c.id === l.costCenterId);
      if (!cc) throw new AppError(404, 'COST_CENTER_NOT_FOUND', 'Cost center tidak ditemukan.');
      if (cc.businessUnitId !== unit.id) {
        throw new AppError(400, 'COST_CENTER_OTHER_UNIT', `Cost center ${cc.code} bukan milik ${unit.name}.`);
      }
    }

    const periodCode = `FY-${bg.fiscalYear}`;
    const period = await prisma.fiscalPeriod.findUnique({ where: { code: periodCode } });
    if (!period) throw new AppError(404, 'PERIOD_NOT_FOUND', `Tahun buku ${periodCode} belum ada di master periode.`);
    if (period.isClosed) throw new AppError(409, 'PERIOD_CLOSED', `Tahun buku ${periodCode} sudah ditutup.`);

    const totalCents = parsed.lines.reduce((sum, l) => sum + toCents(l.allocatedAmount), 0n);
    const totalAllocated = fromCents(totalCents);
    const now = new Date();

    const created = await prisma.$transaction(async (tx) => {
      await assertWithinBlockGrant(tx, bg.id, totalCents);

      const fundSource = await tx.fundSource.upsert({
        where: { code: FUND_SOURCE_CODE },
        update: {},
        create: {
          code: FUND_SOURCE_CODE,
          name: 'Dana Block Grant UT',
          type: 'BLOCK_GRANT',
          description: 'Dana block grant per triwulan yang dialokasikan Bendahara ke unit (FIN-24).',
        },
      });

      const count = await tx.budget.count({ where: { docNumber: { startsWith: `ALK-${bg.code}-` } } });
      const docNumber = `ALK-${bg.code}-${String(count + 1).padStart(2, '0')}`;

      const budget = await tx.budget.create({
        data: {
          docNumber,
          title: parsed.title || `Alokasi ${bg.stage} ${bg.fiscalYear} untuk ${unit.name}`,
          businessUnitId: unit.id,
          fiscalPeriodId: period.id,
          fundSourceId: fundSource.id,
          blockGrantId: bg.id,
          version: 1,
          // Alokasi oleh Bendahara langsung berlaku. Use case FIN-18 tidak punya approval alokasi.
          status: 'APPROVED',
          totalAllocated,
          totalCommitted: '0.00',
          totalActual: '0.00',
          notes: parsed.notes || null,
          isDemoData: false,
          createdById: user.userId,
          createdByName: user.fullName,
          approvedById: user.userId,
          approvedByName: user.fullName,
          approvedAt: now,
          lines: {
            create: parsed.lines.map((l) => {
              const amount = fromCents(toCents(l.allocatedAmount));
              return {
                costCenterId: l.costCenterId,
                accountCode: l.accountCode,
                category: l.category,
                description: l.description,
                allocatedAmount: amount,
                semulaAmount: amount,
                menjadiAmount: amount,
                unitPrice: amount,
              };
            }),
          },
        },
      });

      await recordAuditLog(
        {
          actorId: user.userId,
          actorName: user.fullName,
          actorRole: user.roleCode,
          action: 'BUDGET_ALLOCATED_FROM_BLOCK_GRANT',
          module: 'BUDGET',
          entityType: 'Budget',
          entityId: budget.id,
          entityCode: budget.docNumber,
          summary: `Mengalokasikan Rp ${Number(totalAllocated).toLocaleString('id-ID')} dari ${bg.code} ke ${unit.name}`,
          afterData: { blockGrantCode: bg.code, businessUnit: unit.code, totalAllocated, lines: parsed.lines.length },
          requestId: req.requestId,
        },
        tx as any
      );

      const managers = await tx.user.findMany({
        where: { roleCode: 'UNIT_MANAGER', businessUnitId: unit.id, isActive: true },
        select: { id: true },
      });
      for (const m of managers) {
        await pushNotification(tx, {
          userId: m.id,
          category: 'SYSTEM_INFO',
          title: `Anggaran ${unit.code} dari ${bg.code}`,
          message: compactParts([
            `${bg.stage} ${bg.fiscalYear}`,
            formatIdrCompact(Number(totalAllocated)),
            `Dialokasikan ${shortActorName(user.fullName)}`,
          ]),
          severity: 'INFO',
          targetUrl: '/budgets',
          entityType: 'Budget',
          entityId: budget.id,
        });
      }

      return budget;
    });

    res.status(201).json({
      success: true,
      data: { id: created.id, docNumber: created.docNumber, totalAllocated: Number(totalAllocated) },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});
