import { defaultDraukYear } from './draukYear.js';
/**
 * FIN-55: antrean tugas dan ringkasan modul Pengeluaran, mengikuti alur baru di docs/iterasi-1/pengeluaran.md.
 * Menggantikan Antrean Persetujuan dan Ringkasan Keuangan lama (alur PR/SPJ/kasir dari versi KOI).
 */
import { Router } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { requireAuth, isSelfApprovalAllowed } from '../../middleware/auth.js';
import { isUnitScoped } from '../../shared/guards.js';
import { CR_STATUS, TRANSITIONS, type CrAction, canActAsStageRole, hasPermission } from './flow.js';
import { STATUS as BG_STATUS } from '../blockgrant/shared.js';
import { UNIT_STATUS } from '../budget/blockGrantAllocation.js';
import { DRAUK_ACTIVE_STATUSES } from '../budget/drauk.js';
import { buildDraukSummary } from '../budget/draukSummary.js';
import { tugasPerjadin } from '../perjadin/antrean.js';

export const antreanRouter = Router();
antreanRouter.use(requireAuth);

type User = NonNullable<Express.Request['user']>;

export interface Task {
  kind: 'PENGAJUAN' | 'BLOCK_GRANT' | 'ALOKASI' | 'PERJADIN';
  id: string;
  docNumber: string;
  title: string;
  unit: string | null;
  amount: number;
  status: string;
  action: string;
  since: Date;
  link: string;
  /** Langkah terakhir di dokumen ini (dari audit log), supaya terlihat apa yang baru saja terjadi. */
  lastStep?: { label: string; actorName: string; byMe: boolean; at: Date } | null;
}

/** Tugas pengajuan yang bisa dijalankan user ini, satu baris per pengajuan. Urutan = tahap di alur. */
const STAGE_TASKS: { status: string; actions: CrAction[]; label: string; page: string }[] = [
  { status: CR_STATUS.DIAJUKAN, actions: ['unit_approve'], label: 'Setujui, kembalikan, atau tolak pengajuan', page: '/pengeluaran/pengajuan' },
  { status: CR_STATUS.DISETUJUI_UNIT, actions: ['procure_submit'], label: 'Proses pengadaan dan pilih vendor', page: '/pengeluaran/pengadaan' },
  { status: CR_STATUS.MENUNGGU_CC, actions: ['cc_accept'], label: 'Periksa sebagai Cost Control', page: '/pengeluaran/pengadaan' },
  { status: CR_STATUS.MENUNGGU_KEUANGAN, actions: ['fm_approve'], label: 'Setujui pengadaan sebagai Manajer Keuangan', page: '/pengeluaran/pengadaan' },
  { status: CR_STATUS.MENUNGGU_GM, actions: ['gm_ratify'], label: 'Sahkan pengadaan sebagai GM PMO', page: '/pengeluaran/pengadaan' },
  { status: CR_STATUS.MENUNGGU_BENDAHARA, actions: ['finalize'], label: 'Bayar dan catat pengeluaran', page: '/pengeluaran/pencatatan' },
];

function canRun(user: User, action: CrAction, cr: { createdById: string; businessUnitId: string }) {
  const t = TRANSITIONS[action];
  if (!hasPermission(user, t.permission) || !canActAsStageRole(user, action)) return false;
  if (t.unitScoped && isUnitScoped(user) && user.businessUnitId !== cr.businessUnitId) return false;
  // Pemisahan tugas: pembuat tidak memutuskan pengajuannya sendiri.
  if (action === 'unit_approve' && cr.createdById === user.userId && !isSelfApprovalAllowed()) return false;
  return true;
}

export async function buildQueue(user: User): Promise<Task[]> {
  const unitWhere: Prisma.CostRequestWhereInput = isUnitScoped(user) ? { businessUnitId: user.businessUnitId! } : {};
  const crs = await prisma.costRequest.findMany({
    where: { ...unitWhere, status: { in: [CR_STATUS.DIKEMBALIKAN, ...STAGE_TASKS.map((s) => s.status)] } },
    include: { businessUnit: { select: { code: true } } },
    orderBy: { updatedAt: 'asc' },
  });
  const tasks: Task[] = [];
  for (const cr of crs) {
    const base = { kind: 'PENGAJUAN' as const, id: cr.id, docNumber: cr.docNumber, title: cr.title, unit: cr.businessUnit.code, amount: Number(cr.totalAmount), status: cr.status, since: cr.updatedAt };
    if (cr.status === CR_STATUS.DIKEMBALIKAN) {
      if (cr.createdById === user.userId && hasPermission(user, 'costrequest:submit')) {
        tasks.push({ ...base, action: 'Perbaiki lalu ajukan ulang', link: `/pengeluaran/pengajuan?buka=${cr.id}` });
      }
      continue;
    }
    const stage = STAGE_TASKS.find((s) => s.status === cr.status);
    if (stage && stage.actions.some((a) => canRun(user, a, cr))) tasks.push({ ...base, action: stage.label, link: `${stage.page}?buka=${cr.id}` });
  }

  if (hasPermission(user, 'blockgrant:approve')) {
    const bgs = await prisma.blockGrant.findMany({ where: { status: BG_STATUS.MENUNGGU_APPROVAL_GM }, orderBy: { updatedAt: 'asc' } });
    for (const b of bgs) {
      tasks.push({ kind: 'BLOCK_GRANT', id: b.id, docNumber: b.code, title: `Block grant ${b.stage} ${b.fiscalYear}`, unit: null, amount: Number(b.amount), status: b.status, action: 'Konfirmasi rekonsiliasi block grant', since: b.updatedAt, link: `/pengeluaran/block-grant?buka=${b.id}` });
    }
  }
  if (hasPermission(user, 'blockgrant:reconcile')) {
    const bgs = await prisma.blockGrant.findMany({ where: { status: { in: [BG_STATUS.MENUNGGU_REKONSILIASI, BG_STATUS.SESUAI] } }, orderBy: { updatedAt: 'asc' } });
    for (const b of bgs) {
      const action = b.status === BG_STATUS.SESUAI ? 'Kirim ke GM PMO untuk dikonfirmasi' : 'Cocokkan dengan rekening koran';
      tasks.push({ kind: 'BLOCK_GRANT', id: b.id, docNumber: b.code, title: `Block grant ${b.stage} ${b.fiscalYear}`, unit: null, amount: Number(b.amount), status: b.status, action, since: b.updatedAt, link: `/pengeluaran/block-grant?buka=${b.id}` });
    }
  }

  // Manajer Unit mengecek alokasi untuk unitnya. Bendahara memperbaiki alokasi yang dikembalikan unit.
  if (hasPermission(user, 'allocation:view') && user.businessUnitId && isUnitScoped(user)) {
    const allocs = await prisma.budgetAllocation.findMany({
      where: { unitStatus: UNIT_STATUS.MENUNGGU, budget: { businessUnitId: user.businessUnitId } },
      include: { blockGrant: { select: { code: true, stage: true } }, budget: { select: { docNumber: true, businessUnit: { select: { code: true } } } } },
      orderBy: { createdAt: 'asc' },
    });
    for (const a of allocs) {
      tasks.push({ kind: 'ALOKASI', id: a.id, docNumber: a.budget.docNumber, title: `Alokasi dari ${a.blockGrant.code}`, unit: a.budget.businessUnit.code, amount: Number(a.amount), status: a.unitStatus, action: 'Cek dan terima alokasi dana', since: a.createdAt, link: `/budgets/alokasi?buka=${a.blockGrantId}` });
    }
  }
  if (hasPermission(user, 'allocation:create')) {
    const allocs = await prisma.budgetAllocation.findMany({
      where: { unitStatus: UNIT_STATUS.DIKEMBALIKAN },
      include: { blockGrant: { select: { code: true } }, budget: { select: { docNumber: true, businessUnit: { select: { code: true } } } } },
      orderBy: { updatedAt: 'asc' },
    });
    for (const a of allocs) {
      tasks.push({ kind: 'ALOKASI', id: a.id, docNumber: a.budget.docNumber, title: `Alokasi dari ${a.blockGrant.code} dikembalikan unit`, unit: a.budget.businessUnit.code, amount: Number(a.amount), status: a.unitStatus, action: 'Perbaiki alokasi yang dikembalikan', since: a.updatedAt, link: `/budgets/alokasi?buka=${a.blockGrantId}` });
    }
  }
  // Perjalanan dinas: aturan tugasnya di modul perjadin, sama dengan tombol di halaman detailnya.
  tasks.push(...(await tugasPerjadin(user)));
  return tasks;
}

/**
 * Tambahkan langkah terakhir tiap dokumen dari audit log, misalnya "Menyetujui oleh Siti, 5 menit lalu".
 * Alokasi dicatat per DRAUK unit, jadi langkah terakhirnya tidak ditampilkan di sini.
 */
async function withLastStep(tasks: Task[], user: User): Promise<Task[]> {
  const ids = tasks.filter((t) => t.kind !== 'ALOKASI').map((t) => t.id);
  if (!ids.length) return tasks;
  const logs = await prisma.auditLog.findMany({
    where: { entityId: { in: ids } },
    orderBy: { createdAt: 'desc' },
    distinct: ['entityId'],
    select: { entityId: true, entityCode: true, summary: true, actorId: true, actorName: true, createdAt: true },
  });
  const byId = new Map(logs.map((l) => [l.entityId, l]));
  return tasks.map((t) => {
    const l = byId.get(t.id);
    if (!l) return { ...t, lastStep: null };
    // Ringkasan audit berbentuk "<aksi> <nomor dokumen>: <catatan>". Ambil aksinya saja.
    const label = (l.entityCode ? l.summary.replace(l.entityCode, '') : l.summary).split(':')[0].replace(/\s+/g, ' ').trim();
    return { ...t, lastStep: { label, actorName: l.actorName, byMe: l.actorId === user.userId, at: l.createdAt } };
  });
}

antreanRouter.get('/antrean', async (req, res, next) => {
  try {
    const tasks = await withLastStep(await buildQueue(req.user!), req.user!);
    res.json({ success: true, data: { tasks, count: tasks.length }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

const STATUS_GROUPS: { key: string; label: string; statuses: string[] }[] = [
  { key: 'draft', label: 'Draft dan dikembalikan', statuses: [CR_STATUS.DRAFT, CR_STATUS.DIKEMBALIKAN] },
  { key: 'unit', label: 'Menunggu Manajer Unit', statuses: [CR_STATUS.DIAJUKAN] },
  { key: 'pengadaan', label: 'Proses pengadaan', statuses: [CR_STATUS.DISETUJUI_UNIT, CR_STATUS.MENUNGGU_CC, CR_STATUS.MENUNGGU_KEUANGAN, CR_STATUS.MENUNGGU_GM] },
  { key: 'bayar', label: 'Menunggu dibayar', statuses: [CR_STATUS.MENUNGGU_BENDAHARA] },
  { key: 'selesai', label: 'Selesai dibayar', statuses: [CR_STATUS.SELESAI] },
  { key: 'ditolak', label: 'Ditolak', statuses: [CR_STATUS.DITOLAK] },
];

/** Ringkasan halaman awal Pengeluaran. Role unit hanya melihat unitnya. */
antreanRouter.get('/ringkasan', async (req, res, next) => {
  try {
    const user = req.user!;
    const scoped = isUnitScoped(user);
    // Tahun yang punya data: DRAUK atau block grant. Tanpa ?year, buka tahun berjalan kalau ada datanya,
    // kalau tidak ada buka tahun terbaru yang punya data (misalnya DRAUK tahun depan sudah diimpor).
    const [draukYears, grantYears] = await Promise.all([
      prisma.fiscalPeriod.findMany({ where: { code: { startsWith: 'FY-' }, budgets: { some: { isDrauk: true, status: { in: DRAUK_ACTIVE_STATUSES }, ...(scoped ? { businessUnitId: user.businessUnitId! } : {}) } } }, select: { code: true } }),
      scoped ? Promise.resolve([]) : prisma.blockGrant.findMany({ distinct: ['fiscalYear'], select: { fiscalYear: true } }),
    ]);
    const thisYear = new Date().getFullYear();
    const dataYears = [...new Set([...draukYears.map((p) => Number(p.code.slice(3))), ...grantYears.map((g) => g.fiscalYear)])].filter(Number.isInteger);
    const asked = Number(req.query.year);
    const year = Number.isInteger(asked) && asked > 0 ? asked : defaultDraukYear(dataYears, thisYear);
    const years = [...new Set([...dataYears, thisYear - 1, thisYear, thisYear + 1, year])].sort((a, b) => b - a);
    // Staf pengaju memerlukan angka unitnya, tanpa membuka pengelolaan anggaran atau unit lain.
    const canBudget = hasPermission(user, 'budget:view') || hasPermission(user, 'allocation:view')
      || (scoped && hasPermission(user, 'costrequest:view'));
    const canGrant = hasPermission(user, 'blockgrant:view');

    const [drauk, grants, grouped, tasks] = await Promise.all([
      canBudget ? buildDraukSummary(prisma, user, year) : Promise.resolve(null),
      canGrant && !scoped ? prisma.blockGrant.findMany({ where: { fiscalYear: year }, select: { status: true, amount: true } }) : Promise.resolve(null),
      hasPermission(user, 'costrequest:view') || hasPermission(user, 'procurement:view')
        ? prisma.costRequest.groupBy({
            by: ['status'],
            // Pengajuan dihitung menurut tahun DRAUK yang dibebani, bukan tanggal dibuat.
            where: { ...(scoped ? { businessUnitId: user.businessUnitId! } : {}), budget: { fiscalPeriod: { code: `FY-${year}` } } },
            _count: { _all: true },
            _sum: { totalAmount: true },
          })
        : Promise.resolve(null),
      buildQueue(user),
    ]);

    const sumCents = (rows: { amount: unknown }[]) => rows.reduce((s, r) => s + toCents(String(r.amount)), 0n);
    const blockGrant = grants
      ? {
          approved: Number(fromCents(sumCents(grants.filter((g) => g.status === BG_STATUS.DISETUJUI)))),
          inProcess: Number(fromCents(sumCents(grants.filter((g) => g.status !== BG_STATUS.DISETUJUI)))),
          count: grants.length,
        }
      : null;
    const pengajuan = grouped
      ? STATUS_GROUPS.map((g) => {
          const rows = grouped.filter((r) => g.statuses.includes(r.status));
          return { key: g.key, label: g.label, count: rows.reduce((s, r) => s + r._count._all, 0), amount: rows.reduce((s, r) => s + Number(r._sum.totalAmount ?? 0), 0) };
        })
      : null;

    res.json({
      success: true,
      data: { year, years, scoped, blockGrant, drauk, pengajuan, tasks: tasks.slice(0, 8), taskCount: tasks.length },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});
