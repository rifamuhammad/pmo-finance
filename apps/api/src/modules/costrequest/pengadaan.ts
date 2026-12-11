import { shiftInclude, serializeSpecial } from './khusus.js';
import { Router } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents, mulMoney } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { AppError, requireAuth, requirePermission, enforceSeparationOfDuties, isSelfApprovalAllowed } from '../../middleware/auth.js';
import { CR_STATUS, ENTITY_TYPE, TRANSITIONS, type CrAction, canActAsStageRole, fundProblems, hasPermission, transitionCostRequest } from './flow.js';
import { loadOrThrow, requireView, serialize } from './routes.js';
import { PPH_TYPE_KEYS, PRICE_BASES, PRICE_BASIS_KEYS, SPEND_TYPE_KEYS, SPEND_TYPES, autoTax, basisOf, computeTax, defaultBasis, guessSpendType, serializeTax, spreadCents, type PriceBasis } from './pajak.js';

/**
 * FIN-26 Pengadaan, di atas alur Pengajuan Cost (flow.ts):
 *
 *   Purchasing ─► Cost Control ─► Manager Keuangan ─► GM PMO ─► (Bendahara, FIN-27)
 *
 * - Purchasing mencatat penawaran minimal 3 vendor dari master vendor, memilih satu vendor, dan mengisi harga final
 *   tiap item. Total harga final harus sama dengan penawaran vendor terpilih dan tetap dalam dana unit.
 * - Cost Control menerima atau mengembalikan ke Purchasing.
 * - Manager Keuangan lalu GM PMO menyetujui berurutan. Keduanya bisa mengembalikan ke Purchasing atau menolak.
 *   Saat GM mengesahkan, dana yang dipesan menjadi komitmen DRAUK.
 *
 * Semua perpindahan status lewat transitionCostRequest() supaya aturan izin, pemisahan tugas, dan dana tetap satu.
 */
export const pengadaanRouter = Router();
pengadaanRouter.use(requireAuth);

export const MIN_VENDORS = 3;
const MODULE = 'COST_REQUEST';

type User = NonNullable<Express.Request['user']>;
type Db = Prisma.TransactionClient | typeof prisma;
const rp = (c: bigint) => `Rp ${Number(fromCents(c)).toLocaleString('id-ID')}`;

// -------------------------------------------------------------
// Validasi input
// -------------------------------------------------------------
const idParam = z.object({ id: z.string().uuid('ID pengajuan tidak valid.') });
const moneyString = z
  .string()
  .trim()
  .regex(/^\d{1,13}(\.\d{1,2})?$/, 'Nominal harus angka dengan maksimal 2 angka di belakang koma.')
  .refine((v) => toCents(v) > 0n, 'Nominal harus lebih dari 0.');

const saveSchema = z
  .object({
    quotations: z
      .array(
        z
          .object({
            vendorId: z.string().uuid('Vendor tidak valid.'),
            quotationNumber: z.string().trim().max(60).optional(),
            totalAmount: moneyString,
            deliveryDays: z.number().int().min(0).max(365).optional(),
            notes: z.string().trim().max(500).optional(),
          })
          .strict()
      )
      .max(10, 'Maksimal 10 penawaran.')
      .refine((qs) => new Set(qs.map((q) => q.vendorId)).size === qs.length, 'Satu vendor hanya boleh punya satu penawaran.'),
    selectedVendorId: z.string().uuid('Vendor tidak valid.').nullable(),
    selectionReason: z.string().trim().max(1000).optional(),
    items: z.array(z.object({ id: z.string().uuid(), unitPrice: moneyString }).strict()).min(1).max(100),
    // FIN-51: termin bayar vendor dalam hari. Kalau tidak dikirim, nilai sebelumnya dipakai.
    paymentTermDays: z.number().int('Termin bayar harus bilangan bulat.').min(0, 'Termin bayar tidak boleh negatif.').max(180, 'Termin bayar maksimal 180 hari.').optional(),
    // Pajak otomatis dari jenis belanja dan status PKP vendor. Kalau tidak dikirim, isian sebelumnya dipakai lagi.
    spendType: z.enum(SPEND_TYPE_KEYS, { errorMap: () => ({ message: 'Pilih jenis belanja.' }) }).nullable().optional(),
    // Ubah pajak manual: hanya kalau hasil otomatis tidak sesuai dokumen vendor. Wajib alasan, dicatat di audit.
    taxManual: z.boolean().optional(),
    taxManualReason: z.string().trim().max(500).optional(),
    // Dasar harga vendor dan siapa yang menanggung PPh. null = ikut default dari status PKP vendor.
    priceBasis: z.enum(PRICE_BASIS_KEYS, { errorMap: () => ({ message: 'Pilih dasar harga vendor.' }) }).nullable().optional(),
    pphBorne: z.boolean().optional(),
    // FIN-49: isian pajak, hanya dipakai saat taxManual = true.
    tax: z
      .object({
        ppnIncluded: z.boolean(),
        pphType: z.enum(PPH_TYPE_KEYS, { errorMap: () => ({ message: 'Pilih jenis PPh, atau Tanpa PPh.' }) }),
        pphRate: z
          .string()
          .trim()
          .regex(/^\d{1,2}(\.\d{1,2})?$/, 'Tarif PPh berupa persen, maksimal 2 angka di belakang koma.'),
      })
      .strict()
      .refine((t) => t.pphType === 'NONE' || Number(t.pphRate) > 0, { message: 'Isi tarif PPh lebih dari 0%.', path: ['pphRate'] })
      .optional(),
  })
  .strict();

const noteSchema = z.object({ note: z.string().trim().max(1000).optional() }).strict();

// -------------------------------------------------------------
// Bantuan
// -------------------------------------------------------------
const procurementInclude = {
  items: { include: { budgetLine: { select: { id: true, description: true } } } },
  shifts: shiftInclude,
  quotations: {
    include: { vendor: { select: { id: true, code: true, name: true, status: true, hasConflictOfInterest: true, isPkp: true } } },
    orderBy: { totalAmount: 'asc' },
  },
  selectedVendor: { select: { id: true, code: true, name: true } },
} satisfies Prisma.CostRequestInclude;
type CrProcurement = Prisma.CostRequestGetPayload<{ include: typeof procurementInclude }>;

/** Hal yang belum terpenuhi sebelum Purchasing bisa meneruskan ke Cost Control. Kosong kalau lengkap. */
export function procurementProblems(cr: CrProcurement): string[] {
  const problems: string[] = [];
  const quotes = cr.quotations;
  if (quotes.length < MIN_VENDORS) problems.push(`Butuh penawaran minimal ${MIN_VENDORS} vendor berbeda, baru ada ${quotes.length}.`);
  for (const q of quotes) {
    if (q.vendor.status !== 'ACTIVE') problems.push(`Vendor ${q.vendor.name} tidak aktif lagi. Ganti dengan vendor aktif.`);
  }
  const selected = quotes.find((q) => q.vendorId === cr.selectedVendorId);
  if (cr.pphType === null && cr.selectedVendorId) problems.push(cr.taxManual ? 'Isi pajak manual: PPN dan jenis PPh.' : 'Pajak belum terhitung. Simpan ulang data pengadaan.');
  if (cr.taxManual && (cr.taxManualReason?.trim().length ?? 0) < 10) problems.push('Pajak diubah manual. Tulis alasannya, minimal 10 karakter.');
  if (!cr.selectedVendorId || !selected) {
    problems.push('Pilih vendor dari daftar penawaran.');
    return problems;
  }
  if (selected.vendor.hasConflictOfInterest) problems.push(`Vendor ${selected.vendor.name} tercatat punya konflik kepentingan, tidak bisa dipilih.`);
  // Dibandingkan dengan penawaran: harga vendor, bukan beban PMO yang sudah termasuk pajak tambahan.
  const finalTotal = cr.items.reduce((s, i) => s + toCents(i.priceAmount ?? i.totalAmount), 0n);
  const quoteTotal = toCents(selected.totalAmount);
  // Harga final boleh sama atau lebih rendah dari penawaran (hasil negosiasi). Lebih tinggi tidak boleh.
  if (finalTotal > quoteTotal) {
    problems.push(
      `Total harga final ${rp(finalTotal)} melebihi penawaran ${selected.vendor.name} ${rp(quoteTotal)}. Harga final boleh sama atau lebih rendah dari penawaran.`
    );
  }
  const lowest = quotes.reduce((min, q) => (toCents(q.totalAmount) < min ? toCents(q.totalAmount) : min), quoteTotal);
  if (quoteTotal > lowest && (cr.selectionReason?.trim().length ?? 0) < 10) {
    problems.push('Vendor terpilih bukan penawaran termurah. Tulis alasan memilihnya, minimal 10 karakter.');
  }
  return problems;
}

async function loadProcurement(db: Db, id: string) {
  const cr = await db.costRequest.findUnique({ where: { id }, include: procurementInclude });
  if (!cr) throw new AppError(404, 'COST_REQUEST_NOT_FOUND', 'Pengajuan tidak ditemukan.');
  return cr;
}

/** Aksi yang bisa dijalankan user ini di tahap sekarang. */
function stageActions(cr: { status: string; createdById: string }, user: User) {
  // Pemisahan tugas: pembuat tidak memproses pengajuannya sendiri, kecuali di dev (ALLOW_SELF_APPROVAL).
  const blockedAsCreator = cr.createdById === user.userId && !isSelfApprovalAllowed();
  const can = (a: CrAction) =>
    !blockedAsCreator && TRANSITIONS[a].from.includes(cr.status) && hasPermission(user, TRANSITIONS[a].permission) && canActAsStageRole(user, a);
  return {
    canEditProcurement: can('procure_submit') && hasPermission(user, 'procurement:create'),
    canSubmitProcurement: can('procure_submit'),
    canReturnToStaff: can('procure_return'),
    canControl: can('cc_accept'),
    canFinanceApprove: can('fm_approve'),
    canRatify: can('gm_ratify'),
  };
}

function serializeProcurement(cr: CrProcurement, user: User) {
  const lowest = cr.quotations.length ? cr.quotations.reduce((m, q) => (toCents(q.totalAmount) < m ? toCents(q.totalAmount) : m), toCents(cr.quotations[0].totalAmount)) : null;
  return {
    id: cr.id,
    status: cr.status,
    minVendors: MIN_VENDORS,
    totalAmount: Number(cr.totalAmount),
    estimatedAmount: Number(cr.estimatedAmount),
    // FIN-52
    ...serializeSpecial(cr),
    selectedVendorId: cr.selectedVendorId,
    selectedVendor: cr.selectedVendor,
    selectionReason: cr.selectionReason,
    quotations: cr.quotations.map((q) => ({
      id: q.id,
      vendorId: q.vendorId,
      vendor: q.vendor,
      quotationNumber: q.quotationNumber,
      totalAmount: Number(q.totalAmount),
      deliveryDays: q.deliveryDays,
      notes: q.notes,
      isLowest: lowest !== null && toCents(q.totalAmount) === lowest,
      isSelected: q.vendorId === cr.selectedVendorId,
    })),
    items: cr.items.map((i) => ({
      id: i.id,
      name: i.name,
      budgetLine: i.budgetLine,
      quantity: Number(i.quantity),
      unit: i.unit,
      unitPrice: Number(i.unitPrice),
      priceAmount: Number(i.priceAmount ?? i.totalAmount),
      totalAmount: Number(i.totalAmount),
    })),
    tax: serializeTax(cr, cr.quotations.find((q) => q.vendorId === cr.selectedVendorId)?.vendor.isPkp ?? null),
    paymentTermDays: cr.paymentTermDays,
    problems: cr.status === CR_STATUS.DISETUJUI_UNIT ? procurementProblems(cr) : [],
    actions: stageActions(cr, user),
  };
}

async function audit(db: Db, user: User, requestId: string | undefined, cr: { id: string; docNumber: string }, action: string, summary: string, beforeData: unknown, afterData: unknown) {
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
      beforeData: beforeData as any,
      afterData: afterData as any,
      requestId,
    },
    db as any
  );
}

// -------------------------------------------------------------
// Rute
// -------------------------------------------------------------

/** Data pengadaan satu pengajuan: penawaran vendor, vendor terpilih, harga final, dan aksi yang tersedia. */
pengadaanRouter.get('/:id/pengadaan', requireView, async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    await loadOrThrow(prisma, id, user);
    const cr = await loadProcurement(prisma, id);
    res.json({ success: true, data: serializeProcurement(cr, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Purchasing menyimpan penawaran vendor, vendor terpilih, dan harga final. Belum meneruskan ke Cost Control. */
pengadaanRouter.put('/:id/pengadaan', requirePermission('procurement:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const body = saveSchema.parse(req.body);
    await loadOrThrow(prisma, id, user);

    await prisma.$transaction(async (tx) => {
      // Kunci DRAUK seperti di flow.ts, supaya harga final dan persetujuan lain tidak bersamaan melewati dana unit.
      const head = await tx.costRequest.findUniqueOrThrow({ where: { id }, select: { budgetId: true } });
      await tx.$queryRaw`SELECT id FROM "Budget" WHERE id = ${head.budgetId} FOR UPDATE`;
      const cr = await loadProcurement(tx, id);
      if (cr.status !== CR_STATUS.DISETUJUI_UNIT) {
        throw new AppError(409, 'INVALID_STATE', 'Pengajuan ini tidak sedang di tahap Purchasing. Muat ulang halaman.');
      }
      enforceSeparationOfDuties(cr.createdById, user.userId);

      // Vendor harus dari master vendor dan aktif.
      const vendorIds = body.quotations.map((q) => q.vendorId);
      const vendors = await tx.vendor.findMany({ where: { id: { in: vendorIds } }, select: { id: true, name: true, status: true, hasConflictOfInterest: true } });
      for (const vid of vendorIds) {
        const v = vendors.find((x) => x.id === vid);
        if (!v) throw new AppError(400, 'VENDOR_NOT_FOUND', 'Ada vendor yang tidak terdaftar di master vendor.');
        if (v.status !== 'ACTIVE') throw new AppError(400, 'VENDOR_NOT_ACTIVE', `Vendor ${v.name} tidak aktif.`);
      }
      if (body.selectedVendorId) {
        const sel = vendors.find((v) => v.id === body.selectedVendorId);
        if (!sel) throw new AppError(400, 'SELECTED_VENDOR_NOT_QUOTED', 'Vendor terpilih harus salah satu vendor yang memberi penawaran.');
        if (sel.hasConflictOfInterest) throw new AppError(400, 'VENDOR_CONFLICT_OF_INTEREST', `Vendor ${sel.name} tercatat punya konflik kepentingan, tidak bisa dipilih.`);
      }

      // Harga final per item. Daftar item harus sama persis dengan item pengajuan.
      const prices = new Map(body.items.map((i) => [i.id, i.unitPrice]));
      if (prices.size !== body.items.length || prices.size !== cr.items.length || cr.items.some((i) => !prices.has(i.id))) {
        throw new AppError(400, 'ITEMS_MISMATCH', 'Isi harga final untuk semua item pengajuan.');
      }
      const finalItems = cr.items.map((i) => {
        const unitPrice = fromCents(toCents(prices.get(i.id)!));
        return { id: i.id, budgetLineId: i.budgetLineId, unitPrice, totalAmount: mulMoney(unitPrice, i.quantity) };
      });
      const totalCents = finalItems.reduce((s, i) => s + toCents(i.totalAmount), 0n);


      // Pajak: default dihitung otomatis dari jenis belanja dan status PKP vendor terpilih.
      // Purchasing boleh mengubah manual, tapi wajib menulis alasan dan Manager Keuangan melihat tandanya.
      const vendor = body.selectedVendorId
        ? await tx.vendor.findUnique({ where: { id: body.selectedVendorId }, select: { isPkp: true, category: true } })
        : null;
      // Jenis belanja yang tidak dipilih Purchasing ditebak sistem, jadi pajak selalu langsung terhitung.
      const spendType =
        (body.spendType !== undefined ? body.spendType : cr.spendType) ??
        guessSpendType([
          ...cr.items.map((i) => ({ from: 'item', text: i.name })),
          { from: 'vendor', text: vendor?.category },
        ]).type;
      const taxManual = body.taxManual ?? cr.taxManual;
      const taxManualReason = taxManual ? (body.taxManualReason ?? cr.taxManualReason ?? '').trim() || null : null;
      // Dasar harga: pilihan Purchasing, atau default dari status PKP vendor terpilih.
      // Kalau mode manual mengirim ppnIncluded tanpa dasar harga (klien lama), dipetakan ke INCL_PPN atau NON_PKP.
      const pickedBasis = body.priceBasis !== undefined ? body.priceBasis : cr.priceBasis ? basisOf(cr) : null;
      const priceBasis: PriceBasis =
        pickedBasis ?? (taxManual && body.tax ? (body.tax.ppnIncluded ? 'INCL_PPN' : 'NON_PKP') : defaultBasis(vendor ? vendor.isPkp : null));
      const pphBorne = body.pphBorne ?? cr.pphBorne;
      let pphType: string | null;
      let pphRate: string;
      if (taxManual) {
        pphType = body.tax ? body.tax.pphType : cr.pphType;
        pphRate = body.tax ? (body.tax.pphType === 'NONE' ? '0' : body.tax.pphRate) : cr.pphRate.toString();
      } else {
        const auto = autoTax(spendType, vendor ? vendor.isPkp : null);
        pphType = auto?.pphType ?? null;
        pphRate = auto?.pphRate ?? '0';
      }
      const ppnIncluded = priceBasis === 'INCL_PPN';
      const tax = computeTax({ priceCents: totalCents, basis: priceBasis, pphType, pphRate, pphBorne });

      // Beban PMO di atas harga (PPN di atas harga, PPh yang ditanggung) ikut membebani pos DRAUK, sebanding harga tiap item.
      const shares = spreadCents(finalItems.map((i) => toCents(i.totalAmount)), tax.bebanCents - totalCents);
      const chargedItems = finalItems.map((i, k) => ({ ...i, priceAmount: i.totalAmount, totalAmount: fromCents(toCents(i.totalAmount) + shares[k]) }));

      const problems = await fundProblems(tx, {
        id: cr.id,
        budgetId: cr.budgetId,
        items: chargedItems.map((i) => ({ budgetLineId: i.budgetLineId, totalAmount: new Prisma.Decimal(i.totalAmount) })),
        shifts: await tx.costRequestShift.findMany({ where: { costRequestId: cr.id } }),
      });
      if (problems.length) {
        throw new AppError(
          409,
          'COST_REQUEST_EXCEEDS_FUNDS',
          `Harga final${tax.bebanCents > totalCents ? ' beserta pajak yang ditanggung PMO' : ''} melebihi dana. ${problems.join(' ')} Kalau kebutuhannya memang harus berubah, kembalikan ke pengaju.`
        );
      }

      const guarded = await tx.costRequest.updateMany({
        where: { id, status: CR_STATUS.DISETUJUI_UNIT },
        data: {
          spendType,
          taxManual,
          taxManualReason,
          ppnIncluded,
          priceBasis,
          pphBorne,
          pphType,
          pphRate,
          paymentTermDays: body.paymentTermDays ?? cr.paymentTermDays,
          ppnAmount: fromCents(tax.ppnCents),
          pphAmount: fromCents(tax.pphCents),
          taxCheckedByName: null,
          taxCheckedAt: null,
          priceAmount: fromCents(totalCents),
          totalAmount: fromCents(tax.bebanCents),
          selectedVendorId: body.selectedVendorId,
          selectionReason: body.selectionReason || null,
        },
      });
      if (guarded.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Pengajuan ini tidak sedang di tahap Purchasing. Muat ulang halaman.');
      for (const i of chargedItems) {
        await tx.costRequestItem.update({ where: { id: i.id }, data: { unitPrice: i.unitPrice, priceAmount: i.priceAmount, totalAmount: i.totalAmount } });
      }
      await tx.costRequestQuotation.deleteMany({ where: { costRequestId: id } });
      if (body.quotations.length) {
        await tx.costRequestQuotation.createMany({
          data: body.quotations.map((q) => ({
            costRequestId: id,
            vendorId: q.vendorId,
            quotationNumber: q.quotationNumber || null,
            totalAmount: fromCents(toCents(q.totalAmount)),
            deliveryDays: q.deliveryDays ?? null,
            notes: q.notes || null,
          })),
        });
      }

      await audit(
        tx,
        user,
        req.requestId,
        cr,
        'COST_REQUEST_PROCUREMENT_SAVED',
        `Menyimpan data pengadaan ${cr.docNumber}: ${body.quotations.length} penawaran vendor, harga final ${rp(totalCents)}${taxManual ? `, pajak diubah manual (${taxManualReason ?? 'tanpa alasan'})` : spendType ? `, pajak otomatis ${SPEND_TYPES[spendType as keyof typeof SPEND_TYPES].label}` : ''}, ${PRICE_BASES[priceBasis].label.toLowerCase()}${pphBorne ? ', PPh ditanggung PMO' : ''}`,
        {
          totalAmount: fromCents(toCents(cr.totalAmount)),
          selectedVendorId: cr.selectedVendorId,
          quotations: cr.quotations.map((q) => ({ vendorId: q.vendorId, totalAmount: fromCents(toCents(q.totalAmount)) })),
        },
        {
          totalAmount: fromCents(totalCents),
          tax: { spendType, manual: taxManual, manualReason: taxManualReason, priceBasis, pphBorne, pphType, pphRate, ppn: fromCents(tax.ppnCents), pph: fromCents(tax.pphCents), beban: fromCents(tax.bebanCents) },
          selectedVendorId: body.selectedVendorId,
          quotations: body.quotations.map((q) => ({ vendorId: q.vendorId, totalAmount: fromCents(toCents(q.totalAmount)) })),
        }
      );
    });

    res.json({ success: true, data: serializeProcurement(await loadProcurement(prisma, id), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Purchasing meneruskan ke Cost Control setelah penawaran, vendor terpilih, dan harga final lengkap. */
pengadaanRouter.post('/:id/pengadaan/submit', requirePermission('procurement:submit'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const { note } = noteSchema.parse(req.body ?? {});
    await loadOrThrow(prisma, id, user);

    await prisma.$transaction(async (tx) => {
      const cr = await loadProcurement(tx, id);
      if (cr.status === CR_STATUS.DISETUJUI_UNIT) {
        enforceSeparationOfDuties(cr.createdById, user.userId);
        const problems = procurementProblems(cr);
        if (problems.length) throw new AppError(400, 'PROCUREMENT_INCOMPLETE', `Belum bisa diteruskan. ${problems.join(' ')}`, problems);
      }
      // Status, izin, pemisahan tugas, dan dana dicek ulang di sini.
      await transitionCostRequest({ user, id, action: 'procure_submit', note, requestId: req.requestId }, tx);
    });

    res.json({ success: true, data: serialize(await loadOrThrow(prisma, id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Keputusan tahap Purchasing, Cost Control, Manager Keuangan, dan GM PMO. Catatan wajib untuk kembalikan dan tolak. */
const STAGE_ACTIONS: Record<string, CrAction> = {
  'procure-return': 'procure_return',
  'cc-accept': 'cc_accept',
  'cc-return': 'cc_return',
  'finance-approve': 'fm_approve',
  'finance-return': 'fm_return',
  'finance-reject': 'fm_reject',
  'gm-ratify': 'gm_ratify',
  'gm-return': 'gm_return',
  'gm-reject': 'gm_reject',
};

for (const [path, action] of Object.entries(STAGE_ACTIONS)) {
  pengadaanRouter.post(`/:id/${path}`, requirePermission(TRANSITIONS[action].permission), async (req, res, next) => {
    try {
      const user = req.user!;
      const { id } = idParam.parse(req.params);
      const { note } = noteSchema.parse(req.body ?? {});
      await loadOrThrow(prisma, id, user);
      const { updated, problems } = await transitionCostRequest({ user, id, action, note, requestId: req.requestId });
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
