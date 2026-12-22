import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { pushNotification, formatIdrCompact, compactParts, shortActorName } from '../../shared/notifications.js';
import { AppError, enforceUnitScope, enforceSeparationOfDuties } from '../../middleware/auth.js';
import { releasedCentsForBudget } from '../budget/blockGrantAllocation.js';
import { honorReservedRows } from '../honorarium/reserved.js';
import { perjadinReservedRows } from '../perjadin/reserved.js';

/**
 * Alur pengajuan sampai pencatatan pengeluaran, satu dokumen dari awal sampai selesai (disepakati Syah, 9 Des 2026):
 *
 *   Staff Unit ─► Manager Unit ─► Purchasing ─► Cost Control ─► Manager Keuangan ─► GM PMO ─► Bendahara
 *   mengajukan    setuju unit     vendor dan    terima atau     setujui              sahkan     setujui pembelian,
 *                                 harga final   kembalikan                           (DRAUK)    bayar, dan catat
 *
 * Manager Keuangan tetap ikut menyetujui pengadaan, berurutan sebelum GM PMO (dikonfirmasi saat FIN-26).
 *
 * Fixed cost (disepakati Syah, 17 Des 2026): kalau semua item pengajuan Fixed Cost, setelah disetujui Manager Unit
 * pengajuan langsung ke Bendahara, tanpa Purchasing, Cost Control, Manager Keuangan, dan GM PMO. Dana jadi komitmen
 * saat Manager Unit menyetujui. Bendahara yang mengembalikan, mengembalikannya ke pengaju.
 * Pengajuan campuran Fixed dan Variable tetap lewat alur lengkap.
 * Tahap 1 dan 2 dikerjakan di FIN-25. Tahap Purchasing, Cost Control, Manager Keuangan, dan GM PMO milik FIN-26,
 * tahap Bendahara milik FIN-27. Keduanya memakai transitionCostRequest() dari file ini supaya status,
 * izin, dan pergerakan dana tetap satu aturan.
 *
 * Pergerakan dana:
 * - Disetujui Manager Unit sampai sebelum disahkan GM: dana DIPESAN (dihitung dari status, tidak disimpan).
 * - Disahkan GM: dipindah jadi KOMITMEN (committedAmount di pos, totalCommitted di DRAUK).
 * - Dicatat Bendahara: komitmen pindah jadi REALISASI (actualAmount, totalActual), plus jurnal pembayaran (FIN-27).
 * - Pembayaran dibatalkan Bendahara: realisasi kembali jadi komitmen, jurnal dibalik, antre di Bendahara lagi.
 * - Ditolak atau dikembalikan: pesanan atau komitmen dilepas.
 */

export const CR_STATUS = {
  DRAFT: 'DRAFT',
  DIAJUKAN: 'DIAJUKAN',
  DIKEMBALIKAN: 'DIKEMBALIKAN',
  DISETUJUI_UNIT: 'DISETUJUI_UNIT',
  MENUNGGU_CC: 'MENUNGGU_CC',
  MENUNGGU_KEUANGAN: 'MENUNGGU_KEUANGAN',
  MENUNGGU_GM: 'MENUNGGU_GM',
  MENUNGGU_BENDAHARA: 'MENUNGGU_BENDAHARA',
  SELESAI: 'SELESAI',
  DITOLAK: 'DITOLAK',
} as const;
export type CrStatus = (typeof CR_STATUS)[keyof typeof CR_STATUS];

export const EDITABLE_STATUSES: string[] = [CR_STATUS.DRAFT, CR_STATUS.DIKEMBALIKAN];
/** Dana dipesan selama pengajuan berada di tahap ini. */
export const RESERVING_STATUSES: string[] = [CR_STATUS.DISETUJUI_UNIT, CR_STATUS.MENUNGGU_CC, CR_STATUS.MENUNGGU_KEUANGAN, CR_STATUS.MENUNGGU_GM];
/** Dana sudah menjadi komitmen DRAUK. */
export const COMMITTED_STATUSES: string[] = [CR_STATUS.MENUNGGU_BENDAHARA];

/** Urutan tahap untuk ditampilkan di layar. */
export const STAGES = [
  { key: 'PENGAJUAN', label: 'Pengajuan', actor: 'Staff Unit', statuses: [CR_STATUS.DRAFT, CR_STATUS.DIKEMBALIKAN] },
  { key: 'UNIT', label: 'Persetujuan Unit', actor: 'Manager Unit', statuses: [CR_STATUS.DIAJUKAN] },
  { key: 'PENGADAAN', label: 'Pengadaan', actor: 'Purchasing', statuses: [CR_STATUS.DISETUJUI_UNIT] },
  { key: 'CC', label: 'Cost Control', actor: 'Cost Control', statuses: [CR_STATUS.MENUNGGU_CC] },
  { key: 'KEUANGAN', label: 'Persetujuan Keuangan', actor: 'Manager Keuangan', statuses: [CR_STATUS.MENUNGGU_KEUANGAN] },
  { key: 'GM', label: 'Pengesahan', actor: 'GM PMO', statuses: [CR_STATUS.MENUNGGU_GM] },
  { key: 'BENDAHARA', label: 'Pembelian dan Pencatatan', actor: 'Bendahara', statuses: [CR_STATUS.MENUNGGU_BENDAHARA] },
] as const;

export type CrAction =
  | 'submit'
  | 'withdraw'
  | 'unit_approve'
  | 'unit_return'
  | 'unit_reject'
  | 'procure_submit'
  | 'procure_return'
  | 'cc_accept'
  | 'cc_return'
  | 'fm_approve'
  | 'fm_return'
  | 'fm_reject'
  | 'gm_ratify'
  | 'gm_return'
  | 'gm_reject'
  | 'finalize'
  | 'bendahara_return'
  | 'payment_void';

type FundEffect = 'commit' | 'realize' | 'uncommit' | 'unrealize';
interface Transition {
  from: string[];
  to: CrStatus;
  permission: string;
  /**
   * Role yang boleh menjalankan tahap ini, selain permission. Dipakai tahap Manager Keuangan dan GM PMO:
   * keduanya memegang procurement:approve, jadi tanpa ini satu orang bisa melewati tahap orang lain.
   */
  roles?: string[];
  /** Hanya pembuat pengajuan. Kalau tidak, pembuat justru dilarang (pemisahan tugas). */
  creatorOnly?: boolean;
  /** Manager Unit hanya untuk unitnya sendiri. */
  unitScoped?: boolean;
  /** Catatan wajib: alasan mengembalikan, menolak, atau membatalkan pembayaran. */
  noteRequired?: 'return' | 'reject' | 'void';
  /** Tolak kalau dana unit atau sisa pagu pos tidak cukup. */
  fundCheck?: boolean;
  effect?: FundEffect;
  returnedTo?: 'STAFF' | 'PURCHASING';
  audit: string;
  label: string;
}

export const TRANSITIONS: Record<CrAction, Transition> = {
  submit: { from: EDITABLE_STATUSES, to: CR_STATUS.DIAJUKAN, permission: 'costrequest:submit', creatorOnly: true, audit: 'COST_REQUEST_SUBMITTED', label: 'Mengajukan' },
  // FIN-53: pembuat menarik kembali pengajuan yang belum diputuskan Manager Unit. Dana belum dipesan, jadi tanpa efek dana.
  withdraw: { from: [CR_STATUS.DIAJUKAN], to: CR_STATUS.DRAFT, permission: 'costrequest:submit', creatorOnly: true, audit: 'COST_REQUEST_WITHDRAWN', label: 'Menarik kembali' },
  unit_approve: { from: [CR_STATUS.DIAJUKAN], to: CR_STATUS.DISETUJUI_UNIT, permission: 'costrequest:approve', unitScoped: true, fundCheck: true, audit: 'COST_REQUEST_APPROVED', label: 'Menyetujui' },
  unit_return: { from: [CR_STATUS.DIAJUKAN], to: CR_STATUS.DIKEMBALIKAN, permission: 'costrequest:approve', unitScoped: true, noteRequired: 'return', returnedTo: 'STAFF', audit: 'COST_REQUEST_RETURNED', label: 'Mengembalikan' },
  unit_reject: { from: [CR_STATUS.DIAJUKAN], to: CR_STATUS.DITOLAK, permission: 'costrequest:approve', unitScoped: true, noteRequired: 'reject', audit: 'COST_REQUEST_REJECTED', label: 'Menolak' },
  procure_submit: { from: [CR_STATUS.DISETUJUI_UNIT], to: CR_STATUS.MENUNGGU_CC, permission: 'procurement:submit', fundCheck: true, audit: 'COST_REQUEST_PROCURED', label: 'Meneruskan ke Cost Control' },
  procure_return: { from: [CR_STATUS.DISETUJUI_UNIT], to: CR_STATUS.DIKEMBALIKAN, permission: 'procurement:submit', noteRequired: 'return', returnedTo: 'STAFF', audit: 'COST_REQUEST_RETURNED', label: 'Mengembalikan ke pengaju' },
  cc_accept: { from: [CR_STATUS.MENUNGGU_CC], to: CR_STATUS.MENUNGGU_KEUANGAN, permission: 'procurement:control', audit: 'COST_REQUEST_CC_ACCEPTED', label: 'Menerima' },
  cc_return: { from: [CR_STATUS.MENUNGGU_CC], to: CR_STATUS.DISETUJUI_UNIT, permission: 'procurement:control', noteRequired: 'return', returnedTo: 'PURCHASING', audit: 'COST_REQUEST_RETURNED', label: 'Mengembalikan ke Purchasing' },
  fm_approve: { from: [CR_STATUS.MENUNGGU_KEUANGAN], to: CR_STATUS.MENUNGGU_GM, permission: 'procurement:approve', roles: ['FINANCE_MANAGER'], audit: 'COST_REQUEST_FINANCE_APPROVED', label: 'Menyetujui (Manager Keuangan)' },
  fm_return: { from: [CR_STATUS.MENUNGGU_KEUANGAN], to: CR_STATUS.DISETUJUI_UNIT, permission: 'procurement:approve', roles: ['FINANCE_MANAGER'], noteRequired: 'return', returnedTo: 'PURCHASING', audit: 'COST_REQUEST_RETURNED', label: 'Mengembalikan ke Purchasing' },
  fm_reject: { from: [CR_STATUS.MENUNGGU_KEUANGAN], to: CR_STATUS.DITOLAK, permission: 'procurement:approve', roles: ['FINANCE_MANAGER'], noteRequired: 'reject', audit: 'COST_REQUEST_REJECTED', label: 'Menolak' },
  gm_ratify: { from: [CR_STATUS.MENUNGGU_GM], to: CR_STATUS.MENUNGGU_BENDAHARA, permission: 'procurement:approve', roles: ['GM_PMO'], fundCheck: true, effect: 'commit', audit: 'COST_REQUEST_RATIFIED', label: 'Mengesahkan' },
  gm_return: { from: [CR_STATUS.MENUNGGU_GM], to: CR_STATUS.DISETUJUI_UNIT, permission: 'procurement:approve', roles: ['GM_PMO'], noteRequired: 'return', returnedTo: 'PURCHASING', audit: 'COST_REQUEST_RETURNED', label: 'Mengembalikan ke Purchasing' },
  gm_reject: { from: [CR_STATUS.MENUNGGU_GM], to: CR_STATUS.DITOLAK, permission: 'procurement:approve', roles: ['GM_PMO'], noteRequired: 'reject', audit: 'COST_REQUEST_REJECTED', label: 'Menolak' },
  // FIN-27: finalize dan payment_void hanya dipanggil dari pembayaran.ts, karena jurnalnya dibuat di transaksi yang sama.
  finalize: { from: [CR_STATUS.MENUNGGU_BENDAHARA], to: CR_STATUS.SELESAI, permission: 'procurement:finalize', effect: 'realize', audit: 'COST_REQUEST_COMPLETED', label: 'Mencatat pembayaran' },
  bendahara_return: { from: [CR_STATUS.MENUNGGU_BENDAHARA], to: CR_STATUS.DISETUJUI_UNIT, permission: 'procurement:finalize', noteRequired: 'return', returnedTo: 'PURCHASING', effect: 'uncommit', audit: 'COST_REQUEST_RETURNED', label: 'Mengembalikan ke Purchasing' },
  payment_void: { from: [CR_STATUS.SELESAI], to: CR_STATUS.MENUNGGU_BENDAHARA, permission: 'procurement:finalize', noteRequired: 'void', effect: 'unrealize', audit: 'COST_REQUEST_PAYMENT_VOIDED', label: 'Membatalkan pembayaran' },
};

/** Semua item Fixed Cost: pengajuan langsung ke Bendahara. Campuran tetap alur lengkap. */
export const isFixedCost = (items: { costType: string }[]) => items.length > 0 && items.every((i) => i.costType === 'FIXED');

/** Transisi yang berlaku untuk pengajuan ini. Fixed cost: dari Manager Unit langsung ke Bendahara. */
export function transitionFor(action: CrAction, fixed: boolean): Transition {
  const t = TRANSITIONS[action];
  if (!fixed) return t;
  if (action === 'unit_approve') return { ...t, to: CR_STATUS.MENUNGGU_BENDAHARA, effect: 'commit', label: 'Menyetujui dan meneruskan ke Bendahara' };
  if (action === 'bendahara_return') return { ...t, to: CR_STATUS.DIKEMBALIKAN, returnedTo: 'STAFF', label: 'Mengembalikan ke pengaju' };
  return t;
}

export const ENTITY_TYPE = 'CostRequest';
const MODULE = 'COST_REQUEST';
const TARGET_URL = '/pengeluaran/pengajuan';

type Db = Prisma.TransactionClient | typeof prisma;
type Cat = Parameters<typeof pushNotification>[1]['category'];
type User = NonNullable<Express.Request['user']>;
const rp = (c: bigint) => `Rp ${Number(fromCents(c)).toLocaleString('id-ID')}`;
export const hasPermission = (u: User, p: string) => Boolean(u.permissions?.includes('*') || u.permissions?.includes(p));
/**
 * Role user cocok dengan role tahap (kalau tahapnya dibatasi role). Permission tetap dicek terpisah.
 * SUPER_ADMIN boleh menjalankan semua tahap supaya satu akun bisa mencoba alur dari awal sampai akhir
 * (permintaan review PR #32). Pemisahan tugas tetap berlaku, dan audit log mencatat actorRole SUPER_ADMIN.
 */
export const canActAsStageRole = (u: User, action: CrAction) => {
  const roles = TRANSITIONS[action].roles;
  return !roles || u.roleCode === 'SUPER_ADMIN' || roles.includes(u.roleCode);
};

// -------------------------------------------------------------
// Dana
// -------------------------------------------------------------
async function reservedItems(db: Db, where: Prisma.CostRequestItemWhereInput, excludeRequestId?: string) {
  return db.costRequestItem.findMany({
    where: {
      ...where,
      costRequest: { status: { in: RESERVING_STATUSES }, ...(excludeRequestId ? { id: { not: excludeRequestId } } : {}) },
    },
    select: { budgetLineId: true, totalAmount: true },
  });
}

/** Dana unit untuk satu DRAUK: diterima dari block grant, terpakai (komitmen dan realisasi), dipesan, dan tersedia. */
export async function unitFunds(db: Db, budgetId: string, excludeRequestId?: string) {
  const budget = await db.budget.findUniqueOrThrow({ where: { id: budgetId }, select: { totalCommitted: true, totalActual: true } });
  const released = await releasedCentsForBudget(db, budgetId);
  const used = toCents(budget.totalCommitted) + toCents(budget.totalActual);
  // Honorarium yang sudah disetujui Manager Keuangan dan perjadin yang sudah disetujui Manager Unit ikut memesan dana.
  const rows = [
    ...(await reservedItems(db, { budgetLine: { budgetId } }, excludeRequestId)),
    ...(await honorReservedRows(db, { budgetId }, excludeRequestId)),
    ...(await perjadinReservedRows(db, { budgetId }, excludeRequestId)),
  ];
  const reserved = rows.reduce((s, i) => s + toCents(i.totalAmount), 0n);
  return { released, used, reserved, available: released - used - reserved };
}

type ShiftLike = { fromLineId: string; toLineId: string; amount: Prisma.Decimal; appliedAt?: Date | null };

/**
 * Sisa pagu tiap pos DRAUK, setelah terpakai dan dipesan.
 * FIN-52: geseran pos yang belum disahkan GM ikut dihitung. Pos sumber berkurang, pos tujuan bertambah.
 * Geseran pengajuan yang sedang dicek (ownShifts) dihitung walau statusnya belum memesan dana.
 */
export async function lineFunds(db: Db, lineIds: string[], excludeRequestId?: string, ownShifts: ShiftLike[] = []) {
  const lines = await db.budgetLine.findMany({ where: { id: { in: lineIds } } });
  const reserved = [
    ...(await reservedItems(db, { budgetLineId: { in: lineIds } }, excludeRequestId)),
    ...(await honorReservedRows(db, { lineIds }, excludeRequestId)),
    ...(await perjadinReservedRows(db, { lineIds }, excludeRequestId)),
  ];
  const others = await db.costRequestShift.findMany({
    where: {
      appliedAt: null,
      OR: [{ fromLineId: { in: lineIds } }, { toLineId: { in: lineIds } }],
      costRequest: { status: { in: RESERVING_STATUSES }, ...(excludeRequestId ? { id: { not: excludeRequestId } } : {}) },
    },
    select: { fromLineId: true, toLineId: true, amount: true },
  });
  const pending = [...others, ...ownShifts.filter((x) => !x.appliedAt)];
  const map = new Map<string, { pagu: bigint; used: bigint; reserved: bigint; available: bigint }>();
  for (const l of lines) {
    const res = reserved.filter((r) => r.budgetLineId === l.id).reduce((s, r) => s + toCents(r.totalAmount), 0n);
    const used = toCents(l.committedAmount) + toCents(l.actualAmount);
    const shift = pending.reduce((s, x) => s + (x.toLineId === l.id ? toCents(x.amount) : 0n) - (x.fromLineId === l.id ? toCents(x.amount) : 0n), 0n);
    const pagu = toCents(l.allocatedAmount) + shift;
    map.set(l.id, { pagu, used, reserved: res, available: pagu - used - res });
  }
  return map;
}

interface CrForFunds {
  id: string;
  budgetId: string;
  items: { budgetLineId: string; totalAmount: Prisma.Decimal }[];
  shifts?: (ShiftLike & { id: string })[];
}

/** Cek kecukupan dana untuk pengajuan ini (pengajuan itu sendiri tidak ikut dihitung). Kosong kalau cukup. */
export async function fundProblems(db: Db, cr: CrForFunds) {
  const problems: string[] = [];
  const total = cr.items.reduce((s, i) => s + toCents(i.totalAmount), 0n);
  const unit = await unitFunds(db, cr.budgetId, cr.id);
  if (total > unit.available) {
    problems.push(`Total ${rp(total)} melebihi dana unit yang tersedia ${rp(unit.available > 0n ? unit.available : 0n)}.`);
  }
  const perLine = perLineCents(cr.items);
  // FIN-52: pos sumber geseran juga dicek supaya sisanya tidak minus.
  for (const x of cr.shifts ?? []) if (!perLine.has(x.fromLineId)) perLine.set(x.fromLineId, 0n);
  const lines = await lineFunds(db, [...perLine.keys()], cr.id, cr.shifts ?? []);
  const lineRows = await db.budgetLine.findMany({ where: { id: { in: [...perLine.keys()] } }, select: { id: true, description: true } });
  for (const [lineId, amount] of perLine) {
    const f = lines.get(lineId);
    if (f && amount > f.available) {
      const name = lineRows.find((l) => l.id === lineId)?.description ?? 'pos DRAUK';
      problems.push(
        amount === 0n
          ? `Pos sumber "${name}" tidak cukup untuk digeser, kurang ${rp(-f.available)}.`
          : `Pos "${name}" hanya tersisa ${rp(f.available > 0n ? f.available : 0n)}, diajukan ${rp(amount)}.`
      );
    }
  }
  return problems;
}

function perLineCents(items: CrForFunds['items']) {
  const per = new Map<string, bigint>();
  for (const i of items) per.set(i.budgetLineId, (per.get(i.budgetLineId) ?? 0n) + toCents(i.totalAmount));
  return per;
}

/** Pindahkan dana di pos dan DRAUK sesuai efek transisi. */
async function applyFundEffect(db: Db, cr: CrForFunds, effect: FundEffect) {
  const per = perLineCents(cr.items);
  let total = 0n;
  for (const [lineId, cents] of per) {
    total += cents;
    const [committed, actual] = FUND_MOVES[effect];
    await db.budgetLine.update({
      where: { id: lineId },
      data: { committedAmount: { [committed]: fromCents(cents) }, ...(actual ? { actualAmount: { [actual]: fromCents(cents) } } : {}) },
    });
  }
  // FIN-52: saat disahkan GM, geseran pos dipindah permanen ke pagu. Dikembalikan dari Bendahara berarti dibalik.
  if (effect === 'commit' || effect === 'uncommit') {
    for (const x of cr.shifts ?? []) {
      if (effect === 'commit' ? x.appliedAt : !x.appliedAt) continue;
      const sign = effect === 'commit' ? 1n : -1n;
      await db.budgetLine.update({ where: { id: x.fromLineId }, data: { allocatedAmount: { decrement: fromCents(sign * toCents(x.amount)) } } });
      await db.budgetLine.update({ where: { id: x.toLineId }, data: { allocatedAmount: { increment: fromCents(sign * toCents(x.amount)) } } });
      await db.costRequestShift.update({ where: { id: x.id }, data: { appliedAt: effect === 'commit' ? new Date() : null } });
    }
  }
  const [committed, actual] = FUND_MOVES[effect];
  await db.budget.update({
    where: { id: cr.budgetId },
    data: { totalCommitted: { [committed]: fromCents(total) }, ...(actual ? { totalActual: { [actual]: fromCents(total) } } : {}) },
  });
}

/** Arah perubahan [komitmen, realisasi] tiap efek. 'unrealize' membalik 'realize' saat pembayaran dibatalkan (FIN-27). */
const FUND_MOVES: Record<FundEffect, ['increment' | 'decrement', ('increment' | 'decrement')?]> = {
  commit: ['increment'],
  uncommit: ['decrement'],
  realize: ['decrement', 'increment'],
  unrealize: ['increment', 'decrement'],
};

// -------------------------------------------------------------
// Transisi
// -------------------------------------------------------------
export interface TransitionInput {
  user: User;
  id: string;
  action: CrAction;
  note?: string;
  /** Nomor referensi, misalnya nomor bukti bayar saat Bendahara mencatat (FIN-27). */
  ref?: string;
  requestId?: string;
}

/**
 * Pindahkan pengajuan ke tahap berikutnya. Dipakai FIN-25, FIN-26, dan FIN-27.
 * Kalau dipanggil di dalam transaksi (misalnya FIN-26 mengubah harga final lalu meneruskan), kirim `db` transaksinya.
 */
export async function transitionCostRequest(input: TransitionInput, db?: Prisma.TransactionClient) {
  if (!db) return prisma.$transaction((tx) => runTransition(tx, input));
  return runTransition(db, input);
}

async function runTransition(tx: Prisma.TransactionClient, { user, id, action, note, ref, requestId }: TransitionInput) {
  const base = TRANSITIONS[action];
  if (!hasPermission(user, base.permission)) throw new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki izin untuk tahap ini.');
  if (!canActAsStageRole(user, action)) throw new AppError(403, 'WRONG_STAGE_ROLE', 'Tahap ini dikerjakan oleh role lain.');

  // Kunci DRAUK supaya dua persetujuan bersamaan tidak bisa melewati dana unit.
  const head = await tx.costRequest.findUnique({ where: { id }, select: { budgetId: true } });
  if (!head) throw new AppError(404, 'COST_REQUEST_NOT_FOUND', 'Pengajuan tidak ditemukan.');
  await tx.$queryRaw`SELECT id FROM "Budget" WHERE id = ${head.budgetId} FOR UPDATE`;
  const cr = await tx.costRequest.findUniqueOrThrow({
    where: { id },
    include: { items: true, shifts: true, businessUnit: { select: { code: true } } },
  });

  const fixed = isFixedCost(cr.items);
  const t = transitionFor(action, fixed);
  if (!t.from.includes(cr.status)) {
    throw new AppError(409, 'INVALID_STATE', 'Pengajuan ini tidak sedang berada di tahap tersebut. Muat ulang halaman.');
  }
  if (t.creatorOnly) {
    if (cr.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat pengajuan yang bisa melakukan ini.');
  } else {
    enforceSeparationOfDuties(cr.createdById, user.userId);
  }
  if (t.unitScoped) enforceUnitScope(user, cr.businessUnitId);
  const cleanNote = note?.trim() || undefined;
  if (t.noteRequired && (!cleanNote || cleanNote.length < 5)) {
    throw new AppError(
      400,
      'NOTE_REQUIRED',
      {
        return: 'Tulis apa yang perlu diperbaiki, minimal 5 karakter.',
        reject: 'Tulis alasan penolakan, minimal 5 karakter.',
        void: 'Tulis alasan pembatalan pembayaran, minimal 5 karakter.',
      }[t.noteRequired]
    );
  }

  const problems = action === 'submit' || t.fundCheck ? await fundProblems(tx, cr) : [];
  if (t.fundCheck && problems.length) {
    throw new AppError(409, 'COST_REQUEST_EXCEEDS_FUNDS', `Belum bisa diteruskan. ${problems.join(' ')}`);
  }
  if (t.effect) await applyFundEffect(tx, cr, t.effect);

  const now = new Date();
  const data: Prisma.CostRequestUpdateInput = { status: t.to };
  if (action === 'submit') {
    Object.assign(data, {
      submittedAt: now,
      overBudgetAtSubmit: problems.length > 0,
      returnNote: null,
      returnedTo: null,
      // Estimasi Staff yang terakhir diajukan. Harga final Purchasing nanti mengubah totalAmount saja.
      estimatedAmount: cr.totalAmount,
    });
  } else if (action === 'withdraw') {
    Object.assign(data, { submittedAt: null });
  } else {
    Object.assign(data, {
      decidedById: user.userId,
      decidedByName: user.fullName,
      decidedAt: now,
      // Alasan pembatalan pembayaran ikut disimpan supaya Bendahara melihatnya saat mencatat ulang.
      returnNote: t.returnedTo || t.noteRequired === 'void' ? cleanNote : null,
      returnedTo: t.returnedTo ?? null,
      rejectReason: t.noteRequired === 'reject' ? cleanNote : null,
    });
  }
  // FIN-49: Manager Keuangan memeriksa pajak saat menyetujui. Kembali ke Purchasing berarti perlu diperiksa ulang.
  if (action === 'fm_approve') Object.assign(data, { taxCheckedByName: user.fullName, taxCheckedAt: now });
  if (t.returnedTo === 'PURCHASING') Object.assign(data, { taxCheckedByName: null, taxCheckedAt: null, ratifiedAt: null });
  // FIN-51: jatuh tempo bayar vendor dihitung dari tanggal GM mengesahkan.
  if (action === 'gm_ratify') Object.assign(data, { ratifiedAt: now });
  // Fixed cost tidak lewat GM: jatuh tempo dihitung dari tanggal disetujui Manager Unit.
  if (action === 'unit_approve' && fixed) Object.assign(data, { ratifiedAt: now });
  if (action === 'bendahara_return' && fixed) Object.assign(data, { ratifiedAt: null });
  if (action === 'finalize') Object.assign(data, { completedAt: now, completedRef: ref ?? null });
  if (action === 'payment_void') Object.assign(data, { completedAt: null, completedRef: null });
  const updated = await tx.costRequest.update({ where: { id }, data });

  const resubmit = action === 'submit' && cr.status === CR_STATUS.DIKEMBALIKAN;
  await recordAuditLog(
    {
      actorId: user.userId,
      actorName: user.fullName,
      actorRole: user.roleCode,
      action: resubmit ? 'COST_REQUEST_RESUBMITTED' : t.audit,
      module: MODULE,
      entityType: ENTITY_TYPE,
      entityId: cr.id,
      entityCode: cr.docNumber,
      summary: `${resubmit ? 'Mengajukan ulang' : t.label} ${cr.docNumber}${cleanNote ? `: ${cleanNote}` : ''}`,
      beforeData: { status: cr.status } as any,
      afterData: { status: t.to, problems, ref } as any,
      requestId,
    },
    tx as any
  );

  await notifyNext(tx, cr, updated.status, user, cleanNote, problems.length > 0, fixed);
  return { updated, problems };
}

/** Tandai notifikasi "menunggu" yang lama sebagai dibaca, lalu kabari pihak tahap berikutnya. */
async function notifyNext(
  tx: Prisma.TransactionClient,
  cr: { id: string; docNumber: string; title: string; totalAmount: Prisma.Decimal; createdById: string; createdByName: string; businessUnitId: string; businessUnit: { code: string } },
  status: string,
  actor: User,
  note: string | undefined,
  overBudget: boolean,
  fixed = false
) {
  await tx.notification.updateMany({
    where: { entityType: ENTITY_TYPE, entityId: cr.id, category: { in: ['APPROVAL_REQUIRED', 'PROCUREMENT_READY'] }, isRead: false },
    data: { isRead: true },
  });
  const base = { targetUrl: TARGET_URL, entityType: ENTITY_TYPE, entityId: cr.id };
  const amount = formatIdrCompact(Number(cr.totalAmount));
  const by = `Oleh ${shortActorName(actor.fullName)}`;
  const toRole = (roleCode: string, title: string, category: Cat = 'APPROVAL_REQUIRED') =>
    pushNotification(tx, { ...base, roleCode, category, title, message: compactParts([cr.businessUnit.code, cr.title, amount]), severity: 'INFO' });
  const toCreator = (title: string, category: Cat, severity: 'INFO' | 'WARNING' = 'INFO') =>
    pushNotification(tx, { ...base, userId: cr.createdById, category, title, message: compactParts([cr.title, note ?? null, by]), severity });

  switch (status) {
    case CR_STATUS.DIAJUKAN: {
      const managers = await tx.user.findMany({ where: { roleCode: 'UNIT_MANAGER', businessUnitId: cr.businessUnitId, isActive: true }, select: { id: true } });
      for (const m of managers) {
        await pushNotification(tx, {
          ...base,
          userId: m.id,
          category: 'APPROVAL_REQUIRED',
          title: `Pengajuan ${cr.docNumber} menunggu persetujuan`,
          message: compactParts([cr.title, amount, overBudget ? 'Melebihi dana tersedia' : null, `Dari ${shortActorName(cr.createdByName)}`]),
          severity: overBudget ? 'WARNING' : 'INFO',
          supersedePending: true,
        });
      }
      return;
    }
    case CR_STATUS.DISETUJUI_UNIT:
      if (note) {
        await toRole('PROCUREMENT', `Pengajuan ${cr.docNumber} dikembalikan ke Purchasing`, 'REVISION_REQUIRED');
      } else {
        await toRole('PROCUREMENT', `Pengajuan ${cr.docNumber} siap diproses`, 'PROCUREMENT_READY');
        await toCreator(`Pengajuan ${cr.docNumber} disetujui Manager Unit`, 'APPROVAL_APPROVED');
      }
      return;
    case CR_STATUS.MENUNGGU_CC:
      return void (await toRole('COST_CONTROL', `Pengadaan ${cr.docNumber} menunggu Cost Control`));
    case CR_STATUS.MENUNGGU_KEUANGAN:
      return void (await toRole('FINANCE_MANAGER', `Pengadaan ${cr.docNumber} menunggu persetujuan Manager Keuangan`));
    case CR_STATUS.MENUNGGU_GM:
      return void (await toRole('GM_PMO', `Pengadaan ${cr.docNumber} menunggu pengesahan`));
    case CR_STATUS.MENUNGGU_BENDAHARA:
      if (fixed && !note) await toCreator(`Pengajuan ${cr.docNumber} disetujui Manager Unit`, 'APPROVAL_APPROVED');
      // Ada catatan berarti pembayaran sebelumnya dibatalkan (FIN-27).
      return void (await toRole(
        'BENDAHARA',
        note
          ? `Pembayaran ${cr.docNumber} dibatalkan, perlu dicatat ulang`
          : fixed
            ? `Fixed cost ${cr.docNumber} siap dibayar dan dicatat`
            : `Pengadaan ${cr.docNumber} siap dibayar dan dicatat`
      ));
    case CR_STATUS.SELESAI:
      return void (await toCreator(`Pengajuan ${cr.docNumber} sudah dibeli dan dicatat`, 'APPROVAL_APPROVED'));
    case CR_STATUS.DIKEMBALIKAN:
      return void (await toCreator(`Pengajuan ${cr.docNumber} dikembalikan`, 'REVISION_REQUIRED'));
    case CR_STATUS.DITOLAK:
      return void (await toCreator(`Pengajuan ${cr.docNumber} ditolak`, 'REVISION_REQUIRED', 'WARNING'));
  }
}
