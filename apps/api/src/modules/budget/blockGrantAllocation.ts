import { Router } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents, toNumber } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { pushNotification, resolveEntityNotifications, formatIdrCompact, compactParts, shortActorName } from '../../shared/notifications.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { STATUS as BG_STATUS } from '../blockgrant/shared.js';
import { draukForYear } from './drauk.js';

/**
 * FIN-24 Alokasi Budget Unit, mengikuti DRAUK.
 * Dana block grant satu triwulan yang sudah dikonfirmasi GM PMO dibagi ke unit mengikuti Prognosis TW di DRAUK (RKATU).
 * Contoh: block grant "Triwulan 1" diusulkan sebesar Prognosis TW I tiap unit. Kalau dana kurang dari total prognosis,
 * dibagi sebanding prognosisnya. Kekurangan triwulan sebelumnya ikut ditagihkan di triwulan berikutnya, karena target
 * dihitung kumulatif (TW I sampai triwulan ini, dikurangi yang sudah diterima). Block grant tanpa triwulan (misalnya
 * "Tambahan") atau DRAUK tanpa prognosis memakai porsi pagu setahun.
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

const hasPermission = (u: { permissions?: string[] }, p: string) => Boolean(u.permissions?.includes('*') || u.permissions?.includes(p));
const sumCents = (xs: { amount: Prisma.Decimal }[]) => xs.reduce((s, x) => s + toCents(x.amount), 0n);

export const UNIT_STATUS = { MENUNGGU: 'MENUNGGU', DITERIMA: 'DITERIMA', DIKEMBALIKAN: 'DIKEMBALIKAN' } as const;

/**
 * Total dana block grant yang sudah diterima satu dokumen DRAUK, setelah dicek dan diterima Manager Unit.
 * Batas pengajuan cost unit (FIN-25).
 */
export async function releasedCentsForBudget(db: Db, budgetId: string, opts: { includeUnchecked?: boolean } = {}): Promise<bigint> {
  const where: Prisma.BudgetAllocationWhereInput = opts.includeUnchecked ? { budgetId } : { budgetId, unitStatus: UNIT_STATUS.DITERIMA };
  return sumCents(await db.budgetAllocation.findMany({ where, select: { amount: true } }));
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

/** Triwulan dari nama tahap block grant: "Triwulan 1", "TW II", "Q3", "Termin 4". Null kalau tidak ada. */
export function quarterOfStage(stage: string): 1 | 2 | 3 | 4 | null {
  const m = /(?:triwulan|tw|q|termin|tahap)\s*-?\s*(IV|I{1,3}|[1-4])\b/i.exec(stage);
  if (!m) return null;
  const v = m[1].toUpperCase();
  const n = ({ I: 1, II: 2, III: 3, IV: 4 } as Record<string, number>)[v] ?? Number(v);
  return n >= 1 && n <= 4 ? (n as 1 | 2 | 3 | 4) : null;
}

async function buildSummary(db: Db, bg: { id: string; code: string; fiscalYear: number; amount: Prisma.Decimal; stage: string }) {
  const drauks = await draukForYear(db, bg.fiscalYear);
  const danaCents = toCents(bg.amount);
  const quarter = quarterOfStage(bg.stage);
  // Prognosis TW I-IV tiap DRAUK, dijumlah dari pos-posnya (hasil impor RKATU).
  const tw = await db.budgetLine.groupBy({
    by: ['budgetId'],
    where: { budgetId: { in: drauks.map((d) => d.id) } },
    _sum: { prognosisTw1: true, prognosisTw2: true, prognosisTw3: true, prognosisTw4: true },
  });
  const twOf = new Map(
    tw.map((t) => [
      t.budgetId,
      [t._sum.prognosisTw1, t._sum.prognosisTw2, t._sum.prognosisTw3, t._sum.prognosisTw4].map((x) => (x ? toCents(x) : 0n)),
    ])
  );
  const hasPrognosis = [...twOf.values()].some((xs) => xs.some((x) => x > 0n));
  const basis: 'PROGNOSIS_TW' | 'PAGU' = quarter && hasPrognosis ? 'PROGNOSIS_TW' : 'PAGU';
  const units = drauks.map((d) => {
    const paguCents = toCents(d.totalAllocated);
    const thisAlloc = d.allocations.find((a) => a.blockGrantId === bg.id);
    const otherCents = sumCents(d.allocations.filter((a) => a.blockGrantId !== bg.id));
    const usedCents = toCents(d.totalCommitted) + toCents(d.totalActual);
    const twCents = twOf.get(d.id) ?? [0n, 0n, 0n, 0n];
    const prognosisCents = quarter ? twCents[quarter - 1] : 0n;
    // Target kumulatif: prognosis TW I sampai triwulan ini, dikurangi dana block grant lain yang sudah dibagi ke unit.
    const cumulative = quarter ? twCents.slice(0, quarter).reduce((a, b) => a + b, 0n) : 0n;
    const targetCents = cumulative > otherCents ? cumulative - otherCents : 0n;
    return { d, paguCents, thisAlloc, otherCents, usedCents, roomCents: paguCents - otherCents, prognosisCents, targetCents };
  });
  const totalPaguCents = units.reduce((s, u) => s + u.paguCents, 0n);
  const room = (u: (typeof units)[number]) => (u.roomCents > 0n ? u.roomCents : 0n);
  const proposal =
    basis === 'PROGNOSIS_TW'
      ? // Dana dibagi sebanding target, dan tiap unit paling banyak sebesar targetnya. Sisa dana tidak dibagi otomatis.
        proposeByDrauk(
          danaCents,
          units.map((u) => ({ key: u.d.id, paguCents: u.targetCents, roomCents: u.targetCents < room(u) ? u.targetCents : room(u) }))
        )
      : proposeByDrauk(
          danaCents,
          units.map((u) => ({ key: u.d.id, paguCents: u.paguCents, roomCents: room(u) }))
        );
  const totalTargetCents = units.reduce((s, u) => s + u.targetCents, 0n);
  const allocatedCents = units.reduce((s, u) => s + (u.thisAlloc ? toCents(u.thisAlloc.amount) : 0n), 0n);
  return { drauks, units, totalPaguCents, proposal, danaCents, allocatedCents, quarter, basis, totalTargetCents };
}

const money = (c: bigint) => Number(fromCents(c));

function allocatableCents(s: Awaited<ReturnType<typeof buildSummary>>): bigint {
  const left = s.danaCents - s.allocatedCents;
  if (left <= 0n) return 0n;
  const headroom = s.units.reduce((sum, u) => {
    const room = u.roomCents - (u.thisAlloc ? toCents(u.thisAlloc.amount) : 0n);
    return sum + (room > 0n ? room : 0n);
  }, 0n);
  return left < headroom ? left : headroom;
}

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
          // Prognosis triwulan block grant ini menurut DRAUK, dan target setelah memperhitungkan triwulan sebelumnya.
          prognosisTw: s.quarter ? money(u.prognosisCents) : null,
          target: s.basis === 'PROGNOSIS_TW' ? money(u.targetCents) : null,
          proposed: money(s.proposal.get(u.d.id) ?? 0n),
          allocated: u.thisAlloc ? toNumber(u.thisAlloc.amount) : null,
          allocationId: u.thisAlloc?.id ?? null,
          unitStatus: u.thisAlloc?.unitStatus ?? null,
          unitNote: u.thisAlloc?.unitNote ?? null,
          unitDecidedByName: u.thisAlloc?.unitDecidedByName ?? null,
          // Manager Unit unit ini bisa menerima atau mengembalikan alokasi yang menunggu dicek.
          canDecide:
            u.thisAlloc?.unitStatus === UNIT_STATUS.MENUNGGU &&
            toCents(u.thisAlloc.amount) > 0n &&
            hasPermission(user, 'allocation:view') &&
            Boolean(user.businessUnitId) &&
            user.businessUnitId === u.d.businessUnitId,
        }));
      data.push({
        id: g.id,
        code: g.code,
        fiscalYear: g.fiscalYear,
        stage: g.stage,
        quarter: s.quarter,
        basis: s.basis,
        totalTarget: unitScoped || s.basis !== 'PROGNOSIS_TW' ? null : money(s.totalTargetCents),
        receivedDate: g.receivedDate.toISOString().slice(0, 10),
        // Manager Unit hanya melihat bagian unitnya, bukan total dana PMO.
        amount: unitScoped ? null : money(s.danaCents),
        allocated: unitScoped ? null : money(s.allocatedCents),
        remaining: unitScoped ? null : money(s.danaCents - s.allocatedCents),
        // Yang masih benar-benar bisa dibagi: sisa dana, dibatasi ruang pagu DRAUK unit yang belum penuh.
        // Sisa di atas itu tidak bisa dibagi sampai pagu DRAUK ditambah.
        allocatable: unitScoped ? null : money(allocatableCents(s)),
        isAllocated: s.units.some((u) => u.thisAlloc),
        returnedCount: unitScoped ? 0 : s.units.filter((u) => u.thisAlloc?.unitStatus === UNIT_STATUS.DIKEMBALIKAN).length,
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
        // Alokasi yang dikembalikan Manager Unit tetap dikirim ulang meski nominalnya sama.
        if (before === p.amountCents && p.u.thisAlloc?.unitStatus !== UNIT_STATUS.DIKEMBALIKAN) continue;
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
            // Nominal berubah: Manager Unit mengecek ulang.
            unitStatus: UNIT_STATUS.MENUNGGU,
            unitNote: null,
            unitDecidedById: null,
            unitDecidedByName: null,
            unitDecidedAt: null,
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

      await tx.notification.updateMany({
        where: { entityType: 'BlockGrant', entityId: bg.id, roleCode: 'BENDAHARA', category: 'REVISION_REQUIRED', isRead: false },
        data: { isRead: true },
      });

      for (const r of results) {
        if (r.amountCents === 0n) continue;
        const managers = await tx.user.findMany({
          where: { roleCode: 'UNIT_MANAGER', businessUnitId: r.unitId, isActive: true },
          select: { id: true },
        });
        for (const m of managers) {
          await pushNotification(tx, {
            userId: m.id,
            category: 'APPROVAL_REQUIRED',
            title: `Cek dana ${bg.stage} ${bg.fiscalYear} untuk ${r.unitCode}`,
            message: compactParts([formatIdrCompact(money(r.amountCents)), 'Terima atau kembalikan ke Bendahara', `Dialokasikan ${shortActorName(user.fullName)}`]),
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

// -------------------------------------------------------------
// POST /:allocationId/accept | /:allocationId/return
// Manager Unit mengecek alokasi untuk unitnya. Kalau tidak sesuai, dikembalikan ke Bendahara dengan catatan.
// -------------------------------------------------------------
const unitDecisionSchema = z.object({ note: z.string().trim().max(1000).optional() });

for (const kind of ['accept', 'return'] as const) {
  blockGrantAllocationRouter.post(`/:allocationId/${kind}`, requirePermission('allocation:view'), async (req, res, next) => {
    try {
      const user = req.user!;
      const { note } = unitDecisionSchema.parse(req.body ?? {});
      if (kind === 'return' && (!note || note.length < 5)) {
        throw new AppError(400, 'NOTE_REQUIRED', 'Tulis apa yang tidak sesuai, minimal 5 karakter.');
      }
      const result = await prisma.$transaction(async (tx) => {
        const alloc = await tx.budgetAllocation.findUnique({
          where: { id: req.params.allocationId },
          include: { budget: { include: { businessUnit: { select: { code: true, name: true } } } }, blockGrant: true },
        });
        if (!alloc) throw new AppError(404, 'ALLOCATION_NOT_FOUND', 'Alokasi tidak ditemukan.');
        if (!user.businessUnitId || user.businessUnitId !== alloc.budget.businessUnitId) {
          throw new AppError(403, 'CROSS_UNIT_FORBIDDEN', 'Hanya Manager Unit dari unit ini yang bisa mengecek alokasinya.');
        }
        if (alloc.unitStatus !== UNIT_STATUS.MENUNGGU) {
          throw new AppError(409, 'INVALID_STATE', 'Alokasi ini sudah dicek. Muat ulang halaman.');
        }
        const status = kind === 'accept' ? UNIT_STATUS.DITERIMA : UNIT_STATUS.DIKEMBALIKAN;
        const updated = await tx.budgetAllocation.update({
          where: { id: alloc.id },
          data: { unitStatus: status, unitNote: note || null, unitDecidedById: user.userId, unitDecidedByName: user.fullName, unitDecidedAt: new Date() },
        });
        const amount = `Rp ${toNumber(alloc.amount).toLocaleString('id-ID')}`;
        await recordAuditLog(
          {
            actorId: user.userId,
            actorName: user.fullName,
            actorRole: user.roleCode,
            action: kind === 'accept' ? 'BUDGET_ALLOCATION_ACCEPTED' : 'BUDGET_ALLOCATION_RETURNED',
            module: 'BUDGET',
            entityType: 'Budget',
            entityId: alloc.budgetId,
            entityCode: alloc.budget.docNumber,
            summary:
              kind === 'accept'
                ? `Menerima alokasi ${alloc.blockGrant.code} untuk ${alloc.budget.businessUnit.name}: ${amount}`
                : `Mengembalikan alokasi ${alloc.blockGrant.code} untuk ${alloc.budget.businessUnit.name} ke Bendahara: ${note}`,
            requestId: req.requestId,
          },
          tx as any
        );
        await resolveEntityNotifications(tx, 'Budget', alloc.budgetId);
        if (kind === 'return') {
          await pushNotification(tx, {
            roleCode: 'BENDAHARA',
            category: 'REVISION_REQUIRED',
            title: `Alokasi ${alloc.budget.businessUnit.code} dikembalikan`,
            message: compactParts([`${alloc.blockGrant.stage} ${alloc.blockGrant.fiscalYear}`, amount, note ?? null, `Oleh ${shortActorName(user.fullName)}`]),
            severity: 'WARNING',
            targetUrl: `/budgets?allocate=${alloc.blockGrantId}`,
            entityType: 'BlockGrant',
            entityId: alloc.blockGrantId,
          });
        }
        return updated;
      });
      res.json({ success: true, data: { id: result.id, unitStatus: result.unitStatus }, meta: { requestId: req.requestId } });
    } catch (err) {
      next(err);
    }
  });
}
