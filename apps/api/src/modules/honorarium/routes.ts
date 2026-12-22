import { Router } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { pushNotification } from '../../shared/notifications.js';
import { createOrGetBalancedJournal } from '../../shared/accounting-engine.js';
import { isUnitScoped } from '../../shared/guards.js';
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

/**
 * Honorarium bulanan karyawan PMO (disepakati Syah, 17 Des 2026). Satu pengajuan per bulan untuk semua unit,
 * dibebankan ke pos honorarium dan pos BPJS DRAUK.
 *
 *   HRD ─► Sistem ─► Manager Keuangan ─► GM PMO ─► Manager Keuangan ─► Bendahara ─► Bendahara ─► Manager Keuangan ─► Pajak
 *   ajukan  cek pos  verifikasi, PPh 21  sahkan    pengesahan         catat bayar   rekonsiliasi  setujui rekon      bukti PPh 21
 *          dan pagu  (revisi/setujui)
 *
 * Dana: disetujui Manager Keuangan = dipesan, disahkan GM = komitmen, dicatat Bendahara = realisasi plus jurnal.
 * Tidak ada tolak. Satu-satunya jalan balik: Manager Keuangan mengembalikan ke HRD untuk revisi. GM PMO hanya
 * mengesahkan dan Manager Keuangan hanya menyetujui rekonsiliasi, sesuai drawio (keputusan user 22 Des 2026).
 *
 * Izin sementara sampai FIN-37 menambah izin honorarium: HRD memakai izin pengajuan cost, Manager Keuangan dan GM
 * memakai procurement:approve dengan role masing-masing, Bendahara procurement:finalize, Pajak accounting:manage.
 * Bukti setor dan bukti potong berupa file menyusul komponen upload FIN-41. Sekarang dicatat nomornya.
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
const DEFAULT_UNIT_CODES = [DEFAULT_UNIT_CODE, 'BU-PUSAT'];
export const HONOR_GROUPS = ['GM_MANAGER', 'KARYAWAN', 'PEGAWAI_UT'] as const;
const GROUP_LABEL: Record<string, string> = { GM_MANAGER: 'General Manager dan Manager', KARYAWAN: 'Karyawan PMO', PEGAWAI_UT: 'Pegawai UT di PMO' };

export const H = {
  DRAFT: 'DRAFT',
  DIAJUKAN: 'DIAJUKAN',
  DIREVISI: 'DIREVISI',
  MENUNGGU_GM: 'MENUNGGU_GM',
  MENUNGGU_PENGESAHAN: 'MENUNGGU_PENGESAHAN',
  MENUNGGU_PEMBAYARAN: 'MENUNGGU_PEMBAYARAN',
  MENUNGGU_REKONSILIASI: 'MENUNGGU_REKONSILIASI',
  MENUNGGU_APPROVAL_REKON: 'MENUNGGU_APPROVAL_REKON',
  MENUNGGU_PAJAK: 'MENUNGGU_PAJAK',
  SELESAI: 'SELESAI',
} as const;
const EDITABLE: string[] = [H.DRAFT, H.DIREVISI];

const VIEW_PERMISSIONS = ['costrequest:view', 'procurement:view', 'procurement:approve', 'procurement:finalize', 'accounting:view', 'accounting:manage', 'expense:view'];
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
const ymd = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const todayJakarta = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const periodLabel = (y: number, m: number) => `${BULAN[m - 1]} ${y}`;

const requireView = (req: Express.Request, _res: unknown, next: (e?: unknown) => void) => {
  if (!req.user) return next(new AppError(401, 'UNAUTHORIZED', 'Autentikasi diperlukan.'));
  next(VIEW_PERMISSIONS.some((p) => has(req.user!, p)) ? undefined : new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki izin untuk membuka honorarium.'));
};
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
const pratinjauSchema = z.object({ ...period, files }).strict();
const createSchema = z.object({ ...period, files, pembebanan: z.array(pembebananItem).max(100) }).strict();
const updateSchema = z.object({ files: files.optional(), pembebanan: z.array(pembebananItem).max(100) }).strict();
const verifikasiSchema = z
  .object({
    keputusan: z.enum(['REVISI', 'SETUJUI']),
    catatan: note,
    pph21: z.array(z.object({ lineId: z.string().uuid(), pph21: moneyStr }).strict()).max(1000).optional(),
  })
  .strict();
const sahkanSchema = z.object({ keputusan: z.enum(['SAHKAN']), catatan: note }).strict();
const pengesahanSchema = z.object({ nomor: z.string().trim().min(3).max(60).optional(), catatan: note }).strict();
const bayarSchema = z
  .object({
    bankAccountId: z.string().uuid('Rekening sumber tidak valid.'),
    paidAt: dateOnly,
    paymentRef: z.string().trim().min(3, 'Nomor bukti bayar minimal 3 karakter.').max(60),
    amount: moneyStr,
    catatan: note,
  })
  .strict();
const rekonSchema = z
  .object({
    tanggal: dateOnly,
    referensi: z.string().trim().min(3, 'Referensi rekening koran minimal 3 karakter.').max(60),
    nominal: moneyStr,
    catatan: note,
  })
  .strict();
const putuskanRekonSchema = z.object({ keputusan: z.enum(['SETUJUI']), catatan: note }).strict();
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

/** Kombinasi unit dan kelompok yang perlu dipilihkan posnya, dengan nominal yang dibebankan. */
function combos(lines: HonorLineCalc[]) {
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

/** Pasangkan tiap baris ke pos. Pos harus ada di DRAUK aktif tahun pengajuan. */
async function assignPos(db: Db, year: number, lines: HonorLineCalc[], pembebanan: Pembebanan[]) {
  const errors: string[] = [];
  const map = new Map(pembebanan.map((p) => [comboKey(p.unitId, p.kelompok), p]));
  const ids = [...new Set(pembebanan.flatMap((p) => [p.honorLineId, p.bpjsLineId ?? null]).filter((x): x is string => Boolean(x)))];
  const valid = await db.budgetLine.findMany({
    where: {
      id: { in: ids },
      budget: { isDrauk: true, status: { in: DRAUK_ACTIVE_STATUSES }, fiscalPeriod: { code: `FY-${year}` }, businessUnit: { code: { in: DEFAULT_UNIT_CODES } } },
    },
    select: { id: true, description: true },
  });
  const desc = new Map(valid.map((v) => [v.id, v.description]));
  for (const id of ids) if (!desc.has(id)) errors.push(`Ada pos yang dipilih bukan pos DRAUK ${DEFAULT_UNIT_CODE} aktif tahun pengajuan. Honorarium dibebankan ke DRAUK ${DEFAULT_UNIT_CODE}.`);
  for (const p of pembebanan) {
    const honor = desc.get(p.honorLineId);
    if (honor !== undefined && (!isPosGaji(honor) || isPosBpjs(honor))) errors.push(`${honor} bukan pos honorarium pegawai.`);
    const bpjs = p.bpjsLineId ? desc.get(p.bpjsLineId) : undefined;
    if (bpjs !== undefined && (!isPosGaji(bpjs) || !isPosBpjs(bpjs))) errors.push(`${bpjs} bukan pos iuran BPJS.`);
  }
  const out: (HonorLineCalc & { honorLineId: string; bpjsLineId: string | null })[] = [];
  for (const c of combos(lines)) {
    const p = map.get(c.key);
    if (!p) {
      errors.push(`Pilih pos honorarium untuk ${c.unitLabel}, ${c.kelompokLabel}.`);
      continue;
    }
    if (c.bpjsPmo > 0n && !p.bpjsLineId) errors.push(`Pilih pos BPJS untuk ${c.unitLabel}, ${c.kelompokLabel}.`);
  }
  for (const l of lines) {
    const p = map.get(comboKey(l.businessUnitId, l.kelompok));
    if (p) out.push({ ...l, honorLineId: p.honorLineId, bpjsLineId: p.bpjsLineId ?? null });
  }
  return { lines: out, errors: [...new Set(errors)] };
}

// -------------------------------------------------------------
// Dana
// -------------------------------------------------------------
type FundLine = { honorLineId: string; bpjsLineId: string | null; bruto: Prisma.Decimal | string; bpjsPmo: Prisma.Decimal | string };
function needPerLine(lines: FundLine[]) {
  const per = new Map<string, bigint>();
  const add = (id: string, c: bigint) => c > 0n && per.set(id, (per.get(id) ?? 0n) + c);
  for (const l of lines) {
    add(l.honorLineId, toCents(l.bruto));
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

/** Penyetuju terakhir rekonsiliasi dicek dari audit log, supaya pencatat rekonsiliasi tidak menyetujui sendiri. */
async function lastActorId(db: Db, id: string, action: string) {
  const log = await db.auditLog.findFirst({ where: { entityType: ENTITY_TYPE, entityId: id, action }, orderBy: { createdAt: 'desc' }, select: { actorId: true } });
  return log?.actorId ?? null;
}

function actionsOf(h: { status: string; createdById: string }, user: User, rekonActorId: string | null) {
  const allowSelf = isSelfApprovalAllowed();
  const isCreator = h.createdById === user.userId;
  const notCreator = !isCreator || allowSelf;
  const fm = has(user, 'procurement:approve') && isRole(user, ROLE.FM) && notCreator;
  return {
    canEdit: EDITABLE.includes(h.status) && isCreator && has(user, 'costrequest:create'),
    canDelete: h.status === H.DRAFT && isCreator && has(user, 'costrequest:create'),
    canAjukan: EDITABLE.includes(h.status) && isCreator && has(user, 'costrequest:submit'),
    canVerifikasi: h.status === H.DIAJUKAN && fm,
    canSahkan: h.status === H.MENUNGGU_GM && has(user, 'procurement:approve') && isRole(user, ROLE.GM) && notCreator,
    canPengesahan: h.status === H.MENUNGGU_PENGESAHAN && fm,
    canBayar: h.status === H.MENUNGGU_PEMBAYARAN && has(user, 'procurement:finalize') && notCreator,
    canRekonsiliasi: h.status === H.MENUNGGU_REKONSILIASI && has(user, 'procurement:finalize') && notCreator,
    canPutuskanRekon: h.status === H.MENUNGGU_APPROVAL_REKON && fm && (rekonActorId !== user.userId || allowSelf),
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

function serializeHeader(h: Omit<HFull, 'lines' | 'absenFiles' | 'logs'>) {
  const money = ['totalGaji', 'totalPotongan', 'totalBruto', 'totalPph21', 'totalBpjsKaryawan', 'totalBpjsPmo', 'totalBersih'] as const;
  return {
    ...h,
    ...Object.fromEntries(money.map((k) => [k, num(h[k])])),
    periodLabel: periodLabel(h.periodYear, h.periodMonth),
    paidAt: ymd(h.paidAt),
    rekonTanggal: ymd(h.rekonTanggal),
    pajakTanggalSetor: ymd(h.pajakTanggalSetor),
  };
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

async function audit(db: Db, user: User, requestId: string | undefined, h: { id: string; docNumber: string }, action: string, summary: string, afterData?: unknown) {
  await recordAuditLog(
    { actorId: user.userId, actorName: user.fullName, actorRole: user.roleCode, action, module: MODULE, entityType: ENTITY_TYPE, entityId: h.id, entityCode: h.docNumber, summary, afterData, requestId },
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
honorariumRouter.get('/karyawan', requireView, async (req, res, next) => {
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
    res.json({ success: true, data: { rows: rows.map(serializeEmployee), canManage, units, akun }, meta: { requestId: req.requestId } });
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

/**
 * HRD memasangkan nama di file absen ke karyawan Master (popup saat upload). Hanya kolom nama di absen yang diubah,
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

honorariumRouter.get('/parameter', requireView, async (req, res, next) => {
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
honorariumRouter.get('/', requireView, async (req, res, next) => {
  try {
    const user = req.user!;
    const rows = await prisma.honorarium.findMany({
      where: isUnitScoped(user) ? { businessUnitId: user.businessUnitId! } : {},
      orderBy: [{ periodYear: 'desc' }, { periodMonth: 'desc' }],
      include: { _count: { select: { lines: true } } },
    });
    res.json({
      success: true,
      data: rows.map(({ _count, ...h }) => ({ ...serializeHeader(h), jumlahKaryawan: _count.lines })),
      meta: { requestId: req.requestId, canCreate: has(user, 'costrequest:create') && user.roleCode !== 'AUDITOR' },
    });
  } catch (err) {
    next(err);
  }
});

/** Pilihan pos DRAUK tahun itu dan parameter yang berlaku. */
honorariumRouter.get('/opsi', requireView, async (req, res, next) => {
  try {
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

async function preview(db: Db, year: number, month: number, rows: AbsenRow[], fileErrors: string[]) {
  const setting = await getSetting(db);
  const param = snapshotOf(setting);
  const employees = await employeesForPeriod(db, year, month);
  const calc = hitungHonorarium({ year, month, employees, rows, param });
  const pos = await posOptions(db, year);
  const pusat = await defaultUnit(db);
  const list = combos(calc.lines).map((c) => ({
    ...c,
    bruto: Number(fromCents(c.bruto)),
    bpjsPmo: Number(fromCents(c.bpjsPmo)),
    saran: suggest(pos, c.unitId, c.kelompok, pusat?.id ?? null),
  }));
  return { param, calc: { ...calc, errors: [...fileErrors, ...calc.errors] }, combos: list, pos, employees };
}

honorariumRouter.post('/pratinjau', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const body = pratinjauSchema.parse(req.body);
    const { parsed, errors } = await readFiles(body.files, body.periodYear, body.periodMonth);
    const rows = parsed.flatMap((p) => p.rows);
    const p = await preview(prisma, body.periodYear, body.periodMonth, rows, errors);
    const existing = await prisma.honorarium.findUnique({ where: { periodYear_periodMonth: { periodYear: body.periodYear, periodMonth: body.periodMonth } }, select: { docNumber: true } });
    res.json({
      success: true,
      data: {
        periodLabel: periodLabel(body.periodYear, body.periodMonth),
        parameter: p.param,
        files: parsed.map((f) => ({ fileName: f.fileName, rowCount: f.rows.length })),
        lines: p.calc.lines.map((l) => ({ ...l, ...moneyOfLine(l) })),
        totals: { ...Object.fromEntries(Object.entries(totals(p.calc.lines)).map(([k, v]) => [k, Number(v)])), ...bpjsTotals(p.calc.lines.map(moneyOfLine)) },
        // Nama di absen yang belum cocok: HRD memasangkannya ke karyawan lewat popup, lalu dihitung ulang.
        unmatched: p.calc.unmatched,
        employeeOptions: p.employees.map((e) => ({ id: e.id, fullName: e.fullName, unitLabel: e.unitLabel, jabatan: e.jabatan, tanpaAbsen: p.calc.unusedEmployeeIds.includes(e.id) })),
        errors: [...p.calc.errors, ...(existing ? [`Honorarium ${periodLabel(body.periodYear, body.periodMonth)} sudah ada (${existing.docNumber}).`] : [])],
        warnings: p.calc.warnings,
        combos: p.combos,
        pos: p.pos,
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/** Hitung, pasangkan pos, lalu tulis baris. Gagal kalau masih ada masalah di absen atau pos. */
async function build(db: Db, year: number, month: number, rows: AbsenRow[], fileErrors: string[], pembebanan: Pembebanan[]) {
  const param = snapshotOf(await getSetting(db));
  const calc = await calculate(db, year, month, rows, param);
  const assigned = await assignPos(db, year, calc.lines, pembebanan);
  const errors = [...fileErrors, ...calc.errors, ...assigned.errors];
  if (errors.length) throw new AppError(400, 'HONORARIUM_INVALID', errors.slice(0, 5).join(' ') + (errors.length > 5 ? ` Dan ${errors.length - 5} masalah lain.` : ''));
  if (!assigned.lines.length) throw new AppError(400, 'HONORARIUM_EMPTY', 'Tidak ada karyawan yang dihitung.');
  return { param, lines: assigned.lines, warnings: calc.warnings };
}

const lineData = (l: HonorLineCalc & { honorLineId: string; bpjsLineId: string | null }) => ({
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

honorariumRouter.post('/', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const body = createSchema.parse(req.body);
    const { parsed, errors } = await readFiles(body.files, body.periodYear, body.periodMonth);
    const id = await prisma.$transaction(async (tx) => {
      const pengaju = await pengajuOf(tx, user, body.periodYear);
      const existing = await tx.honorarium.findUnique({ where: { periodYear_periodMonth: { periodYear: body.periodYear, periodMonth: body.periodMonth } }, select: { docNumber: true } });
      if (existing) throw new AppError(409, 'HONORARIUM_EXISTS', `Honorarium ${periodLabel(body.periodYear, body.periodMonth)} sudah ada (${existing.docNumber}).`);
      const built = await build(tx, body.periodYear, body.periodMonth, parsed.flatMap((p) => p.rows), errors, body.pembebanan);
      const docNumber = `HNR-${body.periodYear}-${String(body.periodMonth).padStart(2, '0')}`;
      const h = await tx.honorarium.create({
        data: {
          docNumber,
          periodYear: body.periodYear,
          periodMonth: body.periodMonth,
          businessUnitId: pengaju.unitId,
          budgetId: pengaju.budgetId,
          parameter: built.param as unknown as Prisma.InputJsonValue,
          pembebanan: body.pembebanan as unknown as Prisma.InputJsonValue,
          ...totals(built.lines),
          createdById: user.userId,
          createdByName: user.fullName,
          lines: { create: built.lines.map(lineData) },
          absenFiles: { create: parsed.map((f) => ({ fileName: f.fileName, rowCount: f.rows.length, rows: f.rows as unknown as Prisma.InputJsonValue, uploadedByName: user.fullName })) },
          logs: { create: { aksi: 'DIBUAT', label: 'Membuat draf', actorName: user.fullName, actorRole: user.roleCode, detail: built.warnings.length ? { peringatan: built.warnings } : undefined } },
        },
      });
      await audit(tx, user, req.requestId, h, 'HONORARIUM_CREATED', `Draf honorarium ${periodLabel(body.periodYear, body.periodMonth)} dibuat, ${built.lines.length} karyawan`, { totalBersih: h.totalBersih.toFixed(2) });
      return h.id;
    });
    res.status(201).json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return next(new AppError(409, 'HONORARIUM_EXISTS', 'Honorarium bulan ini sudah ada.'));
    next(err);
  }
});

/** Ubah draf atau revisi: ganti file absen (opsional) dan pos, lalu hitung ulang dengan Master dan parameter terbaru. */
honorariumRouter.put('/:id', requirePermission('costrequest:create'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const body = updateSchema.parse(req.body);
    const h0 = await load(prisma, id, user);
    if (h0.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat pengajuan yang bisa mengubahnya.');
    expectStatus(h0, EDITABLE);
    const fresh = body.files ? await readFiles(body.files, h0.periodYear, h0.periodMonth) : null;
    await prisma.$transaction(async (tx) => {
      const rows = fresh
        ? fresh.parsed.flatMap((p) => p.rows)
        : (await tx.honorariumAbsenFile.findMany({ where: { honorariumId: id }, select: { rows: true } })).flatMap((f) => f.rows as unknown as AbsenRow[]);
      const built = await build(tx, h0.periodYear, h0.periodMonth, rows, fresh?.errors ?? [], body.pembebanan);
      const res = await tx.honorarium.updateMany({
        where: { id, status: { in: EDITABLE } },
        data: { parameter: built.param as unknown as Prisma.InputJsonValue, pembebanan: body.pembebanan as unknown as Prisma.InputJsonValue, ...totals(built.lines) },
      });
      if (res.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Pengajuan ini sudah tidak bisa diubah. Muat ulang halaman.');
      await tx.honorariumLine.deleteMany({ where: { honorariumId: id } });
      await tx.honorariumLine.createMany({ data: built.lines.map((l) => ({ ...lineData(l), honorariumId: id })) });
      if (fresh) {
        await tx.honorariumAbsenFile.deleteMany({ where: { honorariumId: id } });
        await tx.honorariumAbsenFile.createMany({
          data: fresh.parsed.map((f) => ({ honorariumId: id, fileName: f.fileName, rowCount: f.rows.length, rows: f.rows as unknown as Prisma.InputJsonValue, uploadedByName: user.fullName })),
        });
      }
      await tx.honorariumLog.create({
        data: { honorariumId: id, aksi: 'DIUBAH', label: fresh ? 'Mengganti file absen dan menghitung ulang' : 'Menghitung ulang', actorName: user.fullName, actorRole: user.roleCode, detail: built.warnings.length ? { peringatan: built.warnings } : undefined },
      });
      await audit(tx, user, req.requestId, h0, 'HONORARIUM_UPDATED', `Honorarium ${h0.docNumber} dihitung ulang, ${built.lines.length} karyawan`);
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
    if (h.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat pengajuan yang bisa menghapusnya.');
    await prisma.$transaction(async (tx) => {
      const res = await tx.honorarium.deleteMany({ where: { id, status: H.DRAFT } });
      if (res.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Hanya draf yang bisa dihapus.');
      await audit(tx, user, req.requestId, h, 'HONORARIUM_DELETED', `Draf honorarium ${h.docNumber} dihapus`);
    });
    res.json({ success: true, data: { id }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

async function detail(db: Db, id: string, user: User) {
  const h = await load(db, id, user);
  const rekonActorId = h.status === H.MENUNGGU_APPROVAL_REKON ? await lastActorId(db, id, 'HONORARIUM_REKONSILIASI') : null;
  const actions = actionsOf(h, user, rekonActorId);
  const per = needPerLine(h.lines);
  const pos = await db.budgetLine.findMany({
    where: { id: { in: [...new Set(h.lines.flatMap((l) => [l.honorLineId, l.bpjsLineId].filter((x): x is string => Boolean(x))))] } },
    select: { id: true, description: true, accountCode: true, budget: { select: { businessUnit: { select: { code: true } } } } },
  });
  const funds = await lineFunds(db, [...per.keys()], id);
  const fundStatus = [H.DRAFT, H.DIREVISI, H.DIAJUKAN, H.MENUNGGU_GM].includes(h.status as any);
  const problems = fundStatus ? await fundProblems(db, id, h.lines) : [];
  const { lines, absenFiles, logs, ...head } = h;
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
    lines: lines.map(serializeLine),
    absenFiles,
    logs,
    // Ringkasan beban per pos. Pilihan pos mentah tetap di field pembebanan untuk dikirim ulang saat revisi.
    posBeban: [...per.entries()].map(([lineId, cents]) => {
      const p = pos.find((x) => x.id === lineId);
      const f = funds.get(lineId);
      return { lineId, description: p?.description ?? '-', accountCode: p?.accountCode ?? '', unitCode: p?.budget.businessUnit.code ?? '', amount: Number(fromCents(cents)), tersedia: f ? Number(fromCents(f.available)) : 0 };
    }),
    jurnal: jurnal.map((j) => ({ ...j, debit: Number(j.debit), credit: Number(j.credit) })),
    problems: [...problems, ...payProblems],
    accounts,
    today: todayJakarta(),
    payment: journal || bank ? { journal, bank } : null,
    actions,
  };
}

honorariumRouter.get('/:id', requireView, async (req, res, next) => {
  try {
    const { id } = idParam.parse(req.params);
    res.json({ success: true, data: await detail(prisma, id, req.user!), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Isi file absen yang diunggah, untuk dilihat lagi oleh tiap tahap. */
honorariumRouter.get('/:id/absen/:fileId', requireView, async (req, res, next) => {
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
honorariumRouter.post('/:id/ajukan', requirePermission('costrequest:submit'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    z.object({}).strict().parse(req.body ?? {});
    const h = await load(prisma, id, user);
    if (h.createdById !== user.userId) throw new AppError(403, 'NOT_OWNER', 'Hanya pembuat pengajuan yang bisa mengajukannya.');
    expectStatus(h, EDITABLE);
    await prisma.$transaction(async (tx) => {
      // Cek sistem: pos dan sisa pagu. Kalau tidak sesuai, HRD memperbaiki atau memilih pos lain dulu (flowchart).
      await lockBudgets(tx, h.lines);
      const problems = await fundProblems(tx, id, h.lines);
      if (problems.length) throw new AppError(409, 'HONORARIUM_EXCEEDS_FUNDS', `Belum bisa diajukan. ${problems.join(' ')} Pilih pos lain atau perbaiki pengajuannya.`);
      await move(tx, h, user, req.requestId, {
        from: EDITABLE,
        to: H.DIAJUKAN,
        data: { submittedAt: new Date(), revisiNote: null, revisiByName: null },
        aksi: 'DIAJUKAN',
        label: h.status === H.DIREVISI ? 'Mengajukan ulang setelah revisi' : 'Mengajukan',
        notify: [{ roleCode: 'FINANCE_MANAGER', title: 'Honorarium perlu diverifikasi', message: `${h.docNumber} ${periodLabel(h.periodYear, h.periodMonth)}, ${h.lines.length} karyawan, bersih ${rp(toCents(h.totalBersih))}.`, category: 'APPROVAL_REQUIRED' }],
      });
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Manager Keuangan: verifikasi dan hitung PPh 21. Revisi kembali ke HRD, setujui memesan dana. */
honorariumRouter.post('/:id/verifikasi', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const user = req.user!;
    needRole(user, ROLE.FM);
    const { id } = idParam.parse(req.params);
    const body = verifikasiSchema.parse(req.body);
    const h = await load(prisma, id, user);
    enforceSeparationOfDuties(h.createdById, user.userId);
    expectStatus(h, [H.DIAJUKAN]);
    if (body.keputusan === 'REVISI' && (!body.catatan || body.catatan.length < 5)) throw new AppError(400, 'NOTE_REQUIRED', 'Tulis apa yang perlu diperbaiki, minimal 5 karakter.');
    if (body.keputusan === 'REVISI' && body.pph21?.length) throw new AppError(400, 'PPH21_ON_REVISION', 'PPh 21 diubah saat menyetujui, bukan saat mengembalikan.');

    await prisma.$transaction(async (tx) => {
      if (body.keputusan === 'REVISI') {
        await move(tx, h, user, req.requestId, {
          from: [H.DIAJUKAN],
          to: H.DIREVISI,
          data: { revisiNote: body.catatan, revisiByName: user.fullName },
          aksi: 'REVISI',
          label: 'Mengembalikan untuk revisi',
          catatan: body.catatan,
          notify: [{ userId: h.createdById, title: 'Honorarium perlu direvisi', message: `${h.docNumber}: ${body.catatan}`, category: 'REVISION_REQUIRED' }],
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
      if (problems.length) throw new AppError(409, 'HONORARIUM_EXCEEDS_FUNDS', `Belum bisa disetujui. ${problems.join(' ')}`);
      const t = totals(lines.map((l) => ({ gaji: l.gaji.toFixed(2), potongan: l.potongan.toFixed(2), bruto: l.bruto.toFixed(2), pph21: l.pph21.toFixed(2), bpjsKaryawan: l.bpjsKaryawan.toFixed(2), bpjsPmo: l.bpjsPmo.toFixed(2), bersih: l.bersih.toFixed(2) })));
      await move(tx, h, user, req.requestId, {
        from: [H.DIAJUKAN],
        to: H.MENUNGGU_GM,
        data: { ...t, mkApprovedByName: user.fullName, mkApprovedAt: new Date() },
        aksi: 'DISETUJUI_MK',
        label: 'Memverifikasi dan menyetujui (dana dipesan)',
        catatan: body.catatan,
        detail: changes.length ? { pph21Diubah: changes } : undefined,
        notify: [{ roleCode: 'GM_PMO', title: 'Honorarium menunggu pengesahan', message: `${h.docNumber} ${periodLabel(h.periodYear, h.periodMonth)}, bersih ${rp(toCents(t.totalBersih))}.`, category: 'APPROVAL_REQUIRED' }],
      });
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** GM PMO: sahkan (dana jadi komitmen). */
honorariumRouter.post('/:id/sahkan', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const user = req.user!;
    needRole(user, ROLE.GM);
    const { id } = idParam.parse(req.params);
    const body = sahkanSchema.parse(req.body);
    const h = await load(prisma, id, user);
    enforceSeparationOfDuties(h.createdById, user.userId);
    expectStatus(h, [H.MENUNGGU_GM]);
    await prisma.$transaction(async (tx) => {
      await lockBudgets(tx, h.lines);
      const problems = await fundProblems(tx, id, h.lines);
      if (problems.length) throw new AppError(409, 'HONORARIUM_EXCEEDS_FUNDS', `Belum bisa disahkan. ${problems.join(' ')}`);
      await move(tx, h, user, req.requestId, {
        from: [H.MENUNGGU_GM],
        to: H.MENUNGGU_PENGESAHAN,
        data: { gmApprovedByName: user.fullName, gmApprovedAt: new Date() },
        aksi: 'DISAHKAN_GM',
        label: 'Mengesahkan (dana jadi komitmen)',
        catatan: body.catatan,
        notify: [{ roleCode: 'FINANCE_MANAGER', title: 'Honorarium disahkan GM PMO', message: `${h.docNumber}: terbitkan pengesahan pengajuan pengeluaran ke Bendahara.`, category: 'APPROVAL_REQUIRED' }],
      });
      await moveFunds(tx, h.lines, 'commit');
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Manager Keuangan menerbitkan pengesahan pengajuan pengeluaran ke Bendahara. */
honorariumRouter.post('/:id/pengesahan', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const user = req.user!;
    needRole(user, ROLE.FM);
    const { id } = idParam.parse(req.params);
    const body = pengesahanSchema.parse(req.body);
    const h = await load(prisma, id, user);
    enforceSeparationOfDuties(h.createdById, user.userId);
    expectStatus(h, [H.MENUNGGU_PENGESAHAN]);
    const nomor = body.nomor || `PNG-${h.docNumber}`;
    await prisma.$transaction(async (tx) => {
      await move(tx, h, user, req.requestId, {
        from: [H.MENUNGGU_PENGESAHAN],
        to: H.MENUNGGU_PEMBAYARAN,
        data: { pengesahanNo: nomor, pengesahanByName: user.fullName, pengesahanAt: new Date() },
        aksi: 'PENGESAHAN',
        label: `Menerbitkan pengesahan pengeluaran ${nomor}`,
        catatan: body.catatan,
        notify: [{ roleCode: 'BENDAHARA', title: 'Honorarium siap dibayar', message: `${h.docNumber}: transfer ${rp(toCents(h.totalBersih))} lalu catat pembayarannya.`, category: 'PROCUREMENT_READY' }],
      });
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Bendahara mencatat pembayaran (transfer dilakukan di luar aplikasi): realisasi DRAUK dan jurnal dalam satu transaksi. */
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
        to: H.MENUNGGU_REKONSILIASI,
        data: { paidAt, paidFromAccountId: account.id, paymentRef: body.paymentRef, paymentJournalId: journal.id, paidByName: user.fullName },
        aksi: 'DIBAYAR',
        label: `Mencatat pembayaran, jurnal ${journal.journalNumber}`,
        catatan: body.catatan,
        detail: { rekening: `${account.bankName} ${account.accountNumberMasked}`, bukti: body.paymentRef, nominal: fromCents(toCents(h.totalBersih)) },
        notify: [{ userId: h.createdById, title: 'Honorarium sudah dibayar', message: `${h.docNumber} dibayar ${body.paidAt}.`, category: 'PAYMENT_DISBURSED' }],
      });
      await moveFunds(tx, h.lines, 'realize');
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Bendahara mencocokkan pembayaran dengan rekening koran. */
honorariumRouter.post('/:id/rekonsiliasi', requirePermission('procurement:finalize'), async (req, res, next) => {
  try {
    const user = req.user!;
    const { id } = idParam.parse(req.params);
    const body = rekonSchema.parse(req.body);
    const h = await load(prisma, id, user);
    enforceSeparationOfDuties(h.createdById, user.userId);
    expectStatus(h, [H.MENUNGGU_REKONSILIASI]);
    if (body.tanggal > todayJakarta()) throw new AppError(400, 'DATE_IN_FUTURE', 'Tanggal rekening koran tidak boleh setelah hari ini.');
    if (h.paidAt && body.tanggal < ymd(h.paidAt)!) throw new AppError(400, 'DATE_BEFORE_PAYMENT', 'Tanggal rekening koran tidak boleh sebelum tanggal bayar.');
    if (toCents(body.nominal) !== toCents(h.totalBersih)) {
      throw new AppError(409, 'REKON_MISMATCH', `Nominal di rekening koran ${rp(toCents(body.nominal))} tidak sama dengan pembayaran ${rp(toCents(h.totalBersih))}. Periksa lagi sebelum rekonsiliasi.`);
    }
    await prisma.$transaction(async (tx) => {
      await move(tx, h, user, req.requestId, {
        from: [H.MENUNGGU_REKONSILIASI],
        to: H.MENUNGGU_APPROVAL_REKON,
        data: { rekonTanggal: new Date(`${body.tanggal}T00:00:00.000Z`), rekonRef: body.referensi, rekonNote: body.catatan || null, rekonByName: user.fullName },
        aksi: 'REKONSILIASI',
        label: 'Rekonsiliasi rekening',
        catatan: body.catatan,
        detail: { referensi: body.referensi, tanggal: body.tanggal },
        notify: [{ roleCode: 'FINANCE_MANAGER', title: 'Rekonsiliasi honorarium perlu disetujui', message: `${h.docNumber}: rekening koran ${body.referensi}.`, category: 'APPROVAL_REQUIRED' }],
      });
    });
    res.json({ success: true, data: await detail(prisma, id, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Manager Keuangan menyetujui atau mengembalikan rekonsiliasi. */
honorariumRouter.post('/:id/rekonsiliasi/putuskan', requirePermission('procurement:approve'), async (req, res, next) => {
  try {
    const user = req.user!;
    needRole(user, ROLE.FM);
    const { id } = idParam.parse(req.params);
    const body = putuskanRekonSchema.parse(req.body);
    const h = await load(prisma, id, user);
    enforceSeparationOfDuties(h.createdById, user.userId);
    expectStatus(h, [H.MENUNGGU_APPROVAL_REKON]);
    const rekonActor = await lastActorId(prisma, id, 'HONORARIUM_REKONSILIASI');
    if (rekonActor) enforceSeparationOfDuties(rekonActor, user.userId);
    await prisma.$transaction(async (tx) => {
      await move(tx, h, user, req.requestId, {
        from: [H.MENUNGGU_APPROVAL_REKON],
        to: H.MENUNGGU_PAJAK,
        data: { rekonApprovedByName: user.fullName, rekonApprovedAt: new Date() },
        aksi: 'REKON_DISETUJUI',
        label: 'Menyetujui rekonsiliasi',
        catatan: body.catatan,
        notify: [{ roleCode: 'TAX_OFFICER', title: 'PPh 21 honorarium perlu disetor', message: `${h.docNumber}: setor PPh 21 ${rp(toCents(h.totalPph21))} lalu catat bukti setor dan bukti potong.`, category: 'TAX_VERIFICATION' }],
      });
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
