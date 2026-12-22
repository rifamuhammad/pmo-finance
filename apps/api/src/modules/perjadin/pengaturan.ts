import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { recordAuditLog } from '../../shared/audit.js';
import { AppError, requirePermission } from '../../middleware/auth.js';

/**
 * Pengaturan perjalanan dinas: tarif SBM (Peraturan Rektor UT 62/2026) yang dipakai Susun Rincian.
 * Kode akun jurnal tidak diatur di sini: mengikuti bagan akun resmi dan tetap di kode (routes.ts).
 * Dibuka dan diubah oleh Manager Keuangan (dan Super Admin), sama dengan Aturan Hitung Honorarium.
 * Perubahan tarif berlaku untuk rincian yang disusun atau direvisi sesudahnya. Nilai yang sudah ada di pengajuan tidak berubah.
 */
type User = NonNullable<Express.Request['user']>;

const MODULE = 'PERJADIN';
export const KATEGORI_LABEL: Record<string, string> = {
  UANG_HARIAN_LUAR_KOTA: 'Uang harian luar kota',
  UANG_HARIAN_DALAM_KOTA: 'Uang harian dalam kota',
  PENGINAPAN: 'Penginapan',
  TIKET_PESAWAT: 'Tiket pesawat',
  TRANSPORT_TERMINAL: 'Transport bandara/stasiun di kota tujuan',
  TRANSPORT_UT_PUSAT: 'Transport dari UT Pusat',
  TRANSPORT_DKI_SEKITAR: 'Transport DKI dan sekitarnya',
  TRANSPORT_DARAT_ESTIMASI: 'Transport darat (estimasi)',
  TRANSPORT_KAB: 'Transport ibu kota provinsi ke kabupaten/kota',
};

const isManager = (u: User) =>
  (u.permissions?.includes('*') || u.permissions?.includes('procurement:approve')) && ['FINANCE_MANAGER', 'SUPER_ADMIN'].includes(u.roleCode);
const needManager = (u: User) => {
  if (!isManager(u)) throw new AppError(403, 'FORBIDDEN', 'Hanya Manager Keuangan yang bisa mengubah pengaturan perjalanan dinas.');
};

const besaran = z
  .string()
  .regex(/^\d{1,13}(\.\d{1,2})?$/, 'Isi nominal rupiah yang benar.')
  .refine((v) => Number(v) > 0, 'Nominal harus lebih dari 0.');

const tarifSchema = z
  .object({ items: z.array(z.object({ id: z.string().uuid(), besaran }).strict()).min(1, 'Tidak ada tarif yang diubah.').max(300, 'Paling banyak 300 tarif sekali simpan.') })
  .strict();
const filterSchema = z
  .object({
    tahun: z.coerce.number().int().min(2000).max(2100).optional(),
    kategori: z.string().max(40).optional(),
    provinsi: z.string().max(80).optional(),
  })
  .strict();

export const perjadinPengaturanRouter = Router();
// Membaca pun hanya Manager Keuangan: menu Pengaturan memang hanya untuk yang mengubah.
perjadinPengaturanRouter.use(requirePermission('procurement:approve'), (req, _res, next) => {
  try {
    needManager(req.user!);
    next();
  } catch (err) {
    next(err);
  }
});

/** Pilihan filter tarif: tahun, kategori, provinsi. */
perjadinPengaturanRouter.get('/', async (req, res, next) => {
  try {
    const [tahun, kategori, provinsi] = await Promise.all([
      prisma.sbmTarif.findMany({ distinct: ['tahun'], select: { tahun: true }, orderBy: { tahun: 'desc' } }),
      prisma.sbmTarif.findMany({ distinct: ['kategori'], select: { kategori: true }, orderBy: { kategori: 'asc' } }),
      prisma.sbmTarif.findMany({ where: { provinsi: { not: null } }, distinct: ['provinsi'], select: { provinsi: true }, orderBy: { provinsi: 'asc' } }),
    ]);
    res.json({
      success: true,
      data: {
        tahun: tahun.map((t) => t.tahun),
        kategori: kategori.map((k) => ({ value: k.kategori, label: KATEGORI_LABEL[k.kategori] ?? k.kategori })),
        provinsi: provinsi.map((p) => p.provinsi!),
        canManage: true,
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/** Daftar tarif SBM sesuai filter. */
perjadinPengaturanRouter.get('/tarif', async (req, res, next) => {
  try {
    const f = filterSchema.parse(req.query);
    const rows = await prisma.sbmTarif.findMany({
      where: { ...(f.tahun ? { tahun: f.tahun } : {}), ...(f.kategori ? { kategori: f.kategori } : {}), ...(f.provinsi ? { provinsi: f.provinsi } : {}) },
      orderBy: [{ tahun: 'desc' }, { kategori: 'asc' }, { provinsi: 'asc' }, { tujuan: 'asc' }, { kelas: 'asc' }],
      include: { _count: { select: { perjadinItems: true } } },
    });
    res.json({
      success: true,
      data: rows.map(({ _count, besaran: b, ...t }) => ({ ...t, besaran: b.toFixed(2), kategoriLabel: KATEGORI_LABEL[t.kategori] ?? t.kategori, dipakai: _count.perjadinItems })),
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/** Ubah besaran beberapa tarif sekaligus. Satu transaksi, satu catatan audit per tarif. */
perjadinPengaturanRouter.put('/tarif', async (req, res, next) => {
  try {
    const user = req.user!;
    const body = tarifSchema.parse(req.body);
    const ids = [...new Set(body.items.map((i) => i.id))];
    if (ids.length !== body.items.length) throw new AppError(400, 'DUPLICATE_TARIF', 'Ada tarif yang dikirim dua kali.');
    const count = await prisma.$transaction(async (tx) => {
      const before = new Map((await tx.sbmTarif.findMany({ where: { id: { in: ids } } })).map((t) => [t.id, t]));
      if (before.size !== ids.length) throw new AppError(404, 'TARIF_NOT_FOUND', 'Ada tarif yang sudah tidak ada. Muat ulang halaman.');
      let changed = 0;
      for (const i of body.items) {
        const old = before.get(i.id)!;
        if (old.besaran.toFixed(2) === Number(i.besaran).toFixed(2)) continue;
        await tx.sbmTarif.update({ where: { id: i.id }, data: { besaran: i.besaran } });
        const nama = [KATEGORI_LABEL[old.kategori] ?? old.kategori, old.provinsi, old.tujuan, old.kelas].filter(Boolean).join(' · ');
        await recordAuditLog(
          { actorId: user.userId, actorName: user.fullName, actorRole: user.roleCode, action: 'SBM_TARIF_UPDATED', module: MODULE, entityType: 'SbmTarif', entityId: i.id, summary: `Tarif ${old.tahun} ${nama} diubah`, beforeData: { besaran: old.besaran.toFixed(2) }, afterData: { besaran: Number(i.besaran).toFixed(2) }, requestId: req.requestId },
          tx as any
        );
        changed++;
      }
      return changed;
    });
    res.json({ success: true, data: { count }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});
