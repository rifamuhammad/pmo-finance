import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { createOrGetBalancedJournal } from '../../shared/accounting-engine.js';
import { AppError, requireAuth, requirePermission } from '../../middleware/auth.js';
import { UNIT_STATUS } from '../budget/blockGrantAllocation.js';
import { CR_STATUS, ENTITY_TYPE, TRANSITIONS, type CrAction, hasPermission, isFixedCost, lineFunds, transitionCostRequest, unitFunds } from './flow.js';
import { loadOrThrow, requireView, serialize } from './routes.js';
import {
  PPH_TYPES,
  PPH_TYPE_KEYS,
  PRICE_BASES,
  PRICE_BASIS_KEYS,
  SPEND_TYPE_KEYS,
  autoTax,
  basisOf,
  computeTax,
  defaultBasis,
  guessSpendType,
  pphAccountCode,
  serializeTax,
  spreadCents,
  taxInputOf,
  type PphType,
  type PriceBasis,
} from './pajak.js';

/**
 * FIN-27 Pencatatan Pengeluaran, tahap terakhir alur Pengajuan Cost (flow.ts):
 *
 *   ... GM PMO mengesahkan ─► Bendahara mencatat pembayaran ─► Selesai
 *
 * - Bendahara memilih rekening sumber (hanya rekening yang menerima block grant untuk DRAUK pengajuan ini),
 *   tanggal bayar, dan nomor bukti. Nominal bayar harus sama dengan harga final yang disahkan GM (keputusan 10 Des 2026).
 * - Pajak pengadaan (PPN dan PPh) ditentukan Bendahara di sini, bukan oleh Purchasing (keputusan Syah, 21 Des 2026).
 *   Komitmen dari GM = harga final Purchasing. Kalau pajak menambah beban (PPN di atas harga atau PPh ditanggung PMO),
 *   tambahannya dibebankan ke pos DRAUK saat pembayaran dicatat, dan harus masih cukup dananya.
 * - Saat dicatat: komitmen DRAUK menjadi realisasi (sisa anggaran unit berkurang) dan jurnal diposting
 *   (debit akun beban pos DRAUK, kredit akun rekening bank, kredit utang PPh). Semuanya dalam satu transaksi.
 * - Pembayaran bisa dibatalkan dengan alasan: jurnal dibalik, realisasi kembali jadi komitmen, dan pengajuan
 *   kembali ke antrean Bendahara untuk dicatat ulang.
 * - Bukti bayar berupa file menyusul setelah komponen upload FIN-41 masuk ke branch pengeluaran.
 */
export const pembayaranRouter = Router();
pembayaranRouter.use(requireAuth);

const MODULE = 'COST_REQUEST';
const JOURNAL_SOURCE = 'COST_REQUEST_PAYMENT';

type User = NonNullable<Express.Request['user']>;
type Db = Prisma.TransactionClient | typeof prisma;
const rp = (c: bigint) => `Rp ${Number(fromCents(c)).toLocaleString('id-ID')}`;

// -------------------------------------------------------------
// Validasi input
// -------------------------------------------------------------
const idParam = z.object({ id: z.string().uuid('ID pengajuan tidak valid.') });
const dateOnly = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal bayar harus berformat YYYY-MM-DD.')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00.000Z`)) && new Date(`${v}T00:00:00.000Z`).toISOString().startsWith(v), 'Tanggal bayar tidak valid.');

const recordSchema = z
  .object({
    bankAccountId: z.string().uuid('Rekening sumber tidak valid.'),
    paidAt: dateOnly,
    paymentRef: z.string().trim().min(3, 'Nomor bukti bayar minimal 3 karakter.').max(60, 'Nomor bukti bayar maksimal 60 karakter.'),
    // Dikirim supaya layar yang sudah usang tidak mencatat nominal yang berbeda dari harga final.
    amount: z
      .string()
      .trim()
      .regex(/^\d{1,13}(\.\d{1,2})?$/, 'Nominal harus angka dengan maksimal 2 angka di belakang koma.'),
    note: z.string().trim().max(1000).optional(),
    // Pajak yang ditentukan Bendahara. Kalau tidak dikirim, pajak yang tersimpan dipakai (tanpa pajak kalau belum ada).
    tax: z
      .object({
        spendType: z.enum(SPEND_TYPE_KEYS, { errorMap: () => ({ message: 'Jenis belanja tidak valid.' }) }).nullable().optional(),
        priceBasis: z.enum(PRICE_BASIS_KEYS, { errorMap: () => ({ message: 'Pilih dasar harga vendor.' }) }),
        pphType: z.enum(PPH_TYPE_KEYS, { errorMap: () => ({ message: 'Pilih jenis PPh, atau Tanpa PPh.' }) }),
        pphRate: z
          .string()
          .trim()
          .regex(/^\d{1,2}(\.\d{1,2})?$/, 'Tarif PPh berupa persen, maksimal 2 angka di belakang koma.'),
        pphBorne: z.boolean().optional(),
      })
      .strict()
      .refine((t) => t.pphType === 'NONE' || Number(t.pphRate) > 0, { message: 'Isi tarif PPh lebih dari 0%.', path: ['pphRate'] })
      .optional(),
  })
  .strict();
const voidSchema = z.object({ reason: z.string().trim().max(1000) }).strict();
const noteSchema = z.object({ note: z.string().trim().max(1000).optional() }).strict();

// -------------------------------------------------------------
// Bantuan
// -------------------------------------------------------------
const paymentInclude = {
  items: { include: { budgetLine: { select: { id: true, description: true, accountCode: true, costCenterId: true } } } },
  paidFromBankAccount: { select: { id: true, code: true, bankName: true, accountNumberMasked: true, accountHolder: true, glAccountCode: true } },
  selectedVendor: { select: { id: true, code: true, name: true, bankName: true, bankAccountNo: true, bankAccountHolder: true, isPkp: true, category: true } },
} satisfies Prisma.CostRequestInclude;
type CrPayment = Prisma.CostRequestGetPayload<{ include: typeof paymentInclude }>;

async function loadPayment(db: Db, id: string) {
  const cr = await db.costRequest.findUnique({ where: { id }, include: paymentInclude });
  if (!cr) throw new AppError(404, 'COST_REQUEST_NOT_FOUND', 'Pengajuan tidak ditemukan.');
  return cr;
}

/** Tanggal hari ini di Jakarta, format YYYY-MM-DD. */
const todayJakarta = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());

/** Rekening yang boleh dipakai: rekening aktif yang menerima block grant untuk DRAUK ini (alokasi sudah diterima unit). */
function eligibleAccounts(db: Db, budgetId: string) {
  return db.bankAccount.findMany({
    where: { isActive: true, blockGrants: { some: { allocations: { some: { budgetId, unitStatus: UNIT_STATUS.DITERIMA } } } } },
    select: { id: true, code: true, bankName: true, accountNumberMasked: true, accountHolder: true, glAccountCode: true },
    orderBy: { code: 'asc' },
  });
}

/** Nominal per pos DRAUK. Jurnal mendebit akun beban tiap pos. */
function perLine(cr: CrPayment) {
  const map = new Map<string, { lineId: string; accountCode: string; costCenterId: string; description: string; cents: bigint }>();
  for (const i of cr.items) {
    const cur = map.get(i.budgetLineId);
    if (cur) cur.cents += toCents(i.totalAmount);
    else map.set(i.budgetLineId, { ...i.budgetLine, lineId: i.budgetLineId, cents: toCents(i.totalAmount) });
  }
  return [...map.values()];
}

/** Kode akun yang belum ada di bagan akun. Jurnal tidak bisa diposting kalau ada. */
async function missingAccounts(db: Db, codes: string[]) {
  const unique = [...new Set(codes)];
  const found = await db.chartOfAccount.findMany({ where: { code: { in: unique } }, select: { code: true } });
  return unique.filter((c) => !found.some((f) => f.code === c));
}

/** Harga final item sebelum pajak. Fixed cost dan data lama tanpa priceAmount: harga = totalAmount. */
const basePrice = (i: { priceAmount: Prisma.Decimal | null; totalAmount: Prisma.Decimal }) => toCents(i.priceAmount ?? i.totalAmount);

interface TaxChoice {
  spendType: string | null;
  priceBasis: PriceBasis;
  pphType: string;
  pphRate: string;
  pphBorne: boolean;
}

/** Pajak yang tersimpan. Belum pernah diisi berarti tanpa pajak. */
function storedTax(cr: CrPayment): TaxChoice {
  return {
    spendType: cr.spendType,
    priceBasis: basisOf(cr),
    pphType: cr.pphType ?? 'NONE',
    pphRate: cr.pphType && cr.pphType !== 'NONE' ? cr.pphRate.toString() : '0',
    pphBorne: cr.pphType ? cr.pphBorne : false,
  };
}

/**
 * Isian awal form pajak Bendahara. Pajak yang sudah tersimpan dipakai lagi. Kalau belum ada,
 * jenis belanja ditebak dari nama item dan kategori vendor, PPN dari status PKP vendor. Tanpa vendor (fixed cost): tanpa pajak.
 */
function taxForm(cr: CrPayment) {
  if (cr.pphType !== null) return { ...storedTax(cr), pphRate: Number(storedTax(cr).pphRate), source: 'saved' as const, guessFrom: null };
  const v = cr.selectedVendor;
  if (!v) return { spendType: null, priceBasis: 'NON_PKP' as PriceBasis, pphType: 'NONE', pphRate: 0, pphBorne: false, source: 'none' as const, guessFrom: null };
  const guess = guessSpendType([...cr.items.map((i) => ({ from: `item "${i.name}"`, text: i.name })), { from: `kategori vendor "${v.category}"`, text: v.category }]);
  const auto = autoTax(guess.type, v.isPkp)!;
  return { spendType: guess.type, priceBasis: defaultBasis(v.isPkp), pphType: auto.pphType, pphRate: Number(auto.pphRate), pphBorne: false, source: 'guess' as const, guessFrom: guess.from };
}

/**
 * Terapkan pajak pilihan Bendahara sebelum pembayaran dicatat: hitung beban dari harga final, bagi tambahannya ke item
 * sebanding harga, dan sesuaikan komitmen pos DRAUK dengan selisihnya. Tambahan beban harus masih muat di dana pos dan unit.
 */
async function applyTax(tx: Prisma.TransactionClient, cr: CrPayment, choice: TaxChoice, user: User) {
  const bases = cr.items.map(basePrice);
  const priceCents = bases.reduce((s, b) => s + b, 0n);
  const tax = computeTax({ priceCents, basis: choice.priceBasis, pphType: choice.pphType, pphRate: choice.pphRate, pphBorne: choice.pphBorne });
  const extra = tax.bebanCents - priceCents;
  const shares = spreadCents(bases, extra);
  const next = cr.items.map((i, k) => ({ id: i.id, budgetLineId: i.budgetLineId, base: bases[k], cents: bases[k] + shares[k], prev: toCents(i.totalAmount) }));

  const delta = new Map<string, bigint>();
  for (const n of next) delta.set(n.budgetLineId, (delta.get(n.budgetLineId) ?? 0n) + n.cents - n.prev);
  const totalDelta = [...delta.values()].reduce((s, d) => s + d, 0n);
  const up = [...delta].filter(([, d]) => d > 0n);
  if (up.length) {
    const problems: string[] = [];
    const unit = await unitFunds(tx, cr.budgetId, cr.id);
    if (totalDelta > 0n && totalDelta > unit.available) problems.push(`Sisa dana unit hanya ${rp(unit.available > 0n ? unit.available : 0n)}.`);
    const lines = await lineFunds(tx, up.map(([lineId]) => lineId), cr.id);
    for (const [lineId, d] of up) {
      const f = lines.get(lineId);
      if (f && d > f.available) {
        const name = cr.items.find((i) => i.budgetLineId === lineId)?.budgetLine.description ?? 'pos DRAUK';
        problems.push(`Pos "${name}" hanya tersisa ${rp(f.available > 0n ? f.available : 0n)}, pajak menambah ${rp(d)}.`);
      }
    }
    if (problems.length) {
      const why = choice.priceBasis === 'EXCL_PPN' && choice.pphBorne ? 'PPN di atas harga dan PPh ditanggung PMO' : choice.priceBasis === 'EXCL_PPN' ? 'PPN di atas harga' : 'PPh ditanggung PMO';
      throw new AppError(
        409,
        'COST_REQUEST_EXCEEDS_FUNDS',
        `Pajak menambah beban ${rp(extra)} di atas harga final (${why}), tapi dananya tidak cukup. ${problems.join(' ')} Periksa lagi pajaknya, atau kembalikan ke Purchasing.`
      );
    }
  }
  for (const [lineId, d] of delta) {
    if (d !== 0n) await tx.budgetLine.update({ where: { id: lineId }, data: { committedAmount: { increment: fromCents(d) } } });
  }
  if (totalDelta !== 0n) await tx.budget.update({ where: { id: cr.budgetId }, data: { totalCommitted: { increment: fromCents(totalDelta) } } });
  for (const n of next) {
    await tx.costRequestItem.update({ where: { id: n.id }, data: { priceAmount: fromCents(n.base), totalAmount: fromCents(n.cents) } });
  }
  await tx.costRequest.update({
    where: { id: cr.id },
    data: {
      spendType: choice.spendType,
      taxManual: false,
      taxManualReason: null,
      priceBasis: choice.priceBasis,
      ppnIncluded: choice.priceBasis === 'INCL_PPN',
      pphType: choice.pphType,
      pphRate: choice.pphType === 'NONE' ? '0' : choice.pphRate,
      pphBorne: choice.pphBorne,
      ppnAmount: fromCents(tax.ppnCents),
      pphAmount: fromCents(tax.pphCents),
      priceAmount: fromCents(priceCents),
      totalAmount: fromCents(tax.bebanCents),
      taxCheckedByName: user.fullName,
      taxCheckedAt: new Date(),
    },
  });
  return { tax, priceCents };
}

/** FIN-49: nilai bersih ke vendor dan baris utang PPh. */
function taxOf(cr: CrPayment) {
  // Harga dari item, bukan dari kepala pengajuan, supaya tetap benar setelah item diubah pengaju.
  const t = computeTax({ ...taxInputOf(cr), priceCents: cr.items.reduce((s, i) => s + basePrice(i), 0n) });
  const account = pphAccountCode(cr.pphType);
  return { ...t, pphAccountCode: t.pphCents > 0n ? account : null };
}

function paymentActions(cr: { status: string; createdById: string }, user: User) {
  const can = (a: CrAction) => cr.createdById !== user.userId && TRANSITIONS[a].from.includes(cr.status) && hasPermission(user, TRANSITIONS[a].permission);
  return { canRecord: can('finalize'), canReturn: can('bendahara_return'), canVoid: can('payment_void') };
}

async function audit(db: Db, user: User, requestId: string | undefined, cr: { id: string; docNumber: string }, action: string, summary: string, afterData: unknown) {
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
// Rute
// -------------------------------------------------------------

/** Data pembayaran satu pengajuan: nominal, pos DRAUK yang dibebani, rekening yang boleh dipakai, dan pembayaran tercatat. */
pembayaranRouter.get('/:id/pembayaran', requireView, async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    await loadOrThrow(prisma, id, user);
    const cr = await loadPayment(prisma, id);
    const actions = paymentActions(cr, user);
    const lines = perLine(cr);
    const tax = taxOf(cr);
    const [accounts, journal] = await Promise.all([
      actions.canRecord ? eligibleAccounts(prisma, cr.budgetId) : Promise.resolve([]),
      cr.paymentJournalId
        ? prisma.journalEntry.findUnique({ where: { id: cr.paymentJournalId }, select: { id: true, journalNumber: true, status: true, entryDate: true } })
        : Promise.resolve(null),
    ]);
    const problems: string[] = [];
    const form = taxForm(cr);
    if (actions.canRecord) {
      if (accounts.length === 0) problems.push('Belum ada rekening penerima block grant untuk DRAUK ini, jadi pembayaran belum bisa dicatat.');
      const missing = await missingAccounts(prisma, [
        ...lines.map((l) => l.accountCode),
        ...accounts.map((a) => a.glAccountCode),
        ...(tax.pphAccountCode ? [tax.pphAccountCode] : []),
        // Akun utang PPh yang akan dipakai sesuai isian awal form pajak.
        ...(form.pphType !== 'NONE' && PPH_TYPES[form.pphType as PphType]?.accountCode ? [PPH_TYPES[form.pphType as PphType].accountCode!] : []),
      ]);
      if (missing.length) problems.push(`Kode akun ${missing.join(', ')} belum ada di bagan akun. Minta Akuntansi menambahkannya dulu.`);
    }
    res.json({
      success: true,
      data: {
        id: cr.id,
        docNumber: cr.docNumber,
        status: cr.status,
        isFixedCost: isFixedCost(cr.items),
        // FIN-49: yang ditransfer ke vendor adalah nilai bersih setelah PPh dipotong.
        amount: Number(fromCents(tax.netCents)),
        tax: serializeTax({ ...cr, priceAmount: fromCents(cr.items.reduce((s, i) => s + basePrice(i), 0n)) }, cr.selectedVendor?.isPkp ?? null),
        // Harga final sebelum pajak dan isian awal form pajak Bendahara. Server menghitung ulang saat mencatat.
        price: Number(fromCents(cr.items.reduce((s, i) => s + basePrice(i), 0n))),
        taxForm: form,
        items: cr.items.map((i) => ({ lineId: i.budgetLineId, base: Number(fromCents(basePrice(i))) })),
        pphLine: tax.pphAccountCode ? { accountCode: tax.pphAccountCode, amount: Number(fromCents(tax.pphCents)) } : null,
        today: todayJakarta(),
        lines: lines.map((l) => ({ lineId: l.lineId, accountCode: l.accountCode, description: l.description, amount: Number(fromCents(l.cents)) })),
        accounts,
        // Rekening tujuan transfer hanya untuk Bendahara. Role lain cukup nama vendornya.
        vendor: cr.selectedVendor
          ? hasPermission(user, 'procurement:finalize')
            ? cr.selectedVendor
            : { id: cr.selectedVendor.id, code: cr.selectedVendor.code, name: cr.selectedVendor.name }
          : null,
        payment:
          cr.status === CR_STATUS.SELESAI
            ? { paidAt: cr.paidAt, paymentRef: cr.completedRef, recordedAt: cr.completedAt, bankAccount: cr.paidFromBankAccount, journal }
            : null,
        // Alasan pembatalan terakhir, supaya Bendahara tahu apa yang perlu dibenahi saat mencatat ulang.
        voidReason: cr.status === CR_STATUS.MENUNGGU_BENDAHARA && !cr.returnedTo ? cr.returnNote : null,
        problems,
        actions,
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/** Bendahara mencatat pembayaran: realisasi DRAUK dan jurnal dalam satu transaksi. */
pembayaranRouter.post('/:id/pembayaran', requirePermission('procurement:finalize'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const body = recordSchema.parse(req.body);
    if (body.paidAt > todayJakarta()) throw new AppError(400, 'PAYMENT_DATE_IN_FUTURE', 'Tanggal bayar tidak boleh setelah hari ini.');
    const paidAt = new Date(`${body.paidAt}T00:00:00.000Z`);
    await loadOrThrow(prisma, id, user);

    await prisma.$transaction(async (tx) => {
      // Kunci DRAUK dulu, karena pajak bisa menambah komitmen sebelum pembayaran dicatat.
      const head = await tx.costRequest.findUniqueOrThrow({ where: { id }, select: { budgetId: true } });
      await tx.$queryRaw`SELECT id FROM "Budget" WHERE id = ${head.budgetId} FOR UPDATE`;
      const before = await loadPayment(tx, id);
      if (before.status === CR_STATUS.MENUNGGU_BENDAHARA) {
        const choice: TaxChoice = body.tax
          ? { spendType: body.tax.spendType ?? null, priceBasis: body.tax.priceBasis, pphType: body.tax.pphType, pphRate: body.tax.pphRate, pphBorne: body.tax.pphBorne ?? false }
          : storedTax(before);
        await applyTax(tx, before, choice, user);
      }
      // Status, izin, pemisahan tugas, dan kunci DRAUK dicek di sini. Komitmen (sudah termasuk pajak) pindah jadi realisasi.
      await transitionCostRequest({ user, id, action: 'finalize', note: body.note, ref: body.paymentRef, requestId: req.requestId }, tx);
      const cr = await loadPayment(tx, id);

      const tax = taxOf(cr);
      const total = tax.totalCents;
      if (toCents(body.amount) !== tax.netCents) {
        throw new AppError(
          409,
          'PAYMENT_AMOUNT_MISMATCH',
          tax.pphCents > 0n
            ? cr.pphBorne
              ? `Nominal bayar harus ${rp(tax.netCents)}, yaitu tagihan vendor ${rp(total)}. PPh ${rp(tax.pphCents)} ditanggung PMO, tidak dipotong. Muat ulang halaman.`
              : `Nominal bayar harus ${rp(tax.netCents)}, yaitu tagihan vendor ${rp(total)} dikurangi PPh ${rp(tax.pphCents)}. Muat ulang halaman.`
            : `Nominal bayar harus sama dengan harga final yang disahkan GM, yaitu ${rp(total)}. Muat ulang halaman.`
        );
      }
      const account = (await eligibleAccounts(tx, cr.budgetId)).find((a) => a.id === body.bankAccountId);
      if (!account) {
        throw new AppError(400, 'BANK_ACCOUNT_NOT_ALLOWED', 'Rekening sumber harus rekening aktif yang menerima block grant untuk DRAUK pengajuan ini.');
      }
      const lines = perLine(cr);
      const missing = await missingAccounts(tx, [...lines.map((l) => l.accountCode), account.glAccountCode, ...(tax.pphAccountCode ? [tax.pphAccountCode] : [])]);
      if (missing.length) {
        throw new AppError(409, 'COA_NOT_FOUND', `Kode akun ${missing.join(', ')} belum ada di bagan akun. Minta Akuntansi menambahkannya dulu.`);
      }
      const period = await tx.fiscalPeriod.findFirst({
        where: { startDate: { lte: paidAt }, endDate: { gte: paidAt }, isClosed: false, status: 'OPEN' },
        orderBy: { startDate: 'desc' },
      });
      if (!period) throw new AppError(409, 'FISCAL_PERIOD_NOT_OPEN', `Belum ada periode akuntansi terbuka untuk tanggal ${body.paidAt}.`);

      const journal = await createOrGetBalancedJournal(
        {
          monthly: true,
          entryDate: paidAt,
          fiscalPeriodId: period.id,
          businessUnitId: cr.businessUnitId,
          sourceType: JOURNAL_SOURCE,
          sourceId: cr.id,
          sourceDocNumber: cr.docNumber,
          idempotencyKey: `${JOURNAL_SOURCE}_${cr.id}_${before.paymentCount + 1}`,
          description: `Pembayaran ${cr.docNumber}: ${cr.title} (bukti ${body.paymentRef})`,
          createdById: user.userId,
          createdByName: user.fullName,
          lines: [
            ...lines.map((l) => ({
              accountCode: l.accountCode,
              costCenterId: l.costCenterId,
              description: `Realisasi ${cr.docNumber}: ${l.description}`,
              debit: fromCents(l.cents),
              credit: '0',
            })),
            {
              accountCode: account.glAccountCode,
              description: `Pembayaran dari ${account.bankName} ${account.accountNumberMasked}`,
              debit: '0',
              credit: fromCents(tax.netCents),
            },
            ...(tax.pphAccountCode
              ? [{ accountCode: tax.pphAccountCode, description: `PPh dipotong ${cr.docNumber} (${cr.pphType} ${cr.pphRate.toString()}%)`, debit: '0', credit: fromCents(tax.pphCents) }]
              : []),
          ],
        },
        tx
      );

      const guarded = await tx.costRequest.updateMany({
        where: { id, status: CR_STATUS.SELESAI, paymentCount: before.paymentCount },
        data: { paidFromBankAccountId: account.id, paidAt, paymentJournalId: journal.id, paymentCount: { increment: 1 } },
      });
      if (guarded.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Pembayaran ini baru saja diubah orang lain. Muat ulang halaman.');

      const taxText = `${PRICE_BASES[basisOf(cr)].label.toLowerCase()}, ${tax.pphCents > 0n ? `${PPH_TYPES[cr.pphType as PphType]?.label ?? cr.pphType} ${cr.pphRate.toString()}% ${rp(tax.pphCents)}${cr.pphBorne ? ' ditanggung PMO' : ''}` : 'tanpa PPh'}`;
      await audit(tx, user, req.requestId, cr, 'COST_REQUEST_PAYMENT_POSTED', `Jurnal ${journal.journalNumber} diposting: ${rp(tax.netCents)} dari ${account.bankName} ${account.accountNumberMasked}. Pajak: ${taxText}`, {
        bankAccountId: account.id,
        paidAt: body.paidAt,
        paymentRef: body.paymentRef,
        amount: fromCents(tax.netCents),
        pph: fromCents(tax.pphCents),
        tax: { priceBasis: basisOf(cr), spendType: cr.spendType, pphType: cr.pphType, pphRate: cr.pphRate.toString(), pphBorne: cr.pphBorne, price: fromCents(tax.priceCents), ppn: fromCents(tax.ppnCents), beban: fromCents(tax.bebanCents) },
        journalNumber: journal.journalNumber,
      });
    });

    res.json({ success: true, data: serialize(await loadOrThrow(prisma, id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Bendahara membatalkan pembayaran yang sudah dicatat: jurnal dibalik, realisasi kembali jadi komitmen. */
pembayaranRouter.post('/:id/pembayaran/batal', requirePermission('procurement:finalize'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const { reason } = voidSchema.parse(req.body);
    await loadOrThrow(prisma, id, user);

    await prisma.$transaction(async (tx) => {
      const before = await loadPayment(tx, id);
      // Alasan wajib, status harus Selesai, dan pembuat pengajuan tidak bisa membatalkan.
      await transitionCostRequest({ user, id, action: 'payment_void', note: reason, requestId: req.requestId }, tx);

      let reversalNumber: string | null = null;
      const original = before.paymentJournalId
        ? await tx.journalEntry.findUnique({ where: { id: before.paymentJournalId }, include: { lines: true } })
        : null;
      if (original && original.status !== 'REVERSED') {
        const flagged = await tx.journalEntry.updateMany({ where: { id: original.id, status: { not: 'REVERSED' } }, data: { status: 'REVERSED', reversalReason: reason } });
        if (flagged.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Jurnal pembayaran ini sudah dibalik. Muat ulang halaman.');
        // Dibalik di periode jurnal aslinya. Kalau periode itu sudah ditutup, pembatalan ditolak.
        const reversal = await createOrGetBalancedJournal(
          {
            monthly: true,
            entryDate: original.entryDate,
            fiscalPeriodId: original.fiscalPeriodId,
            businessUnitId: original.businessUnitId,
            sourceType: `${JOURNAL_SOURCE}_REVERSAL`,
            sourceId: before.id,
            sourceDocNumber: before.docNumber,
            idempotencyKey: `${JOURNAL_SOURCE}_VOID_${before.id}_${before.paymentCount}`,
            description: `Pembalik ${original.journalNumber}: pembayaran ${before.docNumber} dibatalkan (${reason})`,
            createdById: user.userId,
            createdByName: user.fullName,
            lines: original.lines.map((l) => ({
              accountCode: l.accountCode,
              costCenterId: l.costCenterId,
              description: `Pembalik: ${l.description}`,
              debit: l.credit.toString(),
              credit: l.debit.toString(),
            })),
          },
          tx
        );
        await tx.journalEntry.update({ where: { id: reversal.id }, data: { reversedFromId: original.id, reversalReason: reason } });
        reversalNumber = reversal.journalNumber;
      }

      const guarded = await tx.costRequest.updateMany({
        where: { id, status: CR_STATUS.MENUNGGU_BENDAHARA, paymentCount: before.paymentCount },
        data: { paidFromBankAccountId: null, paidAt: null, paymentJournalId: null },
      });
      if (guarded.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Pembayaran ini baru saja diubah orang lain. Muat ulang halaman.');

      await audit(
        tx,
        user,
        req.requestId,
        before,
        'COST_REQUEST_PAYMENT_REVERSED',
        reversalNumber ? `Jurnal ${original!.journalNumber} dibalik dengan ${reversalNumber}` : 'Pembayaran dibatalkan tanpa jurnal',
        { originalJournal: original?.journalNumber ?? null, reversalJournal: reversalNumber, reason }
      );
    });

    res.json({ success: true, data: serialize(await loadOrThrow(prisma, id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Bendahara mengembalikan ke Purchasing sebelum membayar (misalnya harga berubah). Komitmen DRAUK dilepas. */
pembayaranRouter.post('/:id/bendahara-return', requirePermission(TRANSITIONS.bendahara_return.permission), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const { note } = noteSchema.parse(req.body ?? {});
    await loadOrThrow(prisma, id, user);
    await transitionCostRequest({ user, id, action: 'bendahara_return', note, requestId: req.requestId });
    res.json({ success: true, data: serialize(await loadOrThrow(prisma, id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});
