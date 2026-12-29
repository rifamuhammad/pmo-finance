/**
 * Data contoh Honorarium di semua status (Draft sampai Selesai), satu sampai dua pengajuan per status, untuk demo dan uji tampilan.
 *
 * Isinya dibuat lewat alur asli: rute API dijalankan di dalam proses ini dengan akun tiap peran, mulai dari rekap absen
 * HRD, usulan Bendahara, verifikasi Manager Keuangan, ACC GM PMO, pembayaran Bendahara, sampai bukti PPh 21 dari Pajak.
 * Jadi pesanan dana, komitmen, realisasi, jurnal, riwayat, dan notifikasinya sama dengan pemakaian biasa.
 * File absen dibuat di sini dengan format tarikan mesin absen, dari karyawan aktif di Master Karyawan.
 *
 * Syarat (dicek dulu sebelum ada data yang dibuat):
 * - Unit KSU (atau BU-PUSAT di database lama) punya DRAUK aktif tahun ini dengan pos honorarium pegawai dan pos BPJS.
 * - Dana block grant yang sudah diterima untuk DRAUK itu, dan sisa pagu kedua posnya, cukup untuk contoh.
 *   Rekening penerima block grant itu aktif (dipakai sebagai rekening bayar).
 * - Ada karyawan aktif di Master Karyawan. Script tidak membuat karyawan.
 * - Ada akun aktif Bendahara, Manager Keuangan, GM PMO, dan Pajak. Rekap dibuat staf KSU, atau Super Admin kalau belum ada.
 * - Periode akuntansi untuk tanggal hari ini terbuka (tanggal bayar dan setor pajak).
 *
 * Satu rekap per bulan. Contoh memakai bulan-bulan sebelum bulan ini yang belum punya honorarium.
 * Kalau bulannya kurang, contoh tambahan (status yang sudah terwakili) tidak dibuat dan disebutkan di keluaran.
 * Tidak mengisi ulang: kalau contoh sudah ada (file absen bernama "Absen contoh ..."), script berhenti.
 *
 * Pakai: npx tsx prisma/seeds/honorarium-demo.ts
 */
import 'dotenv/config';
import { requireDemoDatabase } from './require-demo-db.js';
import type { AddressInfo } from 'node:net';
import ExcelJS from 'exceljs';
import { app } from '../../apps/api/src/app.js';
import { prisma } from '../../apps/api/src/shared/prisma.js';
import { signAccessToken } from '../../apps/api/src/shared/security.js';
import { unitFunds } from '../../apps/api/src/modules/costrequest/flow.js';
import { DRAUK_ACTIVE_STATUSES } from '../../apps/api/src/modules/budget/drauk.js';
import { pdfContoh } from './pdf-contoh.js';

const PENANDA_FILE = 'Absen contoh';
const DEMO_DOMAIN = '@pmoutama.demo.id';
/** Unit pemilik honorarium, sama dengan rute honorarium (BU-PUSAT kode lama KSU). */
const UNIT_HONOR = ['KSU', 'BU-PUSAT'];
const AKUN_UTANG = ['210201010100', '210101010200'];

type Peran = 'hrd' | 'bendahara' | 'fm' | 'gm' | 'pajak';

class Berhenti extends Error {}

const hariIni = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
const rupiah = (n: number) => `Rp${Math.round(n).toLocaleString('id-ID')}`;
const dua = (n: number) => String(n).padStart(2, '0');
const hariDalam = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

// -------------------------------------------------------------
// Skenario: urut dari tahap paling jauh, supaya bulan paling lama yang sudah selesai.
// tambahan: contoh kedua untuk status yang sudah terwakili, dilewati kalau bulannya kurang.
// -------------------------------------------------------------
interface Skenario {
  status: string;
  tambahan?: boolean;
  /** Satu karyawan izin dua hari, lengkap dengan bukti izinnya. */
  izin?: boolean;
  /** Bendahara mengembalikan rekap ke HRD. */
  kembaliHrd?: string;
  /** Manager Keuangan meminta koreksi ke Bendahara. */
  koreksiMk?: string;
  /** GM PMO meminta koreksi ke Bendahara. */
  koreksiGm?: string;
}
const SKENARIO: Skenario[] = [
  { status: 'SELESAI' },
  { status: 'SELESAI', izin: true, tambahan: true },
  { status: 'MENUNGGU_PAJAK' },
  { status: 'MENUNGGU_PEMBAYARAN', izin: true },
  { status: 'MENUNGGU_GM' },
  { status: 'PERLU_KOREKSI', koreksiGm: 'Gaji satu karyawan belum mengikuti kontrak baru, mohon dicek lagi.' },
  { status: 'PERLU_KOREKSI', koreksiMk: 'Pos BPJS bulan ini tolong dicek lagi sebelum disahkan.', tambahan: true },
  { status: 'DIAJUKAN' },
  { status: 'MENUNGGU_USULAN', izin: true },
  { status: 'DIREVISI', izin: true, kembaliHrd: 'Absen tanggal 3 belum lengkap, mohon dicek dan diunggah ulang.' },
  { status: 'DRAFT', izin: true },
];
/** Status yang memakai dana sampai akhir (dipesan, komitmen, atau realisasi). */
const PAKAI_DANA = ['MENUNGGU_GM', 'MENUNGGU_PEMBAYARAN', 'MENUNGGU_PAJAK', 'SELESAI'];
/** Status yang dananya dicek saat diusulkan, tapi tidak dipakai. */
const CEK_DANA = ['DIAJUKAN', 'PERLU_KOREKSI'];

interface Karyawan {
  id: string;
  fullName: string;
  absenName: string | null;
  baseSalary: unknown;
  joinDate: Date;
  ikutBpjs: boolean;
  honorGroup: string;
}
/** Petunjuk pos per kelompok, sama dengan saran pos di rute honorarium (GROUP_HINT). */
const PETUNJUK: Record<string, RegExp> = {
  GM_MANAGER: /GENERAL|MANAGER|MANAGEMENT/i,
  KARYAWAN: /KARYAWAN|PEGAWAI PMO|NON UT/i,
  PEGAWAI_UT: /PEGAWAI UT|PUT PK/i,
};

/** Tarikan mesin absen satu bulan: satu baris per orang per hari, akhir pekan OFF. */
async function fileAbsen(y: number, m: number, orang: Karyawan[], izinId: string | null) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  ws.addRow(['Nama', 'Tanggal', 'Hari', 'Jadwal', 'Jenis Hari', 'Scan Masuk', 'Scan Keluar', 'Jam Kerja', 'Telat (mnt)', 'Kurang Jam (mnt)', 'Lebih Jam (mnt)', 'Tidak Masuk', 'Tidak Sesuai Jadwal', 'Scan Tidak Lengkap', 'Keterangan']);
  for (const k of orang) {
    const nama = k.absenName ?? k.fullName;
    // Karyawan yang masuk di bulan ini mulai tercatat sejak tanggal masuknya.
    const masuk = k.joinDate.getUTCFullYear() === y && k.joinDate.getUTCMonth() + 1 === m ? k.joinDate.getUTCDate() : 1;
    let kerja = 0;
    for (let d = masuk; d <= hariDalam(y, m); d++) {
      const tgl = new Date(Date.UTC(y, m - 1, d));
      if ([0, 6].includes(tgl.getUTCDay())) {
        ws.addRow([nama, tgl, 'Libur', 'OFF', 'OFF', null, null, null, 0, 0, 0, 0, 0, 0, 'Libur sesuai jadwal']);
        continue;
      }
      kerja++;
      if (k.id === izinId && (kerja === 4 || kerja === 5)) ws.addRow([nama, tgl, 'Kerja', 'IZIN', 'IZIN', null, null, null, 0, 0, 0, 1, 0, 0, 'IZIN']);
      else ws.addRow([nama, tgl, 'Kerja', 'OH (08:00-17:00)', 'Kerja', '07:50', '17:10', '9:20', 0, 0, 0, 0, 0, 0, null]);
    }
  }
  return { fileName: `${PENANDA_FILE} ${y}-${dua(m)}.xlsx`, contentBase64: Buffer.from(await wb.xlsx.writeBuffer()).toString('base64') };
}


async function main() {
  requireDemoDatabase();
  const sudah = await prisma.honorariumAbsenFile.count({ where: { fileName: { startsWith: PENANDA_FILE } } });
  if (sudah > 0) throw new Berhenti(`Contoh honorarium sudah ada (${sudah} file absen contoh). Tidak diisi ulang.`);

  // ---- Akun tiap peran. Akun demo resmi diutamakan. Akun sisa tes otomatis (@test.local) tidak pernah dipakai.
  const pilih = <T extends { email: string; isDemoData: boolean }>(rows: T[]) => {
    const nyata = rows.filter((u) => !u.email.endsWith('@test.local'));
    return nyata.find((u) => u.email.endsWith(DEMO_DOMAIN)) ?? nyata.find((u) => u.isDemoData) ?? nyata[0] ?? null;
  };
  const akunPeran = async (roleCode: string) => pilih(await prisma.user.findMany({ where: { roleCode, isActive: true }, orderBy: { email: 'asc' } }));

  const unit = (await prisma.businessUnit.findMany({ where: { code: { in: UNIT_HONOR } } })).sort((a, b) => UNIT_HONOR.indexOf(a.code) - UNIT_HONOR.indexOf(b.code))[0];
  if (!unit) throw new Berhenti(`Unit ${UNIT_HONOR.join(' atau ')} tidak ada.`);
  // Pembuat rekap: staf KSU yang boleh membuat pengajuan, kalau tidak ada Super Admin.
  const peranBuat = (await prisma.role.findMany({ select: { code: true, permissions: true } })).filter((r) => (r.permissions as string[]).includes('costrequest:create')).map((r) => r.code);
  const hrd =
    pilih(await prisma.user.findMany({ where: { isActive: true, businessUnitId: unit.id, roleCode: { in: peranBuat } }, orderBy: { email: 'asc' } })) ?? (await akunPeran('SUPER_ADMIN'));
  const akunLain = { bendahara: await akunPeran('BENDAHARA'), fm: await akunPeran('FINANCE_MANAGER'), gm: await akunPeran('GM_PMO'), pajak: await akunPeran('TAX_OFFICER') };
  const kurangAkun = [!hrd && 'pembuat rekap (staf KSU atau Super Admin)', !akunLain.bendahara && 'Bendahara', !akunLain.fm && 'Manager Keuangan', !akunLain.gm && 'GM PMO', !akunLain.pajak && 'Pajak'].filter(Boolean);
  if (kurangAkun.length) throw new Berhenti(`Belum ada akun aktif untuk: ${kurangAkun.join(', ')}.`);

  // ---- Bulan contoh: sebelum bulan ini, belum punya honorarium.
  const tahun = Number(hariIni.slice(0, 4));
  const bulanIni = Number(hariIni.slice(5, 7));
  const terpakai = new Set((await prisma.honorarium.findMany({ where: { periodYear: tahun }, select: { periodMonth: true } })).map((h) => h.periodMonth));
  const bulan = Array.from({ length: bulanIni - 1 }, (_, i) => i + 1).filter((m) => !terpakai.has(m));
  const karyawanAktif = (await prisma.employee.findMany({ where: { status: 'ACTIVE' }, orderBy: { fullName: 'asc' } })) as unknown as Karyawan[];
  const orangBulan = (m: number) => karyawanAktif.filter((k) => k.joinDate <= new Date(Date.UTC(tahun, m - 1, hariDalam(tahun, m))));
  const bulanAda = bulan.filter((m) => orangBulan(m).length > 0);
  if (!bulanAda.length) throw new Berhenti(`Tidak ada bulan kosong sebelum bulan ini di ${tahun} yang punya karyawan aktif.`);
  // Contoh tambahan dilewati dulu kalau bulannya tidak cukup.
  let dipakai = SKENARIO;
  if (bulanAda.length < SKENARIO.length) {
    const lewat = SKENARIO.filter((s) => s.tambahan).slice(0, SKENARIO.length - bulanAda.length);
    dipakai = SKENARIO.filter((s) => !lewat.includes(s));
    console.log(`Bulan kosong cuma ${bulanAda.length}: ${lewat.length} contoh tambahan tidak dibuat (${lewat.map((s) => s.status).join(', ')}).`);
  }
  if (bulanAda.length < dipakai.length) {
    const lewat = dipakai.slice(bulanAda.length);
    dipakai = dipakai.slice(0, bulanAda.length);
    console.log(`Bulan kosong cuma ${bulanAda.length}: contoh ${lewat.map((s) => s.status).join(', ')} tidak dibuat.`);
  }
  const rencana = dipakai.map((s, i) => ({ ...s, bulan: bulanAda[i] }));

  // ---- DRAUK, pos, dana, rekening, akun, dan periode.
  const drauk = (
    await prisma.budget.findMany({ where: { isDrauk: true, businessUnitId: unit.id, status: { in: DRAUK_ACTIVE_STATUSES } }, include: { fiscalPeriod: { select: { code: true } } } })
  ).find((d) => Number(d.fiscalPeriod.code.replace(/\D/g, '')) === tahun);
  if (!drauk) throw new Berhenti(`DRAUK ${unit.code} tahun ${tahun} belum ada atau belum aktif.`);

  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/honorarium`;
  const akun = { hrd: hrd!, bendahara: akunLain.bendahara!, fm: akunLain.fm!, gm: akunLain.gm!, pajak: akunLain.pajak! };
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

  try {
    // Pos per kelompok karyawan seperti saran untuk Bendahara: yang namanya cocok dengan kelompoknya, lalu sisa pagu terbesar.
    const opsi = await api('bendahara', 'GET', `/opsi?tahun=${tahun}`);
    type Pos = { id: string; description: string; isBpjs: boolean; tersedia: number; accountCode: string | null };
    const posUntuk = (kelompok: string, bpjs: boolean): Pos | undefined => {
      const calon = (opsi.pos as Pos[]).filter((p) => p.isBpjs === bpjs);
      const cocok = calon.filter((p) => PETUNJUK[kelompok]?.test(p.description));
      return (cocok.length ? cocok : calon).sort((a, b) => b.tersedia - a.tersedia)[0];
    };
    const kelompokAda = [...new Set(karyawanAktif.map((k) => k.honorGroup))];
    const posKelompok = new Map(kelompokAda.map((g) => [g, { honor: posUntuk(g, false), bpjs: posUntuk(g, true) }]));
    for (const [g, p] of posKelompok) {
      if (!p.honor || !p.bpjs) throw new Berhenti(`DRAUK ${drauk.docNumber} belum punya ${!p.honor ? 'pos honorarium pegawai' : 'pos BPJS pegawai'} untuk kelompok ${g}.`);
    }

    // Perkiraan kebutuhan per pos: gaji penuh dan iuran BPJS bagian PMO (batas atas, potongan absen diabaikan).
    const s = await prisma.honorariumSetting.findUnique({ where: { id: 'default' } });
    const persen = s ? (Number(s.bpjsKesPmo) + Number(s.jhtPmo) + Number(s.jpPmo) + Number(s.jkkJkmPmo)) / 100 : 0.1024;
    const umk = s ? Number(s.upahMinKes) : 0;
    const perBulan = (m: number) => {
      const per = new Map<string, number>();
      const tambah = (id: string, n: number) => per.set(id, (per.get(id) ?? 0) + n);
      for (const k of orangBulan(m)) {
        const p = posKelompok.get(k.honorGroup)!;
        const gaji = Number(k.baseSalary);
        tambah(p.honor!.id, gaji);
        if (k.ikutBpjs) tambah(p.bpjs!.id, Math.max(gaji, umk) * persen);
      }
      return per;
    };
    // Dana terpakai oleh status yang memakai dana, ditambah satu bulan yang hanya dicek saat diusulkan.
    const butuh = new Map<string, number>();
    for (const r of rencana.filter((x) => PAKAI_DANA.includes(x.status))) for (const [id, n] of perBulan(r.bulan)) butuh.set(id, (butuh.get(id) ?? 0) + n);
    const cek = rencana.filter((x) => CEK_DANA.includes(x.status)).map((x) => perBulan(x.bulan));
    const total = (m: Map<string, number>) => [...m.values()].reduce((t, n) => t + n, 0);
    const puncak = cek.sort((a, b) => total(b) - total(a))[0] ?? new Map<string, number>();
    for (const [id, n] of puncak) butuh.set(id, (butuh.get(id) ?? 0) + n);
    const danaUnit = Number((await unitFunds(prisma, drauk.id)).available) / 100;
    const masalah: string[] = [];
    if (danaUnit < total(butuh)) masalah.push(`dana block grant DRAUK ${drauk.docNumber} tersedia ${rupiah(danaUnit)}, perlu sekitar ${rupiah(total(butuh))}`);
    for (const [id, n] of butuh) {
      const p = (opsi.pos as Pos[]).find((x) => x.id === id)!;
      if (p.tersedia < n) masalah.push(`sisa pagu "${p.description}" ${rupiah(p.tersedia)}, perlu sekitar ${rupiah(n)}`);
    }
    if (masalah.length) throw new Berhenti(`Dana belum cukup untuk contoh: ${masalah.join('; ')}. Bagi dana lewat Alokasi Dana, lalu Manager Unit menerimanya.`);

    const rekening = await prisma.bankAccount.findFirst({
      where: { isActive: true, blockGrants: { some: { allocations: { some: { budgetId: drauk.id, unitStatus: 'DITERIMA' } } } } },
      orderBy: { code: 'asc' },
    });
    if (!rekening) throw new Berhenti(`Belum ada rekening penerima block grant untuk DRAUK ${drauk.docNumber}.`);
    const posDipakai = [...posKelompok.values()].flatMap((p) => [p.honor!, p.bpjs!]);
    const akunPerlu = [...new Set([...posDipakai.map((p) => p.accountCode), rekening.glAccountCode, ...AKUN_UTANG].filter((x): x is string => Boolean(x)))];
    const adaAkun = await prisma.chartOfAccount.findMany({ where: { code: { in: akunPerlu } }, select: { code: true } });
    const akunHilang = akunPerlu.filter((c) => !adaAkun.some((a) => a.code === c));
    if (akunHilang.length) throw new Berhenti(`Kode akun ${akunHilang.join(', ')} belum ada di bagan akun.`);
    if (rencana.some((r) => ['MENUNGGU_PAJAK', 'SELESAI'].includes(r.status))) {
      const at = new Date(`${hariIni}T00:00:00.000Z`);
      const open = await prisma.fiscalPeriod.findFirst({ where: { startDate: { lte: at }, endDate: { gte: at }, isClosed: false, status: 'OPEN' } });
      if (!open) throw new Berhenti(`Periode akuntansi untuk tanggal ${hariIni} belum terbuka. Buka periodenya dulu.`);
    }

    // ---- Buat tiap skenario lewat alur asli.
    const namaPos = [...new Set(posDipakai.map((p) => `"${p.description}"`))].join(', ');
    console.log(`Unit ${unit.code}, DRAUK ${drauk.docNumber}. Pos ${namaPos}, rekening ${rekening.code}. Rekap dibuat ${akun.hrd.fullName}.`);
    let urut = 0;
    for (const r of rencana) {
      urut++;
      const orang = orangBulan(r.bulan);
      const izin = r.izin ? orang[urut % orang.length] : null;
      const h = await api('hrd', 'POST', '', { periodYear: tahun, periodMonth: r.bulan, files: [await fileAbsen(tahun, r.bulan, orang, izin?.id ?? null)] });
      const id: string = h.id;
      if (izin) {
        await api('hrd', 'POST', `/${id}/bukti`, { employeeId: izin.id, jenis: 'IZIN', fileName: `Surat izin ${izin.fullName.replace(/,.*$/, '')}.pdf`, dataUrl: pdfContoh('Surat Izin', [izin.fullName]) });
      }
      if (r.status !== 'DRAFT') await api('hrd', 'POST', `/${id}/ajukan`, {});
      if (r.kembaliHrd) await api('bendahara', 'POST', `/${id}/kembalikan`, { catatan: r.kembaliHrd });

      if (['DIAJUKAN', 'PERLU_KOREKSI', ...PAKAI_DANA].includes(r.status)) {
        const d = await api('bendahara', 'GET', `/${id}`);
        const pembebanan = (d.usulan.combos as { unitId: string; kelompok: string }[]).map((c) => {
          const p = posKelompok.get(c.kelompok) ?? posKelompok.values().next().value!;
          return { unitId: c.unitId, kelompok: c.kelompok, honorLineId: p.honor!.id, bpjsLineId: p.bpjs!.id };
        });
        await api('bendahara', 'POST', `/${id}/usulkan`, { pembebanan });
      }
      if (r.koreksiMk) await api('fm', 'POST', `/${id}/verifikasi`, { keputusan: 'REVISI', catatan: r.koreksiMk });
      if (r.koreksiGm || PAKAI_DANA.includes(r.status)) await api('fm', 'POST', `/${id}/verifikasi`, { keputusan: 'SETUJUI' });
      if (r.koreksiGm) await api('gm', 'POST', `/${id}/sahkan`, { keputusan: 'KOREKSI', catatan: r.koreksiGm });
      if (['MENUNGGU_PEMBAYARAN', 'MENUNGGU_PAJAK', 'SELESAI'].includes(r.status)) await api('gm', 'POST', `/${id}/sahkan`, { keputusan: 'SAHKAN' });
      if (['MENUNGGU_PAJAK', 'SELESAI'].includes(r.status)) {
        const d = await api('bendahara', 'GET', `/${id}`);
        await api('bendahara', 'POST', `/${id}/bayar`, { bankAccountId: rekening.id, paidAt: hariIni, paymentRef: `BKK-HNR-${tahun}${dua(r.bulan)}`, amount: Number(d.totalBersih).toFixed(2) });
      }
      if (r.status === 'SELESAI') {
        await api('pajak', 'POST', `/${id}/pajak`, { tanggalSetor: hariIni, ntpn: `NT${tahun}${dua(r.bulan)}CNTH${dua(urut)}00`, nomorBuktiPotong: `BP-21-${tahun}${dua(r.bulan)}` });
      }
      const akhir = await api('bendahara', 'GET', `/${id}`);
      if (akhir.status !== r.status) throw new Error(`${akhir.docNumber}: status ${akhir.status}, seharusnya ${r.status}.`);
      console.log(`  ${akhir.docNumber}  ${r.status.padEnd(20)} ${orang.length} karyawan${izin ? `, izin: ${izin.fullName}` : ''}`);
    }
    console.log(`Selesai: ${rencana.length} contoh honorarium dibuat.`);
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
