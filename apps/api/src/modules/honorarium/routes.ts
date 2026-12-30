import { HONOR_UNITS, currentHonorariumAccess } from './access.js';
import { Router } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { pushNotification, resolveEntityNotifications } from '../../shared/notifications.js';
import { createOrGetBalancedJournal } from '../../shared/accounting-engine.js';
import { isUnitScoped } from '../../shared/guards.js';
import { saveAttachment, removeAttachments, deleteStoredFiles, readAttachmentFile, attachmentHeaders } from '../../shared/file-upload.js';
import { AppError, requireAuth, requirePermission, enforceUnitScope, enforceSeparationOfDuties, isSelfApprovalAllowed } from '../../middleware/auth.js';
import { draukForYear, DRAUK_ACTIVE_STATUSES } from '../budget/drauk.js';
import { UNIT_STATUS } from '../budget/blockGrantAllocation.js';
import { lineFunds, unitFunds } from '../costrequest/flow.js';
import {
  type AbsenRow,
  type HonorEmployee,
  type HonorLineCalc,
  type HonorParam,
  hitungHonorarium,
  normName,
  parseAbsenXlsx,
  monthRange,
  totals,
  withPph21,
} from './hitung.js';
import { bacaImporKaryawan, buildTemplateKaryawan } from './imporKaryawan.js';

/**
 * Honorarium bulanan karyawan PMO. Satu pengajuan per bulan untuk semua unit, dibebankan ke pos honorarium dan
 * pos BPJS DRAUK KSU. Alur hasil rapat 22 Des 2026:
 *
 *   Sekretariat KSU ─► Bendahara ─► Manager Keuangan ─► GM PMO ─► Bendahara ─► Pajak
 *   rekap   usulkan gaji  verifikasi dan     ACC atau   catat bayar  bukti PPh 21
 *   absen   (pilih pos)   sahkan, PPh 21     koreksi
 *
 * Sekretariat KSU menyiapkan rekap absen dan bukti izin/sakit, tanpa melihat nominal gaji. Bendahara memilih pos, sistem cek
 * pagu, lalu Bendahara mengusulkan. Manager Keuangan dan GM yang meminta koreksi mengembalikan ke Bendahara.
 * Bendahara mengembalikan ke Sekretariat KSU kalau absennya yang perlu diperbaiki. Tidak ada tolak, dan tidak ada
 * rekonsiliasi terpisah setelah bayar.
 * Dana: disahkan Manager Keuangan = dipesan, ACC GM = komitmen, dicatat Bendahara = realisasi plus jurnal.
 *
 * Izin sementara sampai FIN-37 menambah izin honorarium: Sekretariat KSU memakai izin pengajuan cost, Bendahara
 * procurement:finalize, Manager Keuangan dan GM procurement:approve dengan role masing-masing, Pajak
 * accounting:manage. Bukti izin/sakit disimpan lewat komponen file FIN-41. Bukti setor PPh 21 masih dicatat nomornya.
 */
export const honorariumRouter = Router();
honorariumRouter.use(requireAuth);

const MODULE = 'HONORARIUM';
const ENTITY_TYPE = 'Honorarium';
const TARGET_URL = '/pengeluaran/honorarium';
const JOURNAL_SOURCE = 'HONORARIUM_PAYMENT';
/**
 * Unit pemilik honorarium: Keuangan Sekretariat Umum (KSU). Honor seluruh pegawai PMO dianggarkan di DRAUK KSU.
 * BU-PUSAT kode lamanya di database lama, dianggap sama seperti di modul anggaran (drauk.ts).
 */
const DEFAULT_UNIT_CODE = 'KSU';
const DEFAULT_UNIT_CODES = HONOR_UNITS;
export const HONOR_GROUPS = ['GM_MANAGER', 'KARYAWAN', 'PEGAWAI_UT'] as const;
const GROUP_LABEL: Record<string, string> = { GM_MANAGER: 'General Manager dan Manager', KARYAWAN: 'Karyawan PMO', PEGAWAI_UT: 'Pegawai UT di PMO' };

export const H = {
  DRAFT: 'DRAFT',
  /** Dikembalikan Bendahara ke Sekretariat KSU: absen atau bukti perlu diperbaiki. */
  DIREVISI: 'DIREVISI',
  /** Rekap absen sudah dikirim Sekretariat KSU, Bendahara menyusun usulan gaji. */
  MENUNGGU_USULAN: 'MENUNGGU_USULAN',
  /** Dikembalikan Manager Keuangan atau GM PMO ke Bendahara. */
  PERLU_KOREKSI: 'PERLU_KOREKSI',
  /** Diusulkan Bendahara, menunggu verifikasi dan pengesahan Manager Keuangan. */
  DIAJUKAN: 'DIAJUKAN',
  MENUNGGU_GM: 'MENUNGGU_GM',
  MENUNGGU_PEMBAYARAN: 'MENUNGGU_PEMBAYARAN',
  MENUNGGU_PAJAK: 'MENUNGGU_PAJAK',
  SELESAI: 'SELESAI',
} as const;
/** Tahap Sekretariat KSU: rekap absen dan bukti izin/sakit. */
const EDITABLE: string[] = [H.DRAFT, H.DIREVISI];
/** Tahap Bendahara menyusun usulan: baru dari Sekretariat KSU, atau dikembalikan untuk koreksi. */
const USULAN: string[] = [H.MENUNGGU_USULAN, H.PERLU_KOREKSI];

const ROLE = {
  FM: ['FINANCE_MANAGER'],
  GM: ['GM_PMO'],
  PAJAK: ['TAX_OFFICER'],
};

type User = NonNullable<Express.Request['user']>;
type Db = Prisma.TransactionClient | typeof prisma;
const rp = (c: bigint) => `Rp ${Number(fromCents(c)).toLocaleString('id-ID')}`;
const num = (v: Prisma.Decimal | null | undefined) => (v === null || v === undefined ? 0 : Number(v));
const has = (u: User, p: string) => Boolean(u.permissions?.includes('*') || u.permissions?.includes(p));
const isRole = (u: User, roles: string[]) => u.roleCode === 'SUPER_ADMIN' || roles.includes(u.roleCode);
/**
 * Nominal gaji (gaji, potongan, PPh 21, BPJS, bersih, pos dan pagu) hanya untuk bagian keuangan dan pemeriksa:
 * Bendahara, Manager Keuangan, GM PMO, Pajak, Akuntansi, dan Auditor. Sekretariat KSU serta staf dan manager unit hanya melihat
 * rekap absen (rapat 22 Des 2026: akses nominal gaji dibatasi).
 */
const NOMINAL_PERMISSIONS = ['procurement:approve', 'procurement:finalize', 'accounting:view', 'accounting:manage'];
const lihatNominal = (u: User) => NOMINAL_PERMISSIONS.some((p) => has(u, p));
const ymd = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const todayJakarta = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const periodLabel = (y: number, m: number) => `${BULAN[m - 1]} ${y}`;

// Periksa penugasan terbaru juga untuk pratinjau absen, lampiran dan tautan langsung.
honorariumRouter.use(async (req, _res, next) => {
  try {
    const access = await currentHonorariumAccess(req.user!);
    if (!access.view) throw new AppError(403, 'FORBIDDEN_UNIT', 'Honorarium dikelola oleh KSU dan petugas pusat yang berwenang.');
    if (!access.employees && /^\/karyawan(?:\/|$)/i.test(req.path)) {
      throw new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki akses ke master karyawan KSU.');
    }
    next();
  } catch (err) {
    next(err);
  }
});
function needRole(user: User, roles: string[]) {
  if (!isRole(user, roles)) throw new AppError(403, 'WRONG_STAGE_ROLE', 'Tahap ini dikerjakan oleh role lain.');
}

// -------------------------------------------------------------
// Validasi input
// -------------------------------------------------------------
const idParam = z.object({ id: z.string().uuid('ID tidak valid.') }).strict();
const fileParam = z.object({ id: z.string().uuid('ID tidak valid.'), fileId: z.string().uuid('ID file tidak valid.') }).strict();
const dateOnly = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal harus berformat YYYY-MM-DD.')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00.000Z`)) && new Date(`${v}T00:00:00.000Z`).toISOString().startsWith(v), 'Tanggal tidak valid.');
const moneyStr = z
  .string()
  .trim()
  .regex(/^\d{1,13}(\.\d{1,2})?$/, 'Nominal harus angka positif dengan maksimal 2 angka di belakang koma.');
const percentStr = z
  .string()
  .trim()
  .regex(/^\d{1,2}(\.\d{1,2})?$/, 'Persen harus angka 0 sampai 99,99.');
const note = z.string().trim().max(1000).optional();
const period = {
  periodYear: z.number().int().min(2000).max(2100),
  periodMonth: z.number().int().min(1).max(12),
};
const fileSchema = z
  .object({
    fileName: z.string().trim().min(1).max(200),
    contentBase64: z.string().min(1).max(1_400_000, 'File absen maksimal 1 MB.'),
  })
  .strict();
const files = z.array(fileSchema).min(1, 'Unggah minimal satu file absen.').max(10, 'Maksimal 10 file absen.');
const pembebananItem = z
  .object({
    unitId: z.string().uuid().nullable(),
    kelompok: z.enum(HONOR_GROUPS),
    honorLineId: z.string().uuid('Pilih pos honorarium.'),
    bpjsLineId: z.string().uuid().nullable().optional(),
  })
  .strict();
const pembebananList = z.array(pembebananItem).max(100);
const pratinjauSchema = z.object({ ...period, files }).strict();
// Sekretariat KSU hanya mengirim absen. Pos dipilih Bendahara saat menyusun usulan.
const createSchema = z.object({ ...period, files }).strict();
const updateSchema = z.object({ files: files.optional() }).strict();
const usulanSchema = z.object({ pembebanan: pembebananList }).strict();
const usulkanSchema = z.object({ pembebanan: pembebananList, catatan: note }).strict();
const alasan = z.string().trim().min(5, 'Tulis alasan minimal 5 karakter.').max(1000);
const kembalikanSchema = z.object({ catatan: alasan }).strict();
const verifikasiSchema = z
  .object({
    keputusan: z.enum(['REVISI', 'SETUJUI']),
    catatan: note,
    nomor: z.string().trim().min(3, 'Nomor pengesahan minimal 3 karakter.').max(60).optional(),
    pph21: z.array(z.object({ lineId: z.string().uuid(), pph21: moneyStr }).strict()).max(1000).optional(),
  })
  .strict();
const sahkanSchema = z.object({ keputusan: z.enum(['SAHKAN', 'KOREKSI']), catatan: note }).strict();
const buktiSchema = z
  .object({
    employeeId: z.string().uuid('Pilih karyawan.'),
    jenis: z.enum(['IZIN', 'SAKIT']),
    fileName: z.string().trim().max(200).optional(),
    // Data URL base64, sekitar 4/3 ukuran file. 3,5 MB supaya kiriman tetap di bawah batas body JSON 5 MB.
    dataUrl: z.string().min(1, 'Pilih file bukti.').max(4_900_000, 'File bukti maksimal 3,5 MB.'),
  })
  .strict();
const buktiParam = z.object({ id: z.string().uuid('ID tidak valid.'), buktiId: z.string().uuid('ID bukti tidak valid.') }).strict();
const bayarSchema = z
  .object({
    bankAccountId: z.string().uuid('Rekening sumber tidak valid.'),
    paidAt: dateOnly,
    paymentRef: z.string().trim().min(3, 'Nomor bukti bayar minimal 3 karakter.').max(60),
    amount: moneyStr,
    catatan: note,
  })
  .strict();
const pajakSchema = z
  .object({
    tanggalSetor: dateOnly,
    ntpn: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9]{16}$/, 'NTPN harus 16 karakter huruf atau angka.'),
    nomorBuktiPotong: z.string().trim().min(3, 'Nomor bukti potong minimal 3 karakter.').max(60),
    catatan: note,
  })
  .strict();
const karyawanSchema = z
  .object({
    nip: z.string().trim().min(3, 'NIP minimal 3 karakter.').max(40),
    nik: z
      .string()
      .trim()
      .regex(/^(\d{16})?$/, 'NIK harus 16 angka.')
      .optional(),
    fullName: z.string().trim().min(3, 'Nama minimal 3 karakter.').max(120),
    businessUnitId: z.string().uuid().nullable(),
    department: z.string().trim().max(120).optional(),
    position: z.string().trim().min(2, 'Jabatan minimal 2 karakter.').max(120),
    employmentStatus: z.enum(['PERMANENT', 'CONTRACT', 'INTERN', 'PART_TIME']).optional(),
    joinDate: dateOnly,
    exitDate: dateOnly.nullable().optional(),
    gaji: moneyStr,
    honorGroup: z.enum(HONOR_GROUPS),
    ikutBpjs: z.boolean(),
    status: z.enum(['ACTIVE', 'ON_LEAVE', 'RESIGNED']).optional(),
    bankName: z.string().trim().max(60).optional(),
    bankAccountNo: z.string().trim().max(40).nullable().optional(),
    npwp: z.string().trim().max(30).nullable().optional(),
    noKontrak: z.string().trim().max(60).nullable().optional(),
    kontrakMulai: dateOnly.nullable().optional(),
    kontrakAkhir: dateOnly.nullable().optional(),
    // Akun login milik karyawan ini (kosong kalau tidak memakai sistem).
    userId: z.string().uuid('Akun tidak valid.').nullable().optional(),
  })
  .strict()
  .refine((v) => !v.exitDate || v.exitDate >= v.joinDate, { message: 'Tanggal keluar tidak boleh sebelum tanggal masuk.', path: ['exitDate'] })
  .refine((v) => !v.noKontrak || (v.kontrakMulai && v.kontrakAkhir), { message: 'Isi tanggal mulai dan akhir kontrak.', path: ['kontrakAkhir'] })
  .refine((v) => !v.kontrakMulai || !v.kontrakAkhir || v.kontrakAkhir >= v.kontrakMulai, { message: 'Akhir kontrak tidak boleh sebelum mulai kontrak.', path: ['kontrakAkhir'] });
const namaAbsenSchema = z
  .object({
    pairs: z
      .array(z.object({ employeeId: z.string().uuid(), absenName: z.string().trim().min(2).max(120) }).strict())
      .min(1)
      .max(200),
  })
  .strict();
const parameterSchema = z
  .object({
    minHadir: z.number().int().min(0).max(31),
    pembagiHari: z.number().int().min(1).max(31),
    pajakPersen: percentStr,
    bpjsKesPmo: percentStr,
    bpjsKesKaryawan: percentStr,
    jhtPmo: percentStr,
    jhtKaryawan: percentStr,
    jpPmo: percentStr,
    jpKaryawan: percentStr,
    jkkJkmPmo: percentStr,
    batasUpahKes: moneyStr,
    batasUpahJp: moneyStr,
    upahMinKes: moneyStr,
  })
  .strict()
  .refine((p) => Number(p.batasUpahKes) === 0 || Number(p.upahMinKes) <= Number(p.batasUpahKes), {
    path: ['upahMinKes'],
    message: 'UMK tidak boleh lebih besar dari batas upah BPJS Kesehatan.',
  });

// -------------------------------------------------------------
// Parameter
// -------------------------------------------------------------
async function getSetting(db: Db) {
  return (await db.honorariumSetting.findUnique({ where: { id: 'default' } })) ?? db.honorariumSetting.create({ data: { id: 'default' } });
}
type Setting = Awaited<ReturnType<typeof getSetting>>;
type ParamSnapshot = HonorParam;
/** Akun utang di bagan akun resmi PMO (Pertor 310). Tetap di kode, tidak diatur dari layar. BPJS memakai Utang Pada Pihak Ketiga karena tidak ada akun khusus BPJS. */
export const AKUN_UTANG_PPH21 = '210201010100';
export const AKUN_UTANG_BPJS = '210101010200';
function snapshotOf(s: Setting): ParamSnapshot {
  const pct = (d: Prisma.Decimal) => d.toFixed(2);
  return {
    minHadir: s.minHadir,
    pembagiHari: s.pembagiHari,
    pajakPersen: pct(s.pajakPersen),
    bpjsKesPmo: pct(s.bpjsKesPmo),
    bpjsKesKaryawan: pct(s.bpjsKesKaryawan),
    jhtPmo: pct(s.jhtPmo),
    jhtKaryawan: pct(s.jhtKaryawan),
    jpPmo: pct(s.jpPmo),
    jpKaryawan: pct(s.jpKaryawan),
    jkkJkmPmo: pct(s.jkkJkmPmo),
    batasUpahKes: s.batasUpahKes.toFixed(2),
    batasUpahJp: s.batasUpahJp.toFixed(2),
    upahMinKes: s.upahMinKes.toFixed(2),
  };
}

// -------------------------------------------------------------
// Karyawan dan hitung
// -------------------------------------------------------------
const employeeSelect = {
  id: true,
  nip: true,
  nik: true,
  fullName: true,
  absenName: true,
  businessUnitId: true,
  businessUnit: { select: { id: true, code: true, name: true } },
  department: true,
  position: true,
  employmentStatus: true,
  joinDate: true,
  exitDate: true,
  baseSalary: true,
  honorGroup: true,
  ikutBpjs: true,
  status: true,
  bankName: true,
  bankAccountNo: true,
  npwp: true,
  userId: true,
  user: { select: { id: true, fullName: true, email: true } },
  updatedAt: true,
  contracts: { orderBy: { startDate: 'desc' }, take: 1, select: { id: true, contractNumber: true, startDate: true, endDate: true } },
} satisfies Prisma.EmployeeSelect;
type EmployeeRow = Prisma.EmployeeGetPayload<{ select: typeof employeeSelect }>;

const serializeEmployee = ({ contracts, ...e }: EmployeeRow) => ({
  ...e,
  joinDate: ymd(e.joinDate),
  exitDate: ymd(e.exitDate),
  baseSalary: num(e.baseSalary),
  gaji: num(e.baseSalary),
  noKontrak: contracts[0]?.contractNumber ?? null,
  kontrakMulai: ymd(contracts[0]?.startDate),
  kontrakAkhir: ymd(contracts[0]?.endDate),
});

/** Karyawan yang mungkin aktif di bulan itu: belum keluar sebelum awal bulan. */
async function employeesForPeriod(db: Db, year: number, month: number): Promise<HonorEmployee[]> {
  const { start, end } = monthRange(year, month);
  const rows = await db.employee.findMany({
    where: {
      joinDate: { lte: new Date(`${end}T00:00:00.000Z`) },
      OR: [{ exitDate: null, status: { not: 'RESIGNED' } }, { exitDate: { gte: new Date(`${start}T00:00:00.000Z`) } }],
    },
    select: {
      ...employeeSelect,
      // Kontrak yang sudah mulai sebelum akhir bulan, yang terbaru.
      contracts: { where: { startDate: { lte: new Date(`${end}T00:00:00.000Z`) } }, orderBy: { startDate: 'desc' }, take: 1, select: { id: true, contractNumber: true, startDate: true, endDate: true } },
    },
    orderBy: { fullName: 'asc' },
  });
  return rows.map((e) => ({
    id: e.id,
    fullName: e.fullName,
    absenName: e.absenName,
    businessUnitId: e.businessUnitId,
    unitLabel: e.businessUnit ? e.businessUnit.name : e.department || 'Tanpa unit',
    jabatan: e.position,
    kelompok: e.honorGroup,
    gaji: e.baseSalary.toFixed(2),
    joinDate: ymd(e.joinDate)!,
    exitDate: ymd(e.exitDate),
    ikutBpjs: e.ikutBpjs,
    noKontrak: e.contracts[0]?.contractNumber ?? null,
    kontrakAkhir: ymd(e.contracts[0]?.endDate),
  }));
}

async function readFiles(input: z.infer<typeof files>, year: number, month: number) {
  const parsed: { fileName: string; rows: AbsenRow[] }[] = [];
  const errors: string[] = [];
  for (const f of input) {
    const buf = Buffer.from(f.contentBase64, 'base64');
    const res = await parseAbsenXlsx(buf, f.fileName, year, month);
    errors.push(...res.errors);
    parsed.push({ fileName: f.fileName, rows: res.rows });
  }
  return { parsed, errors };
}

async function calculate(db: Db, year: number, month: number, rows: AbsenRow[], param: ParamSnapshot) {
  const employees = await employeesForPeriod(db, year, month);
  return hitungHonorarium({ year, month, employees, rows, param });
}

// -------------------------------------------------------------
// Pembebanan ke pos DRAUK
// -------------------------------------------------------------
type Pembebanan = z.infer<typeof pembebananItem>;
const comboKey = (unitId: string | null, kelompok: string) => `${unitId ?? '-'}|${kelompok}`;

/**
 * Pos gaji bulanan: namanya memuat honor, gaji, upah, atau BPJS, tapi bukan honor kegiatan (narasumber, penulisan,
 * pelatihan, dst.) dan bukan jasa yang kebetulan menyebut BPJS (sewa sistem, perizinan). Kode akun tidak bisa dipakai
 * karena pos gaji dan pos narasumber unit sama-sama memakai akun 520901050100.
 */
const NOT_SALARY = /NARASUMBER|PENULISAN|PENELAAHAN|FASILITATOR|PELATIHAN|MODUL|PERIZINAN|SEWA/i;
const isPosGaji = (description: string) => /HONOR|GAJI|UPAH|BPJS/i.test(description) && !NOT_SALARY.test(description);
const isPosBpjs = (description: string) => /BPJS/i.test(description);

/**
 * DRAUK yang menanggung honorarium. Honor dan BPJS seluruh pegawai PMO (semua unit) dianggarkan di DRAUK KSU,
 * jadi pos yang ditawarkan dan dibebani hanya pos di DRAUK KSU tahun itu.
 */
async function ksuDraukForYear(db: Db, year: number) {
  return (await draukForYear(db, year)).filter((d) => DEFAULT_UNIT_CODES.includes(d.businessUnit.code));
}

/** Pos DRAUK yang bisa dipilih: pos gaji bulanan (honorarium dan BPJS) di DRAUK KSU aktif tahun itu. */
async function posOptions(db: Db, year: number) {
  const drauks = await ksuDraukForYear(db, year);
  if (drauks.length === 0) return [];
  const unitCode = (budgetId: string) => drauks.find((d) => d.id === budgetId)?.businessUnit.code ?? '';
  const lines = (
    await db.budgetLine.findMany({
      where: {
        budgetId: { in: drauks.map((d) => d.id) },
        OR: ['honor', 'bpjs', 'gaji', 'upah'].flatMap((k) => [{ description: { contains: k, mode: 'insensitive' as const } }]),
      },
      select: { id: true, budgetId: true, description: true, subActivity: true, accountCode: true, allocatedAmount: true },
    })
  )
    .filter((l) => isPosGaji(l.description))
    .sort((a, b) => unitCode(a.budgetId).localeCompare(unitCode(b.budgetId)) || a.description.localeCompare(b.description));
  const funds = await lineFunds(db, lines.map((l) => l.id));
  return lines.map((l) => {
    const d = drauks.find((x) => x.id === l.budgetId)!;
    const f = funds.get(l.id);
    return {
      id: l.id,
      budgetId: l.budgetId,
      unitId: d.businessUnit.id,
      unitCode: d.businessUnit.code,
      unitName: d.businessUnit.name,
      description: l.description,
      subActivity: l.subActivity,
      accountCode: l.accountCode,
      isBpjs: isPosBpjs(l.description),
      pagu: num(l.allocatedAmount),
      tersedia: f ? Number(fromCents(f.available)) : 0,
    };
  });
}
type PosOption = Awaited<ReturnType<typeof posOptions>>[number];

const GROUP_HINT: Record<string, RegExp> = {
  GM_MANAGER: /GENERAL|MANAGER|MANAGEMENT/i,
  KARYAWAN: /KARYAWAN|PEGAWAI PMO|NON UT/i,
  PEGAWAI_UT: /PEGAWAI UT|PUT PK/i,
};

/** Saran pos untuk satu kombinasi unit dan kelompok: unit yang sama lebih dulu, lalu kata kunci kelompok. */
function suggest(options: PosOption[], unitId: string | null, kelompok: string, pusatUnitId: string | null) {
  const score = (o: PosOption, bpjs: boolean) => {
    if (o.isBpjs !== bpjs) return -1;
    let s = 1;
    if (GROUP_HINT[kelompok]?.test(o.description)) s += 4;
    else if (Object.entries(GROUP_HINT).some(([g, re]) => g !== kelompok && re.test(o.description))) s -= 1;
    if (o.unitId === unitId) s += 2;
    else if (o.unitId === pusatUnitId) s += 1;
    return s;
  };
  const best = (bpjs: boolean) => {
    const ranked = options.map((o) => ({ o, s: score(o, bpjs) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
    return ranked[0]?.o.id ?? null;
  };
  return { honorLineId: best(false), bpjsLineId: best(true) };
}

/** Baris yang dibebankan ke pos: baris hasil hitung maupun baris yang sudah tersimpan. */
type PosLine = { businessUnitId: string | null; unitLabel: string; kelompok: string; bruto: Prisma.Decimal | string; bpjsPmo: Prisma.Decimal | string };
type LinePos = { honorLineId: string | null; bpjsLineId: string | null };

/** Kombinasi unit dan kelompok yang perlu dipilihkan posnya, dengan nominal yang dibebankan. */
function combos(lines: PosLine[]) {
  const map = new Map<string, { key: string; unitId: string | null; unitLabel: string; kelompok: string; kelompokLabel: string; jumlahOrang: number; bruto: bigint; bpjsPmo: bigint }>();
  for (const l of lines) {
    const key = comboKey(l.businessUnitId, l.kelompok);
    const cur = map.get(key) ?? { key, unitId: l.businessUnitId, unitLabel: l.unitLabel, kelompok: l.kelompok, kelompokLabel: GROUP_LABEL[l.kelompok] ?? l.kelompok, jumlahOrang: 0, bruto: 0n, bpjsPmo: 0n };
    cur.jumlahOrang++;
    cur.bruto += toCents(l.bruto);
    cur.bpjsPmo += toCents(l.bpjsPmo);
    map.set(key, cur);
  }
  return [...map.values()];
}

/**
 * Periksa pos pilihan Bendahara: harus pos gaji di DRAUK KSU aktif tahun pengajuan, honor ke pos honor dan iuran ke
 * pos BPJS. Mengembalikan galat dan pilihan yang lolos (pos honor salah membuang pilihan itu, pos BPJS salah dikosongkan).
 */
async function cekPos(db: Db, year: number, pembebanan: Pembebanan[]) {
  const errors: string[] = [];
  const ids = [...new Set(pembebanan.flatMap((p) => [p.honorLineId, p.bpjsLineId ?? null]).filter((x): x is string => Boolean(x)))];
  const found = ids.length
    ? await db.budgetLine.findMany({
        where: {
          id: { in: ids },
          budget: { isDrauk: true, status: { in: DRAUK_ACTIVE_STATUSES }, fiscalPeriod: { code: `FY-${year}` }, businessUnit: { code: { in: DEFAULT_UNIT_CODES } } },
        },
        select: { id: true, description: true },
      })
    : [];
  const desc = new Map(found.map((v) => [v.id, v.description]));
  if (ids.some((id) => !desc.has(id))) errors.push(`Ada pos yang dipilih bukan pos DRAUK ${DEFAULT_UNIT_CODE} aktif tahun pengajuan. Honorarium dibebankan ke DRAUK ${DEFAULT_UNIT_CODE}.`);
  const valid: Pembebanan[] = [];
  for (const p of pembebanan) {
    const honor = desc.get(p.honorLineId);
    const honorOk = honor !== undefined && isPosGaji(honor) && !isPosBpjs(honor);
    if (honor !== undefined && !honorOk) errors.push(`${honor} bukan pos honorarium pegawai.`);
    const bpjs = p.bpjsLineId ? desc.get(p.bpjsLineId) : undefined;
    const bpjsOk = bpjs !== undefined && isPosGaji(bpjs) && isPosBpjs(bpjs);
    if (bpjs !== undefined && !bpjsOk) errors.push(`${bpjs} bukan pos iuran BPJS.`);
    if (honorOk) valid.push({ ...p, bpjsLineId: bpjsOk ? p.bpjsLineId : null });
  }
  return { errors: [...new Set(errors)], valid };
}

/** Pos per kombinasi unit dan kelompok, dan kombinasi yang posnya belum dipilih. */
function posPerKombinasi(lines: PosLine[], pembebanan: Pembebanan[]) {
  const pick = new Map(pembebanan.map((p) => [comboKey(p.unitId, p.kelompok), p]));
  const kurang: string[] = [];
  for (const c of combos(lines)) {
    const p = pick.get(c.key);
    if (!p) kurang.push(`Pilih pos honorarium untuk ${c.unitLabel}, ${c.kelompokLabel}.`);
    else if (c.bpjsPmo > 0n && !p.bpjsLineId) kurang.push(`Pilih pos BPJS untuk ${c.unitLabel}, ${c.kelompokLabel}.`);
  }
  return { pick, kurang };
}

/** Pos yang sudah terpasang di baris tersimpan, per kombinasi unit dan kelompok. */
function pembebananOf(lines: (Pick<PosLine, 'businessUnitId' | 'kelompok'> & LinePos)[]): Pembebanan[] {
  const map = new Map<string, Pembebanan>();
  for (const l of lines) {
    const key = comboKey(l.businessUnitId, l.kelompok);
    if (l.honorLineId && !map.has(key)) map.set(key, { unitId: l.businessUnitId, kelompok: l.kelompok as Pembebanan['kelompok'], honorLineId: l.honorLineId, bpjsLineId: l.bpjsLineId });
  }
  return [...map.values()];
}

/** Pilihan pos yang tersimpan di pengajuan. Data lama atau rusak dianggap belum memilih. */
function storedPembebanan(v: Prisma.JsonValue): Pembebanan[] {
  const parsed = pembebananList.safeParse(v);
  return parsed.success ? parsed.data : [];
}

const joinErrors = (errors: string[]) => errors.slice(0, 5).join(' ') + (errors.length > 5 ? ` Dan ${errors.length - 5} masalah lain.` : '');

// -------------------------------------------------------------
// Dana
// -------------------------------------------------------------
type FundLine = LinePos & { bruto: Prisma.Decimal | string; bpjsPmo: Prisma.Decimal | string };
/** Kebutuhan dana per pos. Baris yang belum punya pos (masih di Sekretariat KSU atau belum dipilih Bendahara) tidak dihitung. */
function needPerLine(lines: FundLine[]) {
  const per = new Map<string, bigint>();
  const add = (id: string, c: bigint) => c > 0n && per.set(id, (per.get(id) ?? 0n) + c);
  for (const l of lines) {
    if (l.honorLineId) add(l.honorLineId, toCents(l.bruto));
    if (l.bpjsLineId) add(l.bpjsLineId, toCents(l.bpjsPmo));
  }
  return per;
}

/** Cek pagu pos dan dana unit (block grant diterima). Honorarium ini sendiri tidak ikut dihitung sebagai pesanan. */
async function fundProblems(db: Db, honorariumId: string, lines: FundLine[]) {
  const problems: string[] = [];
  const per = needPerLine(lines);
  const ids = [...per.keys()];
  const rows = await db.budgetLine.findMany({ where: { id: { in: ids } }, select: { id: true, budgetId: true, description: true, budget: { select: { status: true, title: true } } } });
  const funds = await lineFunds(db, ids, honorariumId);
  const perBudget = new Map<string, bigint>();
  for (const [id, need] of per) {
    const row = rows.find((r) => r.id === id);
    if (!row || !DRAUK_ACTIVE_STATUSES.includes(row.budget.status)) {
      problems.push('Ada pos DRAUK yang tidak lagi aktif. Pilih ulang pos pembebanan.');
      continue;
    }
    perBudget.set(row.budgetId, (perBudget.get(row.budgetId) ?? 0n) + need);
    const f = funds.get(id);
    if (f && need > f.available) problems.push(`Pos "${row.description}" hanya tersisa ${rp(f.available > 0n ? f.available : 0n)}, dibutuhkan ${rp(need)}.`);
  }
  for (const [budgetId, need] of perBudget) {
    const u = await unitFunds(db, budgetId, honorariumId);
    if (need > u.available) {
      const title = rows.find((r) => r.budgetId === budgetId)?.budget.title ?? 'DRAUK';
      problems.push(`Dana block grant ${title} yang tersedia ${rp(u.available > 0n ? u.available : 0n)}, dibutuhkan ${rp(need)}.`);
    }
  }
  return [...new Set(problems)];
}

/** Kunci DRAUK yang dibebani supaya dua persetujuan bersamaan tidak melewati dana. */
async function lockBudgets(tx: Prisma.TransactionClient, lines: FundLine[]) {
  const ids = [...needPerLine(lines).keys()];
  const rows = await tx.budgetLine.findMany({ where: { id: { in: ids } }, select: { budgetId: true } });
  for (const budgetId of [...new Set(rows.map((r) => r.budgetId))].sort()) {
    await tx.$queryRaw`SELECT id FROM "Budget" WHERE id = ${budgetId} FOR UPDATE`;
  }
}

/** commit: dipesan jadi komitmen (GM sahkan). realize: komitmen jadi realisasi (Bendahara bayar). */
async function moveFunds(tx: Prisma.TransactionClient, lines: FundLine[], effect: 'commit' | 'realize') {
  const per = needPerLine(lines);
  const rows = await tx.budgetLine.findMany({ where: { id: { in: [...per.keys()] } }, select: { id: true, budgetId: true } });
  const perBudget = new Map<string, bigint>();
  for (const [id, cents] of per) {
    const amount = fromCents(cents);
    await tx.budgetLine.update({
      where: { id },
      data: effect === 'commit' ? { committedAmount: { increment: amount } } : { committedAmount: { decrement: amount }, actualAmount: { increment: amount } },
    });
    const b = rows.find((r) => r.id === id)!.budgetId;
    perBudget.set(b, (perBudget.get(b) ?? 0n) + cents);
  }
  for (const [id, cents] of perBudget) {
    const amount = fromCents(cents);
    await tx.budget.update({
      where: { id },
      data: effect === 'commit' ? { totalCommitted: { increment: amount } } : { totalCommitted: { decrement: amount }, totalActual: { increment: amount } },
    });
  }
}

// -------------------------------------------------------------
// Muat, sajikan, dan pindah status
// -------------------------------------------------------------
const include = {
  lines: { orderBy: [{ unitLabel: 'asc' }, { nama: 'asc' }] },
  absenFiles: { select: { id: true, fileName: true, rowCount: true, uploadedByName: true, uploadedAt: true }, orderBy: { uploadedAt: 'asc' } },
  logs: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.HonorariumInclude;
type HFull = Prisma.HonorariumGetPayload<{ include: typeof include }>;

async function load(db: Db, id: string, user: User) {
  const h = await db.honorarium.findUnique({ where: { id }, include });
  if (!h) throw new AppError(404, 'HONORARIUM_NOT_FOUND', 'Pengajuan honorarium tidak ditemukan.');
  enforceUnitScope(user, h.businessUnitId);
  return h;
}

/** Kunci baris pengajuan lalu muat ulang, supaya isi yang diperiksa sama dengan yang disimpan. */
async function lockAndLoad(tx: Prisma.TransactionClient, id: string, user: User, statuses: string[]) {
  await tx.$queryRaw`SELECT id FROM "Honorarium" WHERE id = ${id} FOR UPDATE`;
  const h = await load(tx, id, user);
  expectStatus(h, statuses);
  return h;
}

/**
 * Tombol yang boleh muncul untuk user ini. Sekretariat KSU tetap tercatat sebagai pembuat, jadi Bendahara boleh mengusulkan
 * sekaligus membayar (sesuai rapat), sementara pembuat tidak bisa memproses pengajuannya sendiri.
 */
function actionsOf(h: { status: string; createdById: string }, user: User) {
  const isCreator = h.createdById === user.userId;
  const notCreator = !isCreator || isSelfApprovalAllowed();
  const hrd = EDITABLE.includes(h.status) && isCreator;
  const bendahara = has(user, 'procurement:finalize') && notCreator;
  return {
    canEdit: hrd && has(user, 'costrequest:create'),
    canDelete: h.status === H.DRAFT && isCreator && has(user, 'costrequest:create'),
    canAjukan: hrd && has(user, 'costrequest:submit'),
    canBukti: hrd && has(user, 'costrequest:create'),
    canUsulan: USULAN.includes(h.status) && bendahara,
    canVerifikasi: h.status === H.DIAJUKAN && has(user, 'procurement:approve') && isRole(user, ROLE.FM) && notCreator,
    canSahkan: h.status === H.MENUNGGU_GM && has(user, 'procurement:approve') && isRole(user, ROLE.GM) && notCreator,
    canBayar: h.status === H.MENUNGGU_PEMBAYARAN && bendahara,
    canPajak: h.status === H.MENUNGGU_PAJAK && has(user, 'accounting:manage') && isRole(user, ROLE.PAJAK) && notCreator,
  };
}

/** Nominal baris untuk layar, termasuk BPJS Kesehatan dan Ketenagakerjaan terpisah. */
function moneyOfLine(l: { gaji: unknown; potongan: unknown; bruto: unknown; pph21: unknown; bpjsKaryawan: unknown; bpjsPmo: unknown; bpjsKesKaryawan: unknown; bpjsKesPmo: unknown; bersih: unknown }) {
  const n = (v: unknown) => Number(fromCents(toCents(v as string)));
  return {
    gaji: n(l.gaji),
    potongan: n(l.potongan),
    bruto: n(l.bruto),
    pph21: n(l.pph21),
    bpjsKaryawan: n(l.bpjsKaryawan),
    bpjsPmo: n(l.bpjsPmo),
    bpjsKesKaryawan: n(l.bpjsKesKaryawan),
    bpjsTkKaryawan: n(l.bpjsKaryawan) - n(l.bpjsKesKaryawan),
    bpjsKesPmo: n(l.bpjsKesPmo),
    bpjsTkPmo: n(l.bpjsPmo) - n(l.bpjsKesPmo),
    bersih: n(l.bersih),
  };
}
function bpjsTotals(lines: ReturnType<typeof moneyOfLine>[]) {
  const sum = (k: keyof ReturnType<typeof moneyOfLine>) => lines.reduce((s, l) => s + l[k], 0);
  return { totalBpjsKesKaryawan: sum('bpjsKesKaryawan'), totalBpjsTkKaryawan: sum('bpjsTkKaryawan'), totalBpjsKesPmo: sum('bpjsKesPmo'), totalBpjsTkPmo: sum('bpjsTkPmo') };
}
function serializeLine(l: HFull['lines'][number]) {
  return { ...l, ...moneyOfLine(l) };
}

type HHead = Omit<HFull, 'lines' | 'absenFiles' | 'logs'>;
function serializeHeader(h: HHead) {
  const money = ['totalGaji', 'totalPotongan', 'totalBruto', 'totalPph21', 'totalBpjsKaryawan', 'totalBpjsPmo', 'totalBersih'] as const;
  return {
    ...h,
    ...Object.fromEntries(money.map((k) => [k, num(h[k])])),
    periodLabel: periodLabel(h.periodYear, h.periodMonth),
    paidAt: ymd(h.paidAt),
    pajakTanggalSetor: ymd(h.pajakTanggalSetor),
  };
}

/**
 * Kepala pengajuan untuk yang tidak boleh melihat nominal (Sekretariat KSU, staf dan manager unit): hanya identitas, status,
 * dan siapa yang memproses. Catatan pengembalian hanya ditampilkan kalau ditujukan ke Sekretariat KSU.
 */
function headerTanpaNominal(h: HHead) {
  return {
    id: h.id,
    docNumber: h.docNumber,
    periodYear: h.periodYear,
    periodMonth: h.periodMonth,
    periodLabel: periodLabel(h.periodYear, h.periodMonth),
    businessUnitId: h.businessUnitId,
    status: h.status,
    createdById: h.createdById,
    createdByName: h.createdByName,
    submittedAt: h.submittedAt,
    revisiNote: h.status === H.DIREVISI ? h.revisiNote : null,
    revisiByName: h.status === H.DIREVISI ? h.revisiByName : null,
    usulanByName: h.usulanByName,
    usulanAt: h.usulanAt,
    mkApprovedByName: h.mkApprovedByName,
    mkApprovedAt: h.mkApprovedAt,
    pengesahanNo: h.pengesahanNo,
    gmApprovedByName: h.gmApprovedByName,
    gmApprovedAt: h.gmApprovedAt,
    paidAt: ymd(h.paidAt),
    paidByName: h.paidByName,
    pajakByName: h.pajakByName,
    pajakAt: h.pajakAt,
    createdAt: h.createdAt,
    updatedAt: h.updatedAt,
  };
}

/** Baris rekap absen tanpa nominal, dari hasil pratinjau maupun baris tersimpan. */
type AbsenLine = Omit<HonorLineCalc, 'aturan' | 'businessUnitId' | 'gaji' | 'potongan' | 'bruto' | 'pph21' | 'bpjsKaryawan' | 'bpjsPmo' | 'bpjsKesKaryawan' | 'bpjsKesPmo' | 'bersih'> & { id?: string; aturan: string };
function absenOf(l: AbsenLine) {
  return {
    id: l.id,
    employeeId: l.employeeId,
    nama: l.nama,
    unitLabel: l.unitLabel,
    jabatan: l.jabatan,
    noKontrak: l.noKontrak,
    kelompok: l.kelompok,
    aturan: l.aturan,
    hariAktif: l.hariAktif,
    hariKerja: l.hariKerja,
    hadir: l.hadir,
    izin: l.izin,
    sakit: l.sakit,
    cuti: l.cuti,
    alpa: l.alpa,
    scanTidakLengkap: l.scanTidakLengkap,
    telatMenit: l.telatMenit,
    potonganHari: l.potonganHari,
    catatan: l.catatan,
  };
}

/** Riwayat untuk Sekretariat KSU: catatan antar bagian keuangan bisa memuat nominal, jadi hanya catatan tahap Sekretariat KSU yang tampil. */
const AKSI_HRD = ['DIBUAT', 'DIUBAH', 'DIKIRIM', 'DIKEMBALIKAN_KE_HRD', 'BUKTI_DIUNGGAH', 'BUKTI_DIHAPUS'];
function logsTanpaNominal(logs: HFull['logs']) {
  return logs.map(({ detail, catatan, ...l }) => {
    const peringatan = detail && typeof detail === 'object' && !Array.isArray(detail) ? (detail as Record<string, unknown>).peringatan : undefined;
    return { ...l, catatan: AKSI_HRD.includes(l.aksi) ? catatan : null, detail: Array.isArray(peringatan) ? { peringatan } : null };
  });
}

/** Rekening yang boleh dipakai: rekening aktif yang menerima block grant untuk DRAUK unit pengaju. */
function eligibleAccounts(db: Db, budgetId: string) {
  return db.bankAccount.findMany({
    where: { isActive: true, blockGrants: { some: { allocations: { some: { budgetId, unitStatus: UNIT_STATUS.DITERIMA } } } } },
    select: { id: true, code: true, bankName: true, accountNumberMasked: true, accountHolder: true, glAccountCode: true },
    orderBy: { code: 'asc' },
  });
}

/** Baris jurnal pembayaran: debit beban honor (bruto) dan beban BPJS PMO, kredit utang PPh 21, utang BPJS, dan bank (bersih). */
async function journalLines(db: Db, h: HFull, bank: { glAccountCode: string; bankName: string; accountNumberMasked: string } | null) {
  const per = needPerLine(h.lines);
  const pos = await db.budgetLine.findMany({ where: { id: { in: [...per.keys()] } }, select: { id: true, accountCode: true, costCenterId: true, description: true } });
  const out: { accountCode: string; costCenterId?: string | null; description: string; debit: string; credit: string }[] = [];
  for (const [id, cents] of per) {
    const p = pos.find((x) => x.id === id);
    out.push({ accountCode: p?.accountCode ?? '', costCenterId: p?.costCenterId ?? null, description: `Honorarium ${periodLabel(h.periodYear, h.periodMonth)}: ${p?.description ?? 'pos DRAUK'}`, debit: fromCents(cents), credit: '0' });
  }
  const pph = toCents(h.totalPph21);
  const bpjs = toCents(h.totalBpjsKaryawan) + toCents(h.totalBpjsPmo);
  if (pph > 0n) out.push({ accountCode: AKUN_UTANG_PPH21, description: `Utang PPh 21 honorarium ${h.docNumber}`, debit: '0', credit: fromCents(pph) });
  if (bpjs > 0n) out.push({ accountCode: AKUN_UTANG_BPJS, description: `Utang iuran BPJS honorarium ${h.docNumber}`, debit: '0', credit: fromCents(bpjs) });
  out.push({
    accountCode: bank?.glAccountCode ?? '',
    description: bank ? `Pembayaran dari ${bank.bankName} ${bank.accountNumberMasked}` : 'Bank (rekening dipilih Bendahara)',
    debit: '0',
    credit: fromCents(toCents(h.totalBersih)),
  });
  return out;
}

async function missingAccounts(db: Db, codes: string[]) {
  const unique = [...new Set(codes)];
  const found = await db.chartOfAccount.findMany({ where: { code: { in: unique.filter(Boolean) } }, select: { code: true } });
  return unique.filter((c) => !found.some((f) => f.code === c));
}

async function audit(db: Db, user: User, requestId: string | undefined, h: { id: string; docNumber: string }, action: string, summary: string, afterData?: unknown, beforeData?: unknown) {
  await recordAuditLog(
    { actorId: user.userId, actorName: user.fullName, actorRole: user.roleCode, action, module: MODULE, entityType: ENTITY_TYPE, entityId: h.id, entityCode: h.docNumber, summary, beforeData, afterData, requestId },
    db as any
  );
}

type Cat = Parameters<typeof pushNotification>[1]['category'];
interface Move {
  from: string[];
  to: string;
  data?: Prisma.HonorariumUpdateManyMutationInput;
  aksi: string;
  label: string;
  catatan?: string;
  detail?: unknown;
  notify?: { roleCode?: string; userId?: string; title: string; message: string; category: Cat }[];
}

/** Pindah status secara atomik dari status asal, lalu catat riwayat, audit, dan notifikasi di transaksi yang sama. */
async function move(tx: Prisma.TransactionClient, h: { id: string; docNumber: string }, user: User, requestId: string | undefined, m: Move) {
  const res = await tx.honorarium.updateMany({ where: { id: h.id, status: { in: m.from } }, data: { ...m.data, status: m.to } });
  if (res.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Pengajuan ini tidak sedang berada di tahap tersebut. Muat ulang halaman.');
  await tx.honorariumLog.create({
    data: { honorariumId: h.id, aksi: m.aksi, label: m.label, actorName: user.fullName, actorRole: user.roleCode, catatan: m.catatan || null, detail: (m.detail as Prisma.InputJsonValue) ?? undefined },
  });
  await audit(tx, user, requestId, h, `HONORARIUM_${m.aksi}`, `${m.label}: ${h.docNumber}${m.catatan ? ` (${m.catatan})` : ''}`, { to: m.to, ...(m.detail ? { detail: m.detail } : {}) });
  await resolveEntityNotifications(tx, ENTITY_TYPE, h.id);
  for (const n of m.notify ?? []) {
    await pushNotification(tx, { ...n, targetUrl: `${TARGET_URL}?buka=${h.id}`, entityType: ENTITY_TYPE, entityId: h.id, supersedePending: true });
  }
}

/** Status harus sesuai dan pemisahan tugas dicek sebelum transaksi. */
function expectStatus(h: { status: string }, statuses: string[]) {
  if (!statuses.includes(h.status)) throw new AppError(409, 'INVALID_STATE', 'Pengajuan ini tidak sedang berada di tahap tersebut. Muat ulang halaman.');
}

// -------------------------------------------------------------
// Master: karyawan dan parameter
// -------------------------------------------------------------
honorariumRouter.get('/karyawan', async (req, res, next) => {
  try {
    const user = req.user!;
    const rows = await prisma.employee.findMany({
      where: isUnitScoped(user) ? { businessUnitId: user.businessUnitId! } : {},
      select: employeeSelect,
      orderBy: [{ status: 'asc' }, { fullName: 'asc' }],
    });
    const canManage = has(user, 'procurement:approve') && isRole(user, ROLE.FM);
    const units = await prisma.businessUnit.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } });
    // Pilihan akun login untuk ditautkan ke karyawan. Hanya untuk yang mengelola master.
    const akun = canManage
      ? (
          await prisma.user.findMany({
            where: { isActive: true },
            select: { id: true, fullName: true, email: true, employee: { select: { id: true, fullName: true } } },
            orderBy: { fullName: 'asc' },
          })
        ).map(({ employee, ...u }) => ({ ...u, employeeId: employee?.id ?? null, employeeName: employee?.fullName ?? null }))
      : [];
    // Sekretariat KSU dan staf unit melihat data kepegawaian saja: gaji, NIK, NPWP, dan rekening disembunyikan.
    const lihatGaji = lihatNominal(user);
    const list = rows.map(serializeEmployee).map((e) => (lihatGaji ? e : { ...e, baseSalary: null, gaji: null, nik: null, npwp: null, bankName: null, bankAccountNo: null }));
    res.json({ success: true, data: { rows: list, canManage, units, akun, lihatGaji }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

function employeeData(b: z.infer<typeof karyawanSchema>) {
  return {
    nip: b.nip,
    nik: b.nik ?? '',
    fullName: b.fullName,
    businessUnitId: b.businessUnitId,
    department: b.department ?? '',
    position: b.position,
    employmentStatus: b.employmentStatus ?? 'CONTRACT',
    joinDate: new Date(`${b.joinDate}T00:00:00.000Z`),
    exitDate: b.exitDate ? new Date(`${b.exitDate}T00:00:00.000Z`) : null,
    baseSalary: b.gaji,
    honorGroup: b.honorGroup,
    ikutBpjs: b.ikutBpjs,
    status: b.status ?? 'ACTIVE',
    ...(b.bankName ? { bankName: b.bankName } : {}),
    bankAccountNo: b.bankAccountNo || null,
    npwp: b.npwp || null,
    ...(b.userId !== undefined ? { userId: b.userId } : {}),
  };
}

/** Simpan nomor kontrak: nomor sama diperbarui tanggalnya, nomor baru jadi kontrak baru dan kontrak lama ditandai diperpanjang. */
async function saveContract(tx: Prisma.TransactionClient, employeeId: string, b: z.infer<typeof karyawanSchema>) {
  if (!b.noKontrak || !b.kontrakMulai || !b.kontrakAkhir) return;
  const startDate = new Date(`${b.kontrakMulai}T00:00:00.000Z`);
  const endDate = new Date(`${b.kontrakAkhir}T00:00:00.000Z`);
  const same = await tx.employeeContract.findFirst({ where: { employeeId, contractNumber: b.noKontrak } });
  if (same) {
    await tx.employeeContract.update({ where: { id: same.id }, data: { startDate, endDate } });
    return;
  }
  await tx.employeeContract.updateMany({ where: { employeeId, status: 'ACTIVE' }, data: { status: 'RENEWED' } });
  await tx.employeeContract.create({ data: { employeeId, contractNumber: b.noKontrak, startDate, endDate } });
}

async function checkEmployee(db: Db, b: z.infer<typeof karyawanSchema>, excludeId?: string) {
  if (b.businessUnitId && !(await db.businessUnit.findUnique({ where: { id: b.businessUnitId } }))) throw new AppError(400, 'UNIT_NOT_FOUND', 'Unit tidak ditemukan.');
  const dup = await db.employee.findFirst({ where: { nip: b.nip, ...(excludeId ? { id: { not: excludeId } } : {}) }, select: { id: true } });
  if (dup) throw new AppError(409, 'NIP_TAKEN', `NIP ${b.nip} sudah dipakai karyawan lain.`);
  if (b.userId) {
    const akun = await db.user.findUnique({ where: { id: b.userId }, select: { isActive: true, fullName: true, employee: { select: { id: true, fullName: true } } } });
    if (!akun || !akun.isActive) throw new AppError(400, 'AKUN_TIDAK_ADA', 'Akun login tidak ditemukan atau tidak aktif.');
    if (akun.employee && akun.employee.id !== excludeId) throw new AppError(409, 'AKUN_TERPAKAI', `Akun ${akun.fullName} sudah tertaut ke ${akun.employee.fullName}.`);
  }
}

/** Dua simpanan bersamaan menautkan akun yang sama: yang kalah dapat pesan yang jelas, bukan galat server. */
const akunBentrok = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' && JSON.stringify(err.meta?.target ?? '').includes('userId')
    ? new AppError(409, 'AKUN_TERPAKAI', 'Akun ini sudah tertaut ke karyawan lain. Muat ulang halaman.')
    : err;

honorariumRouter.post('/karyawan', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const user = req.user!;
    needRole(user, ROLE.FM);
    const body = karyawanSchema.parse(req.body);
    const created = await prisma.$transaction(async (tx) => {
      await checkEmployee(tx, body);
      const created = await tx.employee.create({ data: employeeData(body), select: { id: true } });
      await saveContract(tx, created.id, body);
      const e = await tx.employee.findUniqueOrThrow({ where: { id: created.id }, select: employeeSelect });
      await recordAuditLog(
        { actorId: user.userId, actorName: user.fullName, actorRole: user.roleCode, action: 'EMPLOYEE_CREATED', module: MODULE, entityType: 'Employee', entityId: e.id, entityCode: e.nip, summary: `Karyawan ${e.fullName} ditambahkan`, afterData: { ...body }, requestId: req.requestId },
        tx as any
      );
      return e;
    });
    res.status(201).json({ success: true, data: serializeEmployee(created), meta: { requestId: req.requestId } });
  } catch (err) {
    next(akunBentrok(err));
  }
});

honorariumRouter.put('/karyawan/:id', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const user = req.user!;
    needRole(user, ROLE.FM);
    const { id } = idParam.parse(req.params);
    const body = karyawanSchema.parse(req.body);
    const updated = await prisma.$transaction(async (tx) => {
      const before = await tx.employee.findUnique({ where: { id }, select: employeeSelect });
      if (!before) throw new AppError(404, 'EMPLOYEE_NOT_FOUND', 'Karyawan tidak ditemukan.');
      await checkEmployee(tx, body, id);
      await tx.employee.update({ where: { id }, data: employeeData(body) });
      await saveContract(tx, id, body);
      const e = await tx.employee.findUniqueOrThrow({ where: { id }, select: employeeSelect });
      await recordAuditLog(
        { actorId: user.userId, actorName: user.fullName, actorRole: user.roleCode, action: 'EMPLOYEE_UPDATED', module: MODULE, entityType: 'Employee', entityId: e.id, entityCode: e.nip, summary: `Data karyawan ${e.fullName} diubah`, beforeData: serializeEmployee(before), afterData: { ...body }, requestId: req.requestId },
        tx as any
      );
      return e;
    });
    res.json({ success: true, data: serializeEmployee(updated), meta: { requestId: req.requestId } });
  } catch (err) {
    next(akunBentrok(err));
  }
});

// -------------------------------------------------------------
// Impor Master Karyawan dari Excel (hanya Manager Keuangan)
// -------------------------------------------------------------
const imporSchema = z
  .object({
    fileName: z.string().trim().min(1).max(200),
    // 1 MB dalam base64 sekitar 1,37 juta karakter.
    contentBase64: z.string().min(1, 'File kosong.').max(1_400_000, 'Ukuran file lebih dari 1 MB.'),
    /** false: pratinjau saja. true: simpan, ditolak kalau masih ada baris yang salah. */
    simpan: z.boolean().optional(),
  })
  .strict();
const FIELD_LABEL: Record<string, string> = {
  nip: 'NIP', nik: 'NIK', fullName: 'Nama Lengkap', businessUnitId: 'Unit', department: 'Departemen', position: 'Jabatan',
  employmentStatus: 'Status Kepegawaian', joinDate: 'Tanggal Masuk', exitDate: 'Tanggal Keluar', gaji: 'Gaji', honorGroup: 'Kelompok Pos',
  ikutBpjs: 'Ikut BPJS', status: 'Status', bankName: 'Bank', bankAccountNo: 'Nomor Rekening', npwp: 'NPWP',
  noKontrak: 'Nomor Kontrak', kontrakMulai: 'Mulai Kontrak', kontrakAkhir: 'Akhir Kontrak',
};
const unitKey = (s: string) => s.trim().toUpperCase().replace(/^(BU|PMO)-/, '');
type Karyawan = z.infer<typeof karyawanSchema>;
type Serialized = ReturnType<typeof serializeEmployee>;

/** Kolom yang berubah dibanding data sekarang. Bank dan kontrak kosong di file berarti tidak diubah, sama seperti form. */
function perubahanOf(e: Serialized, b: Karyawan): string[] {
  const now: Record<string, unknown> = {
    nip: e.nip, nik: e.nik ?? '', fullName: e.fullName, businessUnitId: e.businessUnitId ?? null, department: e.department ?? '', position: e.position,
    employmentStatus: e.employmentStatus, joinDate: e.joinDate, exitDate: e.exitDate ?? null, gaji: e.gaji, honorGroup: e.honorGroup,
    ikutBpjs: e.ikutBpjs, status: e.status, bankAccountNo: e.bankAccountNo ?? null, npwp: e.npwp ?? null,
  };
  const next: Record<string, unknown> = {
    nip: b.nip, nik: b.nik ?? '', fullName: b.fullName, businessUnitId: b.businessUnitId, department: b.department ?? '', position: b.position,
    employmentStatus: b.employmentStatus ?? 'CONTRACT', joinDate: b.joinDate, exitDate: b.exitDate ?? null, gaji: Number(b.gaji), honorGroup: b.honorGroup,
    ikutBpjs: b.ikutBpjs, status: b.status ?? 'ACTIVE', bankAccountNo: b.bankAccountNo || null, npwp: b.npwp || null,
  };
  if (b.bankName) {
    now.bankName = e.bankName;
    next.bankName = b.bankName;
  }
  if (b.noKontrak) {
    Object.assign(now, { noKontrak: e.noKontrak, kontrakMulai: e.kontrakMulai, kontrakAkhir: e.kontrakAkhir });
    Object.assign(next, { noKontrak: b.noKontrak, kontrakMulai: b.kontrakMulai, kontrakAkhir: b.kontrakAkhir });
  }
  return Object.keys(next).filter((k) => now[k] !== next[k]).map((k) => FIELD_LABEL[k] ?? k);
}

interface HasilImpor {
  baris: number;
  nip: string;
  fullName: string;
  unit: string | null;
  gaji: number | null;
  aksi: 'BARU' | 'UBAH' | 'SAMA' | 'SALAH';
  perubahan: string[];
  errors: string[];
  body?: Karyawan;
  employeeId?: string;
}

/** Baca dan periksa file impor terhadap data sekarang. Tidak menyimpan apa pun. */
async function periksaImpor(db: Db, buf: Buffer) {
  const parsed = await bacaImporKaryawan(buf);
  if (parsed.errors.length) return { rows: [] as HasilImpor[], errors: parsed.errors };
  const units = await db.businessUnit.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true } });
  const nips = parsed.rows.map((r) => String(r.data.nip ?? '')).filter(Boolean);
  const existing = new Map((await db.employee.findMany({ where: { nip: { in: nips } }, select: employeeSelect })).map((e) => [e.nip, serializeEmployee(e)]));
  const seen = new Map<string, number>();
  const rows: HasilImpor[] = parsed.rows.map(({ baris, data, errors }) => {
    const errs = [...errors];
    const s = (k: string) => (typeof data[k] === 'string' ? (data[k] as string) : '');
    const nip = s('nip');
    // Unit: kode (BU-ITS, ITS) atau nama unit.
    let businessUnitId: string | null = null;
    const unitText = s('unit');
    if (unitText) {
      const code = unitKey(unitText.split(' - ')[0]);
      const u = units.find((x) => unitKey(x.code) === code) ?? units.find((x) => x.name.toUpperCase() === unitText.toUpperCase());
      if (u) businessUnitId = u.id;
      else errs.push(`Kode Unit "${unitText}" tidak dikenal, lihat sheet Referensi`);
    }
    if (nip) {
      if (seen.has(nip)) errs.push(`NIP ${nip} sudah dipakai di baris ${seen.get(nip)}`);
      else seen.set(nip, baris);
    }
    if (!data.joinDate && !errors.some((e) => e.startsWith('Tanggal Masuk'))) errs.push('Tanggal Masuk wajib diisi');
    if (data.gaji === null && !errors.some((e) => e.startsWith('Gaji'))) errs.push('Gaji per Bulan wajib diisi');
    else if (data.gaji !== null && !(Number(data.gaji) > 0)) errs.push('Gaji per Bulan harus lebih dari 0');
    const input = {
      nip,
      ...(s('nik') ? { nik: s('nik') } : {}),
      fullName: s('fullName'),
      businessUnitId,
      ...(s('department') ? { department: s('department') } : {}),
      position: s('position'),
      employmentStatus: s('employmentStatus') || 'CONTRACT',
      joinDate: s('joinDate'),
      exitDate: s('exitDate') || null,
      gaji: s('gaji'),
      honorGroup: s('honorGroup') || 'KARYAWAN',
      ikutBpjs: data.ikutBpjs === true,
      status: s('status') || 'ACTIVE',
      ...(s('bankName') ? { bankName: s('bankName') } : {}),
      bankAccountNo: s('bankAccountNo') || null,
      npwp: s('npwp') || null,
      noKontrak: s('noKontrak') || null,
      kontrakMulai: s('kontrakMulai') || null,
      kontrakAkhir: s('kontrakAkhir') || null,
    };
    let body: Karyawan | undefined;
    if (!errs.length) {
      const z1 = karyawanSchema.safeParse(input);
      if (z1.success) body = z1.data;
      else for (const i of z1.error.issues) errs.push(`${FIELD_LABEL[String(i.path[0])] ?? i.path[0] ?? 'Baris'}: ${i.message}`);
    }
    const lama = existing.get(nip);
    const base = { baris, nip, fullName: s('fullName'), unit: units.find((u) => u.id === businessUnitId)?.code ?? null, gaji: data.gaji ? Number(data.gaji) : null };
    if (errs.length || !body) return { ...base, aksi: 'SALAH' as const, perubahan: [], errors: [...new Set(errs)] };
    if (!lama) return { ...base, aksi: 'BARU' as const, perubahan: [], errors: [], body };
    const perubahan = perubahanOf(lama, body);
    return { ...base, aksi: perubahan.length ? ('UBAH' as const) : ('SAMA' as const), perubahan, errors: [], body, employeeId: lama.id };
  });
  return { rows, errors: [] as string[] };
}

/** Template Excel berisi karyawan yang sudah terdaftar, lengkap dengan gaji. Hanya Manager Keuangan. */
honorariumRouter.get('/karyawan/template', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    needRole(req.user!, ROLE.FM);
    const [rows, units] = await Promise.all([
      prisma.employee.findMany({ select: employeeSelect, orderBy: [{ status: 'asc' }, { fullName: 'asc' }] }),
      prisma.businessUnit.findMany({ where: { isActive: true }, select: { code: true, name: true }, orderBy: { code: 'asc' } }),
    ]);
    const buf = await buildTemplateKaryawan(
      rows.map(serializeEmployee).map((e) => ({ ...e, unit: e.businessUnit?.code ?? null, gaji: e.gaji ?? 0 })),
      units
    );
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Template Karyawan.xlsx"');
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

/**
 * Impor Master Karyawan. Tanpa simpan: pratinjau per baris (baru, diubah, sama, salah). Dengan simpan: semua baris
 * baru dan berubah disimpan dalam satu transaksi, atau tidak sama sekali kalau masih ada baris yang salah.
 */
honorariumRouter.post('/karyawan/impor', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const user = req.user!;
    needRole(user, ROLE.FM);
    const body = imporSchema.parse(req.body);
    const buf = Buffer.from(body.contentBase64, 'base64');
    const strip = (r: HasilImpor) => {
      const { body: _b, employeeId: _e, ...rest } = r;
      return rest;
    };
    const ringkas = (rows: HasilImpor[]) => ({
      baru: rows.filter((r) => r.aksi === 'BARU').length,
      ubah: rows.filter((r) => r.aksi === 'UBAH').length,
      sama: rows.filter((r) => r.aksi === 'SAMA').length,
      salah: rows.filter((r) => r.aksi === 'SALAH').length,
    });
    if (!body.simpan) {
      const out = await periksaImpor(prisma, buf);
      res.json({ success: true, data: { rows: out.rows.map(strip), errors: out.errors, ringkasan: ringkas(out.rows), disimpan: false }, meta: { requestId: req.requestId } });
      return;
    }
    const rows = await prisma.$transaction(
      async (tx) => {
        // Diperiksa ulang di dalam transaksi: data bisa berubah sejak pratinjau.
        const out = await periksaImpor(tx, buf);
        if (out.errors.length) throw new AppError(400, 'IMPOR_INVALID', out.errors[0]);
        const salah = out.rows.filter((r) => r.aksi === 'SALAH');
        if (salah.length) throw new AppError(400, 'IMPOR_INVALID', `Masih ada ${salah.length} baris yang salah. Perbaiki di file lalu unggah ulang.`);
        for (const r of out.rows) {
          if (r.aksi === 'SAMA' || !r.body) continue;
          const b = r.body;
          if (r.aksi === 'BARU') {
            const created = await tx.employee.create({ data: employeeData(b), select: { id: true } });
            await saveContract(tx, created.id, b);
            await recordAuditLog(
              { actorId: user.userId, actorName: user.fullName, actorRole: user.roleCode, action: 'EMPLOYEE_CREATED', module: MODULE, entityType: 'Employee', entityId: created.id, entityCode: b.nip, summary: `Karyawan ${b.fullName} ditambahkan lewat impor Excel`, afterData: { ...b, sumber: body.fileName }, requestId: req.requestId },
              tx as any
            );
          } else {
            const before = await tx.employee.findUniqueOrThrow({ where: { id: r.employeeId! }, select: employeeSelect });
            await tx.employee.update({ where: { id: r.employeeId! }, data: employeeData(b) });
            await saveContract(tx, r.employeeId!, b);
            await recordAuditLog(
              { actorId: user.userId, actorName: user.fullName, actorRole: user.roleCode, action: 'EMPLOYEE_UPDATED', module: MODULE, entityType: 'Employee', entityId: r.employeeId!, entityCode: b.nip, summary: `Data karyawan ${b.fullName} diubah lewat impor Excel (${r.perubahan.join(', ')})`, beforeData: serializeEmployee(before), afterData: { ...b, sumber: body.fileName }, requestId: req.requestId },
              tx as any
            );
          }
        }
        return out.rows;
      },
      { timeout: 120_000, maxWait: 10_000 }
    );
    res.json({ success: true, data: { rows: rows.map(strip), errors: [], ringkasan: ringkas(rows), disimpan: true }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(
      err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
        ? new AppError(409, 'NIP_TAKEN', 'Ada NIP yang baru saja dipakai karyawan lain. Unggah ulang file untuk memeriksa lagi.')
        : err
    );
  }
});

/**
 * Sekretariat KSU memasangkan nama di file absen ke karyawan Master (popup saat upload). Hanya kolom nama di absen yang diubah,
 * jadi cukup izin membuat pengajuan. Pasangan diingat untuk bulan berikutnya.
 */
honorariumRouter.post('/karyawan/nama-absen', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { pairs } = namaAbsenSchema.parse(req.body);
    const keys = pairs.map((p) => normName(p.absenName));
    if (new Set(keys).size !== keys.length) throw new AppError(400, 'DUPLICATE_NAME', 'Satu nama absen hanya boleh dipasangkan ke satu karyawan.');
    if (new Set(pairs.map((p) => p.employeeId)).size !== pairs.length) throw new AppError(400, 'DUPLICATE_EMPLOYEE', 'Satu karyawan hanya boleh dipasangkan ke satu nama absen.');
    await prisma.$transaction(async (tx) => {
      const all = await tx.employee.findMany({ select: { id: true, fullName: true, absenName: true } });
      for (const p of pairs) {
        const target = all.find((e) => e.id === p.employeeId);
        if (!target) throw new AppError(404, 'EMPLOYEE_NOT_FOUND', 'Karyawan tidak ditemukan.');
        const clash = all.find((e) => e.id !== p.employeeId && [e.fullName, e.absenName].some((n) => n && normName(n) === normName(p.absenName)));
        if (clash) throw new AppError(409, 'NAME_TAKEN', `Nama "${p.absenName}" sudah dipakai ${clash.fullName}.`);
        await tx.employee.update({ where: { id: p.employeeId }, data: { absenName: p.absenName } });
        await recordAuditLog(
          { actorId: user.userId, actorName: user.fullName, actorRole: user.roleCode, action: 'EMPLOYEE_ABSEN_NAME_SET', module: MODULE, entityType: 'Employee', entityId: p.employeeId, summary: `Nama absen "${p.absenName}" dipasangkan ke ${target.fullName}`, beforeData: { absenName: target.absenName }, afterData: { absenName: p.absenName }, requestId: req.requestId },
          tx as any
        );
      }
    });
    res.json({ success: true, data: { count: pairs.length }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

honorariumRouter.get('/parameter', async (req, res, next) => {
  try {
    const user = req.user!;
    const s = await getSetting(prisma);
    res.json({ success: true, data: { ...snapshotOf(s), updatedByName: s.updatedByName, updatedAt: s.updatedAt, canManage: has(user, 'procurement:approve') && isRole(user, ROLE.FM) }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

honorariumRouter.put('/parameter', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const user = req.user!;
    needRole(user, ROLE.FM);
    const body = parameterSchema.parse(req.body);
    const saved = await prisma.$transaction(async (tx) => {
      const before = snapshotOf(await getSetting(tx));
      const s = await tx.honorariumSetting.update({ where: { id: 'default' }, data: { ...body, updatedByName: user.fullName } });
      await recordAuditLog(
        { actorId: user.userId, actorName: user.fullName, actorRole: user.roleCode, action: 'HONORARIUM_PARAMETER_UPDATED', module: MODULE, entityType: 'HonorariumSetting', entityId: 'default', summary: 'Parameter honorarium diubah', beforeData: before, afterData: body, requestId: req.requestId },
        tx as any
      );
      return s;
    });
    res.json({ success: true, data: { ...snapshotOf(saved), updatedByName: saved.updatedByName, updatedAt: saved.updatedAt, canManage: true }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// Pengajuan
// -------------------------------------------------------------
honorariumRouter.get('/', async (req, res, next) => {
  try {
    const user = req.user!;
    const rows = await prisma.honorarium.findMany({
      where: isUnitScoped(user) ? { businessUnitId: user.businessUnitId! } : {},
      orderBy: [{ periodYear: 'desc' }, { periodMonth: 'desc' }],
      include: { _count: { select: { lines: true } } },
    });
    const nominal = lihatNominal(user);
    res.json({
      success: true,
      data: rows.map(({ _count, ...h }) => ({ ...(nominal ? serializeHeader(h) : headerTanpaNominal(h)), jumlahKaryawan: _count.lines })),
      meta: { requestId: req.requestId, canCreate: has(user, 'costrequest:create') && user.roleCode !== 'AUDITOR', lihatNominal: nominal },
    });
  } catch (err) {
    next(err);
  }
});

/** Pilihan pos DRAUK tahun itu dan parameter yang berlaku. Pagu dan sisa dana hanya untuk bagian keuangan. */
honorariumRouter.get('/opsi', async (req, res, next) => {
  try {
    if (!lihatNominal(req.user!)) throw new AppError(403, 'FORBIDDEN', 'Pos dan pagu honorarium hanya untuk bagian keuangan.');
    const { tahun } = z.object({ tahun: z.coerce.number().int().min(2000).max(2100) }).strict().parse(req.query);
    const [pos, setting] = await Promise.all([posOptions(prisma, tahun), getSetting(prisma)]);
    res.json({ success: true, data: { pos, parameter: snapshotOf(setting), kelompok: HONOR_GROUPS.map((k) => ({ value: k, label: GROUP_LABEL[k] })) }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Unit KSU (atau BU-PUSAT di database lama). */
async function defaultUnit(db: Db) {
  const units = await db.businessUnit.findMany({ where: { code: { in: DEFAULT_UNIT_CODES } }, select: { id: true, code: true } });
  return DEFAULT_UNIT_CODES.map((c) => units.find((u) => u.code === c)).find((u) => u !== undefined) ?? null;
}

/** Unit pengaju dan DRAUK-nya (dasar rekening sumber pembayaran). Honorarium selalu milik KSU, siapa pun yang mengajukan. */
async function pengajuOf(db: Db, user: User, year: number) {
  const unit = await defaultUnit(db);
  if (!unit) throw new AppError(400, 'UNIT_NOT_FOUND', 'Unit pengaju tidak ditemukan.');
  if (isUnitScoped(user) && user.businessUnitId !== unit.id) {
    throw new AppError(403, 'FORBIDDEN_UNIT', `Honorarium diajukan oleh staf ${DEFAULT_UNIT_CODE}, karena honor seluruh pegawai PMO dianggarkan di DRAUK ${DEFAULT_UNIT_CODE}.`);
  }
  const budget = (await draukForYear(db, year)).find((d) => d.businessUnitId === unit.id);
  if (!budget) throw new AppError(409, 'DRAUK_NOT_FOUND', `DRAUK ${unit.code} tahun ${year} belum disetujui, jadi honorarium belum bisa diajukan.`);
  return { unitId: unit.id, budgetId: budget.id };
}

honorariumRouter.post('/pratinjau', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const body = pratinjauSchema.parse(req.body);
    const { parsed, errors } = await readFiles(body.files, body.periodYear, body.periodMonth);
    const rows = parsed.flatMap((p) => p.rows);
    const param = snapshotOf(await getSetting(prisma));
    const employees = await employeesForPeriod(prisma, body.periodYear, body.periodMonth);
    const calc = hitungHonorarium({ year: body.periodYear, month: body.periodMonth, employees, rows, param });
    const existing = await prisma.honorarium.findUnique({ where: { periodYear_periodMonth: { periodYear: body.periodYear, periodMonth: body.periodMonth } }, select: { docNumber: true } });
    res.json({
      success: true,
      data: {
        periodLabel: periodLabel(body.periodYear, body.periodMonth),
        // Aturan absen saja. Persen pajak dan BPJS dipakai Bendahara saat mengusulkan.
        parameter: { minHadir: param.minHadir, pembagiHari: param.pembagiHari },
        files: parsed.map((f) => ({ fileName: f.fileName, rowCount: f.rows.length })),
        // Rekap absen tanpa nominal: Sekretariat KSU tidak melihat gaji (rapat 22 Des 2026).
        lines: calc.lines.map(absenOf),
        // Nama di absen yang belum cocok: Sekretariat KSU memasangkannya ke karyawan lewat popup, lalu dihitung ulang.
        unmatched: calc.unmatched,
        employeeOptions: employees.map((e) => ({ id: e.id, fullName: e.fullName, unitLabel: e.unitLabel, jabatan: e.jabatan, tanpaAbsen: calc.unusedEmployeeIds.includes(e.id) })),
        errors: [...errors, ...calc.errors, ...(existing ? [`Honorarium ${periodLabel(body.periodYear, body.periodMonth)} sudah ada (${existing.docNumber}).`] : [])],
        warnings: calc.warnings,
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Hitung absen dengan Master dan parameter terbaru, lalu pasangkan pos pilihan Bendahara ke tiap baris. Absen yang
 * bermasalah selalu menghentikan proses. laporPosSalah: pos yang tidak valid jadi galat (Bendahara menyimpan
 * pilihannya). Kalau false, pos itu dilepas tanpa galat (Sekretariat KSU menghitung ulang setelah dikembalikan Bendahara).
 */
async function build(db: Db, year: number, month: number, rows: AbsenRow[], fileErrors: string[], pilihan: Pembebanan[], laporPosSalah: boolean) {
  const param = snapshotOf(await getSetting(db));
  const calc = await calculate(db, year, month, rows, param);
  const pos = await cekPos(db, year, pilihan);
  const errors = [...fileErrors, ...calc.errors, ...(laporPosSalah ? pos.errors : [])];
  if (errors.length) throw new AppError(400, 'HONORARIUM_INVALID', joinErrors(errors));
  if (!calc.lines.length) throw new AppError(400, 'HONORARIUM_EMPTY', 'Tidak ada karyawan yang dihitung.');
  const { pick } = posPerKombinasi(calc.lines, pos.valid);
  const lines = calc.lines.map((l) => {
    const p = pick.get(comboKey(l.businessUnitId, l.kelompok));
    return { ...l, honorLineId: p?.honorLineId ?? null, bpjsLineId: p?.bpjsLineId ?? null };
  });
  return { param, lines, warnings: calc.warnings, pembebanan: pembebananOf(lines) };
}

const lineData = (l: HonorLineCalc & LinePos) => ({
  employeeId: l.employeeId,
  nama: l.nama,
  businessUnitId: l.businessUnitId,
  unitLabel: l.unitLabel,
  jabatan: l.jabatan,
  noKontrak: l.noKontrak,
  kelompok: l.kelompok,
  aturan: l.aturan,
  gaji: l.gaji,
  hariAktif: l.hariAktif,
  hariKerja: l.hariKerja,
  hadir: l.hadir,
  izin: l.izin,
  sakit: l.sakit,
  cuti: l.cuti,
  alpa: l.alpa,
  scanTidakLengkap: l.scanTidakLengkap,
  telatMenit: l.telatMenit,
  potonganHari: l.potonganHari,
  potongan: l.potongan,
  bruto: l.bruto,
  pph21: l.pph21,
  bpjsKaryawan: l.bpjsKaryawan,
  bpjsPmo: l.bpjsPmo,
  bpjsKesKaryawan: l.bpjsKesKaryawan,
  bpjsKesPmo: l.bpjsKesPmo,
  bersih: l.bersih,
  honorLineId: l.honorLineId,
  bpjsLineId: l.bpjsLineId,
  catatan: l.catatan,
});

const absenRowsOf = async (db: Db, honorariumId: string) =>
  (await db.honorariumAbsenFile.findMany({ where: { honorariumId }, select: { rows: true } })).flatMap((f) => f.rows as unknown as AbsenRow[]);

/** Sekretariat KSU membuat rekap absen bulan itu. Pos belum dipilih: itu tugas Bendahara saat mengusulkan. */
honorariumRouter.post('/', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const body = createSchema.parse(req.body);
    const { parsed, errors } = await readFiles(body.files, body.periodYear, body.periodMonth);
    const id = await prisma.$transaction(async (tx) => {
      const pengaju = await pengajuOf(tx, user, body.periodYear);
      const existing = await tx.honorarium.findUnique({ where: { periodYear_periodMonth: { periodYear: body.periodYear, periodMonth: body.periodMonth } }, select: { docNumber: true } });
      if (existing) throw new AppError(409, 'HONORARIUM_EXISTS', `Honorarium ${periodLabel(body.periodYear, body.periodMonth)} sudah ada (${existing.docNumber}).`);
      const built = await build(tx, body.periodYear, body.periodMonth, parsed.flatMap((p) => p.rows), errors, [], false);
      const docNumber = `HNR-${body.periodYear}-${String(body.periodMonth).padStart(2, '0')}`;
      const h = await tx.honorarium.create({
        data: {
          docNumber,
          periodYear: body.periodYear,
          periodMonth: body.periodMonth,
          businessUnitId: pengaju.unitId,
          budgetId: pengaju.budgetId,
          parameter: built.param as unknown as Prisma.InputJsonValue,
          pembebanan: [] as unknown as Prisma.InputJsonValue,
          ...totals(built.lines),
          createdById: user.userId,
          createdByName: user.fullName,
          lines: { create: built.lines.map(lineData) },
          absenFiles: { create: parsed.map((f) => ({ fileName: f.fileName, rowCount: f.rows.length, rows: f.rows as unknown as Prisma.InputJsonValue, uploadedByName: user.fullName })) },
          logs: { create: { aksi: 'DIBUAT', label: 'Menyiapkan rekap absen', actorName: user.fullName, actorRole: user.roleCode, detail: built.warnings.length ? { peringatan: built.warnings } : undefined } },
        },
      });
      await audit(tx, user, req.requestId, h, 'HONORARIUM_CREATED', `Rekap absen honorarium ${periodLabel(body.periodYear, body.periodMonth)} dibuat, ${built.lines.length} karyawan`, { jumlahKaryawan: built.lines.length });
      return h.id;
    });
    res.status(201).json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return next(new AppError(409, 'HONORARIUM_EXISTS', 'Honorarium bulan ini sudah ada.'));
    next(err);
  }
});

/**
 * Sekretariat KSU mengubah rekap: ganti file absen (opsional) lalu hitung ulang dengan Master terbaru. Pos yang pernah dipilih
 * Bendahara dipertahankan supaya tidak perlu dipilih ulang setelah absen diperbaiki.
 */
honorariumRouter.put('/:id', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const body = updateSchema.parse(req.body);
    const h0 = await load(prisma, id, user);
    if (h0.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat rekap yang bisa mengubahnya.');
    expectStatus(h0, EDITABLE);
    const fresh = body.files ? await readFiles(body.files, h0.periodYear, h0.periodMonth) : null;
    await prisma.$transaction(async (tx) => {
      const h = await lockAndLoad(tx, id, user, EDITABLE);
      const rows = fresh ? fresh.parsed.flatMap((p) => p.rows) : await absenRowsOf(tx, id);
      const built = await build(tx, h.periodYear, h.periodMonth, rows, fresh?.errors ?? [], storedPembebanan(h.pembebanan), false);
      await tx.honorarium.update({
        where: { id },
        data: { parameter: built.param as unknown as Prisma.InputJsonValue, pembebanan: built.pembebanan as unknown as Prisma.InputJsonValue, ...totals(built.lines) },
      });
      await tx.honorariumLine.deleteMany({ where: { honorariumId: id } });
      await tx.honorariumLine.createMany({ data: built.lines.map((l) => ({ ...lineData(l), honorariumId: id })) });
      if (fresh) {
        await tx.honorariumAbsenFile.deleteMany({ where: { honorariumId: id } });
        await tx.honorariumAbsenFile.createMany({
          data: fresh.parsed.map((f) => ({ honorariumId: id, fileName: f.fileName, rowCount: f.rows.length, rows: f.rows as unknown as Prisma.InputJsonValue, uploadedByName: user.fullName })),
        });
      }
      await tx.honorariumLog.create({
        data: { honorariumId: id, aksi: 'DIUBAH', label: fresh ? 'Mengganti file absen dan menghitung ulang' : 'Menghitung ulang rekap absen', actorName: user.fullName, actorRole: user.roleCode, detail: built.warnings.length ? { peringatan: built.warnings } : undefined },
      });
      await audit(tx, user, req.requestId, h, 'HONORARIUM_UPDATED', `Rekap absen ${h.docNumber} dihitung ulang, ${built.lines.length} karyawan`);
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

honorariumRouter.delete('/:id', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const h = await load(prisma, id, user);
    if (h.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat rekap yang bisa menghapusnya.');
    const files = await prisma.$transaction(async (tx) => {
      const res = await tx.honorarium.deleteMany({ where: { id, status: H.DRAFT } });
      if (res.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Hanya draf yang bisa dihapus.');
      // Bukti izin/sakit ikut dihapus. Filenya dihapus setelah transaksi berhasil.
      const bukti = await tx.fileAttachment.findMany({ where: buktiWhere(id), select: { id: true, storageKey: true } });
      if (bukti.length) await tx.fileAttachment.deleteMany({ where: { id: { in: bukti.map((b) => b.id) } } });
      await audit(tx, user, req.requestId, h, 'HONORARIUM_DELETED', `Draf honorarium ${h.docNumber} dihapus`, bukti.length ? { buktiDihapus: bukti.length } : undefined);
      return bukti.map((b) => b.storageKey);
    });
    deleteStoredFiles(BUKTI_BUCKET, files);
    res.json({ success: true, data: { id }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// Bukti izin dan sakit (disimpan untuk audit, rapat 22 Des 2026)
// -------------------------------------------------------------
const BUKTI_BUCKET = 'attachments' as const;
const BUKTI_DOC = { IZIN: 'BUKTI_IZIN', SAKIT: 'BUKTI_SAKIT' } as const;
const BUKTI_MAX_PER_KARYAWAN = 10;
/** Bukti disimpan per karyawan, bukan per baris, karena baris dibuat ulang setiap rekap dihitung ulang. */
const buktiEntity = (honorariumId: string, employeeId: string) => `${honorariumId}:${employeeId}`;
const buktiWhere = (honorariumId: string) => ({ module: MODULE, entityId: { startsWith: `${honorariumId}:` } });
const jenisOf = (documentType: string) => (documentType === BUKTI_DOC.SAKIT ? 'SAKIT' : 'IZIN');

async function buktiOf(db: Db, honorariumId: string, lines: { employeeId: string; nama: string }[]) {
  const rows = await db.fileAttachment.findMany({ where: buktiWhere(honorariumId), orderBy: { createdAt: 'asc' } });
  return rows.map((r) => {
    const employeeId = r.entityId.slice(honorariumId.length + 1);
    return {
      id: r.id,
      employeeId,
      // Kosong kalau karyawan itu sudah tidak ada di rekap setelah file absen diganti.
      nama: lines.find((l) => l.employeeId === employeeId)?.nama ?? null,
      jenis: jenisOf(r.documentType),
      fileName: r.displayName,
      mimeType: r.mimeType,
      sizeBytes: r.sizeBytes,
      uploadedByName: r.uploadedByName,
      createdAt: r.createdAt,
    };
  });
}

/** Bukti izin atau sakit hanya bisa ditambah dan dihapus Sekretariat KSU pembuat rekap, selama rekap belum dikirim. */
function expectBuktiOwner(h: { createdById: string; status: string }, user: User) {
  if (h.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya Sekretariat KSU pembuat rekap yang bisa mengubah bukti.');
  expectStatus(h, EDITABLE);
}

/** Kunci status rekap di dalam transaksi bukti: kalau rekap sudah dikirim, bukti tidak berubah. */
async function guardEditable(tx: Prisma.TransactionClient, id: string) {
  const ok = await tx.honorarium.updateMany({ where: { id, status: { in: EDITABLE } }, data: { updatedAt: new Date() } });
  if (ok.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Rekap absen ini sudah dikirim ke Bendahara. Muat ulang halaman.');
}

honorariumRouter.post('/:id/bukti', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const body = buktiSchema.parse(req.body);
    const h = await load(prisma, id, user);
    expectBuktiOwner(h, user);
    const line = h.lines.find((l) => l.employeeId === body.employeeId);
    if (!line) throw new AppError(400, 'EMPLOYEE_NOT_IN_HONORARIUM', 'Karyawan ini tidak ada di rekap absen.');
    const sudah = await prisma.fileAttachment.count({ where: { module: MODULE, entityId: buktiEntity(id, body.employeeId) } });
    if (sudah >= BUKTI_MAX_PER_KARYAWAN) throw new AppError(400, 'BUKTI_TOO_MANY', `Bukti untuk ${line.nama} sudah ${BUKTI_MAX_PER_KARYAWAN} file. Hapus yang tidak perlu dulu.`);
    const jenis = body.jenis === 'SAKIT' ? 'sakit' : 'izin';
    const saved = await saveAttachment({
      bucket: BUKTI_BUCKET,
      module: MODULE,
      entityId: buktiEntity(id, body.employeeId),
      documentType: BUKTI_DOC[body.jenis],
      dataUrl: body.dataUrl,
      fileName: body.fileName,
      fallbackName: `bukti-${jenis}-${line.nama}`,
      storagePrefix: 'hnr-bukti',
      uploadedById: user.userId,
      uploadedByName: user.fullName,
    });
    try {
      await prisma.$transaction(async (tx) => {
        await guardEditable(tx, id);
        await tx.honorariumLog.create({
          data: { honorariumId: id, aksi: 'BUKTI_DIUNGGAH', label: `Mengunggah bukti ${jenis} ${line.nama}`, actorName: user.fullName, actorRole: user.roleCode, detail: { fileName: saved.displayName } },
        });
        await audit(tx, user, req.requestId, h, 'HONORARIUM_BUKTI_UPLOADED', `Bukti ${jenis} ${line.nama} diunggah ke ${h.docNumber}`, {
          attachmentId: saved.id,
          employeeId: body.employeeId,
          jenis: body.jenis,
          fileName: saved.displayName,
          mimeType: saved.mimeType,
          sizeBytes: saved.sizeBytes,
        });
      });
    } catch (err) {
      // Pencatatan gagal (misalnya rekap baru saja dikirim): file dan catatannya tidak boleh tertinggal.
      await removeAttachments(BUKTI_BUCKET, { id: saved.id });
      throw err;
    }
    res.status(201).json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Membuka bukti: Sekretariat KSU pembuat rekap dan bagian keuangan atau pemeriksa. Surat sakit data pribadi, jadi tidak untuk semua staf. */
honorariumRouter.get('/:id/bukti/:buktiId', async (req, res, next) => {
  try {
    const user = req.user!;
    const { id, buktiId } = buktiParam.parse(req.params);
    const h = await load(prisma, id, user);
    if (h.createdById !== user.userId && !lihatNominal(user)) throw new AppError(403, 'FORBIDDEN', 'Bukti izin dan sakit hanya bisa dibuka Sekretariat KSU dan bagian keuangan.');
    const att = await prisma.fileAttachment.findFirst({ where: { id: buktiId, ...buktiWhere(id) } });
    if (!att) throw new AppError(404, 'BUKTI_NOT_FOUND', 'Bukti tidak ditemukan.');
    const buffer = readAttachmentFile(BUKTI_BUCKET, att.storageKey);
    res.set(attachmentHeaders({ ...att, sizeBytes: buffer.length }));
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

honorariumRouter.delete('/:id/bukti/:buktiId', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id, buktiId } = buktiParam.parse(req.params);
    const h = await load(prisma, id, user);
    expectBuktiOwner(h, user);
    const att = await prisma.fileAttachment.findFirst({ where: { id: buktiId, ...buktiWhere(id) } });
    if (!att) throw new AppError(404, 'BUKTI_NOT_FOUND', 'Bukti tidak ditemukan.');
    const employeeId = att.entityId.slice(id.length + 1);
    const nama = h.lines.find((l) => l.employeeId === employeeId)?.nama ?? 'karyawan';
    const jenis = jenisOf(att.documentType) === 'SAKIT' ? 'sakit' : 'izin';
    await prisma.$transaction(async (tx) => {
      await guardEditable(tx, id);
      const del = await tx.fileAttachment.deleteMany({ where: { id: att.id } });
      if (del.count !== 1) throw new AppError(404, 'BUKTI_NOT_FOUND', 'Bukti sudah dihapus. Muat ulang halaman.');
      await tx.honorariumLog.create({
        data: { honorariumId: id, aksi: 'BUKTI_DIHAPUS', label: `Menghapus bukti ${jenis} ${nama}`, actorName: user.fullName, actorRole: user.roleCode, detail: { fileName: att.displayName } },
      });
      await audit(tx, user, req.requestId, h, 'HONORARIUM_BUKTI_DELETED', `Bukti ${jenis} ${nama} dihapus dari ${h.docNumber}`, undefined, {
        attachmentId: att.id,
        employeeId,
        jenis: jenisOf(att.documentType),
        fileName: att.displayName,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
      });
    });
    deleteStoredFiles(BUKTI_BUCKET, [att.storageKey]);
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// Detail
// -------------------------------------------------------------
/** Gaji yang belum bisa diusulkan: gaji di Master kosong atau bersih minus. */
function gajiProblems(lines: { nama: string; gaji: Prisma.Decimal | string; bersih: Prisma.Decimal | string }[]) {
  const out: string[] = [];
  for (const l of lines) {
    if (!(toCents(l.gaji) > 0n)) out.push(`Gaji ${l.nama} di Master Karyawan masih kosong. Minta Manager Keuangan melengkapinya, lalu hitung ulang.`);
    else if (toCents(l.bersih) < 0n) out.push(`Gaji bersih ${l.nama} minus. Periksa gaji dan absennya.`);
  }
  return out;
}

/** Bahan Bendahara menyusun usulan: pilihan pos, saran, dan pos yang sudah terpasang per kombinasi unit dan kelompok. */
async function usulanOf(db: Db, h: HFull) {
  const [pos, pusat] = await Promise.all([posOptions(db, h.periodYear), defaultUnit(db)]);
  const { pick, kurang } = posPerKombinasi(h.lines, pembebananOf(h.lines));
  return {
    pos,
    kurang,
    combos: combos(h.lines).map((c) => {
      const p = pick.get(c.key);
      return {
        ...c,
        bruto: Number(fromCents(c.bruto)),
        bpjsPmo: Number(fromCents(c.bpjsPmo)),
        saran: suggest(pos, c.unitId, c.kelompok, pusat?.id ?? null),
        pilihan: p ? { honorLineId: p.honorLineId, bpjsLineId: p.bpjsLineId ?? null } : null,
      };
    }),
  };
}

async function detail(db: Db, id: string, user: User) {
  const h = await load(db, id, user);
  const actions = actionsOf(h, user);
  const { lines, absenFiles, logs, ...head } = h;
  const bukti = await buktiOf(db, id, lines);
  if (!lihatNominal(user)) {
    // Sekretariat KSU, staf dan manager unit: rekap absen dan bukti saja, tanpa nominal, pos, dan jurnal.
    return {
      ...headerTanpaNominal(head),
      lihatNominal: false,
      lines: lines.map(absenOf),
      absenFiles,
      bukti,
      logs: logsTanpaNominal(logs),
      posBeban: [],
      jurnal: [],
      problems: [],
      accounts: [],
      usulan: null,
      today: todayJakarta(),
      payment: null,
      actions,
    };
  }
  const per = needPerLine(lines);
  const pos = await db.budgetLine.findMany({
    where: { id: { in: [...new Set(lines.flatMap((l) => [l.honorLineId, l.bpjsLineId].filter((x): x is string => Boolean(x))))] } },
    select: { id: true, description: true, accountCode: true, budget: { select: { businessUnit: { select: { code: true } } } } },
  });
  const funds = await lineFunds(db, [...per.keys()], id);
  const fundStatus = [...USULAN, H.DIAJUKAN, H.MENUNGGU_GM].includes(h.status);
  const problems = [...(USULAN.includes(h.status) ? gajiProblems(lines) : []), ...(fundStatus ? await fundProblems(db, id, lines) : [])];
  const accounts = actions.canBayar ? await eligibleAccounts(db, h.budgetId) : [];
  const jurnal = await journalLines(db, h, null);
  const payProblems: string[] = [];
  if (actions.canBayar) {
    if (!accounts.length) payProblems.push('Belum ada rekening penerima block grant untuk DRAUK unit pengaju.');
    const missing = await missingAccounts(db, [...jurnal.map((j) => j.accountCode).filter(Boolean), ...accounts.map((a) => a.glAccountCode)]);
    const empty = jurnal.some((j) => j.debit !== '0' && !j.accountCode);
    if (empty) payProblems.push('Ada pos DRAUK yang belum punya kode akun (COA). Lengkapi DRAUK-nya dulu.');
    if (missing.length) payProblems.push(`Kode akun ${missing.join(', ')} belum ada di bagan akun. Minta Akuntansi menambahkannya dulu.`);
  }
  const journal = h.paymentJournalId ? await db.journalEntry.findUnique({ where: { id: h.paymentJournalId }, select: { id: true, journalNumber: true, status: true, entryDate: true } }) : null;
  const bank = h.paidFromAccountId ? await db.bankAccount.findUnique({ where: { id: h.paidFromAccountId }, select: { id: true, code: true, bankName: true, accountNumberMasked: true } }) : null;
  return {
    ...serializeHeader(head),
    ...bpjsTotals(lines.map(moneyOfLine)),
    lihatNominal: true,
    lines: lines.map(serializeLine),
    absenFiles,
    bukti,
    logs,
    // Ringkasan beban per pos. Pilihan pos mentah tetap di field pembebanan.
    posBeban: [...per.entries()].map(([lineId, cents]) => {
      const p = pos.find((x) => x.id === lineId);
      const f = funds.get(lineId);
      return { lineId, description: p?.description ?? '-', accountCode: p?.accountCode ?? '', unitCode: p?.budget.businessUnit.code ?? '', amount: Number(fromCents(cents)), tersedia: f ? Number(fromCents(f.available)) : 0 };
    }),
    jurnal: jurnal.map((j) => ({ ...j, debit: Number(j.debit), credit: Number(j.credit) })),
    problems: [...new Set([...problems, ...payProblems])],
    accounts,
    usulan: actions.canUsulan ? await usulanOf(db, h) : null,
    today: todayJakarta(),
    payment: journal || bank ? { journal, bank } : null,
    actions,
  };
}

honorariumRouter.get('/:id', async (req, res, next) => {
  try {
    const { id } = idParam.parse(req.params);
    res.json({ success: true, data: await detail(prisma, id, req.user!), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Isi file absen yang diunggah, untuk dilihat lagi oleh tiap tahap. */
honorariumRouter.get('/:id/absen/:fileId', async (req, res, next) => {
  try {
    const { id, fileId } = fileParam.parse(req.params);
    await load(prisma, id, req.user!);
    const f = await prisma.honorariumAbsenFile.findFirst({ where: { id: fileId, honorariumId: id } });
    if (!f) throw new AppError(404, 'FILE_NOT_FOUND', 'File absen tidak ditemukan.');
    res.json({ success: true, data: f, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// Alur
// -------------------------------------------------------------
/** Sekretariat KSU mengirim rekap absen ke Bendahara. Nominal dan pagu dicek saat Bendahara mengusulkan. */
honorariumRouter.post('/:id/ajukan', requirePermission('costrequest:submit'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    z.object({}).strict().parse(req.body ?? {});
    const h = await load(prisma, id, user);
    if (h.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat rekap yang bisa mengirimnya.');
    expectStatus(h, EDITABLE);
    await prisma.$transaction(async (tx) => {
      await move(tx, h, user, req.requestId, {
        from: EDITABLE,
        to: H.MENUNGGU_USULAN,
        data: { submittedAt: new Date(), revisiNote: null, revisiByName: null },
        aksi: 'DIKIRIM',
        label: h.status === H.DIREVISI ? 'Mengirim ulang rekap absen setelah diperbaiki' : 'Mengirim rekap absen ke Bendahara',
        notify: [{ roleCode: 'BENDAHARA', title: 'Rekap absen honorarium siap diusulkan', message: `${h.docNumber} ${periodLabel(h.periodYear, h.periodMonth)}, ${h.lines.length} karyawan.`, category: 'APPROVAL_REQUIRED' }],
      });
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/**
 * Bendahara menyimpan pilihan pos dan menghitung ulang gaji dari absen Sekretariat KSU dengan Master dan parameter terbaru.
 * Pos boleh belum lengkap. Pilihan PPh 21 Manager Keuangan sebelumnya ikut terhitung ulang.
 */
honorariumRouter.put('/:id/usulan', requirePermission('procurement:finalize'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const body = usulanSchema.parse(req.body);
    const h0 = await load(prisma, id, user);
    enforceSeparationOfDuties(h0.createdById, user.userId);
    expectStatus(h0, USULAN);
    await prisma.$transaction(async (tx) => {
      const h = await lockAndLoad(tx, id, user, USULAN);
      const built = await build(tx, h.periodYear, h.periodMonth, await absenRowsOf(tx, id), [], body.pembebanan, true);
      const t = totals(built.lines);
      await tx.honorarium.update({
        where: { id },
        data: { parameter: built.param as unknown as Prisma.InputJsonValue, pembebanan: built.pembebanan as unknown as Prisma.InputJsonValue, ...t },
      });
      await tx.honorariumLine.deleteMany({ where: { honorariumId: id } });
      await tx.honorariumLine.createMany({ data: built.lines.map((l) => ({ ...lineData(l), honorariumId: id })) });
      await tx.honorariumLog.create({
        data: { honorariumId: id, aksi: 'USULAN_DISIMPAN', label: 'Menyimpan pos dan menghitung ulang gaji', actorName: user.fullName, actorRole: user.roleCode, detail: built.warnings.length ? { peringatan: built.warnings } : undefined },
      });
      await audit(tx, user, req.requestId, h, 'HONORARIUM_USULAN_SAVED', `Usulan honorarium ${h.docNumber} disimpan, ${built.lines.length} karyawan`, { pembebanan: built.pembebanan, totalBersih: t.totalBersih });
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Bendahara mengembalikan rekap absen ke Sekretariat KSU, misalnya absen keliru atau bukti izin/sakit belum ada. */
honorariumRouter.post('/:id/kembalikan', requirePermission('procurement:finalize'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const body = kembalikanSchema.parse(req.body);
    const h = await load(prisma, id, user);
    enforceSeparationOfDuties(h.createdById, user.userId);
    expectStatus(h, USULAN);
    await prisma.$transaction(async (tx) => {
      await move(tx, h, user, req.requestId, {
        from: USULAN,
        to: H.DIREVISI,
        data: { revisiNote: body.catatan, revisiByName: user.fullName },
        aksi: 'DIKEMBALIKAN_KE_HRD',
        label: 'Mengembalikan rekap absen ke Sekretariat KSU',
        catatan: body.catatan,
        notify: [{ userId: h.createdById, title: 'Rekap absen honorarium perlu diperbaiki', message: `${h.docNumber}: ${body.catatan}`, category: 'REVISION_REQUIRED' }],
      });
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/**
 * Bendahara mengusulkan gaji ke Manager Keuangan. Semua kombinasi unit dan kelompok wajib punya pos, gaji lengkap,
 * dan sistem mengecek sisa pagu pos serta dana block grant. Nominal tidak dihitung ulang di sini: yang diusulkan
 * sama dengan yang dilihat Bendahara.
 */
honorariumRouter.post('/:id/usulkan', requirePermission('procurement:finalize'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const body = usulkanSchema.parse(req.body);
    const h0 = await load(prisma, id, user);
    enforceSeparationOfDuties(h0.createdById, user.userId);
    expectStatus(h0, USULAN);
    await prisma.$transaction(async (tx) => {
      const h = await lockAndLoad(tx, id, user, USULAN);
      const pos = await cekPos(tx, h.periodYear, body.pembebanan);
      const { pick, kurang } = posPerKombinasi(h.lines, pos.valid);
      const errors = [...gajiProblems(h.lines), ...pos.errors, ...kurang];
      if (errors.length) throw new AppError(400, 'HONORARIUM_INVALID', `Belum bisa diusulkan. ${joinErrors(errors)}`);
      for (const c of combos(h.lines)) {
        const p = pick.get(c.key)!;
        await tx.honorariumLine.updateMany({ where: { honorariumId: id, businessUnitId: c.unitId, kelompok: c.kelompok }, data: { honorLineId: p.honorLineId, bpjsLineId: p.bpjsLineId ?? null } });
      }
      const lines = await tx.honorariumLine.findMany({ where: { honorariumId: id } });
      await lockBudgets(tx, lines);
      const problems = await fundProblems(tx, id, lines);
      if (problems.length) throw new AppError(409, 'HONORARIUM_EXCEEDS_FUNDS', `Belum bisa diusulkan. ${problems.join(' ')} Pilih pos lain atau ajukan revisi pagu.`);
      await move(tx, h, user, req.requestId, {
        from: USULAN,
        to: H.DIAJUKAN,
        data: {
          pembebanan: pembebananOf(lines) as unknown as Prisma.InputJsonValue,
          usulanByName: user.fullName,
          usulanAt: new Date(),
          revisiNote: null,
          revisiByName: null,
          // Usulan baru: pengesahan dan ACC sebelum koreksi tidak berlaku lagi (tetap tercatat di riwayat).
          mkApprovedByName: null,
          mkApprovedAt: null,
          pengesahanNo: null,
          pengesahanByName: null,
          pengesahanAt: null,
          gmApprovedByName: null,
          gmApprovedAt: null,
        },
        aksi: 'DIUSULKAN',
        label: h.status === H.PERLU_KOREKSI ? 'Mengusulkan ulang setelah koreksi' : 'Mengusulkan gaji',
        catatan: body.catatan,
        notify: [
          {
            roleCode: 'FINANCE_MANAGER',
            title: 'Usulan gaji perlu diverifikasi',
            message: `${h.docNumber} ${periodLabel(h.periodYear, h.periodMonth)}, ${h.lines.length} karyawan, bersih ${rp(toCents(h.totalBersih))}.`,
            category: 'APPROVAL_REQUIRED',
          },
        ],
      });
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/**
 * Manager Keuangan memverifikasi dan mengesahkan usulan dalam satu langkah, dan bisa menyesuaikan PPh 21.
 * Minta koreksi kembali ke Bendahara. Sahkan memesan dana.
 */
honorariumRouter.post('/:id/verifikasi', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const user = req.user!;
    needRole(user, ROLE.FM);
    const { id } = idParam.parse(req.params);
    const body = verifikasiSchema.parse(req.body);
    const h = await load(prisma, id, user);
    enforceSeparationOfDuties(h.createdById, user.userId);
    expectStatus(h, [H.DIAJUKAN]);
    if (body.keputusan === 'REVISI' && (!body.catatan || body.catatan.length < 5)) throw new AppError(400, 'NOTE_REQUIRED', 'Tulis apa yang perlu dikoreksi Bendahara, minimal 5 karakter.');
    if (body.keputusan === 'REVISI' && body.pph21?.length) throw new AppError(400, 'PPH21_ON_REVISION', 'PPh 21 diubah saat mengesahkan, bukan saat mengembalikan.');

    await prisma.$transaction(async (tx) => {
      if (body.keputusan === 'REVISI') {
        await move(tx, h, user, req.requestId, {
          from: [H.DIAJUKAN],
          to: H.PERLU_KOREKSI,
          data: { revisiNote: body.catatan, revisiByName: user.fullName },
          aksi: 'KOREKSI_MK',
          label: 'Mengembalikan ke Bendahara untuk dikoreksi',
          catatan: body.catatan,
          notify: [{ roleCode: 'BENDAHARA', title: 'Usulan gaji perlu dikoreksi', message: `${h.docNumber}: ${body.catatan}`, category: 'REVISION_REQUIRED' }],
        });
        return;
      }
      await lockBudgets(tx, h.lines);
      // PPh 21 per penerima bisa disesuaikan Manager Keuangan. Bersih dihitung ulang.
      const changes: { nama: string; dari: string; menjadi: string }[] = [];
      for (const c of body.pph21 ?? []) {
        const line = h.lines.find((l) => l.id === c.lineId);
        if (!line) throw new AppError(400, 'LINE_NOT_FOUND', 'Baris karyawan tidak ditemukan di pengajuan ini.');
        if (toCents(c.pph21) === toCents(line.pph21)) continue;
        if (toCents(c.pph21) > toCents(line.bruto)) throw new AppError(400, 'PPH21_TOO_HIGH', `PPh 21 ${line.nama} melebihi bruto.`);
        const calc = withPph21({ bruto: line.bruto.toFixed(2), bpjsKaryawan: line.bpjsKaryawan.toFixed(2) } as HonorLineCalc, c.pph21);
        if (toCents(calc.bersih) < 0n) throw new AppError(400, 'NET_NEGATIVE', `Gaji bersih ${line.nama} jadi minus.`);
        await tx.honorariumLine.update({ where: { id: line.id }, data: { pph21: calc.pph21, bersih: calc.bersih, pph21Diubah: true } });
        changes.push({ nama: line.nama, dari: line.pph21.toFixed(2), menjadi: calc.pph21 });
      }
      const lines = await tx.honorariumLine.findMany({ where: { honorariumId: id } });
      const problems = await fundProblems(tx, id, lines);
      if (problems.length) throw new AppError(409, 'HONORARIUM_EXCEEDS_FUNDS', `Belum bisa disahkan. ${problems.join(' ')}`);
      const t = totals(lines.map((l) => ({ gaji: l.gaji.toFixed(2), potongan: l.potongan.toFixed(2), bruto: l.bruto.toFixed(2), pph21: l.pph21.toFixed(2), bpjsKaryawan: l.bpjsKaryawan.toFixed(2), bpjsPmo: l.bpjsPmo.toFixed(2), bersih: l.bersih.toFixed(2) })));
      const nomor = body.nomor || `PNG-${h.docNumber}`;
      const now = new Date();
      await move(tx, h, user, req.requestId, {
        from: [H.DIAJUKAN],
        to: H.MENUNGGU_GM,
        data: { ...t, mkApprovedByName: user.fullName, mkApprovedAt: now, pengesahanNo: nomor, pengesahanByName: user.fullName, pengesahanAt: now },
        aksi: 'DISAHKAN_MK',
        label: `Memverifikasi dan mengesahkan ${nomor} (dana dipesan)`,
        catatan: body.catatan,
        detail: changes.length ? { pph21Diubah: changes } : undefined,
        notify: [{ roleCode: 'GM_PMO', title: 'Honorarium menunggu ACC GM PMO', message: `${h.docNumber} ${periodLabel(h.periodYear, h.periodMonth)}, bersih ${rp(toCents(t.totalBersih))}.`, category: 'APPROVAL_REQUIRED' }],
      });
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** GM PMO: ACC (dana jadi komitmen) atau minta koreksi ke Bendahara (pesanan dana dilepas). */
honorariumRouter.post('/:id/sahkan', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const user = req.user!;
    needRole(user, ROLE.GM);
    const { id } = idParam.parse(req.params);
    const body = sahkanSchema.parse(req.body);
    const h = await load(prisma, id, user);
    enforceSeparationOfDuties(h.createdById, user.userId);
    expectStatus(h, [H.MENUNGGU_GM]);
    if (body.keputusan === 'KOREKSI' && (!body.catatan || body.catatan.length < 5)) throw new AppError(400, 'NOTE_REQUIRED', 'Tulis apa yang perlu dikoreksi Bendahara, minimal 5 karakter.');
    await prisma.$transaction(async (tx) => {
      if (body.keputusan === 'KOREKSI') {
        await move(tx, h, user, req.requestId, {
          from: [H.MENUNGGU_GM],
          to: H.PERLU_KOREKSI,
          // Pengesahan Manager Keuangan tidak berlaku lagi: usulan yang dikoreksi disahkan ulang.
          data: { revisiNote: body.catatan, revisiByName: user.fullName, mkApprovedByName: null, mkApprovedAt: null, pengesahanNo: null, pengesahanByName: null, pengesahanAt: null },
          aksi: 'KOREKSI_GM',
          label: 'Meminta koreksi ke Bendahara (pesanan dana dilepas)',
          catatan: body.catatan,
          notify: [{ roleCode: 'BENDAHARA', title: 'GM PMO meminta koreksi honorarium', message: `${h.docNumber}: ${body.catatan}`, category: 'REVISION_REQUIRED' }],
        });
        return;
      }
      await lockBudgets(tx, h.lines);
      const problems = await fundProblems(tx, id, h.lines);
      if (problems.length) throw new AppError(409, 'HONORARIUM_EXCEEDS_FUNDS', `Belum bisa di-ACC. ${problems.join(' ')}`);
      await move(tx, h, user, req.requestId, {
        from: [H.MENUNGGU_GM],
        to: H.MENUNGGU_PEMBAYARAN,
        data: { gmApprovedByName: user.fullName, gmApprovedAt: new Date() },
        aksi: 'ACC_GM',
        label: 'Memberi ACC (dana jadi komitmen)',
        catatan: body.catatan,
        notify: [{ roleCode: 'BENDAHARA', title: 'Honorarium siap dibayar', message: `${h.docNumber}: transfer ${rp(toCents(h.totalBersih))} lalu catat pembayarannya.`, category: 'PROCUREMENT_READY' }],
      });
      await moveFunds(tx, h.lines, 'commit');
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/**
 * Bendahara mencatat pembayaran (transfer dilakukan di luar aplikasi): realisasi DRAUK dan jurnal dalam satu
 * transaksi, lalu lanjut ke Pajak. Tidak ada rekonsiliasi terpisah di honorarium (rapat 22 Des 2026).
 */
honorariumRouter.post('/:id/bayar', requirePermission('procurement:finalize'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const body = bayarSchema.parse(req.body);
    if (body.paidAt > todayJakarta()) throw new AppError(400, 'PAYMENT_DATE_IN_FUTURE', 'Tanggal bayar tidak boleh setelah hari ini.');
    const paidAt = new Date(`${body.paidAt}T00:00:00.000Z`);
    const h0 = await load(prisma, id, user);
    enforceSeparationOfDuties(h0.createdById, user.userId);
    expectStatus(h0, [H.MENUNGGU_PEMBAYARAN]);
    await prisma.$transaction(async (tx) => {
      await lockBudgets(tx, h0.lines);
      const h = await load(tx, id, user);
      expectStatus(h, [H.MENUNGGU_PEMBAYARAN]);
      if (toCents(body.amount) !== toCents(h.totalBersih)) {
        throw new AppError(409, 'PAYMENT_AMOUNT_MISMATCH', `Nominal bayar harus sama dengan total bersih ${rp(toCents(h.totalBersih))}. Muat ulang halaman.`);
      }
      const account = (await eligibleAccounts(tx, h.budgetId)).find((a) => a.id === body.bankAccountId);
      if (!account) throw new AppError(400, 'BANK_ACCOUNT_NOT_ALLOWED', 'Rekening sumber harus rekening aktif yang menerima block grant untuk DRAUK unit pengaju.');
      const lines = await journalLines(tx, h, account);
      if (lines.some((l) => !l.accountCode)) throw new AppError(409, 'COA_EMPTY', 'Ada pos DRAUK yang belum punya kode akun (COA). Lengkapi DRAUK-nya dulu.');
      const missing = await missingAccounts(tx, lines.map((l) => l.accountCode));
      if (missing.length) throw new AppError(409, 'COA_NOT_FOUND', `Kode akun ${missing.join(', ')} belum ada di bagan akun. Minta Akuntansi menambahkannya dulu.`);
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
          businessUnitId: h.businessUnitId,
          sourceType: JOURNAL_SOURCE,
          sourceId: h.id,
          sourceDocNumber: h.docNumber,
          idempotencyKey: `${JOURNAL_SOURCE}_${h.id}`,
          description: `Pembayaran honorarium ${periodLabel(h.periodYear, h.periodMonth)} ${h.docNumber} (bukti ${body.paymentRef})`,
          createdById: user.userId,
          createdByName: user.fullName,
          lines,
        },
        tx
      );
      await move(tx, h, user, req.requestId, {
        from: [H.MENUNGGU_PEMBAYARAN],
        to: H.MENUNGGU_PAJAK,
        data: { paidAt, paidFromAccountId: account.id, paymentRef: body.paymentRef, paymentJournalId: journal.id, paidByName: user.fullName },
        aksi: 'DIBAYAR',
        label: `Mencatat pembayaran, jurnal ${journal.journalNumber}`,
        catatan: body.catatan,
        detail: { rekening: `${account.bankName} ${account.accountNumberMasked}`, bukti: body.paymentRef, nominal: fromCents(toCents(h.totalBersih)) },
        notify: [
          { roleCode: 'TAX_OFFICER', title: 'PPh 21 honorarium perlu disetor', message: `${h.docNumber}: setor PPh 21 ${rp(toCents(h.totalPph21))} lalu catat bukti setor dan bukti potong.`, category: 'TAX_VERIFICATION' },
          { userId: h.createdById, title: 'Honorarium sudah dibayar', message: `${h.docNumber} dibayar ${body.paidAt}.`, category: 'PAYMENT_DISBURSED' },
        ],
      });
      await moveFunds(tx, h.lines, 'realize');
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Tim Pajak mencatat bukti setor (NTPN) dan nomor bukti potong PPh 21. */
honorariumRouter.post('/:id/pajak', requirePermission('accounting:manage'), async (req, res, next) => {
  try {
    const user = req.user!;
    needRole(user, ROLE.PAJAK);
    const { id } = idParam.parse(req.params);
    const body = pajakSchema.parse(req.body);
    const h = await load(prisma, id, user);
    enforceSeparationOfDuties(h.createdById, user.userId);
    expectStatus(h, [H.MENUNGGU_PAJAK]);
    if (body.tanggalSetor > todayJakarta()) throw new AppError(400, 'DATE_IN_FUTURE', 'Tanggal setor tidak boleh setelah hari ini.');
    await prisma.$transaction(async (tx) => {
      await move(tx, h, user, req.requestId, {
        from: [H.MENUNGGU_PAJAK],
        to: H.SELESAI,
        data: {
          pajakTanggalSetor: new Date(`${body.tanggalSetor}T00:00:00.000Z`),
          pajakNtpn: body.ntpn.toUpperCase(),
          pajakBuktiPotong: body.nomorBuktiPotong,
          pajakNote: body.catatan || null,
          pajakByName: user.fullName,
          pajakAt: new Date(),
        },
        aksi: 'PAJAK',
        label: 'Mencatat bukti setor dan bukti potong PPh 21',
        catatan: body.catatan,
        detail: { ntpn: body.ntpn.toUpperCase(), buktiPotong: body.nomorBuktiPotong },
        notify: [{ userId: h.createdById, title: 'Honorarium selesai', message: `${h.docNumber}: PPh 21 sudah disetor.`, category: 'SYSTEM_INFO' }],
      });
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});
