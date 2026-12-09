import { Router } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents, toNumber } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { pushNotification, formatIdrCompact, compactParts, shortActorName } from '../../shared/notifications.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { STATUS as BG_STATUS } from '../blockgrant/shared.js';
import { draukForYear } from './drauk.js';

/**
 * FIN-24 Alokasi Budget Unit, mengikuti DRAUK.
 * Dana block grant satu triwulan yang sudah dikonfirmasi GM PMO dibagi ke unit sesuai porsi pagu DRAUK tiap unit.
 * Aplikasi menghitung usulan, Bendahara boleh menyesuaikan, dengan tiga batas:
 *   1. total alokasi satu block grant <= dana block grant;
 *   2. total dana yang diterima satu unit dalam setahun <= pagu DRAUK unit itu;
 *   3. dana yang sudah diterima unit tidak boleh dikurangi di bawah yang sudah terpakai.
 * Dana yang sudah diterima unit (released) menjadi batas pengajuan cost (FIN-25).
 */
export const blockGrantAllocationRouter = Router();

// Role yang melihat semua unit. User lain yang terikat ke satu unit hanya melihat bagian unitnya.
const GLOBAL_ROLES = ['SUPER_ADMIN', 'GM_PMO', 'FINANCE_MANAGER', 'BENDAHARA', 'ACCOUNTING', 'AUDITOR'];
type Db = Prisma.TransactionClient | typeof prisma;

const sumCents = (xs: { amount: Prisma.Decimal }[]) => xs.reduce((s, x) => s + toCents(x.amount), 0n);

/** Total dana block grant yang sudah diterima satu dokumen DRAUK. Batas pengajuan cost unit (FIN-25). */
export async function releasedCentsForBudget(db: Db, budgetId: string): Promise<bigint> {
  return sumCents(await db.budgetAllocation.findMany({ where: { budgetId }, select: { amount: true } }));
}

/**
 * Usulan pembagian sesuai porsi pagu DRAUK. Pembulatan ke rupiah memakai sisa terbesar supaya totalnya pas.
 * Tiap unit dibatasi sisa pagunya; kelebihannya dibagi lagi ke unit yang masih punya ruang.
 */
export function proposeByDrauk(danaCents: bigint, units: { key: string; paguCents: bigint; roomCents: bigint }[]) {
  const result = new Map<string, bigint>(units.map((u) => [u.key, 0n]));
  let remaining = danaCents;
  let open = units.filter((u) => u.roomCents > 0n && u.paguCents > 0n);
  while (remaining >= 100n && open.length > 0) {
    const totalPagu = open.reduce((s, u) => s + u.paguCents, 0n);
    const rupiah = remaining / 100n;
    const shares = open.map((u) => {
      const exact = rupiah * u.paguCents;
      return { u, base: exact / totalPagu, rest: exact % totalPagu };
    });
    let leftover = rupiah - shares.reduce((s, x) => s + x.base, 0n);
    shares.sort((a, b) => (b.rest > a.rest ? 1 : b.rest < a.rest ? -1 : 0));
    let progressed = 0n;
    for (const sh of shares) {
      let add = sh.base + (leftover > 0n ? 1n : 0n);
      if (leftover > 0n) leftover -= 1n;
      const room = (sh.u.roomCents - (result.get(sh.u.key)! - 0n)) / 100n;
      if (add > room) add = room;
      if (add > 0n) {
        result.set(sh.u.key, result.get(sh.u.key)! + add * 100n);
        progressed += add * 100n;
      }
    }
    remaining -= progressed;
    open = open.filter((u) => result.get(u.key)! < u.roomCents);
    if (progressed === 0n) break;
  }
  return result;
}

async function buildSummary(db: Db, bg: { id: string; code: string; fiscalYear: number; amount: Prisma.Decimal }) {
  const drauks = await draukForYear(db, bg.fiscalYear);
  const danaCents = toCents(bg.amount);
  const units = drauks.map((d) => {
    const paguCents = toCents(d.totalAllocated);
    const thisAlloc = d.allocations.find((a) => a.blockGrantId === bg.id);
    const otherCents = sumCents(d.allocations.filter((a) => a.blockGrantId !== bg.id));
    const usedCents = toCents(d.totalCommitted) + toCents(d.totalActual);
    return { d, paguCents, thisAlloc, otherCents, usedCents, roomCents: paguCents - otherCents };
  });
  const totalPaguCents = units.reduce((s, u) => s + u.paguCents, 0n);
  const proposal = proposeByDrauk(
    danaCents,
    units.map((u) => ({ key: u.d.id, paguCents: u.paguCents, roomCents: u.roomCents > 0n ? u.roomCents : 0n }))
  );
  const allocatedCents = units.reduce((s, u) => s + (u.thisAlloc ? toCents(u.thisAlloc.amount) : 0n), 0n);
  return { drauks, units, totalPaguCents, proposal, danaCents, allocatedCents };
}

const money = (c: bigint) => Number(fromCents(c));

// -------------------------------------------------------------
// GET: dana block grant yang sudah dikonfirmasi, DRAUK tahunnya, dan pembagian per unit
// -------------------------------------------------------------
blockGrantAllocationRouter.get('/', requirePermission('allocation:view'), async (req, res, next) => {
  try {
    const user = req.user!;
    const unitScoped = Boolean(user.businessUnitId) && !GLOBAL_ROLES.includes(user.roleCode);

    const grants = await prisma.blockGrant.findMany({
      where: { status: BG_STATUS.DISETUJUI },
      orderBy: [{ fiscalYear: 'desc' }, { receivedDate: 'desc' }],
    });

    const data = [];
    for (const g of grants) {
      const s = await buildSummary(prisma, g);
      const units = s.units
        .filter((u) => !unitScoped || u.d.businessUnitId === user.businessUnitId)
        .map((u) => ({
          budgetId: u.d.id,
          docNumber: u.d.docNumber,
          businessUnit: u.d.businessUnit,
          pagu: money(u.paguCents),
          share: s.totalPaguCents > 0n ? Number((u.paguCents * 10000n) / s.totalPaguCents) / 100 : 0,
          receivedOther: money(u.otherCents),
          room: money(u.roomCents > 0n ? u.roomCents : 0n),
          used: money(u.usedCents),
          proposed: money(s.proposal.get(u.d.id) ?? 0n),
          allocated: u.thisAlloc ? toNumber(u.thisAlloc.amount) : null,
        }));
      data.push({
        id: g.id,
        code: g.code,
        fiscalYear: g.fiscalYear,
        stage: g.stage,
        receivedDate: g.receivedDate.toISOString().slice(0, 10),
        // Manager Unit hanya melihat bagian unitnya, bukan total dana PMO.
        amount: unitScoped ? null : money(s.danaCents),
        allocated: unitScoped ? null : money(s.allocatedCents),
        remaining: unitScoped ? null : money(s.danaCents - s.allocatedCents),
        isAllocated: s.units.some((u) => u.thisAlloc),
        drauk: {
          available: s.drauks.length > 0,
          totalPagu: unitScoped ? null : money(s.totalPaguCents),
          units,
        },
      });
    }

    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// POST: Bendahara menyimpan pembagian dana satu block grant ke unit-unit
// -------------------------------------------------------------
const allocateSchema = z.object({
  blockGrantId: z.string().min(1, 'Pilih block grant.'),
  note: z.string().trim().max(1000).optional(),
  allocations: z
    .array(z.object({ budgetId: z.string().min(1), amount: z.number().min(0, 'Nominal tidak boleh negatif.') }))
    .min(1, 'Isi alokasi minimal satu unit.'),
});

blockGrantAllocationRouter.post('/', requirePermission('allocation:create'), async (req, res, next) => {
  try {
    const parsed = allocateSchema.parse(req.body);
    const user = req.user!;
    if (new Set(parsed.allocations.map((a) => a.budgetId)).size !== parsed.allocations.length) {
      throw new AppError(400, 'DUPLICATE_UNIT', 'Satu unit hanya boleh muncul sekali.');
    }

    const changed = await prisma.$transaction(async (tx) => {
      // Kunci baris block grant supaya dua penyimpanan bersamaan tidak bisa melewati batas dana.
      await tx.$queryRaw`SELECT id FROM "BlockGrant" WHERE id = ${parsed.blockGrantId} FOR UPDATE`;
      const bg = await tx.blockGrant.findUnique({ where: { id: parsed.blockGrantId } });
      if (!bg) throw new AppError(404, 'BLOCK_GRANT_NOT_FOUND', 'Block grant tidak ditemukan.');
      if (bg.status !== BG_STATUS.DISETUJUI) {
        throw new AppError(409, 'BLOCK_GRANT_NOT_CONFIRMED', `Block grant ${bg.code} belum dikonfirmasi GM PMO, jadi belum bisa dialokasikan.`);
      }

      const s = await buildSummary(tx, bg);
      if (s.drauks.length === 0) {
        throw new AppError(409, 'DRAUK_NOT_FOUND', `DRAUK ${bg.fiscalYear} belum diimpor. Impor DRAUK unit dulu sebelum membagi dana.`);
      }

      let totalCents = 0n;
      const plan = parsed.allocations.map((a) => {
        const u = s.units.find((x) => x.d.id === a.budgetId);
        if (!u) throw new AppError(400, 'NOT_DRAUK', `Dokumen yang dipilih bukan DRAUK ${bg.fiscalYear}.`);
        const amountCents = toCents(a.amount);
        totalCents += amountCents;
        const unitName = u.d.businessUnit.name;
        if (amountCents > u.roomCents) {
          throw new AppError(
            409,
            'ALLOCATION_EXCEEDS_DRAUK',
            `Alokasi ${unitName} melebihi pagu DRAUK. Sisa pagu yang belum diterima Rp ${money(u.roomCents > 0n ? u.roomCents : 0n).toLocaleString('id-ID')}.`
          );
        }
        if (u.otherCents + amountCents < u.usedCents) {
          throw new AppError(
            409,
            'ALLOCATION_BELOW_USED',
            `Dana ${unitName} sudah terpakai Rp ${money(u.usedCents).toLocaleString('id-ID')}, jadi alokasinya tidak bisa dikurangi sebanyak itu.`
          );
        }
        return { u, amountCents, proposedCents: s.proposal.get(u.d.id) ?? 0n };
      });

      // Unit yang tidak dikirim tetap memakai alokasi lamanya.
      const untouched = s.units.filter((u) => u.thisAlloc && !plan.some((p) => p.u.d.id === u.d.id));
      totalCents += untouched.reduce((sum, u) => sum + toCents(u.thisAlloc!.amount), 0n);
      if (totalCents > s.danaCents) {
        throw new AppError(
          409,
          'ALLOCATION_EXCEEDS_BLOCK_GRANT',
          `Total alokasi Rp ${money(totalCents).toLocaleString('id-ID')} melebihi dana ${bg.code} Rp ${money(s.danaCents).toLocaleString('id-ID')}.`
        );
      }

      const results: { unitId: string; unitCode: string; budgetId: string; amountCents: bigint; changed: boolean }[] = [];
      for (const p of plan) {
        const before = p.u.thisAlloc ? toCents(p.u.thisAlloc.amount) : null;
        if (before === p.amountCents) continue;
        if (p.amountCents === 0n && before === null) continue;
        await tx.budgetAllocation.upsert({
          where: { blockGrantId_budgetId: { blockGrantId: bg.id, budgetId: p.u.d.id } },
          create: {
            blockGrantId: bg.id,
            budgetId: p.u.d.id,
            amount: fromCents(p.amountCents),
            proposedAmount: fromCents(p.proposedCents),
            note: parsed.note || null,
            createdById: user.userId,
            createdByName: user.fullName,
          },
          update: {
            amount: fromCents(p.amountCents),
            note: parsed.note || null,
            updatedById: user.userId,
            updatedByName: user.fullName,
          },
        });
        await recordAuditLog(
          {
            actorId: user.userId,
            actorName: user.fullName,
            actorRole: user.roleCode,
            action: before === null ? 'BUDGET_ALLOCATED_FROM_BLOCK_GRANT' : 'BUDGET_ALLOCATION_CHANGED',
            module: 'BUDGET',
            entityType: 'Budget',
            entityId: p.u.d.id,
            entityCode: p.u.d.docNumber,
            summary: `Alokasi ${bg.code} untuk ${p.u.d.businessUnit.name}: Rp ${money(p.amountCents).toLocaleString('id-ID')} (usulan DRAUK Rp ${money(p.proposedCents).toLocaleString('id-ID')})`,
            beforeData: before === null ? undefined : { amount: fromCents(before) },
            afterData: { blockGrantCode: bg.code, amount: fromCents(p.amountCents), proposed: fromCents(p.proposedCents) },
            requestId: req.requestId,
          },
          tx as any
        );
        results.push({ unitId: p.u.d.businessUnitId, unitCode: p.u.d.businessUnit.code, budgetId: p.u.d.id, amountCents: p.amountCents, changed: true });
      }

      for (const r of results) {
        if (r.amountCents === 0n) continue;
        const managers = await tx.user.findMany({
          where: { roleCode: 'UNIT_MANAGER', businessUnitId: r.unitId, isActive: true },
          select: { id: true },
        });
        for (const m of managers) {
          await pushNotification(tx, {
            userId: m.id,
            category: 'SYSTEM_INFO',
            title: `Dana ${bg.stage} ${bg.fiscalYear} untuk ${r.unitCode}`,
            message: compactParts([formatIdrCompact(money(r.amountCents)), `Sesuai DRAUK`, `Dialokasikan ${shortActorName(user.fullName)}`]),
            severity: 'INFO',
            targetUrl: '/budgets',
            entityType: 'Budget',
            entityId: r.budgetId,
            supersedePending: true,
          });
        }
      }
      return results.length;
    });

    res.status(201).json({ success: true, data: { changed }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});
