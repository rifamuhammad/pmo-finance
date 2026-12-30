import { Router, type Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { createOrGetBalancedJournal } from '../../shared/accounting-engine.js';
import { pushNotification, formatIdrCompact, compactParts, shortActorName } from '../../shared/notifications.js';
import { nextDocNumber, withDocNumberRetry } from '../../shared/docNumber.js';
import { isUnitScoped } from '../../shared/guards.js';
import { assertActiveBusinessUnit } from '../../shared/business-unit.js';
import { AppError, requireAuth, requirePermission, enforceUnitScope, enforceSeparationOfDuties, isSelfApprovalAllowed } from '../../middleware/auth.js';
import { DRAUK_ACTIVE_STATUSES } from '../budget/drauk.js';
import { UNIT_STATUS } from '../budget/blockGrantAllocation.js';
import { hasPermission, lineFunds, unitFunds } from '../costrequest/flow.js';
import {
  JENIS,
  KELAS,
  KELAS_KET,
  KELAS_LABEL,
  KELAS_PMO,
  KOMPONEN,
  KOMPONEN_KEYS,
  MODA,
  batasTransportDarat,
  type ItemMasuk,
  type Kelas,
  type Konteks,
  lamaPerjalanan,
  susunRincian,
  tahunTarif,
  titleCase,
  validasiRincian,
} from './tarif.js';
import { perjadinPengaturanRouter } from './pengaturan.js';
import { registerAttachmentTarget } from '../attachments/registry.js';
import { removeAttachments } from '../../shared/file-upload.js';
import { PESERTA_MAX, bacaPesertaLuar, buildTemplatePesertaLuar } from './pesertaLuar.js';
import { buildPerjadinExport, type ExportRow } from './exportExcel.js';

/**
 * Perjalanan Dinas (perjadin). Alur disepakati 16 Des 2026 (drawio halaman 2), lalu 21 Des 2026 Manajer Keuangan
 * disisipkan setelah Manajer Unit dan sebelum GM PMO, sama dengan pola Honorarium dan Pengajuan Biaya:
 *
 *   Staff Unit ─► Manajer Unit ─► Manajer Keuangan ─► GM PMO ─► Bendahara ─► perjalanan ─► SPJ ─► Bendahara
 *   mengajukan    setujui/revisi  periksa/revisi      sahkan    cairkan      (pelaksana)   unggah  cek SPJ, catat
 *                 atau tolak      atau tolak          /revisi   uang muka                  bukti   realisasi dan jurnal
 *
 * - Tanpa Purchasing, Cost Control, dan 3 vendor pembanding.
 * - Staff hanya mengisi tujuan, tanggal, keperluan, peserta, pos DRAUK, dan cara bayar. Peserta dari luar UT boleh lewat Excel.
 * - Manajer Unit memilih moda (dan bandara), kelas peserta luar PMO, lalu menyusun rincian biaya otomatis dari SBM
 *   Peraturan Rektor UT No. 62 Tahun 2026 (tarif.ts) saat menyetujui.
 * - Pengaju tidak melihat moda, rincian, dan total sebelum disahkan GM PMO (lihatBiaya). Penyetuju, Bendahara, dan SPI melihat semuanya.
 * - Manajer Keuangan atau GM PMO boleh mengubah rincian langsung, tidak kembali ke staff. Setiap perubahan dicatat
 *   (nilai lama, nilai baru, alasan) di PerjadinLog. Tolak selalu kembali ke staff, bisa diperbaiki dan diajukan ulang.
 * - Dana: disetujui Manajer Unit = dipesan, disahkan GM = komitmen, diselesaikan Bendahara = realisasi sesuai SPJ.
 * - Rapat 22 Des 2026: nomor surat tugas diisi manual GM PMO saat mengesahkan atau menyusul (persuratan belum terintegrasi).
 *   Surat tugas dan rincian biaya dicetak di layar sebagai PDF berkop PMO UTama (web: suratTugasPdf.ts).
 * - 23 Des 2026: menu dipecah jadi Pengajuan (sampai dicairkan) dan SPJ (sesudahnya). Cek SPJ tetap langkah di halaman
 *   detail, bukan menu sendiri, dan tugasnya ikut Antrean Tugas (antrean.ts).
 *
 * Izin memakai permission pengajuan cost yang sudah ada (FIN-37 belum punya permission perjadin):
 *   costrequest:create/submit (Staff Unit), costrequest:approve (Manajer Unit, unit sendiri),
 *   procurement:approve + role FINANCE_MANAGER (Manajer Keuangan), procurement:approve + role GM_PMO (GM PMO),
 *   procurement:finalize (Bendahara).
 */
export const perjadinRouter = Router();
perjadinRouter.use(requireAuth);
// Pengaturan dipasang lebih dulu supaya /pengaturan tidak tertangkap rute /:id.
perjadinRouter.use('/pengaturan', perjadinPengaturanRouter);

export const PJ = {
  DRAFT: 'DRAFT',
  DIAJUKAN: 'DIAJUKAN',
  MENUNGGU_KEUANGAN: 'MENUNGGU_KEUANGAN',
  MENUNGGU_GM: 'MENUNGGU_GM',
  MENUNGGU_PENCAIRAN: 'MENUNGGU_PENCAIRAN',
  BERJALAN: 'BERJALAN',
  SPJ_MENUNGGU_KEUANGAN: 'SPJ_MENUNGGU_KEUANGAN',
  SPJ_MENUNGGU_GM: 'SPJ_MENUNGGU_GM',
  SPJ_DIAJUKAN: 'SPJ_DIAJUKAN',
  SPJ_DIKEMBALIKAN: 'SPJ_DIKEMBALIKAN',
  SELESAI: 'SELESAI',
  DITOLAK: 'DITOLAK',
  DIBATALKAN: 'DIBATALKAN',
} as const;
/** Batas hari kerja/kalender pasca pulang sebelum SPJ ditandai lewat tenggat (aging uang muka). */
export const BATAS_HARI_SPJ = 5;
const EDITABLE: string[] = [PJ.DRAFT, PJ.DITOLAK];
const SPJ_OPEN: string[] = [PJ.BERJALAN, PJ.SPJ_DIKEMBALIKAN];
/** Sudah disahkan GM PMO dan masih aktif/selesai: komitmen atau realisasi tercatat di DRAUK. */
const SUDAH_SAH: string[] = [PJ.MENUNGGU_PENCAIRAN, PJ.BERJALAN, PJ.SPJ_MENUNGGU_KEUANGAN, PJ.SPJ_MENUNGGU_GM, PJ.SPJ_DIAJUKAN, PJ.SPJ_DIKEMBALIKAN, PJ.SELESAI];
/** Status sesudah pengesahan GM yang masih bisa dibatalkan (sebelum SPJ diselesaikan). */
const STATUS_BATAL: string[] = [PJ.MENUNGGU_PENCAIRAN, PJ.BERJALAN, PJ.SPJ_MENUNGGU_KEUANGAN, PJ.SPJ_MENUNGGU_GM, PJ.SPJ_DIKEMBALIKAN, PJ.SPJ_DIAJUKAN];
/** Nomor surat tugas boleh diisi atau diganti GM PMO setelah disahkan, sampai perjalanan selesai. */
const NOMOR_TERBUKA: string[] = [PJ.MENUNGGU_PENCAIRAN, PJ.BERJALAN, PJ.SPJ_MENUNGGU_KEUANGAN, PJ.SPJ_MENUNGGU_GM, PJ.SPJ_DIAJUKAN, PJ.SPJ_DIKEMBALIKAN];
/** Sedang di tangan penyetuju: dana unit dan pos dicek. */
const TAHAP_SETUJU: string[] = [PJ.DIAJUKAN, PJ.MENUNGGU_KEUANGAN, PJ.MENUNGGU_GM];
/** Yang selalu boleh melihat biaya: penyetuju, Bendahara, dan SPI. */
const LIHAT_BIAYA_PERMISSIONS = ['costrequest:approve', 'procurement:approve', 'procurement:finalize', 'audit:view'];
/** Urutan tahap untuk layar. */
const STAGES: { key: string; statuses: string[] }[] = [
  { key: 'PENGAJUAN', statuses: [PJ.DRAFT, PJ.DITOLAK] },
  { key: 'UNIT', statuses: [PJ.DIAJUKAN] },
  { key: 'KEUANGAN', statuses: [PJ.MENUNGGU_KEUANGAN] },
  { key: 'GM', statuses: [PJ.MENUNGGU_GM] },
  { key: 'PENCAIRAN', statuses: [PJ.MENUNGGU_PENCAIRAN] },
  { key: 'SPJ', statuses: [PJ.BERJALAN, PJ.SPJ_DIKEMBALIKAN] },
  { key: 'CEK_SPJ', statuses: [PJ.SPJ_MENUNGGU_KEUANGAN, PJ.SPJ_MENUNGGU_GM, PJ.SPJ_DIAJUKAN] },
];

const ENTITY_TYPE = 'Perjadin';
const MODULE = 'PERJADIN';

const TARGET_URL = '/pengeluaran/perjadin';
/** Sudah dicairkan: perjalanan pindah dari menu Pengajuan ke menu SPJ. */
export const FASE_SPJ: string[] = [PJ.BERJALAN, PJ.SPJ_MENUNGGU_KEUANGAN, PJ.SPJ_MENUNGGU_GM, PJ.SPJ_DIAJUKAN, PJ.SPJ_DIKEMBALIKAN, PJ.SELESAI];
/** Perjalanan berada di bawah menu SPJ: sudah masuk fase SPJ, atau dibatalkan setelah pencairan. */
export const diFaseSpj = (pj: { status: string; advancePaidAt?: Date | string | null }) =>
  FASE_SPJ.includes(pj.status) || (pj.status === PJ.DIBATALKAN && Boolean(pj.advancePaidAt));
/** Halaman detail sesuai menunya (Pengajuan atau SPJ), untuk notifikasi dan Antrean Tugas. */
export const tautanPerjadin = (id: string, status: string, advancePaidAt?: Date | string | null) =>
  diFaseSpj({ status, advancePaidAt }) ? `${TARGET_URL}/spj/${id}` : `${TARGET_URL}/${id}`;
/** Uang Muka Kegiatan di bagan akun resmi PMO (Pertor 310). Tetap di kode, tidak diatur dari layar. */
export const AKUN_UANG_MUKA = '110501010100';
const VIEW_PERMISSIONS = ['costrequest:view', 'procurement:view'];

type Db = Prisma.TransactionClient | typeof prisma;
type User = NonNullable<Express.Request['user']>;

/**
 * Lampiran perjalanan dinas (notulen 22 Des 2026):
 * - PENDUKUNG: pengaju melampirkan dokumen pendukung (undangan, TOR, surat permohonan) dari form pengajuan, masing-masing
 *   dengan nama dokumen. Bisa diubah selama pengajuan masih draf atau ditolak, paling banyak MAKS_PENDUKUNG.
 * - BUKTI_TRANSFER: Bendahara mengunggah bukti transfer uang muka atau talangan ke rekening pelaksana, supaya staf bisa melihatnya.
 * - Dokumen SPJ (notulen 23 Des 2026 + bukti pengembalian kondisional):
 *   SPJ_LAPORAN laporan perjalanan, SPJ_KUITANSI kuitansi uang muka (hanya kalau dibayar dengan uang muka, karena
 *   talangan belum menerima uang saat SPJ), SPJ_RAMPUNG perhitungan rampung, SPJ_DOC bukti perjalanan (tiket,
 *   boarding pass, invoice hotel), dan SPJ_PENGEMBALIAN bukti transfer pengembalian sisa uang muka (wajib hanya jika
 *   UANG_MUKA dan realisasi < uang muka). Tanpa nama dokumen karena jenisnya sudah jadi judul baris. Diunggah pengaju
 *   selama SPJ belum dikirim atau dikembalikan Bendahara, paling banyak MAKS_SPJ berkas per dokumen.
 * Semua yang boleh membuka perjalanan dinas boleh melihat lampirannya.
 */
export const MAKS_PENDUKUNG = 10;
export const MAKS_SPJ = 20;
/** Dokumen SPJ dan namanya di layar, urut seperti kartunya. */
export const DOKUMEN_SPJ = {
  SPJ_LAPORAN: 'Laporan perjalanan',
  SPJ_KUITANSI: 'Kuitansi uang muka',
  SPJ_RAMPUNG: 'Rampung',
  SPJ_DOC: 'Bukti perjalanan',
  SPJ_PENGEMBALIAN: 'Bukti pengembalian dana',
} as const;
type JenisSpj = keyof typeof DOKUMEN_SPJ;
const JENIS_SPJ = Object.keys(DOKUMEN_SPJ) as JenisSpj[];
/** Dokumen SPJ yang wajib diunggah sebelum SPJ dikirim. Bukti pengembalian hanya wajib kalau ada sisa uang muka (> 0). */
export const dokumenSpjWajib = (caraBayar: string, perluPengembalian = false) =>
  JENIS_SPJ.filter((j) => {
    if (j === 'SPJ_KUITANSI') return caraBayar === 'UANG_MUKA';
    if (j === 'SPJ_PENGEMBALIAN') return caraBayar === 'UANG_MUKA' && perluPengembalian;
    return true;
  });
const STATUS_BUKTI_TRANSFER: string[] = [PJ.MENUNGGU_PENCAIRAN, PJ.BERJALAN, PJ.SPJ_MENUNGGU_KEUANGAN, PJ.SPJ_MENUNGGU_GM, PJ.SPJ_DIAJUKAN, PJ.SPJ_DIKEMBALIKAN];
registerAttachmentTarget({
  module: MODULE,
  label: 'Perjalanan Dinas',
  documentTypes: ['PENDUKUNG', 'BUKTI_TRANSFER', ...JENIS_SPJ],
  uploadPermission: VIEW_PERMISSIONS,
  viewPermission: VIEW_PERMISSIONS,
  loadOwner: async (id) =>
    z.string().uuid().safeParse(id).success ? prisma.perjadin.findUnique({ where: { id }, select: { businessUnitId: true, docNumber: true } }) : null,
  canModify: async ({ documentType, entityId, user, action }) => {
    const pj = await prisma.perjadin.findUnique({ where: { id: entityId }, select: { status: true, createdById: true, caraBayar: true } });
    if (!pj) return 'Perjalanan dinas tidak ditemukan.';
    if (documentType === 'PENDUKUNG') {
      if (pj.createdById !== user.userId || !hasPermission(user, 'costrequest:create')) return 'Dokumen pendukung diunggah pengaju perjalanan dinas.';
      if (!EDITABLE.includes(pj.status)) return 'Dokumen pendukung hanya bisa diubah selama pengajuan masih draf atau ditolak.';
      if (action === 'upload' && (await prisma.fileAttachment.count({ where: { module: MODULE, entityId, documentType } })) >= MAKS_PENDUKUNG) {
        return `Paling banyak ${MAKS_PENDUKUNG} dokumen pendukung.`;
      }
      return null;
    }
    if (documentType === 'BUKTI_TRANSFER') {
      if (!hasPermission(user, 'procurement:finalize')) return 'Bukti transfer diunggah Bendahara.';
      if (!STATUS_BUKTI_TRANSFER.includes(pj.status)) return 'Bukti transfer hanya bisa diubah setelah disahkan GM PMO dan sebelum perjalanan selesai.';
      return null;
    }
    if (pj.createdById !== user.userId || !hasPermission(user, 'costrequest:submit')) return 'Dokumen SPJ diunggah pengaju perjalanan dinas.';
    if (!SPJ_OPEN.includes(pj.status)) return 'Dokumen SPJ hanya bisa diubah saat SPJ belum dikirim atau dikembalikan Bendahara.';
    if (action === 'upload' && documentType === 'SPJ_KUITANSI' && pj.caraBayar !== 'UANG_MUKA') return 'Kuitansi uang muka hanya untuk perjalanan dengan uang muka.';
    if (action === 'upload' && documentType === 'SPJ_PENGEMBALIAN' && pj.caraBayar !== 'UANG_MUKA') return 'Bukti pengembalian dana hanya untuk perjalanan dengan uang muka.';
    if (action === 'upload' && (await prisma.fileAttachment.count({ where: { module: MODULE, entityId, documentType } })) >= MAKS_SPJ) {
      return `Paling banyak ${MAKS_SPJ} berkas ${DOKUMEN_SPJ[documentType as JenisSpj] ?? 'dokumen SPJ'}.`;
    }
    return null;
  },
});
const money = (c: bigint) => Number(fromCents(c));
const rp = (c: bigint) => `Rp ${money(c).toLocaleString('id-ID')}`;
const isGm = (u: User) => u.roleCode === 'GM_PMO' || u.roleCode === 'SUPER_ADMIN';
const isFm = (u: User) => u.roleCode === 'FINANCE_MANAGER' || u.roleCode === 'SUPER_ADMIN';
const requireView = (req: Express.Request, _res: unknown, next: (e?: unknown) => void) =>
  next(VIEW_PERMISSIONS.some((p) => hasPermission(req.user!, p)) ? undefined : new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki izin untuk membuka perjalanan dinas.'));
/** Susun rincian hanya untuk penyetuju: tarif dan komponen biaya tidak ditampilkan ke pengaju. */
const requirePenyusun = (req: Express.Request, _res: unknown, next: (e?: unknown) => void) =>
  next(['costrequest:approve', 'procurement:approve'].some((p) => hasPermission(req.user!, p)) ? undefined : new AppError(403, 'FORBIDDEN', 'Rincian biaya disusun Manajer Unit.'));
const requireBatal = (req: Express.Request, _res: unknown, next: (e?: unknown) => void) =>
  next(
    ['procurement:finalize', 'procurement:approve'].some((p) => hasPermission(req.user!, p))
      ? undefined
      : new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki izin untuk membatalkan perjalanan dinas.')
  );
export const lihatBiaya = (pj: { status: string }, user: User) =>
  SUDAH_SAH.includes(pj.status) || pj.status === PJ.DIBATALKAN || LIHAT_BIAYA_PERMISSIONS.some((p) => hasPermission(user, p));
export const todayJakarta = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());

// -------------------------------------------------------------
// Muat dan serialisasi
// -------------------------------------------------------------
const bankSelect = { id: true, code: true, bankName: true, accountNumberMasked: true, accountHolder: true, glAccountCode: true } as const;
const include = {
  businessUnit: { select: { id: true, code: true, name: true } },
  budget: { select: { id: true, docNumber: true, fiscalPeriod: { select: { code: true } } } },
  budgetLine: { select: { id: true, description: true, accountCode: true, costCenterId: true } },
  // NIP pegawai PMO untuk surat tugas. NIK dan data gaji tidak ikut.
  peserta: { orderBy: { urutan: 'asc' }, include: { employee: { select: { nip: true } } } },
  items: { orderBy: { urutan: 'asc' }, include: { sbmTarif: { select: { sumber: true } } } },
  advanceBankAccount: { select: bankSelect },
  settleBankAccount: { select: bankSelect },
} satisfies Prisma.PerjadinInclude;
type PjFull = Prisma.PerjadinGetPayload<{ include: typeof include }>;

async function loadOrThrow(db: Db, id: string, user: User) {
  if (!z.string().uuid().safeParse(id).success) throw new AppError(404, 'PERJADIN_NOT_FOUND', 'Perjalanan dinas tidak ditemukan.');
  const pj = await db.perjadin.findUnique({ where: { id }, include });
  if (!pj) throw new AppError(404, 'PERJADIN_NOT_FOUND', 'Perjalanan dinas tidak ditemukan.');
  if (isUnitScoped(user)) enforceUnitScope(user, pj.businessUnitId);
  return pj;
}

export function actionsOf(pj: { status: string; createdById: string }, user: User) {
  const isCreator = pj.createdById === user.userId;
  const blockedAsCreator = isCreator && !isSelfApprovalAllowed();
  const can = (p: string) => hasPermission(user, p);
  return {
    canEdit: EDITABLE.includes(pj.status) && isCreator && can('costrequest:create'),
    canSubmit: EDITABLE.includes(pj.status) && isCreator && can('costrequest:submit'),
    canDelete: EDITABLE.includes(pj.status) && isCreator && can('costrequest:create'),
    canWithdraw: pj.status === PJ.DIAJUKAN && isCreator && can('costrequest:submit'),
    canUnitDecide: pj.status === PJ.DIAJUKAN && !blockedAsCreator && can('costrequest:approve'),
    canFmDecide: pj.status === PJ.MENUNGGU_KEUANGAN && !blockedAsCreator && can('procurement:approve') && isFm(user),
    canGmDecide: pj.status === PJ.MENUNGGU_GM && !blockedAsCreator && can('procurement:approve') && isGm(user),
    canCair: pj.status === PJ.MENUNGGU_PENCAIRAN && !blockedAsCreator && can('procurement:finalize'),
    canSpj: SPJ_OPEN.includes(pj.status) && isCreator && can('costrequest:submit'),
    canSpjFmDecide: pj.status === PJ.SPJ_MENUNGGU_KEUANGAN && !blockedAsCreator && can('procurement:approve') && isFm(user),
    canSpjGmDecide: pj.status === PJ.SPJ_MENUNGGU_GM && !blockedAsCreator && can('procurement:approve') && isGm(user),
    canSettle: pj.status === PJ.SPJ_DIAJUKAN && !blockedAsCreator && can('procurement:finalize'),
    canNomorSurat: NOMOR_TERBUKA.includes(pj.status) && !blockedAsCreator && can('procurement:approve') && isGm(user),
    /**
     * Pembatalan setelah disahkan GM PMO:
     * - Sebelum dicairkan (MENUNGGU_PENCAIRAN): Bendahara atau GM PMO (melepas komitmen DRAUK).
     * - Setelah dicairkan / berjalan (BERJALAN, SPJ_MENUNGGU_KEUANGAN, SPJ_MENUNGGU_GM, SPJ_DIKEMBALIKAN, SPJ_DIAJUKAN):
     *   Bendahara (untuk memverifikasi pengembalian uang muka 100% dan mencatat jurnal pembalik bila Uang Muka).
     */
    canCancel:
      !blockedAsCreator &&
      ((pj.status === PJ.MENUNGGU_PENCAIRAN && (can('procurement:finalize') || (can('procurement:approve') && isGm(user)))) ||
        (([PJ.BERJALAN, PJ.SPJ_MENUNGGU_KEUANGAN, PJ.SPJ_MENUNGGU_GM, PJ.SPJ_DIKEMBALIKAN, PJ.SPJ_DIAJUKAN] as string[]).includes(pj.status) && can('procurement:finalize'))),
  };
}

function hariPascaKembaliOf(tanggalKembali: Date) {
  const today = Date.parse(`${todayJakarta()}T00:00:00.000Z`);
  const kembali = Date.parse(`${tanggalKembali.toISOString().slice(0, 10)}T00:00:00.000Z`);
  return Math.round((today - kembali) / 86_400_000);
}

function serialize(pj: PjFull, user: User) {
  const { hari, malam } = lamaPerjalanan(pj.tanggalBerangkat, pj.tanggalKembali);
  const hariPascaKembali = hariPascaKembaliOf(pj.tanggalKembali);
  const terlambatSpj = SPJ_OPEN.includes(pj.status) && hariPascaKembali > BATAS_HARI_SPJ;
  const base = {
    ...pj,
    hari,
    malam,
    hariPascaKembali,
    terlambatSpj,
    alasanLebihRealisasi: pj.spjReport,
    peserta: pj.peserta.map((p) => ({ ...p, kelasLabel: KELAS_LABEL[p.kelas as Kelas] ?? p.kelas })),
    /** Tahun anggaran DRAUK, untuk surat tugas. Cara bacanya sama dengan /options. */
    tahunAnggaran: Number(pj.budget.fiscalPeriod.code.replace(/\D/g, '')) || null,
    cancelNote: pj.status === PJ.DIBATALKAN ? pj.rejectNote : null,
    cancelledByName: pj.status === PJ.DIBATALKAN ? pj.rejectedByName : null,
    cancelledAt: pj.status === PJ.DIBATALKAN ? pj.settledAt : null,
    stage: pj.status === PJ.SELESAI ? STAGES.length : STAGES.findIndex((s) => s.statuses.includes(pj.status)),
    actions: actionsOf(pj, user),
  };
  if (!lihatBiaya(pj, user)) {
    // Pengaju belum boleh melihat moda, rincian, dan total sebelum disahkan GM PMO.
    return {
      ...base,
      moda: null,
      bandaraTujuan: null,
      alasanLebihPlafon: null,
      totalAmount: null,
      submittedAmount: null,
      advanceAmount: 0,
      realizedAmount: 0,
      items: [],
      biayaTersembunyi: true,
    };
  }
  return {
    ...base,
    totalAmount: Number(pj.totalAmount),
    submittedAmount: Number(pj.submittedAmount),
    advanceAmount: Number(pj.advanceAmount),
    realizedAmount: Number(pj.realizedAmount),
    biayaTersembunyi: false,
    items: pj.items.map(({ sbmTarif, ...i }) => ({
      ...i,
      komponenLabel: KOMPONEN[i.komponen as keyof typeof KOMPONEN] ?? i.komponen,
      volume: Number(i.volume),
      plafon: i.plafon === null ? null : Number(i.plafon),
      hargaSatuan: Number(i.hargaSatuan),
      total: Number(i.total),
      realisasi: i.realisasi === null ? null : Number(i.realisasi),
      sumber: sbmTarif?.sumber ?? null,
    })),
  };
}

/** Riwayat untuk layar. Pengaju yang belum boleh melihat biaya tidak menerima nilai rincian. */
function logsUntuk(logs: { aksi: string; catatan: string | null; perubahan: Prisma.JsonValue }[], pj: { status: string }, user: User) {
  if (lihatBiaya(pj, user)) return logs;
  return logs.map((l) => ({
    ...l,
    perubahan: null,
    catatan: l.aksi.startsWith('RINCIAN_') ? 'Rincian biaya disusun' : l.aksi.startsWith('REVISI_') ? 'Rincian biaya diubah' : l.catatan,
  }));
}

async function audit(db: Db, user: User, requestId: string | undefined, pj: { id: string; docNumber: string }, action: string, summary: string, afterData?: unknown) {
  await recordAuditLog(
    {
      actorId: user.userId,
      actorName: user.fullName,
      actorRole: user.roleCode,
      action,
      module: MODULE,
      entityType: ENTITY_TYPE,
      entityId: pj.id,
      entityCode: pj.docNumber,
      summary,
      afterData: afterData as any,
      requestId,
    },
    db as any
  );
}

/** Riwayat yang tampil di layar, plus audit log di transaksi yang sama. */
async function catat(
  db: Db,
  user: User,
  requestId: string | undefined,
  pj: { id: string; docNumber: string },
  aksi: string,
  ringkasan: string,
  opts: { catatan?: string | null; perubahan?: unknown } = {}
) {
  await db.perjadinLog.create({
    data: {
      perjadinId: pj.id,
      aksi,
      actorId: user.userId,
      actorName: user.fullName,
      actorRole: user.roleCode,
      catatan: opts.catatan ?? ringkasan,
      perubahan: (opts.perubahan ?? undefined) as Prisma.InputJsonValue | undefined,
    },
  });
  await audit(db, user, requestId, pj, `PERJADIN_${aksi}`, `${ringkasan} ${pj.docNumber}${opts.catatan ? `: ${opts.catatan}` : ''}`, opts.perubahan);
}

// -------------------------------------------------------------
// Dana
// -------------------------------------------------------------
async function masalahDana(db: Db, pj: { id: string; budgetId: string; budgetLineId: string; totalAmount: Prisma.Decimal }) {
  const total = toCents(pj.totalAmount);
  const problems: string[] = [];
  const unit = await unitFunds(db, pj.budgetId, pj.id);
  if (total > unit.available) problems.push(`Total ${rp(total)} melebihi dana unit yang tersedia ${rp(unit.available > 0n ? unit.available : 0n)}.`);
  const line = (await lineFunds(db, [pj.budgetLineId], pj.id)).get(pj.budgetLineId);
  if (line && total > line.available) problems.push(`Sisa pagu pos ${rp(line.available > 0n ? line.available : 0n)}, diajukan ${rp(total)}.`);
  return problems;
}

/** Cek kecukupan dana tambahan saat realisasi SPJ melebihi total yang sudah dikomitmenkan di DRAUK. */
async function masalahDanaTambahan(db: Db, pj: { id: string; budgetId: string; budgetLineId: string }, tambahan: bigint) {
  if (tambahan <= 0n) return [];
  const problems: string[] = [];
  const unit = await unitFunds(db, pj.budgetId, pj.id);
  if (tambahan > unit.available) problems.push(`Kelebihan realisasi ${rp(tambahan)} melebihi dana unit yang tersedia ${rp(unit.available > 0n ? unit.available : 0n)}.`);
  const line = (await lineFunds(db, [pj.budgetLineId], pj.id)).get(pj.budgetLineId);
  if (line && tambahan > line.available) problems.push(`Kelebihan realisasi ${rp(tambahan)} melebihi sisa pagu pos ${rp(line.available > 0n ? line.available : 0n)}.`);
  return problems;
}

/** Ringkasan posisi pagu pos DRAUK untuk tabel kontrol pagu di dokumen SPP PMO UTama. */
async function posisiPaguPos(db: Db, pj: PjFull) {
  const line = (await lineFunds(db, [pj.budgetLineId], pj.id)).get(pj.budgetLineId);
  if (!line) return null;
  // Nilai SPP ini mengikuti total yang disahkan (atau realisasi akhir untuk talangan yang sudah selesai).
  const sppIni = pj.status === PJ.SELESAI && pj.caraBayar === 'TALANGAN' ? toCents(pj.realizedAmount) : toCents(pj.totalAmount);
  // Setelah disahkan GM, komitmen/realisasi perjadin ini sudah masuk di line.used; kurangi agar tidak dihitung ganda.
  const sudahDiUsed = pj.status === PJ.SELESAI ? toCents(pj.realizedAmount) : SUDAH_SAH.includes(pj.status) ? toCents(pj.totalAmount) : 0n;
  const terpakaiSebelumnyaRaw = line.used + line.reserved - sudahDiUsed;
  const terpakaiSebelumnya = terpakaiSebelumnyaRaw > 0n ? terpakaiSebelumnyaRaw : 0n;
  const totalSdIni = terpakaiSebelumnya + sppIni;
  const sisaPagu = line.pagu - totalSdIni;
  return {
    pagu: money(line.pagu),
    terpakaiSebelumnya: money(terpakaiSebelumnya),
    sppIni: money(sppIni),
    totalSdIni: money(totalSdIni),
    sisaPagu: money(sisaPagu),
  };
}

/** Dana yang masih bisa dipakai perjadin ini (pesanannya sendiri tidak dihitung). Dipakai layar susun rincian Manajer Unit. */
async function danaTersedia(db: Db, pj: { id: string; budgetId: string; budgetLineId: string }) {
  const unit = await unitFunds(db, pj.budgetId, pj.id);
  const line = (await lineFunds(db, [pj.budgetLineId], pj.id)).get(pj.budgetLineId);
  return { unit: money(unit.available), pos: line ? money(line.available) : 0 };
}

async function geserDana(db: Db, pj: { budgetId: string; budgetLineId: string }, komitmen: bigint, realisasi = 0n) {
  const c = (x: bigint) => fromCents(x < 0n ? -x : x);
  const op = (x: bigint) => (x < 0n ? 'decrement' : 'increment');
  const data = (field: 'committedAmount' | 'actualAmount' | 'totalCommitted' | 'totalActual', x: bigint) => (x === 0n ? {} : { [field]: { [op(x)]: c(x) } });
  await db.budgetLine.update({ where: { id: pj.budgetLineId }, data: { ...data('committedAmount', komitmen), ...data('actualAmount', realisasi) } });
  await db.budget.update({ where: { id: pj.budgetId }, data: { ...data('totalCommitted', komitmen), ...data('totalActual', realisasi) } });
}

// -------------------------------------------------------------
// Validasi isi pengajuan
// -------------------------------------------------------------
const tanggal = (label: string) =>
  z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, `${label} harus berformat YYYY-MM-DD.`)
    .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00.000Z`)) && new Date(`${v}T00:00:00.000Z`).toISOString().startsWith(v), `${label} tidak valid.`);
/** Nominal uang dari form: string desimal, maksimal 2 angka di belakang koma (docs/iterasi-1/security.md bagian 7). */
const moneyStr = (pesan: string) =>
  z
    .string()
    .trim()
    .regex(/^\d{1,13}(\.\d{1,2})?$/, 'Nominal harus angka positif dengan maksimal 2 angka di belakang koma.')
    .refine((v) => toCents(v) > 0n, pesan);
/** Jenis peserta: pegawai PMO (Master Karyawan), pegawai UT di luar PMO (isi unit UT), atau dari luar UT (isi instansi, boleh lewat Excel). */
export const KATEGORI_PESERTA = ['PMO', 'UT', 'LUAR'] as const;
/** Isian staff: pegawai PMO dipilih dari Master Karyawan, peserta lain diisi nama dan unit UT atau instansinya. */
const pesertaSchema = z
  .object({
    key: z.string().min(1).max(60),
    employeeId: z.string().uuid('Peserta tidak valid.').optional(),
    nama: z.string().trim().max(120).optional(),
    instansi: z.string().trim().max(120).optional(),
    jabatan: z.string().trim().max(120).optional(),
    kategori: z.enum(KATEGORI_PESERTA, { errorMap: () => ({ message: 'Pilih jenis peserta.' }) }),
    // Notulen 22 Des 2026: pengaju boleh mengusulkan transport dalam kota, paling tinggi batas atas SBM.
    usulanTransport: moneyStr('Usulan transport harus lebih dari 0.').nullish(),
  })
  .strict();
const tujuanSchema = {
  jenis: z.enum(JENIS, { errorMap: () => ({ message: 'Pilih luar kota atau dalam kota.' }) }),
  provinsi: z.string().trim().min(3, 'Pilih provinsi tujuan.').max(60),
  kotaTujuan: z.string().trim().min(2, 'Isi kota tujuan.').max(120),
  tanggalBerangkat: tanggal('Tanggal berangkat'),
  tanggalKembali: tanggal('Tanggal kembali'),
};
const modaSchema = {
  moda: z.enum(MODA, { errorMap: () => ({ message: 'Pilih moda transportasi.' }) }),
  bandaraTujuan: z.string().trim().max(60).nullable().optional(),
};
const bodySchema = z
  .object({
    budgetId: z.string().uuid('Pilih DRAUK unit.'),
    budgetLineId: z.string().uuid('Pilih pos DRAUK yang dibebani.'),
    ...tujuanSchema,
    keperluan: z.string().trim().min(10, 'Tulis keperluan perjalanan, minimal 10 karakter.').max(1000),
    output: z.string().trim().max(1000).optional(),
    caraBayar: z.enum(['UANG_MUKA', 'TALANGAN']),
    peserta: z.array(pesertaSchema).min(1, 'Tambahkan minimal satu peserta.').max(PESERTA_MAX, `Maksimal ${PESERTA_MAX} peserta dalam satu pengajuan.`),
  })
  .strict();
/** Susun rincian (pratinjau untuk Manajer Unit). Pegawai PMO (ada employeeId) selalu kelas IV, kelas peserta lain dikirim apa adanya. */
const rincianSchema = z
  .object({
    ...tujuanSchema,
    ...modaSchema,
    peserta: z.array(z.object({ key: z.string().min(1).max(60), employeeId: z.string().uuid().optional(), kelas: z.enum(KELAS).optional() }).strict()).min(1).max(PESERTA_MAX),
  })
  .strict();

type Tujuan = Omit<Konteks, 'moda' | 'bandaraTujuan'>;
/** Tujuan dan tanggal dari staff. */
async function cekTujuan(db: Db, input: z.infer<z.ZodObject<typeof tujuanSchema>>): Promise<Tujuan> {
  const berangkat = new Date(`${input.tanggalBerangkat}T00:00:00.000Z`);
  const kembali = new Date(`${input.tanggalKembali}T00:00:00.000Z`);
  if (kembali < berangkat) throw new AppError(400, 'TANGGAL_TERBALIK', 'Tanggal kembali tidak boleh sebelum tanggal berangkat.');
  const { hari } = lamaPerjalanan(berangkat, kembali);
  if (hari > 30) throw new AppError(400, 'TERLALU_LAMA', 'Perjalanan dinas paling lama 30 hari dalam satu pengajuan.');
  const tahun = await tahunTarif(db, berangkat);
  const prov = await db.sbmTarif.findFirst({ where: { tahun, kategori: 'UANG_HARIAN_LUAR_KOTA', provinsi: input.provinsi }, select: { id: true } });
  if (!prov) throw new AppError(400, 'PROVINSI_TIDAK_ADA', 'Provinsi tujuan tidak ada di daftar SBM.');
  return { jenis: input.jenis, provinsi: input.provinsi, kotaTujuan: input.kotaTujuan, berangkat, kembali };
}

/** Moda dan bandara dari Manajer Unit. */
async function cekModa(db: Db, tujuan: Tujuan, input: { moda: Konteks['moda']; bandaraTujuan?: string | null }): Promise<Konteks> {
  if (tujuan.jenis === 'DALAM_KOTA' && !['DARAT', 'KENDARAAN_DINAS'].includes(input.moda)) {
    throw new AppError(400, 'MODA_DALAM_KOTA', 'Perjalanan dalam kota memakai transport darat atau kendaraan dinas.');
  }
  let bandara: string | null = null;
  if (input.moda === 'PESAWAT') {
    const tahun = await tahunTarif(db, tujuan.berangkat);
    bandara = (input.bandaraTujuan ?? '').toUpperCase() || null;
    const tiket = bandara && (await db.sbmTarif.findFirst({ where: { tahun, kategori: 'TIKET_PESAWAT', asal: 'JAKARTA', tujuan: bandara }, select: { id: true } }));
    if (!tiket) throw new AppError(400, 'BANDARA_TIDAK_ADA', 'Pilih kota bandara tujuan dari daftar tiket SBM.');
  }
  return { ...tujuan, moda: input.moda, bandaraTujuan: bandara };
}

/** Karyawan yang masih bisa ditugaskan: belum keluar dan tidak berstatus berhenti. */
const karyawanAktif = (): Prisma.EmployeeWhereInput => ({
  status: { not: 'RESIGNED' },
  OR: [{ exitDate: null }, { exitDate: { gte: new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`) } }],
});

/**
 * Pegawai PMO dibaca dari Master Karyawan: nama dan jabatan tidak bisa diisi sendiri, kelasnya selalu IV.
 * Pegawai UT di luar PMO: nama dan unit UT wajib. Dari luar UT: nama dan instansi wajib.
 * Keduanya bukan pegawai PMO: kelasnya sementara IV, dipilih Manajer Unit saat menyusun rincian.
 */
async function siapkanPeserta(db: Db, list: z.infer<typeof pesertaSchema>[], tujuan: Tujuan) {
  // Usulan transport hanya untuk dalam kota, dan tidak boleh di atas batas atas SBM kota tujuan.
  const adaUsulan = list.some((p) => p.usulanTransport);
  if (adaUsulan && tujuan.jenis !== 'DALAM_KOTA') {
    throw new AppError(400, 'USULAN_LUAR_KOTA', 'Usulan transport hanya untuk perjalanan dinas dalam kota.');
  }
  const batas = adaUsulan ? await batasTransportDarat(db, tujuan.kotaTujuan, tujuan.berangkat) : null;
  if (adaUsulan && !batas) {
    throw new AppError(400, 'USULAN_TANPA_BATAS', `${tujuan.kotaTujuan} belum punya batas atas transport di SBM. Kosongkan usulan, nilainya ditentukan Manajer Unit.`);
  }
  const usulanOf = (p: z.infer<typeof pesertaSchema>, nama: string) => {
    if (!p.usulanTransport) return null;
    if (toCents(p.usulanTransport) > toCents(batas!.besaran)) {
      throw new AppError(400, 'USULAN_LEBIH_BATAS', `Usulan transport ${nama} melebihi batas atas SBM ${rp(toCents(batas!.besaran))} sekali jalan.`);
    }
    return fromCents(toCents(p.usulanTransport));
  };
  const ids = list.filter((p) => p.kategori === 'PMO' && p.employeeId).map((p) => p.employeeId!);
  if (new Set(ids).size !== ids.length) throw new AppError(400, 'PESERTA_GANDA', 'Ada peserta yang dipilih dua kali.');
  if (new Set(list.map((p) => p.key)).size !== list.length) throw new AppError(400, 'PESERTA_GANDA', 'Ada peserta yang dipilih dua kali.');
  const karyawan = new Map(
    (await db.employee.findMany({ where: { id: { in: ids }, ...karyawanAktif() }, select: { id: true, fullName: true, position: true } })).map((e) => [e.id, e])
  );
  return list.map((p, urutan) => {
    if (p.kategori === 'PMO') {
      const e = p.employeeId ? karyawan.get(p.employeeId) : undefined;
      if (!e) throw new AppError(400, 'PESERTA_TIDAK_ADA', 'Peserta pegawai harus dipilih dari Master Karyawan yang aktif.');
      return { employeeId: e.id, nama: e.fullName, instansi: null, jabatan: e.position || null, kelas: KELAS_PMO, kategori: 'PMO', pihakLuar: false, urutan, usulanTransport: usulanOf(p, e.fullName) };
    }
    if (!p.nama || p.nama.length < 2) throw new AppError(400, 'PESERTA_NAMA', 'Isi nama peserta.');
    if (!p.instansi || p.instansi.length < 2) {
      throw p.kategori === 'UT'
        ? new AppError(400, 'PESERTA_UNIT', `Isi unit UT untuk ${p.nama}.`)
        : new AppError(400, 'PESERTA_INSTANSI', `Isi instansi untuk ${p.nama}.`);
    }
    return { employeeId: null, nama: p.nama, instansi: p.instansi, jabatan: p.jabatan || null, kelas: KELAS_PMO, kategori: p.kategori, pihakLuar: true, urutan, usulanTransport: usulanOf(p, p.nama) };
  });
}

async function resolveBody(db: Db, user: User, body: z.infer<typeof bodySchema>) {
  const budget = await db.budget.findUnique({ where: { id: body.budgetId }, select: { id: true, businessUnitId: true, isDrauk: true, status: true } });
  if (!budget || !budget.isDrauk || !DRAUK_ACTIVE_STATUSES.includes(budget.status)) throw new AppError(400, 'NOT_DRAUK', 'Perjalanan dinas harus memakai DRAUK unit yang aktif.');
  enforceUnitScope(user, budget.businessUnitId);
  if (isUnitScoped(user) && user.businessUnitId !== budget.businessUnitId) {
    throw new AppError(403, 'CROSS_UNIT_FORBIDDEN', 'Anda hanya bisa mengajukan untuk unit Anda sendiri.');
  }
  const line = await db.budgetLine.findFirst({ where: { id: body.budgetLineId, budgetId: budget.id }, select: { id: true } });
  if (!line) throw new AppError(400, 'LINE_NOT_IN_DRAUK', 'Pos yang dipilih bukan milik DRAUK ini.');

  const ctx = await cekTujuan(db, body);
  const peserta = await siapkanPeserta(db, body.peserta, ctx);
  return {
    budget,
    data: {
      budgetId: budget.id,
      budgetLineId: line.id,
      jenis: ctx.jenis,
      provinsi: ctx.provinsi,
      kotaTujuan: ctx.kotaTujuan,
      tanggalBerangkat: ctx.berangkat,
      tanggalKembali: ctx.kembali,
      keperluan: body.keperluan,
      output: body.output || null,
      caraBayar: body.caraBayar,
      // Rincian disusun Manajer Unit. Mengubah pengajuan mengosongkan rincian lama.
      moda: null,
      bandaraTujuan: null,
      alasanLebihPlafon: null,
      totalAmount: '0',
      submittedAmount: '0',
    },
    peserta,
  };
}

async function tulisPeserta(tx: Prisma.TransactionClient, perjadinId: string, peserta: Awaited<ReturnType<typeof siapkanPeserta>>) {
  await tx.perjadinPeserta.createMany({ data: peserta.map((p) => ({ perjadinId, ...p })) });
}

// -------------------------------------------------------------
// Notifikasi
// -------------------------------------------------------------
type Cat = Parameters<typeof pushNotification>[1]['category'];
async function kabari(tx: Prisma.TransactionClient, pj: { id: string; docNumber: string; kotaTujuan: string; totalAmount: Prisma.Decimal; createdById: string; createdByName: string; businessUnitId: string; advancePaidAt?: Date | null }, status: string, actor: User, note?: string | null) {
  await tx.notification.updateMany({
    where: { entityType: ENTITY_TYPE, entityId: pj.id, category: { in: ['APPROVAL_REQUIRED', 'REVISION_REQUIRED'] }, isRead: false },
    data: { isRead: true },
  });
  // Klik notifikasi langsung membuka halaman detailnya, di menu Pengajuan atau SPJ.
  const base = { targetUrl: tautanPerjadin(pj.id, status, pj.advancePaidAt), entityType: ENTITY_TYPE, entityId: pj.id };
  // Saat baru diajukan, rincian belum disusun Manajer Unit: belum ada nominal.
  const amount = status === PJ.DIAJUKAN || Number(pj.totalAmount) <= 0 ? null : formatIdrCompact(Number(pj.totalAmount));
  const msg = compactParts([`Perjadin ke ${pj.kotaTujuan}`, amount, `Dari ${shortActorName(pj.createdByName)}`]);
  const toRole = (roleCode: string, title: string) => pushNotification(tx, { ...base, roleCode, category: 'APPROVAL_REQUIRED', title, message: msg, severity: 'INFO' });
  const toCreator = (title: string, category: Cat, severity: 'INFO' | 'WARNING' = 'INFO') =>
    pushNotification(tx, { ...base, userId: pj.createdById, category, title, message: compactParts([`Perjadin ke ${pj.kotaTujuan}`, note ?? null, `Oleh ${shortActorName(actor.fullName)}`]), severity });
  switch (status) {
    case PJ.DIAJUKAN: {
      const managers = await tx.user.findMany({ where: { roleCode: 'UNIT_MANAGER', businessUnitId: pj.businessUnitId, isActive: true }, select: { id: true } });
      for (const m of managers) {
        await pushNotification(tx, { ...base, userId: m.id, category: 'APPROVAL_REQUIRED', title: `Perjadin ${pj.docNumber} menunggu persetujuan`, message: msg, severity: 'INFO', supersedePending: true });
      }
      return;
    }
    case PJ.MENUNGGU_KEUANGAN:
      return void (await toRole('FINANCE_MANAGER', `Perjadin ${pj.docNumber} menunggu pemeriksaan Manajer Keuangan`));
    case PJ.MENUNGGU_GM:
      return void (await toRole('GM_PMO', `Perjadin ${pj.docNumber} menunggu pengesahan`));
    case PJ.MENUNGGU_PENCAIRAN:
      await toRole('BENDAHARA', `Perjadin ${pj.docNumber} siap dicairkan`);
      return void (await toCreator(`Perjadin ${pj.docNumber} disahkan GM PMO`, 'APPROVAL_APPROVED'));
    case PJ.BERJALAN:
      return void (await toCreator(`Perjadin ${pj.docNumber} sudah dicairkan, silakan berangkat`, 'PAYMENT_DISBURSED'));
    case PJ.SPJ_MENUNGGU_KEUANGAN:
      return void (await toRole('FINANCE_MANAGER', `Kelebihan SPJ ${pj.docNumber} menunggu persetujuan Manajer Keuangan`));
    case PJ.SPJ_MENUNGGU_GM:
      return void (await toRole('GM_PMO', `Kelebihan SPJ ${pj.docNumber} menunggu pengesahan GM PMO`));
    case PJ.SPJ_DIAJUKAN:
      return void (await toRole('BENDAHARA', `SPJ ${pj.docNumber} menunggu dicek`));
    case PJ.SPJ_DIKEMBALIKAN:
      return void (await toCreator(`SPJ ${pj.docNumber} perlu dilengkapi`, 'REVISION_REQUIRED'));
    case PJ.DITOLAK:
      return void (await toCreator(`Perjadin ${pj.docNumber} ditolak, silakan perbaiki`, 'REVISION_REQUIRED', 'WARNING'));
    case PJ.SELESAI:
      return void (await toCreator(`Perjadin ${pj.docNumber} sudah selesai dicatat`, 'APPROVAL_APPROVED'));
    case PJ.DIBATALKAN:
      return void (await toCreator(`Perjadin ${pj.docNumber} dibatalkan`, 'REVISION_REQUIRED', 'WARNING'));
  }
}

/** Ubah status hanya kalau status asal masih sama (mencegah dua orang memutuskan bersamaan). */
async function pindahStatus(tx: Prisma.TransactionClient, id: string, from: string[], data: Prisma.PerjadinUncheckedUpdateManyInput) {
  const res = await tx.perjadin.updateMany({ where: { id, status: { in: from } }, data });
  if (res.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Status perjalanan dinas sudah berubah. Muat ulang halaman.');
}

// -------------------------------------------------------------
// Rute: data pendukung
// -------------------------------------------------------------
perjadinRouter.get('/options', requireView, async (req, res, next) => {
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
      // DRAUK yang terhapus di sela pembacaan dilewati, bukan membuat halaman gagal dimuat.
      const fundsOf = (id: string) => unitFunds(prisma, id).catch((err: { code?: string }) => {
        if (err?.code === 'P2025') return null;
        throw err;
      });
      drauks = (await Promise.all(
        docs.map(async (d) => {
          const funds = await fundsOf(d.id);
          if (!funds) return null;
          const lf = await lineFunds(prisma, d.lines.map((l) => l.id));
          return {
            budgetId: d.id,
            docNumber: d.docNumber,
            fiscalYear: Number(d.fiscalPeriod.code.replace(/\D/g, '')),
            funds: { released: money(funds.released), available: money(funds.available) },
            lines: d.lines.flatMap((l) => {
              const f = lf.get(l.id);
              return f ? [{ id: l.id, description: l.description, accountCode: l.accountCode, pagu: money(f.pagu), available: money(f.available) }] : [];
            }),
          };
        })
      )).filter((d) => d !== null);
    }

    const tahun = await tahunTarif(prisma, new Date());
    const [provinsi, bandara, kab, darat, pegawai] = await Promise.all([
      prisma.sbmTarif.findMany({ where: { tahun, kategori: 'UANG_HARIAN_LUAR_KOTA' }, select: { provinsi: true }, orderBy: { provinsi: 'asc' } }),
      prisma.sbmTarif.findMany({ where: { tahun, kategori: 'TIKET_PESAWAT', asal: 'JAKARTA', kelas: 'EKONOMI' }, select: { tujuan: true, provinsi: true }, orderBy: { tujuan: 'asc' } }),
      prisma.sbmTarif.findMany({ where: { tahun, kategori: 'TRANSPORT_KAB' }, select: { tujuan: true, provinsi: true }, orderBy: { tujuan: 'asc' } }),
      prisma.sbmTarif.findMany({ where: { tahun, kategori: { in: ['TRANSPORT_UT_PUSAT', 'TRANSPORT_DKI_SEKITAR', 'TRANSPORT_DARAT_ESTIMASI'] } }, select: { tujuan: true, kategori: true } }),
      prisma.employee.findMany({
        where: karyawanAktif(),
        select: { id: true, fullName: true, position: true, userId: true, businessUnit: { select: { code: true } } },
        orderBy: { fullName: 'asc' },
      }),
    ]);
    res.json({
      success: true,
      data: {
        units,
        businessUnitId: unitId || null,
        drauks,
        tahunTarif: tahun,
        provinsi: provinsi.map((p) => p.provinsi!),
        bandara: bandara.map((b) => ({ kota: b.tujuan!, provinsi: b.provinsi })),
        kabupaten: kab.map((k) => ({ kota: k.tujuan!, provinsi: k.provinsi! })),
        // Tujuan darat dari kantor UT Pusat yang punya tarif SBM. "Purwokerto/Semarang" dipecah jadi dua pilihan.
        darat: [...new Set(darat.filter((d) => !d.tujuan!.startsWith('Bandara')).flatMap((d) => d.tujuan!.split('/')))],
        // Pegawai PMO dari Master Karyawan. pegawaiSaya: karyawan yang tertaut ke akun yang sedang login, untuk peserta pertama.
        pegawai: pegawai.map((p) => ({ id: p.id, nama: p.fullName, jabatan: p.position, unit: p.businessUnit?.code ?? null })),
        pegawaiSaya: pegawai.find((p) => p.userId === req.user!.userId)?.id ?? null,
        kelas: KELAS.map((k) => ({ value: k, label: KELAS_LABEL[k], sub: KELAS_KET[k] })),
        kelasPmo: KELAS_PMO,
        komponen: Object.entries(KOMPONEN).map(([value, label]) => ({ value, label })),
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/** Batas atas transport darat sekali jalan ke kota tujuan (SBM), untuk usulan transport dalam kota di form pengajuan. */
perjadinRouter.get('/batas-transport', requireView, async (req, res, next) => {
  try {
    const q = z
      .object({ kota: z.string().trim().min(2, 'Isi kota tujuan.').max(120), tanggal: tanggal('Tanggal berangkat').optional() })
      .strict()
      .parse(req.query);
    const berangkat = q.tanggal ? new Date(`${q.tanggal}T00:00:00.000Z`) : new Date();
    const t = await batasTransportDarat(prisma, q.kota, berangkat);
    res.json({
      success: true,
      data: t ? { besaran: Number(t.besaran), tujuan: t.tujuan, sifat: t.sifat, tahun: t.tahun } : null,
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/** Template Excel peserta dari luar UT. */
perjadinRouter.get('/peserta-luar/template', requirePermission('costrequest:create'), async (_req, res, next) => {
  try {
    const buf = await buildTemplatePesertaLuar();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Template Peserta Luar UT.xlsx"');
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

const fileSchema = z
  .object({
    fileName: z.string().trim().min(1).max(200),
    // 1 MB dalam base64 sekitar 1,37 juta karakter.
    contentBase64: z.string().min(1, 'File kosong.').max(1_400_000, 'Ukuran file lebih dari 1 MB.'),
  })
  .strict();

/** Baca file Excel peserta dari luar UT. Tidak menyimpan apa pun: hasilnya masuk ke form, disimpan saat pengajuan disimpan. */
perjadinRouter.post('/peserta-luar/baca', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const body = fileSchema.parse(req.body);
    const out = await bacaPesertaLuar(Buffer.from(body.contentBase64, 'base64'));
    res.json({ success: true, data: { rows: out.rows.map(({ nama, instansi, jabatan }) => ({ nama, instansi, jabatan })), errors: out.errors }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Susun rincian biaya otomatis dari SBM (untuk Manajer Unit). Hasilnya usulan yang masih bisa dihapus atau diturunkan. */
perjadinRouter.post('/rincian', requirePenyusun, async (req, res, next) => {
  try {
    const body = rincianSchema.parse(req.body);
    const ctx = await cekModa(prisma, await cekTujuan(prisma, body), body);
    const peserta = body.peserta.map((p) => ({ key: p.key, kelas: p.employeeId ? KELAS_PMO : (p.kelas ?? KELAS_PMO) }));
    const out = await susunRincian(prisma, ctx, peserta);
    res.json({ success: true, data: out, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// Rute: daftar, detail, buat, ubah, hapus
// -------------------------------------------------------------
perjadinRouter.get('/', requireView, async (req, res, next) => {
  try {
    const user = req.user!;
    const where: Prisma.PerjadinWhereInput = {};
    if (isUnitScoped(user)) where.businessUnitId = user.businessUnitId!;
    const rows = await prisma.perjadin.findMany({ where, include, orderBy: [{ updatedAt: 'desc' }], take: 300 });
    res.json({ success: true, data: rows.map((r) => serialize(r, user)), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

const STATUS_LABEL_EXPORT: Record<string, string> = {
  DRAFT: 'Draft',
  DIAJUKAN: 'Menunggu Manajer Unit',
  MENUNGGU_KEUANGAN: 'Menunggu Manajer Keuangan',
  MENUNGGU_GM: 'Menunggu GM PMO',
  MENUNGGU_PENCAIRAN: 'Menunggu Pencairan',
  BERJALAN: 'Berjalan',
  SPJ_MENUNGGU_KEUANGAN: 'Kelebihan SPJ · Menunggu Keuangan',
  SPJ_MENUNGGU_GM: 'Kelebihan SPJ · Menunggu GM PMO',
  SPJ_DIAJUKAN: 'SPJ Diajukan',
  SPJ_DIKEMBALIKAN: 'SPJ Dikembalikan',
  SELESAI: 'Selesai',
  DITOLAK: 'Ditolak',
  DIBATALKAN: 'Dibatalkan',
};
const MODA_EXPORT: Record<string, string> = { PESAWAT: 'Pesawat', KERETA: 'Kereta api', DARAT: 'Transport darat', KENDARAAN_DINAS: 'Kendaraan dinas' };

/** Ekspor rekap Pengajuan / SPJ & aging uang muka ke Excel (.xlsx). Ditaruh sebelum /:id. */
perjadinRouter.get('/export', requireView, async (req, res, next) => {
  try {
    const user = req.user!;
    const rawTab = typeof req.query.tab === 'string' ? req.query.tab.toLowerCase() : 'semua';
    const tab: 'pengajuan' | 'spj' | 'semua' = rawTab === 'pengajuan' || rawTab === 'spj' ? rawTab : 'semua';
    const where: Prisma.PerjadinWhereInput = {};
    if (isUnitScoped(user)) where.businessUnitId = user.businessUnitId!;
    const rows = await prisma.perjadin.findMany({ where, include, orderBy: [{ updatedAt: 'desc' }], take: 1000 });

    const data: ExportRow[] = rows.map((pj) => {
      const s = serialize(pj, user);
      const adaRealisasi = pj.status === PJ.SELESAI || pj.items.some((i) => i.realisasi !== null);
      const realVal = s.biayaTersembunyi ? null : pj.status === PJ.SELESAI ? Number(pj.realizedAmount) : adaRealisasi ? money(realisasiCents(pj)) : null;
      const advVal = s.biayaTersembunyi ? 0 : Number(pj.advanceAmount);
      return {
        docNumber: pj.docNumber,
        unitCode: pj.businessUnit.code,
        unitName: pj.businessUnit.name,
        status: pj.status,
        statusLabel: STATUS_LABEL_EXPORT[pj.status] ?? pj.status,
        kotaTujuan: pj.kotaTujuan,
        provinsi: titleCase(pj.provinsi),
        tanggalBerangkat: pj.tanggalBerangkat.toISOString().slice(0, 10),
        tanggalKembali: pj.tanggalKembali.toISOString().slice(0, 10),
        hari: s.hari,
        moda: s.moda ? (MODA_EXPORT[s.moda] ?? s.moda) : '-',
        pesertaTeks: pj.peserta.map((p) => p.nama).join(', '),
        jumlahPeserta: pj.peserta.length,
        drauk: pj.budget.docNumber,
        posDrauk: pj.budgetLine.description,
        caraBayar: pj.caraBayar as 'UANG_MUKA' | 'TALANGAN',
        totalAmount: s.totalAmount,
        advanceAmount: advVal,
        realizedAmount: realVal,
        selisih: realVal === null ? null : advVal - realVal,
        hariPascaKembali: s.hariPascaKembali,
        terlambatSpj: s.terlambatSpj,
        nomorSurat: pj.nomorSurat ?? '',
        advanceRef: pj.advanceRef ?? '',
        settleRef: pj.settleRef ?? '',
        createdByName: pj.createdByName,
        keperluan: pj.keperluan,
        diSpj: diFaseSpj(pj),
      };
    });

    const buf = await buildPerjadinExport(data, tab);
    const filename = tab === 'pengajuan' ? 'Rekap Pengajuan Perjadin.xlsx' : tab === 'spj' ? 'Rekap SPJ Perjadin.xlsx' : 'Rekap Perjadin PMO UTama.xlsx';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

perjadinRouter.get('/:id', requireView, async (req, res, next) => {
  try {
    const user = req.user!;
    const pj = await loadOrThrow(prisma, req.params.id, user);
    const actions = actionsOf(pj, user);
    const lihat = lihatBiaya(pj, user);
    const cekDana = lihat && TAHAP_SETUJU.includes(pj.status);
    const tambahanSpj =
      lihat && ([PJ.SPJ_MENUNGGU_KEUANGAN, PJ.SPJ_MENUNGGU_GM, PJ.SPJ_DIAJUKAN] as string[]).includes(pj.status)
        ? realisasiCents(pj) - toCents(pj.totalAmount)
        : 0n;
    const [logs, problems, dana, bendahara, paguPos, coa, pendukungCount] = await Promise.all([
      prisma.perjadinLog.findMany({ where: { perjadinId: pj.id }, orderBy: { createdAt: 'asc' } }),
      // Saat diajukan, rincian belum disusun: Manajer Unit melihat dana tersedia (dana) untuk rincian yang disusunnya.
      cekDana && pj.status !== PJ.DIAJUKAN
        ? masalahDana(prisma, pj)
        : tambahanSpj > 0n
          ? masalahDanaTambahan(prisma, pj, tambahanSpj)
          : Promise.resolve([]),
      cekDana ? danaTersedia(prisma, pj) : Promise.resolve(null),
      actions.canCair || actions.canSettle || (actions.canCancel && toCents(pj.advanceAmount) > 0n) ? dataBendahara(prisma, pj) : Promise.resolve(null),
      lihat ? posisiPaguPos(prisma, pj) : Promise.resolve(null),
      lihat ? prisma.chartOfAccount.findUnique({ where: { code: pj.budgetLine.accountCode }, select: { name: true } }) : Promise.resolve(null),
      prisma.fileAttachment.count({ where: { module: MODULE, entityId: pj.id, documentType: 'PENDUKUNG' } }),
    ]);
    res.json({
      success: true,
      data: {
        ...serialize(pj, user),
        logs: logsUntuk(logs, pj, user),
        fundProblems: problems,
        dana,
        bendahara,
        paguPos,
        coaName: coa?.name ?? null,
        adaPendukung: pendukungCount > 0,
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

perjadinRouter.post('/', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const body = bodySchema.parse(req.body);
    const r = await resolveBody(prisma, user, body);
    await assertActiveBusinessUnit(prisma, r.budget.businessUnitId); // FIN-38
    const year = r.data.tanggalBerangkat.getUTCFullYear();
    const created = await withDocNumberRetry(() =>
      prisma.$transaction(async (tx) => {
        const prefix = `PJD-${year}-`;
        const existing = await tx.perjadin.findMany({ where: { docNumber: { startsWith: prefix } }, select: { docNumber: true } });
        const pj = await tx.perjadin.create({
          data: {
            ...r.data,
            docNumber: nextDocNumber(existing.map((c) => c.docNumber), prefix, 4),
            businessUnitId: r.budget.businessUnitId,
            createdById: user.userId,
            createdByName: user.fullName,
          },
        });
        await tulisPeserta(tx, pj.id, r.peserta);
        await catat(tx, user, req.requestId, pj, 'DIBUAT', 'Membuat draft', { catatan: `Draft dibuat, ${r.peserta.length} peserta` });
        return pj;
      })
    );
    res.status(201).json({ success: true, data: serialize(await loadOrThrow(prisma, created.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

perjadinRouter.put('/:id', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const pj = await loadOrThrow(prisma, req.params.id, user);
    if (pj.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat pengajuan yang bisa mengubahnya.');
    if (!EDITABLE.includes(pj.status)) throw new AppError(409, 'INVALID_STATE', 'Perjalanan dinas yang sudah diajukan tidak bisa diubah.');
    const body = bodySchema.parse(req.body);
    const r = await resolveBody(prisma, user, body);
    if (r.budget.businessUnitId !== pj.businessUnitId) throw new AppError(400, 'UNIT_CHANGED', 'Unit pengajuan tidak bisa diganti.');
    await prisma.$transaction(async (tx) => {
      const guarded = await tx.perjadin.updateMany({ where: { id: pj.id, status: { in: EDITABLE } }, data: r.data });
      if (guarded.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Status perjalanan dinas sudah berubah. Muat ulang halaman.');
      // Peserta ditulis ulang. Rincian lama ikut terhapus (cascade) dan disusun lagi oleh Manajer Unit.
      await tx.perjadinPeserta.deleteMany({ where: { perjadinId: pj.id } });
      await tulisPeserta(tx, pj.id, r.peserta);
      await catat(tx, user, req.requestId, pj, 'DIUBAH', 'Mengubah', { catatan: `Pengajuan diubah, ${r.peserta.length} peserta` });
    });
    res.json({ success: true, data: serialize(await loadOrThrow(prisma, pj.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

perjadinRouter.delete('/:id', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const pj = await loadOrThrow(prisma, req.params.id, user);
    if (pj.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat pengajuan yang bisa menghapusnya.');
    if (!EDITABLE.includes(pj.status)) throw new AppError(409, 'INVALID_STATE', 'Hanya draft atau pengajuan yang ditolak yang bisa dihapus.');
    const lampiran = await prisma.fileAttachment.findMany({ where: { module: MODULE, entityId: pj.id }, select: { displayName: true } });
    await prisma.$transaction(async (tx) => {
      const del = await tx.perjadin.deleteMany({ where: { id: pj.id, status: { in: EDITABLE } } });
      if (del.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Status perjalanan dinas sudah berubah. Muat ulang halaman.');
      await tx.notification.deleteMany({ where: { entityType: ENTITY_TYPE, entityId: pj.id } });
      await audit(tx, user, req.requestId, pj, 'PERJADIN_DELETED', `Menghapus ${pj.docNumber} (perjadin ke ${pj.kotaTujuan}), total ${rp(toCents(pj.totalAmount))}`, {
        status: pj.status,
        totalAmount: Number(pj.totalAmount),
        peserta: pj.peserta.map((p) => p.nama),
        dokumenPendukung: lampiran.map((l) => l.displayName),
      });
    });
    // Dokumen pendukung draf ikut dihapus beserta filenya, setelah perjalanan dinasnya benar-benar terhapus.
    if (lampiran.length) await removeAttachments('attachments', { module: MODULE, entityId: pj.id });
    res.json({ success: true, data: { id: pj.id }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// Rute: ajukan, tarik, putuskan (Manajer Unit dan GM PMO)
// -------------------------------------------------------------
const noteSchema = z.object({ note: z.string().trim().max(1000).optional() }).strict();

perjadinRouter.post('/:id/submit', requirePermission('costrequest:submit'), async (req, res, next) => {
  try {
    const user = req.user!;
    noteSchema.parse(req.body ?? {});
    const pj = await loadOrThrow(prisma, req.params.id, user);
    if (pj.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat pengajuan yang bisa mengajukan.');
    if (!pj.peserta.length) throw new AppError(400, 'PESERTA_KOSONG', 'Tambahkan minimal satu peserta.');
    const ulang = pj.status === PJ.DITOLAK;
    // Rincian dan dana dicek Manajer Unit saat menyusun rincian. Staff hanya mengirim tujuan dan pesertanya.
    await prisma.$transaction(async (tx) => {
      await pindahStatus(tx, pj.id, EDITABLE, { status: PJ.DIAJUKAN, submittedAt: new Date() });
      await catat(tx, user, req.requestId, pj, ulang ? 'DIAJUKAN_ULANG' : 'DIAJUKAN', ulang ? 'Mengajukan ulang' : 'Mengajukan', {
        catatan: `${ulang ? 'Diajukan ulang' : 'Diajukan'} ke Manajer Unit`,
      });
      await kabari(tx, pj, PJ.DIAJUKAN, user);
    });
    res.json({ success: true, data: serialize(await loadOrThrow(prisma, pj.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

perjadinRouter.post('/:id/withdraw', requirePermission('costrequest:submit'), async (req, res, next) => {
  try {
    const user = req.user!;
    noteSchema.parse(req.body ?? {});
    const pj = await loadOrThrow(prisma, req.params.id, user);
    if (pj.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat pengajuan yang bisa menarik kembali.');
    await prisma.$transaction(async (tx) => {
      await pindahStatus(tx, pj.id, [PJ.DIAJUKAN], { status: PJ.DRAFT, submittedAt: null });
      await tx.notification.updateMany({ where: { entityType: ENTITY_TYPE, entityId: pj.id, isRead: false }, data: { isRead: true } });
      await catat(tx, user, req.requestId, pj, 'DITARIK', 'Menarik kembali', { catatan: 'Ditarik kembali menjadi draft' });
    });
    res.json({ success: true, data: serialize(await loadOrThrow(prisma, pj.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

const revisiSchema = z
  .object({
    items: z
      .array(z.object({ id: z.string().uuid(), volume: z.number().positive('Volume harus lebih dari 0.').max(366), hargaSatuan: moneyStr('Nilai harus lebih dari 0.') }).strict())
      .min(1, 'Sisakan minimal satu rincian biaya. Kalau semua tidak disetujui, tolak pengajuannya.')
      .max(300),
    alasan: z.string().trim().min(5, 'Tulis alasan revisi, minimal 5 karakter.').max(1000),
  })
  .strict();
/** Rincian yang disusun Manajer Unit saat menyetujui: moda, kelas peserta luar PMO, dan rincian biaya tiap peserta. */
const susunSchema = z
  .object({
    ...modaSchema,
    kelas: z.array(z.object({ pesertaId: z.string().uuid(), kelas: z.enum(KELAS) }).strict()).max(PESERTA_MAX).default([]),
    items: z
      .array(
        z
          .object({
            pesertaId: z.string().uuid(),
            komponen: z.enum(KOMPONEN_KEYS as [string, ...string[]]),
            uraian: z.string().trim().min(3, 'Uraian biaya minimal 3 karakter.').max(200),
            volume: z.number().positive('Volume harus lebih dari 0.').max(366),
            sbmTarifId: z.string().uuid().nullable().optional(),
            hargaSatuan: moneyStr('Isi nilai tiap rincian biaya. Hapus rincian yang tidak dipakai.'),
          })
          .strict()
      )
      .min(1, 'Rincian biaya masih kosong. Klik Susun Rincian.')
      .max(300),
    alasanLebihPlafon: z.string().trim().max(1000).optional(),
  })
  .strict();
/**
 * Nomor surat tugas dari persuratan, diketik manual. Karakter dan panjang dibatasi supaya aman dicetak di PDF:
 * nomor UT umumnya 25 sampai 35 karakter, dan 50 karakter masih muat satu baris di bawah judul surat.
 */
const nomorSuratField = z
  .string()
  .trim()
  .min(3, 'Nomor surat minimal 3 karakter.')
  .max(50, 'Nomor surat maksimal 50 karakter.')
  .regex(/^[A-Za-z0-9 ./\-_():#]+$/, 'Nomor surat hanya boleh huruf, angka, spasi, dan tanda / . - _ ( ) : #.')
  .transform((s) => s.replace(/\s+/g, ' '));

const decideSchema = z
  .object({
    keputusan: z.enum(['SETUJU', 'TOLAK']),
    note: z.string().trim().max(1000).optional(),
    revisi: revisiSchema.optional(),
    rincian: susunSchema.optional(),
    /** Hanya GM PMO saat mengesahkan. Boleh menyusul lewat PUT /:id/nomor-surat. */
    nomorSurat: nomorSuratField.optional(),
  })
  .strict();

/** Kunci transaksi untuk semua penulisan nomor surat. Boleh diambil berulang dalam satu transaksi. */
const kunciNomorSurat = (tx: Prisma.TransactionClient) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('perjadin-nomor-surat'))`;

/**
 * Satu nomor surat tugas hanya untuk satu perjalanan (huruf besar kecil dianggap sama). Kunci transaksi dulu supaya
 * dua pengisian bersamaan tidak lolos dengan nomor yang sama. Index unik sengaja tidak dipakai: db push tim akan minta
 * konfirmasi hapus data.
 */
async function cekNomorSurat(tx: Prisma.TransactionClient, nomor: string, id: string) {
  await kunciNomorSurat(tx);
  // Prisma menerjemahkan mode insensitive menjadi ILIKE, dan di sana "_" berarti satu karakter apa saja. Jadi hasilnya
  // hanya calon, lalu dicocokkan persis di sini. "%" dan "\" tidak lolos aturan nomor, jadi tidak ada nomor kembar yang terlewat.
  const calon = await tx.perjadin.findMany({ where: { nomorSurat: { equals: nomor, mode: 'insensitive' }, NOT: { id } }, select: { docNumber: true, nomorSurat: true } });
  const lain = calon.find((c) => c.nomorSurat?.toLowerCase() === nomor.toLowerCase());
  if (lain) throw new AppError(409, 'NOMOR_SURAT_DIPAKAI', `Nomor surat ${nomor} sudah dipakai ${lain.docNumber}.`);
}

const MODA_LABEL: Record<Konteks['moda'], string> = { PESAWAT: 'pesawat', KERETA: 'kereta api', DARAT: 'transport darat', KENDARAAN_DINAS: 'kendaraan dinas' };
const tujuanDari = (pj: PjFull): Tujuan => ({ jenis: pj.jenis as Konteks['jenis'], provinsi: pj.provinsi, kotaTujuan: pj.kotaTujuan, berangkat: pj.tanggalBerangkat, kembali: pj.tanggalKembali });

/**
 * Manajer Unit menyusun rincian: pilih moda (dan bandara), kelas peserta luar PMO, lalu rincian biaya dari SBM.
 * Rincian lama (kalau pengajuan pernah ditolak lalu diajukan ulang) diganti. Semua peserta wajib punya rincian.
 */
async function susunOlehUnit(tx: Prisma.TransactionClient, pj: PjFull, rincian: z.infer<typeof susunSchema>, user: User, requestId: string | undefined) {
  const ctx = await cekModa(tx, tujuanDari(pj), rincian);
  const byId = new Map(pj.peserta.map((p) => [p.id, p]));
  const kelasBaru = new Map<string, Kelas>();
  for (const k of rincian.kelas) {
    const p = byId.get(k.pesertaId);
    if (!p) throw new AppError(400, 'PESERTA_TIDAK_ADA', 'Ada peserta yang bukan milik perjalanan dinas ini. Muat ulang halaman.');
    if (!p.pihakLuar) throw new AppError(400, 'KELAS_PEGAWAI', `${p.nama} pegawai PMO, kelasnya tetap IV.`);
    kelasBaru.set(p.id, k.kelas);
  }
  const pesertaMap = new Map(pj.peserta.map((p) => [p.id, { nama: p.nama, kelas: (kelasBaru.get(p.id) ?? p.kelas) as Kelas }]));
  const checked = await validasiRincian(
    tx,
    ctx,
    pesertaMap,
    rincian.items.map((i) => ({ pesertaKey: i.pesertaId, komponen: i.komponen as ItemMasuk['komponen'], uraian: i.uraian, volume: i.volume, sbmTarifId: i.sbmTarifId, hargaSatuan: i.hargaSatuan }))
  );
  for (const p of pj.peserta) {
    if (!checked.items.some((i) => i.pesertaKey === p.id)) throw new AppError(400, 'PESERTA_TANPA_BIAYA', `${p.nama} belum punya rincian biaya. Susun ulang rincian, atau tolak kalau peserta ini tidak ikut.`);
  }
  const alasan = rincian.alasanLebihPlafon?.trim() || null;
  if (checked.lebih.length && (!alasan || alasan.length < 10)) {
    throw new AppError(400, 'ALASAN_WAJIB', `Tulis alasan lebih plafon minimal 10 karakter, karena: ${checked.lebih.join('; ')}.`);
  }

  for (const [id, kelas] of kelasBaru) await tx.perjadinPeserta.update({ where: { id }, data: { kelas } });
  await tx.perjadinItem.deleteMany({ where: { perjadinId: pj.id } });
  await tx.perjadinItem.createMany({
    data: checked.items.map((i, urutan) => ({
      perjadinId: pj.id,
      pesertaId: i.pesertaKey,
      komponen: i.komponen,
      uraian: i.uraian,
      volume: i.volume,
      satuan: i.satuan,
      sbmTarifId: i.sbmTarifId,
      plafon: i.plafon,
      hargaSatuan: i.hargaSatuan,
      total: i.total,
      sifat: i.sifat,
      urutan,
    })),
  });
  const total = fromCents(checked.totalCents);
  await tx.perjadin.update({
    where: { id: pj.id },
    data: { moda: ctx.moda, bandaraTujuan: ctx.bandaraTujuan, alasanLebihPlafon: checked.lebih.length ? alasan : null, totalAmount: total, submittedAmount: total },
  });
  await catat(tx, user, requestId, pj, 'RINCIAN_DISUSUN', 'Menyusun rincian', {
    catatan: `Rincian biaya disusun: ${pj.peserta.length} peserta, ${MODA_LABEL[ctx.moda]}${ctx.bandaraTujuan ? ` ke ${titleCase(ctx.bandaraTujuan)}` : ''}, total ${rp(checked.totalCents)}`,
    perubahan: { totalSesudah: money(checked.totalCents), moda: ctx.moda, bandaraTujuan: ctx.bandaraTujuan, lebih: checked.lebih },
  });
}

/**
 * Revisi rincian oleh Manajer Keuangan atau GM PMO: ubah volume atau nilai, atau hapus rincian (tidak dikirim = dihapus).
 * Komponen baru tidak bisa ditambah di sini. Peserta yang semua rinciannya dihapus ikut dihapus.
 */
async function terapkanRevisi(tx: Prisma.TransactionClient, pj: PjFull, revisi: z.infer<typeof revisiSchema>, user: User, requestId: string | undefined, tahap: string) {
  if (!pj.moda || !pj.items.length) throw new AppError(409, 'RINCIAN_BELUM_DISUSUN', 'Rincian biaya belum disusun Manajer Unit.');
  const byId = new Map(pj.items.map((i) => [i.id, i]));
  for (const r of revisi.items) if (!byId.has(r.id)) throw new AppError(400, 'ITEM_TIDAK_ADA', 'Ada rincian yang bukan milik perjalanan dinas ini. Muat ulang halaman.');
  if (new Set(revisi.items.map((r) => r.id)).size !== revisi.items.length) throw new AppError(400, 'ITEM_GANDA', 'Rincian dikirim dua kali.');
  const kept = revisi.items.map((r) => ({ old: byId.get(r.id)!, volume: r.volume, hargaSatuan: r.hargaSatuan }));
  const ctx: Konteks = { ...tujuanDari(pj), moda: pj.moda as Konteks['moda'], bandaraTujuan: pj.bandaraTujuan };
  const pesertaMap = new Map(pj.peserta.map((p) => [p.id, { nama: p.nama, kelas: p.kelas as Kelas }]));
  const checked = await validasiRincian(
    tx,
    ctx,
    pesertaMap,
    kept.map((k) => ({ pesertaKey: k.old.pesertaId, komponen: k.old.komponen as ItemMasuk['komponen'], uraian: k.old.uraian, volume: k.volume, sbmTarifId: k.old.sbmTarifId, hargaSatuan: k.hargaSatuan }))
  );
  const namaPeserta = (id: string) => pesertaMap.get(id)?.nama ?? '';
  const snap = (i: { volume: Prisma.Decimal | string; hargaSatuan: Prisma.Decimal | string; total: Prisma.Decimal | string }) => ({ volume: Number(i.volume), hargaSatuan: Number(i.hargaSatuan), total: Number(i.total) });
  const perubahan: { peserta: string; uraian: string; sebelum: ReturnType<typeof snap>; sesudah: ReturnType<typeof snap> | null }[] = [];
  const keptIds = new Set(revisi.items.map((r) => r.id));
  for (const old of pj.items) if (!keptIds.has(old.id)) perubahan.push({ peserta: namaPeserta(old.pesertaId), uraian: old.uraian, sebelum: snap(old), sesudah: null });
  kept.forEach((k, idx) => {
    const v = checked.items[idx];
    if (toCents(v.total) !== toCents(k.old.total) || Number(v.volume) !== Number(k.old.volume)) {
      perubahan.push({ peserta: namaPeserta(k.old.pesertaId), uraian: k.old.uraian, sebelum: snap(k.old), sesudah: snap(v) });
    }
  });
  if (!perubahan.length) return false;

  await tx.perjadinItem.deleteMany({ where: { perjadinId: pj.id, id: { notIn: [...keptIds] } } });
  for (const [idx, k] of kept.entries()) {
    const v = checked.items[idx];
    await tx.perjadinItem.update({ where: { id: k.old.id }, data: { volume: v.volume, hargaSatuan: v.hargaSatuan, total: v.total } });
  }
  const sisaPeserta = new Set(kept.map((k) => k.old.pesertaId));
  const pesertaHapus = pj.peserta.filter((p) => !sisaPeserta.has(p.id));
  if (pesertaHapus.length) await tx.perjadinPeserta.deleteMany({ where: { id: { in: pesertaHapus.map((p) => p.id) } } });
  await tx.perjadin.update({ where: { id: pj.id }, data: { totalAmount: fromCents(checked.totalCents) } });
  await catat(tx, user, requestId, pj, `REVISI_${tahap}`, 'Merevisi rincian', {
    catatan: revisi.alasan,
    perubahan: {
      totalSebelum: Number(pj.totalAmount),
      totalSesudah: money(checked.totalCents),
      pesertaDihapus: pesertaHapus.map((p) => p.nama),
      rincian: perubahan,
    },
  });
  return true;
}

type Tahap = 'UNIT' | 'KEUANGAN' | 'GM';
const TAHAP: Record<Tahap, { from: string; label: string; lanjut: string; setuju: string; catatan: string }> = {
  UNIT: { from: PJ.DIAJUKAN, label: 'Manajer Unit', lanjut: PJ.MENUNGGU_KEUANGAN, setuju: 'Menyetujui (Manajer Unit)', catatan: 'Disetujui Manajer Unit, dana dipesan' },
  KEUANGAN: { from: PJ.MENUNGGU_KEUANGAN, label: 'Manajer Keuangan', lanjut: PJ.MENUNGGU_GM, setuju: 'Menyetujui (Manajer Keuangan)', catatan: 'Diperiksa dan disetujui Manajer Keuangan' },
  GM: { from: PJ.MENUNGGU_GM, label: 'GM PMO', lanjut: PJ.MENUNGGU_PENCAIRAN, setuju: 'Mengesahkan (GM PMO)', catatan: 'Disahkan GM PMO, dana jadi komitmen DRAUK' },
};

async function putuskan(req: Request, tahap: Tahap) {
  const user = req.user!;
  const body = decideSchema.parse(req.body ?? {});
  const first = await loadOrThrow(prisma, req.params.id as string, user);
  const { from, label, lanjut } = TAHAP[tahap];
  if (first.status !== from) throw new AppError(409, 'INVALID_STATE', 'Perjalanan dinas ini tidak sedang menunggu keputusan Anda. Muat ulang halaman.');
  enforceSeparationOfDuties(first.createdById, user.userId);
  if (tahap === 'UNIT') enforceUnitScope(user, first.businessUnitId);
  if (tahap === 'KEUANGAN' && !isFm(user)) throw new AppError(403, 'WRONG_STAGE_ROLE', 'Tahap ini dikerjakan Manajer Keuangan.');
  if (tahap === 'GM' && !isGm(user)) throw new AppError(403, 'WRONG_STAGE_ROLE', 'Tahap ini dikerjakan GM PMO.');
  const note = body.note?.trim() || null;
  if (body.keputusan === 'SETUJU' && tahap === 'UNIT') {
    if (!body.rincian) throw new AppError(400, 'RINCIAN_WAJIB', 'Susun rincian biaya dulu sebelum menyetujui.');
    if (body.revisi) throw new AppError(400, 'REVISI_TIDAK_DIPAKAI', 'Manajer Unit mengubah rincian lewat susun rincian.');
  }
  if (body.rincian && tahap !== 'UNIT') throw new AppError(400, 'RINCIAN_OLEH_UNIT', 'Rincian disusun Manajer Unit. Pakai Ubah rincian.');
  if (body.nomorSurat && tahap !== 'GM') throw new AppError(400, 'NOMOR_OLEH_GM', 'Nomor surat tugas diisi GM PMO.');
  // Nomor surat hanya disimpan saat disahkan. Kalau ditolak, nomornya diabaikan.
  const nomorSurat = tahap === 'GM' && body.keputusan === 'SETUJU' ? body.nomorSurat ?? null : null;

  await prisma.$transaction(async (tx) => {
    // Kunci DRAUK supaya dua persetujuan bersamaan tidak melewati dana unit.
    await tx.$queryRaw`SELECT id FROM "Budget" WHERE id = ${first.budgetId} FOR UPDATE`;
    const pj = await loadOrThrow(tx, first.id, user);
    if (pj.status !== from) throw new AppError(409, 'INVALID_STATE', 'Status perjalanan dinas sudah berubah. Muat ulang halaman.');

    if (body.keputusan === 'TOLAK') {
      if (!note || note.length < 5) throw new AppError(400, 'NOTE_REQUIRED', 'Tulis alasan penolakan, minimal 5 karakter.');
      await pindahStatus(tx, pj.id, [from], { status: PJ.DITOLAK, rejectNote: note, rejectedByName: user.fullName, submittedAt: null });
      await catat(tx, user, req.requestId, pj, `DITOLAK_${tahap}`, `Menolak (${label})`, { catatan: note });
      await kabari(tx, pj, PJ.DITOLAK, user, note);
      return;
    }

    if (body.rincian) await susunOlehUnit(tx, pj, body.rincian, user, req.requestId);
    else if (body.revisi) await terapkanRevisi(tx, pj, body.revisi, user, req.requestId, tahap);
    const now = await tx.perjadin.findUniqueOrThrow({ where: { id: pj.id } });
    if (!now.moda || toCents(now.totalAmount) <= 0n) throw new AppError(409, 'RINCIAN_BELUM_DISUSUN', 'Rincian biaya belum disusun Manajer Unit.');
    const problems = await masalahDana(tx, now);
    if (problems.length) throw new AppError(409, 'PERJADIN_EXCEEDS_FUNDS', `Belum bisa disetujui. ${problems.join(' ')}`);
    if (tahap === 'UNIT') {
      await pindahStatus(tx, pj.id, [from], { status: lanjut, unitApprovedByName: user.fullName, unitApprovedAt: new Date(), rejectNote: null });
    } else if (tahap === 'KEUANGAN') {
      await pindahStatus(tx, pj.id, [from], { status: lanjut, fmApprovedByName: user.fullName, fmApprovedAt: new Date() });
    } else {
      if (nomorSurat) await cekNomorSurat(tx, nomorSurat, pj.id);
      await pindahStatus(tx, pj.id, [from], { status: lanjut, gmApprovedByName: user.fullName, gmApprovedAt: new Date(), ...(nomorSurat ? { nomorSurat } : {}) });
      await geserDana(tx, now, toCents(now.totalAmount));
    }
    // Total tidak ditulis di catatan: riwayat ikut tampil ke pengaju sebelum disahkan.
    await catat(tx, user, req.requestId, pj, `DISETUJUI_${tahap}`, TAHAP[tahap].setuju, {
      catatan: `${TAHAP[tahap].catatan}${nomorSurat ? `. Nomor surat tugas ${nomorSurat}` : ''}${note ? `. ${note}` : ''}`,
      perubahan: { total: money(toCents(now.totalAmount)) },
    });
    await kabari(tx, now, lanjut, user);
  });
  return loadOrThrow(prisma, first.id, user);
}

perjadinRouter.post('/:id/putuskan-unit', requirePermission('costrequest:approve'), async (req, res, next) => {
  try {
    const pj = await putuskan(req, 'UNIT');
    res.json({ success: true, data: serialize(pj, req.user!), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

perjadinRouter.post('/:id/putuskan-keuangan', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const pj = await putuskan(req, 'KEUANGAN');
    res.json({ success: true, data: serialize(pj, req.user!), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

perjadinRouter.post('/:id/putuskan-gm', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const pj = await putuskan(req, 'GM');
    res.json({ success: true, data: serialize(pj, req.user!), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

const nomorSuratSchema = z.object({ nomorSurat: nomorSuratField }).strict();

/** GM PMO mengisi atau mengganti nomor surat tugas setelah disahkan, sampai perjalanan selesai. Tercatat di riwayat dan audit. */
perjadinRouter.put('/:id/nomor-surat', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const user = req.user!;
    if (!isGm(user)) throw new AppError(403, 'WRONG_STAGE_ROLE', 'Nomor surat tugas diisi GM PMO.');
    const { nomorSurat } = nomorSuratSchema.parse(req.body ?? {});
    const first = await loadOrThrow(prisma, req.params.id as string, user);
    // Pengaju tidak boleh memberi nomor surat tugasnya sendiri, sama seperti saat mengesahkan.
    enforceSeparationOfDuties(first.createdById, user.userId);
    await prisma.$transaction(async (tx) => {
      // Kunci dulu baru baca, supaya dua pengisian bersamaan tercatat berurutan dengan nomor sebelumnya yang benar.
      await kunciNomorSurat(tx);
      const pj = await loadOrThrow(tx, first.id, user);
      if (!NOMOR_TERBUKA.includes(pj.status)) throw new AppError(409, 'INVALID_STATE', 'Nomor surat hanya bisa diisi setelah disahkan GM PMO dan sebelum perjalanan selesai.');
      if (pj.nomorSurat === nomorSurat) return;
      await cekNomorSurat(tx, nomorSurat, pj.id);
      await pindahStatus(tx, pj.id, NOMOR_TERBUKA, { nomorSurat });
      await catat(tx, user, req.requestId, pj, 'NOMOR_SURAT', pj.nomorSurat ? 'Mengganti nomor surat tugas' : 'Mengisi nomor surat tugas', {
        catatan: pj.nomorSurat ? `Nomor surat tugas ${pj.nomorSurat} diganti ${nomorSurat}` : `Nomor surat tugas ${nomorSurat}`,
        perubahan: { nomorSebelum: pj.nomorSurat, nomorSesudah: nomorSurat },
      });
    });
    // Data dan riwayat sama dengan GET /:id, supaya layar tidak perlu memuat ulang.
    const pj = await loadOrThrow(prisma, first.id, user);
    const logs = await prisma.perjadinLog.findMany({ where: { perjadinId: pj.id }, orderBy: { createdAt: 'asc' } });
    res.json({ success: true, data: { ...serialize(pj, user), logs: logsUntuk(logs, pj, user) }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// Bendahara: pencairan dan penyelesaian, dengan jurnal
// -------------------------------------------------------------
function rekeningLayak(db: Db, budgetId: string) {
  return db.bankAccount.findMany({
    where: { isActive: true, blockGrants: { some: { allocations: { some: { budgetId, unitStatus: UNIT_STATUS.DITERIMA } } } } },
    select: bankSelect,
    orderBy: { code: 'asc' },
  });
}
async function akunHilang(db: Db, codes: string[]) {
  const unique = [...new Set(codes.filter(Boolean))];
  const found = await db.chartOfAccount.findMany({ where: { code: { in: unique } }, select: { code: true } });
  return unique.filter((c) => !found.some((f) => f.code === c));
}
const realisasiCents = (pj: { items: { realisasi: Prisma.Decimal | null }[] }) => pj.items.reduce((s, i) => s + (i.realisasi ? toCents(i.realisasi) : 0n), 0n);

/** Data untuk Bendahara: rekening yang boleh dipakai, nominal, dan hal yang menghalangi pencatatan. */
async function dataBendahara(db: Db, pj: PjFull) {
  const accounts = await rekeningLayak(db, pj.budgetId);
  const uangMuka = pj.caraBayar === 'UANG_MUKA';
  const problems: string[] = [];
  if (pj.status === PJ.MENUNGGU_PENCAIRAN && uangMuka) {
    if (!accounts.length) problems.push('Belum ada rekening penerima block grant untuk DRAUK ini, jadi uang muka belum bisa dicairkan.');
    const miss = await akunHilang(db, [AKUN_UANG_MUKA, ...accounts.map((a) => a.glAccountCode)]);
    if (miss.length) problems.push(`Kode akun ${miss.join(', ')} belum ada di bagan akun. Minta Akuntansi menambahkannya dulu.`);
  }
  const realisasi = realisasiCents(pj);
  const advance = toCents(pj.advanceAmount);
  if (pj.status === PJ.SPJ_DIAJUKAN) {
    const perluBank = realisasi !== advance;
    if (perluBank && !accounts.length) problems.push('Belum ada rekening penerima block grant untuk DRAUK ini.');
    const miss = await akunHilang(db, [pj.budgetLine.accountCode, ...(advance > 0n ? [AKUN_UANG_MUKA] : []), ...(perluBank ? accounts.map((a) => a.glAccountCode) : [])]);
    if (miss.length) problems.push(`Kode akun ${miss.join(', ')} belum ada di bagan akun. Minta Akuntansi menambahkannya dulu.`);
  }
  if (([PJ.BERJALAN, PJ.SPJ_MENUNGGU_KEUANGAN, PJ.SPJ_MENUNGGU_GM, PJ.SPJ_DIKEMBALIKAN] as string[]).includes(pj.status) && advance > 0n) {
    if (!accounts.length) problems.push('Belum ada rekening penerima block grant untuk DRAUK ini.');
    const miss = await akunHilang(db, [AKUN_UANG_MUKA, ...accounts.map((a) => a.glAccountCode)]);
    if (miss.length) problems.push(`Kode akun ${miss.join(', ')} belum ada di bagan akun. Minta Akuntansi menambahkannya dulu.`);
  }
  return {
    today: todayJakarta(),
    accounts,
    problems,
    uangMuka: money(toCents(pj.totalAmount)),
    realisasi: money(realisasi),
    advance: money(advance),
    // Positif: pelaksana mengembalikan sisa uang muka. Negatif: PMO membayar kekurangan atau talangan.
    selisih: money(advance - realisasi),
  };
}

const tanggalBayar = tanggal('Tanggal').refine((v) => v <= todayJakarta(), 'Tanggal tidak boleh setelah hari ini.');
const cairSchema = z
  .object({
    bankAccountId: z.string().uuid('Pilih rekening sumber.').optional(),
    tanggal: tanggalBayar,
    ref: z.string().trim().min(3, 'Nomor bukti minimal 3 karakter.').max(60).optional(),
  })
  .strict();

async function periodeBuka(db: Db, at: Date, label: string) {
  const period = await db.fiscalPeriod.findFirst({ where: { startDate: { lte: at }, endDate: { gte: at }, isClosed: false, status: 'OPEN' }, orderBy: { startDate: 'desc' } });
  if (!period) throw new AppError(409, 'FISCAL_PERIOD_NOT_OPEN', `Belum ada periode akuntansi terbuka untuk tanggal ${label}.`);
  return period;
}

/** Bendahara mencairkan uang muka (jurnal: debit Uang Muka Kegiatan, kredit bank), atau mencatat bahwa pelaksana menalangi. */
perjadinRouter.post('/:id/cair', requirePermission('procurement:finalize'), async (req, res, next) => {
  try {
    const user = req.user!;
    const body = cairSchema.parse(req.body ?? {});
    const first = await loadOrThrow(prisma, req.params.id, user);
    enforceSeparationOfDuties(first.createdById, user.userId);
    const at = new Date(`${body.tanggal}T00:00:00.000Z`);

    await prisma.$transaction(async (tx) => {
      const pj = await loadOrThrow(tx, first.id, user);
      if (pj.status !== PJ.MENUNGGU_PENCAIRAN) throw new AppError(409, 'INVALID_STATE', 'Perjalanan dinas ini tidak sedang menunggu pencairan. Muat ulang halaman.');
      const total = toCents(pj.totalAmount);
      if (pj.caraBayar === 'TALANGAN') {
        await pindahStatus(tx, pj.id, [PJ.MENUNGGU_PENCAIRAN], { status: PJ.BERJALAN, advancePaidAt: at });
        await catat(tx, user, req.requestId, pj, 'DICAIRKAN', 'Mencatat talangan', { catatan: 'Tanpa uang muka: biaya ditalangi pelaksana dan diganti setelah SPJ' });
        await kabari(tx, pj, PJ.BERJALAN, user);
        return;
      }
      if (!body.bankAccountId || !body.ref) throw new AppError(400, 'DATA_PENCAIRAN', 'Pilih rekening sumber dan isi nomor bukti transfer uang muka.');
      const account = (await rekeningLayak(tx, pj.budgetId)).find((a) => a.id === body.bankAccountId);
      if (!account) throw new AppError(400, 'BANK_ACCOUNT_NOT_ALLOWED', 'Rekening sumber harus rekening aktif yang menerima block grant untuk DRAUK ini.');
      const miss = await akunHilang(tx, [AKUN_UANG_MUKA, account.glAccountCode]);
      if (miss.length) throw new AppError(409, 'COA_NOT_FOUND', `Kode akun ${miss.join(', ')} belum ada di bagan akun. Minta Akuntansi menambahkannya dulu.`);
      const period = await periodeBuka(tx, at, body.tanggal);
      const journal = await createOrGetBalancedJournal(
        {
          monthly: true,
          entryDate: at,
          fiscalPeriodId: period.id,
          businessUnitId: pj.businessUnitId,
          sourceType: 'PERJADIN_ADVANCE',
          sourceId: pj.id,
          sourceDocNumber: pj.docNumber,
          idempotencyKey: `PERJADIN_ADVANCE_${pj.id}`,
          description: `Uang muka perjadin ${pj.docNumber} ke ${pj.kotaTujuan} (bukti ${body.ref})`,
          createdById: user.userId,
          createdByName: user.fullName,
          lines: [
            { accountCode: AKUN_UANG_MUKA, costCenterId: pj.budgetLine.costCenterId, description: `Uang muka perjadin ${pj.docNumber}`, debit: fromCents(total), credit: '0' },
            { accountCode: account.glAccountCode, description: `Transfer dari ${account.bankName} ${account.accountNumberMasked}`, debit: '0', credit: fromCents(total) },
          ],
        },
        tx
      );
      await pindahStatus(tx, pj.id, [PJ.MENUNGGU_PENCAIRAN], {
        status: PJ.BERJALAN,
        advanceAmount: pj.totalAmount,
        advancePaidAt: at,
        advanceRef: body.ref,
        advanceBankAccountId: account.id,
        advanceJournalId: journal.id,
      });
      await catat(tx, user, req.requestId, pj, 'DICAIRKAN', 'Mencairkan uang muka', {
        catatan: `Uang muka ${rp(total)} dicairkan dari ${account.bankName} ${account.accountNumberMasked}, bukti ${body.ref}, jurnal ${journal.journalNumber}`,
      });
      await kabari(tx, pj, PJ.BERJALAN, user);
    });
    res.json({ success: true, data: serialize(await loadOrThrow(prisma, first.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

const spjSchema = z
  .object({
    /** Tidak lagi diisi dari layar sejak berkas laporan wajib diunggah (23 Des 2026). Tetap diterima untuk klien lama. */
    laporan: z.string().trim().max(3000).optional(),
    /** Wajib diisi (>= 10 karakter) apabila realisasi SPJ melebihi rincian yang disahkan, untuk eskalasi ke Manajer Keuangan & GM PMO. */
    alasanLebihRealisasi: z.string().trim().max(1000).optional(),
    items: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            realisasi: z.string().trim().regex(/^\d{1,13}(\.\d{1,2})?$/, 'Realisasi harus angka 0 atau lebih, maksimal 2 angka di belakang koma.'),
            buktiRef: z.string().trim().max(120).optional(),
          })
          .strict()
      )
      .min(1)
      .max(300),
  })
  .strict();

/**
 * Pelaksana mengirim SPJ: realisasi tiap rincian beserta nomor buktinya. Dokumen SPJ wajib sudah diunggah.
 * Jika realisasi melebihi rincian yang disetujui, pelaksana wajib mengisi alasanLebihRealisasi (>= 10 karakter);
 * sistem mengecek sisa pagu DRAUK untuk selisih tambahannya dan meneruskan ke eskalasi Manajer Keuangan -> GM PMO -> Bendahara.
 */
perjadinRouter.post('/:id/spj', requirePermission('costrequest:submit'), async (req, res, next) => {
  try {
    const user = req.user!;
    const body = spjSchema.parse(req.body);
    const first = await loadOrThrow(prisma, req.params.id, user);
    if (first.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'SPJ dikirim oleh pembuat pengajuan.');
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Budget" WHERE id = ${first.budgetId} FOR UPDATE`;
      const pj = await loadOrThrow(tx, first.id, user);
      if (!SPJ_OPEN.includes(pj.status)) throw new AppError(409, 'INVALID_STATE', 'SPJ belum bisa atau sudah dikirim. Muat ulang halaman.');
      const sent = new Map(body.items.map((i) => [i.id, i]));
      if (sent.size !== pj.items.length || pj.items.some((i) => !sent.has(i.id))) {
        throw new AppError(400, 'SPJ_TIDAK_LENGKAP', 'Isi realisasi untuk semua rincian biaya. Muat ulang halaman kalau rinciannya berubah.');
      }

      let adaItemLebih = false;
      let total = 0n;
      for (const i of pj.items) {
        const s = sent.get(i.id)!;
        const real = toCents(s.realisasi);
        total += real;
        if (real > toCents(i.total)) adaItemLebih = true;
        if (i.sifat === 'AT_COST' && real > 0n && (s.buktiRef ?? '').length < 3) {
          throw new AppError(400, 'SPJ_BUKTI', `${i.uraian}: isi nomor bukti (e-ticket, invoice hotel, atau kuitansi).`);
        }
      }

      const disahkan = toCents(pj.totalAmount);
      const lebihDisahkan = adaItemLebih || total > disahkan;
      const alasanLebih = body.alasanLebihRealisasi?.trim() || '';
      if (lebihDisahkan) {
        if (alasanLebih.length < 10) {
          throw new AppError(400, 'SPJ_ALASAN_LEBIH', 'Realisasi melebihi rincian yang disetujui. Tulis alasan kelebihan biaya (minimal 10 karakter) untuk diperiksa Manajer Keuangan.');
        }
        const tambahan = total > disahkan ? total - disahkan : 0n;
        const problems = await masalahDanaTambahan(tx, pj, tambahan);
        if (problems.length) throw new AppError(409, 'PERJADIN_EXCEEDS_FUNDS', `Kelebihan biaya SPJ belum bisa diajukan. ${problems.join(' ')}`);
      }

      const ulang = pj.status === PJ.SPJ_DIKEMBALIKAN;
      const perluPengembalian = pj.caraBayar === 'UANG_MUKA' && toCents(pj.advanceAmount) > total;
      const wajib = dokumenSpjWajib(pj.caraBayar, perluPengembalian);
      const ada = await tx.fileAttachment.groupBy({ by: ['documentType'], where: { module: MODULE, entityId: pj.id, documentType: { in: wajib } } });
      const kurang = wajib.filter((j) => !ada.some((a) => a.documentType === j));
      if (kurang.length) throw new AppError(400, 'SPJ_DOKUMEN', `Unggah dulu: ${kurang.map((j) => DOKUMEN_SPJ[j]).join(', ')}.`);

      for (const i of pj.items) {
        const s = sent.get(i.id)!;
        await tx.perjadinItem.update({ where: { id: i.id }, data: { realisasi: fromCents(toCents(s.realisasi)), buktiRef: s.buktiRef || null } });
      }

      const nextStatus = lebihDisahkan ? PJ.SPJ_MENUNGGU_KEUANGAN : PJ.SPJ_DIAJUKAN;
      await pindahStatus(tx, pj.id, SPJ_OPEN, {
        status: nextStatus,
        spjReport: lebihDisahkan ? alasanLebih : (body.laporan ?? null),
        spjSubmittedAt: new Date(),
        spjReturnNote: null,
      });

      if (lebihDisahkan) {
        const selisihLebih = total > disahkan ? total - disahkan : 0n;
        await catat(tx, user, req.requestId, pj, 'SPJ_DIKIRIM_LEBIH', 'Mengirim SPJ (melebihi rincian disetujui)', {
          catatan: `SPJ dikirim dengan realisasi ${rp(total)}${selisihLebih > 0n ? ` (+${rp(selisihLebih)} di atas disetujui)` : ''}, menunggu persetujuan Manajer Keuangan. Alasan: ${alasanLebih}`,
        });
      } else {
        await catat(tx, user, req.requestId, pj, ulang ? 'SPJ_DIKIRIM_ULANG' : 'SPJ_DIKIRIM', ulang ? 'Mengirim ulang SPJ' : 'Mengirim SPJ', {
          catatan: `SPJ dikirim, realisasi ${rp(total)}`,
        });
      }
      await kabari(tx, pj, nextStatus, user);
    });
    res.json({ success: true, data: serialize(await loadOrThrow(prisma, first.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

const spjLebihDecideSchema = z
  .object({
    keputusan: z.enum(['SETUJU', 'TOLAK']),
    note: z.string().trim().max(1000).optional(),
  })
  .strict();

async function putuskanSpjLebih(req: Request, tahap: 'KEUANGAN' | 'GM') {
  const user = req.user!;
  const body = spjLebihDecideSchema.parse(req.body ?? {});
  const first = await loadOrThrow(prisma, req.params.id as string, user);
  const from = tahap === 'KEUANGAN' ? PJ.SPJ_MENUNGGU_KEUANGAN : PJ.SPJ_MENUNGGU_GM;
  const lanjut = tahap === 'KEUANGAN' ? PJ.SPJ_MENUNGGU_GM : PJ.SPJ_DIAJUKAN;
  const label = tahap === 'KEUANGAN' ? 'Manajer Keuangan' : 'GM PMO';
  if (first.status !== from) throw new AppError(409, 'INVALID_STATE', 'Kelebihan biaya SPJ ini tidak sedang menunggu keputusan Anda. Muat ulang halaman.');
  enforceSeparationOfDuties(first.createdById, user.userId);
  if (tahap === 'KEUANGAN' && !isFm(user)) throw new AppError(403, 'WRONG_STAGE_ROLE', 'Tahap ini dikerjakan Manajer Keuangan.');
  if (tahap === 'GM' && !isGm(user)) throw new AppError(403, 'WRONG_STAGE_ROLE', 'Tahap ini dikerjakan GM PMO.');
  const note = body.note?.trim() || null;

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Budget" WHERE id = ${first.budgetId} FOR UPDATE`;
    const pj = await loadOrThrow(tx, first.id, user);
    if (pj.status !== from) throw new AppError(409, 'INVALID_STATE', 'Status SPJ sudah berubah. Muat ulang halaman.');

    if (body.keputusan === 'TOLAK') {
      if (!note || note.length < 5) throw new AppError(400, 'NOTE_REQUIRED', 'Tulis alasan penolakan / hal yang perlu diperbaiki, minimal 5 karakter.');
      await pindahStatus(tx, pj.id, [from], { status: PJ.SPJ_DIKEMBALIKAN, spjReturnNote: note });
      await catat(tx, user, req.requestId, pj, `SPJ_LEBIH_DITOLAK_${tahap}`, `Menolak kelebihan SPJ (${label})`, { catatan: note });
      await kabari(tx, pj, PJ.SPJ_DIKEMBALIKAN, user, note);
      return;
    }

    const realisasi = realisasiCents(pj);
    const disahkan = toCents(pj.totalAmount);
    const tambahan = realisasi > disahkan ? realisasi - disahkan : 0n;
    const problems = await masalahDanaTambahan(tx, pj, tambahan);
    if (problems.length) throw new AppError(409, 'PERJADIN_EXCEEDS_FUNDS', `Belum bisa disetujui. ${problems.join(' ')}`);

    await pindahStatus(tx, pj.id, [from], { status: lanjut });
    const ringkas =
      tahap === 'KEUANGAN'
        ? `Kelebihan biaya SPJ disetujui Manajer Keuangan (realisasi ${rp(realisasi)}), diteruskan ke GM PMO${note ? `. ${note}` : ''}`
        : `Kelebihan biaya SPJ disahkan GM PMO (realisasi ${rp(realisasi)}), diteruskan ke Bendahara${note ? `. ${note}` : ''}`;
    await catat(tx, user, req.requestId, pj, `SPJ_LEBIH_DISETUJUI_${tahap}`, `Menyetujui kelebihan SPJ (${label})`, {
      catatan: ringkas,
      perubahan: { realisasi: money(realisasi), tambahan: money(tambahan) },
    });
    await kabari(tx, pj, lanjut, user);
  });
  return loadOrThrow(prisma, first.id, user);
}

perjadinRouter.post('/:id/putuskan-spj-keuangan', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const pj = await putuskanSpjLebih(req, 'KEUANGAN');
    res.json({ success: true, data: serialize(pj, req.user!), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

perjadinRouter.post('/:id/putuskan-spj-gm', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const pj = await putuskanSpjLebih(req, 'GM');
    res.json({ success: true, data: serialize(pj, req.user!), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

perjadinRouter.post('/:id/spj-kembalikan', requirePermission('procurement:finalize'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { note } = noteSchema.parse(req.body ?? {});
    const first = await loadOrThrow(prisma, req.params.id, user);
    enforceSeparationOfDuties(first.createdById, user.userId);
    if (!note || note.length < 5) throw new AppError(400, 'NOTE_REQUIRED', 'Tulis apa yang perlu dilengkapi, minimal 5 karakter.');
    await prisma.$transaction(async (tx) => {
      await pindahStatus(tx, first.id, [PJ.SPJ_DIAJUKAN], { status: PJ.SPJ_DIKEMBALIKAN, spjReturnNote: note });
      await catat(tx, user, req.requestId, first, 'SPJ_DIKEMBALIKAN', 'Mengembalikan SPJ', { catatan: note });
      await kabari(tx, first, PJ.SPJ_DIKEMBALIKAN, user, note);
    });
    res.json({ success: true, data: serialize(await loadOrThrow(prisma, first.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/**
 * Bendahara menyelesaikan perjadin sesuai SPJ. Jurnal:
 *   debit beban (akun pos DRAUK) sebesar realisasi,
 *   kredit Uang Muka Kegiatan sebesar uang muka (kalau ada),
 *   selisihnya lewat bank: sisa uang muka dikembalikan pelaksana (debit bank) atau kekurangan/talangan dibayar (kredit bank).
 * Komitmen DRAUK sebesar nilai yang disahkan dilepas, realisasi pos bertambah sebesar realisasi SPJ.
 */
perjadinRouter.post('/:id/selesaikan', requirePermission('procurement:finalize'), async (req, res, next) => {
  try {
    const user = req.user!;
    const body = cairSchema.parse(req.body ?? {});
    const first = await loadOrThrow(prisma, req.params.id, user);
    enforceSeparationOfDuties(first.createdById, user.userId);
    const at = new Date(`${body.tanggal}T00:00:00.000Z`);

    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Budget" WHERE id = ${first.budgetId} FOR UPDATE`;
      const pj = await loadOrThrow(tx, first.id, user);
      if (pj.status !== PJ.SPJ_DIAJUKAN) throw new AppError(409, 'INVALID_STATE', 'SPJ ini tidak sedang menunggu dicek. Muat ulang halaman.');
      const realisasi = realisasiCents(pj);
      const disahkan = toCents(pj.totalAmount);
      if (realisasi > disahkan) {
        const problems = await masalahDanaTambahan(tx, pj, realisasi - disahkan);
        if (problems.length) throw new AppError(409, 'PERJADIN_EXCEEDS_FUNDS', `SPJ belum bisa diselesaikan. ${problems.join(' ')}`);
      }
      const advance = toCents(pj.advanceAmount);
      const selisih = advance - realisasi;
      let account: Awaited<ReturnType<typeof rekeningLayak>>[number] | undefined;
      if (selisih !== 0n) {
        if (!body.bankAccountId || !body.ref) throw new AppError(400, 'DATA_PENYELESAIAN', 'Pilih rekening dan isi nomor bukti transfer untuk selisihnya.');
        account = (await rekeningLayak(tx, pj.budgetId)).find((a) => a.id === body.bankAccountId);
        if (!account) throw new AppError(400, 'BANK_ACCOUNT_NOT_ALLOWED', 'Rekening harus rekening aktif yang menerima block grant untuk DRAUK ini.');
      }
      const miss = await akunHilang(tx, [pj.budgetLine.accountCode, ...(advance > 0n ? [AKUN_UANG_MUKA] : []), ...(account ? [account.glAccountCode] : [])]);
      if (miss.length) throw new AppError(409, 'COA_NOT_FOUND', `Kode akun ${miss.join(', ')} belum ada di bagan akun. Minta Akuntansi menambahkannya dulu.`);

      let journalId: string | null = null;
      let journalNumber: string | null = null;
      if (realisasi > 0n || advance > 0n) {
        const period = await periodeBuka(tx, at, body.tanggal);
        const lines = [
          ...(realisasi > 0n
            ? [{ accountCode: pj.budgetLine.accountCode, costCenterId: pj.budgetLine.costCenterId, description: `Realisasi perjadin ${pj.docNumber}: ${pj.budgetLine.description}`, debit: fromCents(realisasi), credit: '0' }]
            : []),
          ...(advance > 0n ? [{ accountCode: AKUN_UANG_MUKA, costCenterId: pj.budgetLine.costCenterId, description: `Penutupan uang muka ${pj.docNumber}`, debit: '0', credit: fromCents(advance) }] : []),
          ...(account && selisih > 0n ? [{ accountCode: account.glAccountCode, description: `Pengembalian sisa uang muka ke ${account.bankName} ${account.accountNumberMasked}`, debit: fromCents(selisih), credit: '0' }] : []),
          ...(account && selisih < 0n ? [{ accountCode: account.glAccountCode, description: `Pembayaran kekurangan dari ${account.bankName} ${account.accountNumberMasked}`, debit: '0', credit: fromCents(-selisih) }] : []),
        ];
        const journal = await createOrGetBalancedJournal(
          {
            monthly: true,
            entryDate: at,
            fiscalPeriodId: period.id,
            businessUnitId: pj.businessUnitId,
            sourceType: 'PERJADIN_SETTLEMENT',
            sourceId: pj.id,
            sourceDocNumber: pj.docNumber,
            idempotencyKey: `PERJADIN_SETTLEMENT_${pj.id}`,
            description: `Penyelesaian perjadin ${pj.docNumber} ke ${pj.kotaTujuan}${body.ref ? ` (bukti ${body.ref})` : ''}`,
            createdById: user.userId,
            createdByName: user.fullName,
            lines,
          },
          tx
        );
        journalId = journal.id;
        journalNumber = journal.journalNumber;
      }
      await geserDana(tx, pj, -toCents(pj.totalAmount), realisasi);
      await pindahStatus(tx, pj.id, [PJ.SPJ_DIAJUKAN], {
        status: PJ.SELESAI,
        realizedAmount: fromCents(realisasi),
        settledAt: at,
        settleRef: body.ref ?? null,
        settledByName: user.fullName,
        settleBankAccountId: account?.id ?? null,
        settleJournalId: journalId,
        spjReturnNote: null,
      });
      const ket =
        selisih > 0n ? `sisa uang muka ${rp(selisih)} dikembalikan` : selisih < 0n ? `${advance > 0n ? 'kekurangan' : 'penggantian talangan'} ${rp(-selisih)} dibayar` : 'sama dengan uang muka';
      await catat(tx, user, req.requestId, pj, 'SELESAI', 'Menyelesaikan', {
        catatan: `SPJ diterima. Realisasi ${rp(realisasi)}, ${ket}${journalNumber ? `, jurnal ${journalNumber}` : ''}`,
      });
      await kabari(tx, pj, PJ.SELESAI, user);
    });
    res.json({ success: true, data: serialize(await loadOrThrow(prisma, first.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

const batalSchema = z
  .object({
    alasan: z.string().trim().min(5, 'Tulis alasan pembatalan, minimal 5 karakter.').max(1000),
    bankAccountId: z.string().uuid('Pilih rekening penerima pengembalian.').optional(),
    tanggal: tanggalBayar.optional(),
    ref: z.string().trim().min(3, 'Nomor bukti minimal 3 karakter.').max(60).optional(),
  })
  .strict();

/**
 * Pembatalan perjalanan dinas setelah disahkan GM PMO (sebelum selesai).
 * - Komitmen DRAUK sebesar totalAmount dilepas penuh (committedAmount & totalCommitted berkurang, actualAmount tidak berubah).
 * - Jika uang muka sudah dicairkan (advanceAmount > 0), wajib memilih rekening penerima, tanggal, dan nomor bukti transfer
 *   pengembalian 100%, lalu sistem mencatat jurnal pembalik (debit bank, kredit Uang Muka Kegiatan).
 */
perjadinRouter.post('/:id/batalkan', requireBatal, async (req, res, next) => {
  try {
    const user = req.user!;
    const body = batalSchema.parse(req.body ?? {});
    const first = await loadOrThrow(prisma, req.params.id, user);
    enforceSeparationOfDuties(first.createdById, user.userId);

    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Budget" WHERE id = ${first.budgetId} FOR UPDATE`;
      const pj = await loadOrThrow(tx, first.id, user);
      if (!STATUS_BATAL.includes(pj.status)) {
        throw new AppError(409, 'INVALID_STATE', 'Perjalanan dinas pada status ini tidak bisa dibatalkan. Muat ulang halaman.');
      }
      if (!actionsOf(pj, user).canCancel) {
        throw new AppError(
          403,
          'FORBIDDEN',
          pj.status === PJ.MENUNGGU_PENCAIRAN
            ? 'Pembatalan sebelum pencairan dilakukan oleh GM PMO atau Bendahara.'
            : 'Pembatalan setelah pencairan dilakukan oleh Bendahara.'
        );
      }

      const total = toCents(pj.totalAmount);
      const advance = toCents(pj.advanceAmount);
      let account: Awaited<ReturnType<typeof rekeningLayak>>[number] | undefined;
      let at: Date | null = null;
      let journalId: string | null = null;
      let journalNumber: string | null = null;

      if (advance > 0n) {
        if (!body.bankAccountId || !body.tanggal || !body.ref) {
          throw new AppError(400, 'DATA_PEMBATALAN', 'Pilih rekening penerima, tanggal, dan nomor bukti transfer pengembalian uang muka.');
        }
        account = (await rekeningLayak(tx, pj.budgetId)).find((a) => a.id === body.bankAccountId);
        if (!account) throw new AppError(400, 'BANK_ACCOUNT_NOT_ALLOWED', 'Rekening harus rekening aktif yang menerima block grant untuk DRAUK ini.');
        const miss = await akunHilang(tx, [AKUN_UANG_MUKA, account.glAccountCode]);
        if (miss.length) throw new AppError(409, 'COA_NOT_FOUND', `Kode akun ${miss.join(', ')} belum ada di bagan akun. Minta Akuntansi menambahkannya dulu.`);
        at = new Date(`${body.tanggal}T00:00:00.000Z`);
        const period = await periodeBuka(tx, at, body.tanggal);
        const journal = await createOrGetBalancedJournal(
          {
            monthly: true,
            entryDate: at,
            fiscalPeriodId: period.id,
            businessUnitId: pj.businessUnitId,
            sourceType: 'PERJADIN_CANCEL',
            sourceId: pj.id,
            sourceDocNumber: pj.docNumber,
            idempotencyKey: `PERJADIN_CANCEL_${pj.id}`,
            description: `Pembatalan perjadin ${pj.docNumber} ke ${pj.kotaTujuan} (pengembalian uang muka, bukti ${body.ref})`,
            createdById: user.userId,
            createdByName: user.fullName,
            lines: [
              { accountCode: account.glAccountCode, description: `Pengembalian uang muka batal ke ${account.bankName} ${account.accountNumberMasked}`, debit: fromCents(advance), credit: '0' },
              { accountCode: AKUN_UANG_MUKA, costCenterId: pj.budgetLine.costCenterId, description: `Pembalikan uang muka perjadin batal ${pj.docNumber}`, debit: '0', credit: fromCents(advance) },
            ],
          },
          tx
        );
        journalId = journal.id;
        journalNumber = journal.journalNumber;
      }

      // Lepas komitmen DRAUK penuh, realisasi tetap 0.
      await geserDana(tx, pj, -total, 0n);
      await pindahStatus(tx, pj.id, STATUS_BATAL, {
        status: PJ.DIBATALKAN,
        realizedAmount: '0',
        rejectNote: body.alasan,
        rejectedByName: user.fullName,
        settledAt: at ?? new Date(),
        settleRef: advance > 0n ? (body.ref ?? null) : null,
        settledByName: user.fullName,
        settleBankAccountId: account?.id ?? null,
        settleJournalId: journalId,
        spjReturnNote: null,
      });

      const rincianBatal =
        advance > 0n && account
          ? `Uang muka ${rp(advance)} dikembalikan ke ${account.bankName} ${account.accountNumberMasked} (bukti ${body.ref}, jurnal ${journalNumber}), komitmen DRAUK ${rp(total)} dilepas`
          : `Komitmen DRAUK ${rp(total)} dilepas`;
      await catat(tx, user, req.requestId, pj, 'DIBATALKAN', 'Membatalkan perjalanan dinas', {
        catatan: `${body.alasan}. ${rincianBatal}`,
        perubahan: {
          alasan: body.alasan,
          komitmenDilepas: money(total),
          uangMukaDikembalikan: money(advance),
          ref: advance > 0n ? (body.ref ?? null) : null,
          journalNumber,
        },
      });
      await kabari(tx, pj, PJ.DIBATALKAN, user, body.alasan);
    });
    res.json({ success: true, data: serialize(await loadOrThrow(prisma, first.id, user), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

