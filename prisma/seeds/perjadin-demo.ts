/**
 * Data contoh Perjalanan Dinas di semua status (Draft sampai Selesai), untuk demo dan uji tampilan.
 *
 * Isinya dibuat lewat alur asli: rute API dijalankan di dalam proses ini, dengan akun demo tiap peran.
 * Jadi dana yang dipesan, komitmen, jurnal uang muka dan penyelesaian, riwayat, dan notifikasinya
 * sama persis dengan pemakaian biasa. Script tidak menulis langsung ke tabel perjadin.
 *
 * Syarat (dicek dulu sebelum ada data yang dibuat):
 * - Tarif SBM sudah disinkron (npx tsx prisma/seeds/sbm-perjadin-sync.ts).
 * - Ada akun aktif STAFF_UNIT dan UNIT_MANAGER di satu unit, plus FINANCE_MANAGER, GM_PMO, dan BENDAHARA.
 * - Unit itu punya DRAUK aktif tahun ini dengan pos Beban Perjalanan Dinas (520901070100),
 *   dan dana block grant yang sudah diterima Manager Unit cukup untuk contohnya.
 * - Ada karyawan aktif di Master Karyawan. Script tidak membuat karyawan, karena karyawan ikut terhitung honorarium.
 * - Periode akuntansi untuk tanggal pencairan dan penyelesaian terbuka.
 *
 * Tidak mengisi ulang: kalau contoh sudah ada (keperluan berakhiran "(contoh)"), script berhenti.
 *
 * Pakai: npx tsx prisma/seeds/perjadin-demo.ts
 */
import 'dotenv/config';
import { requireDemoDatabase } from './require-demo-db.js';
import type { AddressInfo } from 'node:net';
import { app } from '../../apps/api/src/app.js';
import { prisma } from '../../apps/api/src/shared/prisma.js';
import { signAccessToken } from '../../apps/api/src/shared/security.js';
import { AKUN_UANG_MUKA } from '../../apps/api/src/modules/perjadin/routes.js';
import { DRAUK_ACTIVE_STATUSES } from '../../apps/api/src/modules/budget/drauk.js';
import { pdfContoh } from './pdf-contoh.js';

const PENANDA = '(contoh)';
/** Kode akun Beban Perjalanan Dinas Unit Usaha di bagan akun resmi. */
const AKUN_PERJADIN = '520901070100';
const DEMO_DOMAIN = '@pmoutama.demo.id';

type Peran = 'staff' | 'manager' | 'fm' | 'gm' | 'bendahara';
type Kelas = 'IA' | 'IB' | 'IC' | 'IIA' | 'IIB' | 'IIC' | 'III' | 'IV';
/** Rincian biaya seperti dikirim API (nominal berupa angka). */
interface ItemApi {
  id: string;
  komponen: string;
  volume: number;
  hargaSatuan: number;
  total: number;
  sifat: string;
}

class Berhenti extends Error {}

// -------------------------------------------------------------
// Tanggal relatif hari ini (kalender Jakarta), supaya contoh selalu masuk akal kapan pun dijalankan
// -------------------------------------------------------------
const hariIni = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
const tgl = (geser: number) => {
  const d = new Date(`${hariIni}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + geser);
  return d.toISOString().slice(0, 10);
};

// -------------------------------------------------------------
// Skenario: satu pengajuan per status. Urutan dari yang paling lama supaya daftar terlihat wajar.
// -------------------------------------------------------------
interface PesertaLuar {
  kategori: 'UT' | 'LUAR';
  nama: string;
  instansi: string;
  jabatan: string;
  /** Kelas dipilih Manager Unit saat menyusun rincian. */
  kelas: Kelas;
}
interface Skenario {
  status: string;
  keperluan: string;
  output?: string;
  jenis: 'LUAR_KOTA' | 'DALAM_KOTA';
  provinsi: string;
  kotaTujuan: string;
  berangkat: number;
  kembali: number;
  caraBayar: 'UANG_MUKA' | 'TALANGAN';
  moda: 'PESAWAT' | 'KERETA' | 'DARAT' | 'KENDARAAN_DINAS';
  bandaraTujuan?: string;
  /** Jumlah pegawai PMO (dari Master Karyawan). */
  pmo: number;
  luar?: PesertaLuar[];
  /** Nilai rincian yang tidak punya tarif SBM (tiket kereta, transport darat at cost), per komponen. */
  atCost?: Record<string, string>;
  /** Manager Keuangan mengubah rincian langsung. */
  revisiKeuangan?: { komponen: string; hargaSatuan?: string; volume?: number; alasan: string };
  cair?: number;
  spj?: { laporan: string; hemat?: Record<string, string> };
  spjKembali?: string;
  selesai?: number;
  tolak?: string;
}

const SKENARIO: Skenario[] = [
  {
    status: 'SELESAI',
    keperluan: 'Monitoring pelaksanaan pelatihan mitra di UT Yogyakarta',
    output: 'Laporan monitoring dan daftar tindak lanjut',
    jenis: 'LUAR_KOTA',
    provinsi: 'DI YOGYAKARTA',
    kotaTujuan: 'Yogyakarta',
    berangkat: -15,
    kembali: -13,
    caraBayar: 'UANG_MUKA',
    moda: 'PESAWAT',
    bandaraTujuan: 'YOGYAKARTA',
    pmo: 1,
    cair: -16,
    // Tiket dan hotel lebih murah dari plafon: sisa uang muka dikembalikan saat diselesaikan.
    spj: { laporan: 'Pelatihan berjalan sesuai jadwal. Dua kelas perlu tambahan modul praktik, sudah disepakati dengan mitra.', hemat: { TIKET_PESAWAT: '2150000.00', PENGINAPAN: '800000.00' } },
    selesai: -10,
  },
  {
    status: 'SELESAI',
    keperluan: 'Rapat koordinasi program pelatihan dengan mitra di Tangerang Selatan',
    jenis: 'DALAM_KOTA',
    provinsi: 'BANTEN',
    kotaTujuan: 'Tangerang Selatan',
    berangkat: -8,
    kembali: -8,
    caraBayar: 'TALANGAN',
    moda: 'KENDARAAN_DINAS',
    pmo: 1,
    cair: -9,
    spj: { laporan: 'Rapat koordinasi selesai. Jadwal pelatihan triwulan depan sudah disepakati bersama mitra.' },
    selesai: -6,
  },
  {
    status: 'SPJ_DIKEMBALIKAN',
    keperluan: 'Pendampingan uji kompetensi peserta pelatihan di Jakarta Pusat',
    jenis: 'DALAM_KOTA',
    provinsi: 'DKI JAKARTA',
    kotaTujuan: 'Jakarta Pusat',
    berangkat: -7,
    kembali: -7,
    caraBayar: 'UANG_MUKA',
    moda: 'DARAT',
    pmo: 1,
    atCost: { TRANSPORT_DARAT: '200000.00' },
    cair: -8,
    spj: { laporan: 'Uji kompetensi diikuti 24 peserta. Hasil akan diumumkan lembaga sertifikasi dalam dua minggu.' },
    spjKembali: 'Nomor kuitansi transport belum sesuai dengan kuitansi aslinya. Mohon dicek lagi.',
  },
  {
    status: 'SPJ_DIAJUKAN',
    keperluan: 'Survei lokasi pelatihan sertifikasi profesi di Bandung',
    jenis: 'LUAR_KOTA',
    provinsi: 'JAWA BARAT',
    kotaTujuan: 'Bandung',
    berangkat: -6,
    kembali: -5,
    caraBayar: 'UANG_MUKA',
    moda: 'DARAT',
    pmo: 1,
    cair: -7,
    spj: { laporan: 'Lokasi pelatihan memenuhi syarat. Kapasitas ruang 40 orang, perlu tambahan proyektor.' },
  },
  {
    status: 'BERJALAN',
    keperluan: 'Pelaksanaan pelatihan pengembangan produk di Semarang',
    jenis: 'LUAR_KOTA',
    provinsi: 'JAWA TENGAH',
    kotaTujuan: 'Semarang',
    berangkat: -1,
    kembali: 1,
    caraBayar: 'UANG_MUKA',
    moda: 'KERETA',
    pmo: 1,
    atCost: { TIKET_KERETA: '900000.00' },
    cair: -2,
  },
  {
    status: 'MENUNGGU_PENCAIRAN',
    keperluan: 'Workshop penyusunan modul pelatihan bersama narasumber di Bandung',
    output: 'Draf modul pelatihan',
    jenis: 'LUAR_KOTA',
    provinsi: 'JAWA BARAT',
    kotaTujuan: 'Bandung',
    berangkat: 3,
    kembali: 4,
    caraBayar: 'UANG_MUKA',
    moda: 'DARAT',
    pmo: 1,
    luar: [{ kategori: 'LUAR', nama: 'Budi Santoso', instansi: 'Universitas Padjadjaran', jabatan: 'Narasumber', kelas: 'III' }],
  },
  {
    status: 'MENUNGGU_GM',
    keperluan: 'Kunjungan ke calon mitra pelatihan di Bandung',
    jenis: 'LUAR_KOTA',
    provinsi: 'JAWA BARAT',
    kotaTujuan: 'Bandung',
    berangkat: 5,
    kembali: 6,
    caraBayar: 'UANG_MUKA',
    moda: 'DARAT',
    pmo: 1,
    revisiKeuangan: { komponen: 'TRANSPORT_DARAT', hargaSatuan: '350000.00', alasan: 'Pakai travel, cukup Rp350.000 sekali jalan' },
  },
  {
    status: 'MENUNGGU_KEUANGAN',
    keperluan: 'Pendampingan pelatihan karyawan mitra di Bandung',
    jenis: 'LUAR_KOTA',
    provinsi: 'JAWA BARAT',
    kotaTujuan: 'Bandung',
    berangkat: 6,
    kembali: 7,
    caraBayar: 'UANG_MUKA',
    moda: 'DARAT',
    pmo: 1,
  },
  {
    status: 'DITOLAK',
    keperluan: 'Studi banding layanan pelatihan di Bandung',
    jenis: 'LUAR_KOTA',
    provinsi: 'JAWA BARAT',
    kotaTujuan: 'Bandung',
    berangkat: 4,
    kembali: 5,
    caraBayar: 'UANG_MUKA',
    moda: 'DARAT',
    pmo: 1,
    tolak: 'Tulis hasil yang diharapkan dan siapa yang dikunjungi, lalu ajukan lagi.',
  },
  {
    status: 'DIAJUKAN',
    keperluan: 'Evaluasi program pelatihan bersama UT Yogyakarta',
    jenis: 'LUAR_KOTA',
    provinsi: 'DI YOGYAKARTA',
    kotaTujuan: 'Yogyakarta',
    berangkat: 8,
    kembali: 9,
    caraBayar: 'UANG_MUKA',
    moda: 'PESAWAT',
    bandaraTujuan: 'YOGYAKARTA',
    pmo: 1,
    luar: [{ kategori: 'UT', nama: 'Dewi Lestari', instansi: 'FHISIP', jabatan: 'Dosen', kelas: 'IV' }],
  },
  {
    status: 'DRAFT',
    keperluan: 'Presentasi program pelatihan ke mitra baru di Yogyakarta',
    jenis: 'LUAR_KOTA',
    provinsi: 'DI YOGYAKARTA',
    kotaTujuan: 'Yogyakarta',
    berangkat: 7,
    kembali: 8,
    caraBayar: 'TALANGAN',
    moda: 'PESAWAT',
    bandaraTujuan: 'YOGYAKARTA',
    pmo: 1,
    luar: [{ kategori: 'LUAR', nama: 'Rina Wulandari', instansi: 'Universitas Gadjah Mada', jabatan: 'Peneliti', kelas: 'IV' }],
  },
];

/** Status yang sudah memesan atau memakai dana (disetujui Manager Unit ke atas). */
const PAKAI_DANA = ['MENUNGGU_KEUANGAN', 'MENUNGGU_GM', 'MENUNGGU_PENCAIRAN', 'BERJALAN', 'SPJ_DIAJUKAN', 'SPJ_DIKEMBALIKAN', 'SELESAI'];

const rupiah = (n: number) => `Rp${Math.round(n).toLocaleString('id-ID')}`;

async function main() {
  requireDemoDatabase();
  const sudah = await prisma.perjadin.count({ where: { keperluan: { endsWith: PENANDA } } });
  if (sudah > 0) throw new Berhenti(`Contoh perjalanan dinas sudah ada (${sudah} pengajuan). Tidak diisi ulang.`);
  if ((await prisma.sbmTarif.count()) === 0) throw new Berhenti('Tarif SBM belum diisi. Jalankan dulu: npx tsx prisma/seeds/sbm-perjadin-sync.ts');

  // ---- Akun tiap peran. Akun demo resmi diutamakan.
  const pilih = <T extends { email: string; isDemoData: boolean }>(rows: T[]) =>
    rows.find((u) => u.email.endsWith(DEMO_DOMAIN)) ?? rows.find((u) => u.isDemoData) ?? rows[0] ?? null;
  const akunPeran = async (roleCode: string, businessUnitId?: string) =>
    pilih(await prisma.user.findMany({ where: { roleCode, isActive: true, ...(businessUnitId ? { businessUnitId } : {}) }, orderBy: { email: 'asc' } }));

  const tahun = Number(hariIni.slice(0, 4));
  const staffs = (await prisma.user.findMany({ where: { roleCode: 'STAFF_UNIT', isActive: true, businessUnitId: { not: null } }, orderBy: { email: 'asc' } })).sort(
    (a, b) => Number(b.email.endsWith(DEMO_DOMAIN)) - Number(a.email.endsWith(DEMO_DOMAIN))
  );
  let unit: { staff: (typeof staffs)[number]; manager: NonNullable<Awaited<ReturnType<typeof akunPeran>>>; budgetId: string; lineId: string } | null = null;
  for (const s of staffs) {
    const manager = await akunPeran('UNIT_MANAGER', s.businessUnitId!);
    if (!manager) continue;
    // Tahun DRAUK dihitung seperti di rute perjadin: angka dari kode periode fiskal (FY-2026 jadi 2026).
    const drauk = (
      await prisma.budget.findMany({
        where: { isDrauk: true, businessUnitId: s.businessUnitId!, status: { in: DRAUK_ACTIVE_STATUSES }, lines: { some: { accountCode: AKUN_PERJADIN } } },
        include: { fiscalPeriod: { select: { code: true } }, lines: { where: { accountCode: AKUN_PERJADIN }, orderBy: { allocatedAmount: 'desc' }, take: 1 } },
      })
    ).find((d) => Number(d.fiscalPeriod.code.replace(/\D/g, '')) === tahun);
    if (drauk) {
      unit = { staff: s, manager, budgetId: drauk.id, lineId: drauk.lines[0].id };
      break;
    }
  }
  if (!unit) {
    throw new Berhenti(
      `Belum ada unit yang siap: perlu akun Staf Unit dan Manager Unit di unit yang sama, dengan DRAUK ${tahun} aktif yang punya pos Beban Perjalanan Dinas (${AKUN_PERJADIN}).`
    );
  }
  const fm = await akunPeran('FINANCE_MANAGER');
  const gm = await akunPeran('GM_PMO');
  const bendahara = await akunPeran('BENDAHARA');
  const kurang = [!fm && 'Manager Keuangan', !gm && 'GM PMO', !bendahara && 'Bendahara'].filter(Boolean);
  if (kurang.length) throw new Berhenti(`Belum ada akun aktif untuk: ${kurang.join(', ')}.`);

  // ---- Jalankan API di dalam proses ini. Token dibuat langsung, jadi tidak butuh password akun demo.
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/perjadin`;
  const akun: Record<Peran, { id: string; email: string; fullName: string; roleCode: string; businessUnitId: string | null }> = {
    staff: unit.staff,
    manager: unit.manager,
    fm: fm!,
    gm: gm!,
    bendahara: bendahara!,
  };
  const token = Object.fromEntries(
    Object.entries(akun).map(([k, u]) => [k, signAccessToken({ userId: u.id, email: u.email, fullName: u.fullName, roleCode: u.roleCode, businessUnitId: u.businessUnitId })])
  ) as Record<Peran, string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = async (peran: Peran, method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[peran]}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${path} (${peran}) ${res.status}: ${json.error?.message ?? ''}`);
    return json.data;
  };
  /** Dokumen SPJ wajib (laporan, kuitansi uang muka, rampung, bukti perjalanan) diunggah lewat API lampiran. */
  const unggahDokSpj = async (id: string, caraBayar: string) => {
    const jenis = ['SPJ_LAPORAN', ...(caraBayar === 'UANG_MUKA' ? ['SPJ_KUITANSI'] : []), 'SPJ_RAMPUNG', 'SPJ_DOC'];
    const nama: Record<string, string> = { SPJ_LAPORAN: 'Laporan perjalanan', SPJ_KUITANSI: 'Kuitansi uang muka', SPJ_RAMPUNG: 'Rampung', SPJ_DOC: 'Tiket dan invoice hotel' };
    for (const j of jenis) {
      const res = await fetch(base.replace(/\/perjadin$/, '/reports/attachments'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token.staff}` },
        body: JSON.stringify({ module: 'PERJADIN', entityId: id, documentType: j, fileName: `${nama[j]}.pdf`, dataUrl: pdfContoh(nama[j]) }),
      });
      if (!res.ok) throw new Error(`Unggah ${nama[j]} ${res.status}: ${((await res.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message ?? ''}`);
    }
  };

  try {
    // ---- Pegawai PMO: karyawan yang tertaut ke akun staf, lalu karyawan unitnya, lalu karyawan aktif lain.
    const opsi = await api('staff', 'GET', `/options?businessUnitId=${unit.staff.businessUnitId}`);
    const unitCode = opsi.units.find((u: { id: string }) => u.id === unit!.staff.businessUnitId)?.code;
    const pegawai: string[] = [
      ...new Set([
        ...(opsi.pegawaiSaya ? [opsi.pegawaiSaya] : []),
        ...opsi.pegawai.filter((p: { unit: string | null }) => p.unit === unitCode).map((p: { id: string }) => p.id),
        ...opsi.pegawai.map((p: { id: string }) => p.id),
      ]),
    ];
    if (!pegawai.length) throw new Berhenti('Master Karyawan masih kosong. Isi minimal satu karyawan aktif dulu.');
    const pesertaPmo = (n: number) => pegawai.slice(0, n).map((employeeId, i) => ({ key: `p${i}`, kategori: 'PMO', employeeId }));
    const pesertaLuar = (s: Skenario) => (s.luar ?? []).map((l, i) => ({ key: `l${i}`, kategori: l.kategori, nama: l.nama, instansi: l.instansi, jabatan: l.jabatan }));
    const tujuan = (s: Skenario) => ({ jenis: s.jenis, provinsi: s.provinsi, kotaTujuan: s.kotaTujuan, tanggalBerangkat: tgl(s.berangkat), tanggalKembali: tgl(s.kembali) });
    const moda = (s: Skenario) => ({ moda: s.moda, ...(s.bandaraTujuan ? { bandaraTujuan: s.bandaraTujuan } : {}) });
    /** Rincian dari SBM untuk peserta skenario. Komponen tanpa tarif diisi nilai at cost skenario. */
    const rincian = async (s: Skenario, peserta: { key: string; employeeId?: string; kelas?: Kelas }[]) => {
      const r = await api('manager', 'POST', '/rincian', { ...tujuan(s), ...moda(s), peserta });
      return (r.items as { pesertaKey: string; komponen: string; uraian: string; volume: number; sbmTarifId: string | null; hargaSatuan: string }[]).map((i) => ({
        pesertaId: i.pesertaKey,
        komponen: i.komponen,
        uraian: i.uraian,
        volume: i.volume,
        sbmTarifId: i.sbmTarifId,
        hargaSatuan: Number(i.hargaSatuan) > 0 ? i.hargaSatuan : (s.atCost?.[i.komponen] ?? '100000.00'),
      }));
    };

    // ---- Cek dana, rekening, akun, dan periode sebelum membuat apa pun.
    let butuh = 0;
    for (const s of SKENARIO.filter((x) => PAKAI_DANA.includes(x.status))) {
      const items = await rincian(s, [
        ...pesertaPmo(s.pmo).map((p) => ({ key: p.key, employeeId: p.employeeId })),
        ...(s.luar ?? []).map((l, i) => ({ key: `l${i}`, kelas: l.kelas })),
      ]);
      butuh += items.reduce((sum, i) => sum + Number(i.hargaSatuan) * i.volume, 0);
    }
    const drauk = opsi.drauks.find((d: { budgetId: string }) => d.budgetId === unit!.budgetId);
    const pos = drauk?.lines.find((l: { id: string }) => l.id === unit!.lineId);
    const danaUnit = Number(drauk?.funds.available ?? 0);
    const danaPos = Number(pos?.available ?? 0);
    if (danaUnit < butuh || danaPos < butuh) {
      throw new Berhenti(
        `Dana ${unitCode} belum cukup untuk contoh: butuh ${rupiah(butuh)}, tersedia ${rupiah(danaUnit)} di unit dan ${rupiah(danaPos)} di pos ${pos?.description ?? AKUN_PERJADIN}. ` +
          'Bagi dana block grant ke unit ini lewat Alokasi Dana dan minta Manager Unit menerimanya.'
      );
    }
    const rekening = await prisma.bankAccount.findMany({
      where: { isActive: true, blockGrants: { some: { allocations: { some: { budgetId: unit.budgetId, unitStatus: 'DITERIMA' } } } } },
      orderBy: { code: 'asc' },
    });
    if (!rekening.length) throw new Berhenti(`Belum ada rekening penerima block grant untuk DRAUK ${drauk?.docNumber}.`);
    const akunPerlu = [AKUN_UANG_MUKA, AKUN_PERJADIN, rekening[0].glAccountCode];
    const adaAkun = await prisma.chartOfAccount.findMany({ where: { code: { in: akunPerlu } }, select: { code: true } });
    const akunHilang = akunPerlu.filter((c) => !adaAkun.some((a) => a.code === c));
    if (akunHilang.length) throw new Berhenti(`Kode akun ${akunHilang.join(', ')} belum ada di bagan akun.`);
    const tanggalBayar = [...new Set(SKENARIO.flatMap((s) => [s.cair, s.selesai]).filter((x): x is number => x !== undefined))].map(tgl);
    for (const t of tanggalBayar) {
      const at = new Date(`${t}T00:00:00.000Z`);
      const open = await prisma.fiscalPeriod.findFirst({ where: { startDate: { lte: at }, endDate: { gte: at }, isClosed: false, status: 'OPEN' } });
      if (!open) throw new Berhenti(`Periode akuntansi untuk tanggal ${t} belum terbuka. Buka periodenya dulu.`);
    }

    // ---- Buat tiap skenario lewat alur asli.
    console.log(`Unit ${unitCode}, DRAUK ${drauk.docNumber}, pos ${pos.description}. Dana dipakai contoh sekitar ${rupiah(butuh)}.`);
    for (const s of SKENARIO) {
      const pj = await api('staff', 'POST', '', {
        budgetId: unit.budgetId,
        budgetLineId: unit.lineId,
        ...tujuan(s),
        keperluan: `${s.keperluan} ${PENANDA}`,
        ...(s.output ? { output: s.output } : {}),
        caraBayar: s.caraBayar,
        peserta: [...pesertaPmo(s.pmo), ...pesertaLuar(s)],
      });
      const id: string = pj.id;
      if (s.status !== 'DRAFT') await api('staff', 'POST', `/${id}/submit`);
      if (s.tolak) await api('manager', 'POST', `/${id}/putuskan-unit`, { keputusan: 'TOLAK', note: s.tolak });

      if (PAKAI_DANA.includes(s.status)) {
        // Manager Unit: pilih moda dan kelas peserta luar PMO, susun rincian dari SBM, lalu setujui.
        const detail = await api('manager', 'GET', `/${id}`);
        const kelasLuar = new Map((s.luar ?? []).map((l) => [l.nama, l.kelas]));
        const peserta = detail.peserta as { id: string; nama: string; employeeId: string | null; pihakLuar: boolean }[];
        const items = await rincian(
          s,
          peserta.map((p) => (p.employeeId ? { key: p.id, employeeId: p.employeeId } : { key: p.id, kelas: kelasLuar.get(p.nama) ?? 'IV' }))
        );
        const kelas = peserta.filter((p) => p.pihakLuar).map((p) => ({ pesertaId: p.id, kelas: kelasLuar.get(p.nama) ?? 'IV' }));
        await api('manager', 'POST', `/${id}/putuskan-unit`, { keputusan: 'SETUJU', rincian: { ...moda(s), kelas, items } });
      }
      if (['MENUNGGU_GM', 'MENUNGGU_PENCAIRAN', 'BERJALAN', 'SPJ_DIAJUKAN', 'SPJ_DIKEMBALIKAN', 'SELESAI'].includes(s.status)) {
        if (s.revisiKeuangan) {
          const r = s.revisiKeuangan;
          const detail = await api('fm', 'GET', `/${id}`);
          const revisi = (detail.items as ItemApi[]).map((i) =>
            i.komponen === r.komponen
              ? { id: i.id, volume: r.volume ?? Number(i.volume), hargaSatuan: r.hargaSatuan ?? String(i.hargaSatuan) }
              : { id: i.id, volume: Number(i.volume), hargaSatuan: String(i.hargaSatuan) }
          );
          await api('fm', 'POST', `/${id}/putuskan-keuangan`, { keputusan: 'SETUJU', revisi: { items: revisi, alasan: r.alasan } });
        } else {
          await api('fm', 'POST', `/${id}/putuskan-keuangan`, { keputusan: 'SETUJU' });
        }
      }
      if (['MENUNGGU_PENCAIRAN', 'BERJALAN', 'SPJ_DIAJUKAN', 'SPJ_DIKEMBALIKAN', 'SELESAI'].includes(s.status)) {
        await api('gm', 'POST', `/${id}/putuskan-gm`, { keputusan: 'SETUJU' });
      }
      const nomor = (pj.docNumber as string).replace(/\D/g, '').slice(-4);
      if (s.cair !== undefined) {
        await api('bendahara', 'POST', `/${id}/cair`, {
          tanggal: tgl(s.cair),
          ...(s.caraBayar === 'UANG_MUKA' ? { bankAccountId: rekening[0].id, ref: `TRF-UM-${nomor}` } : {}),
        });
      }
      if (s.spj) {
        const detail = await api('staff', 'GET', `/${id}`);
        const spj = s.spj;
        await unggahDokSpj(id, s.caraBayar);
        await api('staff', 'POST', `/${id}/spj`, {
          laporan: spj.laporan,
          // Realisasi sama dengan yang disahkan, kecuali komponen yang lebih hemat. At cost wajib nomor bukti.
          items: (detail.items as ItemApi[]).map((i, n) => {
            const nilai = spj.hemat?.[i.komponen] ? Math.min(Number(spj.hemat[i.komponen]) * i.volume, i.total) : i.total;
            return { id: i.id, realisasi: nilai.toFixed(2), ...(i.sifat === 'AT_COST' ? { buktiRef: `BKT-${nomor}-${n + 1}` } : {}) };
          }),
        });
        if (s.spjKembali) await api('bendahara', 'POST', `/${id}/spj-kembalikan`, { note: s.spjKembali });
      }
      if (s.selesai !== undefined) {
        const detail = await api('bendahara', 'GET', `/${id}`);
        const selisih = Number(detail.bendahara?.selisih ?? 0);
        await api('bendahara', 'POST', `/${id}/selesaikan`, {
          tanggal: tgl(s.selesai),
          ...(selisih !== 0 ? { bankAccountId: rekening[0].id, ref: selisih > 0 ? `SETOR-SISA-${nomor}` : `TRF-GANTI-${nomor}` } : {}),
        });
      }
      const akhir = await api('bendahara', 'GET', `/${id}`);
      if (akhir.status !== s.status) throw new Error(`${pj.docNumber}: status ${akhir.status}, seharusnya ${s.status}.`);
      console.log(`  ${pj.docNumber}  ${s.status.padEnd(18)} ${s.kotaTujuan}`);
    }
    console.log(`Selesai: ${SKENARIO.length} contoh perjalanan dinas dibuat.`);
  } finally {
    server.close();
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Berhenti ? `Berhenti: ${err.message}` : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
