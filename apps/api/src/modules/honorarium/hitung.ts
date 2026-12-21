import ExcelJS from 'exceljs';
import { toCents, fromCents } from '../../shared/decimal.js';

/**
 * Hitung honorarium bulanan dari tarikan mesin absen (disepakati Syah, 17 Des 2026).
 *
 * - Satu bulan selalu dibagi 30 (pembagiHari). Minimal hadir 20 hari (minHadir).
 *   Kalau hari kerja bulan itu kurang dari 20, minimalnya ikut hari kerja supaya hadir penuh tidak dipotong.
 * - Hadir kurang dari minimal: potongan = (minimal - hadir) x gaji / 30.
 * - Izin, sakit, dan tanpa keterangan (alpa) dihitung tidak hadir. Cuti dan dinas luar tidak memotong.
 * - Karyawan masuk atau keluar di tengah bulan: pro-rata hari kalender aktif / 30, aturan minimal 20 tidak berlaku.
 *   Hari tidak hadir di masa aktif tetap mengurangi.
 * - Scan tidak lengkap tetap hadir, hanya ditandai. Telat dan kurang jam hanya informasi.
 * - Pajak = persen pajak x bruto (gaji - potongan). BPJS bagian karyawan memotong gaji, bagian PMO dibebankan ke pos BPJS.
 *   Iuran BPJS dihitung dari gaji penuh. BPJS Kesehatan dan JP memakai batas upah (Komponen Perhitungan BPJS PMO UTama 2026):
 *   dasarnya gaji, paling tinggi batasUpahKes / batasUpahJp. JHT, JKK, dan JKM tanpa batas.
 *   Khusus BPJS Kesehatan, gaji di bawah UMK Tangerang Selatan dihitung dari UMK (upahMinKes), sesuai simulasi HRD Des 2026.
 * - Semua nominal dibulatkan ke rupiah penuh.
 */

export const ABSEN_MAX_FILE_BYTES = 1024 * 1024;
const MAX_ROWS = 20000;

export interface AbsenRow {
  nama: string;
  tanggal: string; // YYYY-MM-DD
  hari: string;
  jadwal: string;
  jenisHari: string;
  scanMasuk: string;
  scanKeluar: string;
  jamKerja: string;
  telat: number;
  kurangJam: number;
  lebihJam: number;
  tidakMasuk: number;
  tidakSesuaiJadwal: number;
  scanTidakLengkap: number;
  keterangan: string;
}

export interface HonorParam {
  minHadir: number;
  pembagiHari: number;
  pajakPersen: string;
  bpjsKesPmo: string;
  bpjsKesKaryawan: string;
  jhtPmo: string;
  jhtKaryawan: string;
  jpPmo: string;
  jpKaryawan: string;
  jkkJkmPmo: string;
  /** Batas upah rupiah, "0.00" atau kosong = tanpa batas. Pengajuan lama tanpa field ini dihitung tanpa batas. */
  batasUpahKes?: string;
  batasUpahJp?: string;
  /** Batas bawah upah BPJS Kesehatan (UMK Tangsel). Pengajuan lama tanpa field ini dihitung tanpa batas bawah. */
  upahMinKes?: string;
}

export interface HonorEmployee {
  id: string;
  fullName: string;
  absenName: string | null;
  businessUnitId: string | null;
  unitLabel: string;
  jabatan: string;
  kelompok: string;
  gaji: string;
  joinDate: string; // YYYY-MM-DD
  exitDate: string | null;
  ikutBpjs: boolean;
  noKontrak: string | null;
  kontrakAkhir: string | null; // YYYY-MM-DD
}

export interface HonorLineCalc {
  employeeId: string;
  nama: string;
  businessUnitId: string | null;
  unitLabel: string;
  jabatan: string;
  noKontrak: string | null;
  kelompok: string;
  aturan: 'NORMAL' | 'PRORATA';
  gaji: string;
  hariAktif: number;
  hariKerja: number;
  hadir: number;
  izin: number;
  sakit: number;
  cuti: number;
  alpa: number;
  scanTidakLengkap: number;
  telatMenit: number;
  potonganHari: number;
  potongan: string;
  bruto: string;
  pph21: string;
  bpjsKaryawan: string;
  bpjsPmo: string;
  /** Bagian BPJS Kesehatan. BPJS Ketenagakerjaan = total dikurangi bagian ini. */
  bpjsKesKaryawan: string;
  bpjsKesPmo: string;
  bersih: string;
  catatan: string | null;
}

// -------------------------------------------------------------
// Bantuan
// -------------------------------------------------------------
const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
/** Nama dibandingkan tanpa gelar, tanda baca, dan beda huruf besar kecil. */
export const normName = (s: string) =>
  norm(s.split(',')[0])
    .replace(/^(DR|DRS|DRA|IR|H|HJ|PROF)\s+/g, '')
    .replace(/\s+/g, ' ');

/** Bulatkan sen ke rupiah penuh (setengah ke atas). */
export const roundRupiah = (c: bigint) => (c >= 0n ? ((c + 50n) / 100n) * 100n : -((-c + 50n) / 100n) * 100n);
/** Persen dari nominal sen. Persen dalam sen (5% = 500n). */
const pctOf = (base: bigint, pct: bigint) => roundRupiah((base * pct + 5000n) / 10000n);
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const pad = (n: number) => String(n).padStart(2, '0');
export const monthRange = (y: number, m: number) => ({ start: `${y}-${pad(m)}-01`, end: `${y}-${pad(m)}-${pad(daysInMonth(y, m))}` });
const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

function cellValue(v: ExcelJS.CellValue): unknown {
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const o = v as any;
    if ('result' in o) return o.result;
    if ('richText' in o) return (o.richText as { text: string }[]).map((t) => t.text).join('');
    if ('text' in o) return o.text;
    return null;
  }
  return v;
}
const text = (v: unknown) => (v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v)).trim();
const num = (v: unknown) => {
  const n = typeof v === 'number' ? v : Number(text(v).replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};

/** Tanggal dari sel Excel: Date, angka seri Excel, "YYYY-MM-DD", atau "DD/MM/YYYY". */
function dateOf(v: unknown): string | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000).toISOString().slice(0, 10);
  const s = text(v);
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (m) return `${m[3]}-${pad(Number(m[2]))}-${pad(Number(m[1]))}`;
  return null;
}

/** Jam scan: teks "07:41" atau jam Excel (Date 1899-12-30). */
function timeOf(v: unknown): string {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return `${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}`;
  if (typeof v === 'number' && v > 0 && v < 1) {
    const min = Math.round(v * 24 * 60);
    return `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
  }
  return text(v).replace(/^-$/, '');
}

// -------------------------------------------------------------
// Baca file absen
// -------------------------------------------------------------
export interface ParsedAbsen {
  rows: AbsenRow[];
  errors: string[];
}

/**
 * Baca tarikan mesin absen: satu baris per orang per hari, judul kolom Nama, Tanggal, Jenis Hari, Scan Masuk, Scan Keluar.
 * Semua tanggal harus di bulan pengajuan.
 */
export async function parseAbsenXlsx(buf: Buffer, fileName: string, year: number, month: number): Promise<ParsedAbsen> {
  const errors: string[] = [];
  if (buf.length === 0) return { rows: [], errors: [`${fileName}: file kosong.`] };
  if (buf.length > ABSEN_MAX_FILE_BYTES) return { rows: [], errors: [`${fileName}: ukuran file lebih dari 1 MB.`] };
  if (buf[0] !== 0x50 || buf[1] !== 0x4b) return { rows: [], errors: [`${fileName}: bukan file Excel (.xlsx).`] };
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as any);
  } catch {
    return { rows: [], errors: [`${fileName}: file tidak bisa dibaca. Pastikan formatnya Excel (.xlsx).`] };
  }
  const { start, end } = monthRange(year, month);
  for (const ws of wb.worksheets) {
    let headerRow = 0;
    let headers: string[] = [];
    for (let r = 1; r <= Math.min(ws.rowCount, 10); r++) {
      const vals = Array.from(ws.getRow(r).values as ExcelJS.CellValue[], (v) => norm(text(cellValue(v))));
      if (vals.includes('NAMA') && vals.includes('TANGGAL') && vals.includes('JENIS HARI')) {
        headerRow = r;
        headers = vals;
        break;
      }
    }
    if (!headerRow) continue;
    const col = (...names: string[]) => headers.findIndex((h) => names.includes(h));
    const c = {
      nama: col('NAMA'),
      tanggal: col('TANGGAL'),
      hari: col('HARI'),
      jadwal: col('JADWAL'),
      jenisHari: col('JENIS HARI'),
      scanMasuk: col('SCAN MASUK'),
      scanKeluar: col('SCAN KELUAR'),
      jamKerja: col('JAM KERJA'),
      telat: col('TELAT MNT', 'TELAT'),
      kurangJam: col('KURANG JAM MNT', 'KURANG JAM'),
      lebihJam: col('LEBIH JAM MNT', 'LEBIH JAM'),
      tidakMasuk: col('TIDAK MASUK'),
      tidakSesuai: col('TIDAK SESUAI JADWAL'),
      scanTidakLengkap: col('SCAN TIDAK LENGKAP'),
      keterangan: col('KETERANGAN'),
    };
    const missing = [c.scanMasuk < 0 && 'Scan Masuk', c.scanKeluar < 0 && 'Scan Keluar'].filter(Boolean);
    if (missing.length) return { rows: [], errors: [`${fileName}: kolom ${missing.join(', ')} tidak ditemukan.`] };

    const rows: AbsenRow[] = [];
    let outside = 0;
    for (let r = headerRow + 1; r <= ws.rowCount; r++) {
      const v = Array.from(ws.getRow(r).values as ExcelJS.CellValue[], cellValue);
      const get = (i: number) => (i >= 0 ? v[i] : null);
      const nama = text(get(c.nama)).replace(/\s+/g, ' ');
      if (!nama) continue;
      const tanggal = dateOf(get(c.tanggal));
      if (!tanggal) {
        errors.push(`${fileName} baris ${r}: tanggal "${text(get(c.tanggal))}" tidak terbaca.`);
        continue;
      }
      if (tanggal < start || tanggal > end) {
        outside++;
        continue;
      }
      rows.push({
        nama,
        tanggal,
        hari: text(get(c.hari)),
        jadwal: text(get(c.jadwal)),
        jenisHari: text(get(c.jenisHari)),
        scanMasuk: timeOf(get(c.scanMasuk)),
        scanKeluar: timeOf(get(c.scanKeluar)),
        jamKerja: timeOf(get(c.jamKerja)),
        telat: num(get(c.telat)),
        kurangJam: num(get(c.kurangJam)),
        lebihJam: num(get(c.lebihJam)),
        tidakMasuk: num(get(c.tidakMasuk)),
        tidakSesuaiJadwal: num(get(c.tidakSesuai)),
        scanTidakLengkap: num(get(c.scanTidakLengkap)),
        keterangan: text(get(c.keterangan)),
      });
      if (rows.length > MAX_ROWS) return { rows: [], errors: [`${fileName}: lebih dari ${MAX_ROWS} baris.`] };
    }
    if (outside) errors.push(`${fileName}: ${outside} baris bertanggal di luar bulan pengajuan (${start} s.d. ${end}). Pastikan file absen untuk bulan yang benar.`);
    if (rows.length === 0 && !errors.length) errors.push(`${fileName}: tidak ada baris absen.`);
    return { rows, errors };
  }
  return { rows: [], errors: [`${fileName}: judul kolom Nama, Tanggal, dan Jenis Hari tidak ditemukan di 10 baris pertama.`] };
}

// -------------------------------------------------------------
// Rekap dan hitung
// -------------------------------------------------------------
export interface Rekap {
  hariKerja: number;
  hadir: number;
  izin: number;
  sakit: number;
  cuti: number;
  alpa: number;
  scanTidakLengkap: number;
  telatMenit: number;
  hariPertama: string | null;
}

/** Rekap absen satu orang. Hari OFF atau libur tidak dihitung hari kerja. */
export function rekapAbsen(rows: AbsenRow[]): Rekap {
  const r: Rekap = { hariKerja: 0, hadir: 0, izin: 0, sakit: 0, cuti: 0, alpa: 0, scanTidakLengkap: 0, telatMenit: 0, hariPertama: null };
  for (const row of rows) {
    const ket = norm(`${row.keterangan} ${row.jadwal} ${row.jenisHari}`);
    if (!r.hariPertama && ket.includes('HARI PERTAMA')) r.hariPertama = row.tanggal;
    const jenis = norm(row.jenisHari);
    if (jenis === 'OFF' || jenis.includes('LIBUR')) continue;
    r.hariKerja++;
    const masuk = Boolean(row.scanMasuk);
    const keluar = Boolean(row.scanKeluar);
    if (masuk || keluar || /\b(DINAS|TUGAS)\b/.test(ket)) {
      r.hadir++;
      if ((masuk || keluar) && (row.scanTidakLengkap > 0 || masuk !== keluar)) r.scanTidakLengkap++;
      r.telatMenit += row.telat;
    } else if (/\bCUTI\b/.test(ket)) r.cuti++;
    else if (/\bSAKIT\b/.test(ket)) r.sakit++;
    else if (/\bIZIN\b|\bIJIN\b/.test(ket)) r.izin++;
    else r.alpa++;
  }
  return r;
}

const percent = (s: string) => toCents(s);

/** Hitung satu karyawan. */
export function hitungBaris(e: HonorEmployee, rekap: Rekap, param: HonorParam, year: number, month: number): HonorLineCalc {
  const { start, end } = monthRange(year, month);
  const pembagi = BigInt(param.pembagiHari);
  const gaji = toCents(e.gaji);
  const aktifMulai = e.joinDate > start ? e.joinDate : start;
  const aktifSampai = e.exitDate && e.exitDate < end ? e.exitDate : end;
  const prorata = e.joinDate > start || Boolean(e.exitDate && e.exitDate < end);
  const absen = rekap.izin + rekap.sakit + rekap.alpa;
  let hariAktif: number;
  let potonganHari: number;
  let potongan: bigint;
  if (prorata) {
    hariAktif = Math.min(Math.max(dayDiff(aktifMulai, aktifSampai) + 1, 0), param.pembagiHari);
    const dibayar = Math.max(hariAktif - absen, 0);
    potonganHari = param.pembagiHari - dibayar;
    potongan = gaji - roundRupiah((gaji * BigInt(dibayar)) / pembagi);
  } else {
    hariAktif = dayDiff(start, end) + 1;
    const minimal = Math.min(param.minHadir, rekap.hariKerja);
    potonganHari = Math.max(minimal - (rekap.hadir + rekap.cuti), 0);
    potongan = roundRupiah((gaji * BigInt(potonganHari)) / pembagi);
  }
  const bruto = gaji - potongan;
  const pph21 = pctOf(bruto, percent(param.pajakPersen));
  // BPJS Kesehatan dan Ketenagakerjaan dibulatkan masing-masing, totalnya penjumlahan keduanya.
  const capped = (batas?: string) => {
    const b = batas ? toCents(batas) : 0n;
    return b > 0n && gaji > b ? b : gaji;
  };
  const minKes = param.upahMinKes ? toCents(param.upahMinKes) : 0n;
  const dasarKes = capped(param.batasUpahKes) < minKes ? minKes : capped(param.batasUpahKes);
  const dasarJp = capped(param.batasUpahJp);
  const kesKaryawan = e.ikutBpjs ? pctOf(dasarKes, percent(param.bpjsKesKaryawan)) : 0n;
  const tkKaryawan = e.ikutBpjs ? pctOf(gaji, percent(param.jhtKaryawan)) + pctOf(dasarJp, percent(param.jpKaryawan)) : 0n;
  const kesPmo = e.ikutBpjs ? pctOf(dasarKes, percent(param.bpjsKesPmo)) : 0n;
  const tkPmo = e.ikutBpjs ? pctOf(gaji, percent(param.jhtPmo) + percent(param.jkkJkmPmo)) + pctOf(dasarJp, percent(param.jpPmo)) : 0n;
  const bpjsKaryawan = kesKaryawan + tkKaryawan;
  const bpjsPmo = kesPmo + tkPmo;
  const bersih = bruto - pph21 - bpjsKaryawan;
  const notes: string[] = [];
  if (prorata) notes.push(`Pro-rata ${hariAktif} hari aktif (${aktifMulai} s.d. ${aktifSampai}).`);
  if (rekap.scanTidakLengkap) notes.push(`${rekap.scanTidakLengkap} hari scan tidak lengkap.`);
  return {
    employeeId: e.id,
    nama: e.fullName,
    businessUnitId: e.businessUnitId,
    unitLabel: e.unitLabel,
    jabatan: e.jabatan,
    noKontrak: e.noKontrak,
    kelompok: e.kelompok,
    aturan: prorata ? 'PRORATA' : 'NORMAL',
    gaji: fromCents(gaji),
    hariAktif,
    hariKerja: rekap.hariKerja,
    hadir: rekap.hadir,
    izin: rekap.izin,
    sakit: rekap.sakit,
    cuti: rekap.cuti,
    alpa: rekap.alpa,
    scanTidakLengkap: rekap.scanTidakLengkap,
    telatMenit: rekap.telatMenit,
    potonganHari,
    potongan: fromCents(potongan),
    bruto: fromCents(bruto),
    pph21: fromCents(pph21),
    bpjsKaryawan: fromCents(bpjsKaryawan),
    bpjsPmo: fromCents(bpjsPmo),
    bpjsKesKaryawan: fromCents(kesKaryawan),
    bpjsKesPmo: fromCents(kesPmo),
    bersih: fromCents(bersih),
    catatan: notes.length ? notes.join(' ') : null,
  };
}

/** Bersih dihitung ulang setelah Manager Keuangan mengubah PPh 21. */
export function withPph21(line: HonorLineCalc, pph21: string): HonorLineCalc {
  const bersih = toCents(line.bruto) - toCents(pph21) - toCents(line.bpjsKaryawan);
  return { ...line, pph21: fromCents(toCents(pph21)), bersih: fromCents(bersih) };
}

export interface HitungResult {
  lines: HonorLineCalc[];
  errors: string[];
  warnings: string[];
  /** Nama di absen yang belum cocok dengan Master, dengan saran karyawan yang paling mirip. */
  unmatched: { nama: string; saranEmployeeId: string | null }[];
  /** Karyawan aktif yang tidak punya baris absen, calon pasangan nama yang belum cocok. */
  unusedEmployeeIds: string[];
}

/**
 * Cocokkan baris absen dengan Master Karyawan lalu hitung semua karyawan aktif.
 * Nama di absen yang tidak ada di Master menghentikan proses. Karyawan aktif yang tidak ada di absen tidak ikut dihitung.
 */
export function hitungHonorarium(input: { year: number; month: number; employees: HonorEmployee[]; rows: AbsenRow[]; param: HonorParam }): HitungResult {
  const { year, month, employees, rows, param } = input;
  const { start, end } = monthRange(year, month);
  const errors: string[] = [];
  const warnings: string[] = [];

  const byName = new Map<string, HonorEmployee>();
  // Nama yang dipakai dua karyawan hanya jadi masalah kalau nama itu muncul di file absen.
  const bentrok = new Map<string, string>();
  for (const e of employees) {
    for (const n of new Set([e.fullName, e.absenName].filter(Boolean).map((x) => normName(x!)))) {
      const other = byName.get(n);
      if (other && other.id !== e.id) bentrok.set(n, `Nama "${n}" dipakai dua karyawan (${other.fullName} dan ${e.fullName}). Bedakan Nama di Absen di Master Karyawan.`);
      else byName.set(n, e);
    }
  }
  for (const n of new Set(rows.map((r) => normName(r.nama)))) {
    const msg = bentrok.get(n);
    if (msg) errors.push(msg);
  }

  const perEmp = new Map<string, AbsenRow[]>();
  const unknown = new Set<string>();
  const seen = new Set<string>();
  for (const row of rows) {
    const e = byName.get(normName(row.nama));
    if (!e) {
      unknown.add(row.nama);
      continue;
    }
    const key = `${e.id}|${row.tanggal}`;
    if (seen.has(key)) {
      errors.push(`Absen ${row.nama} tanggal ${row.tanggal} muncul lebih dari sekali. Periksa apakah file yang sama diunggah dua kali.`);
      continue;
    }
    seen.add(key);
    perEmp.set(e.id, [...(perEmp.get(e.id) ?? []), row]);
  }
  for (const n of unknown) errors.push(`"${n}" ada di file absen tapi belum cocok dengan Master Karyawan. Pasangkan ke karyawannya, atau minta Manager Keuangan menambahkannya.`);

  const lines: HonorLineCalc[] = [];
  const unusedEmployeeIds: string[] = [];
  for (const e of employees) {
    if (e.joinDate > end || (e.exitDate && e.exitDate < start)) continue;
    const own = perEmp.get(e.id);
    if (!own) {
      unusedEmployeeIds.push(e.id);
      warnings.push(`${e.fullName} aktif di Master tapi tidak ada di file absen, jadi tidak ikut dihitung.`);
      continue;
    }
    if (!e.noKontrak) warnings.push(`${e.fullName} belum punya nomor kontrak di Master Karyawan.`);
    else if (e.kontrakAkhir && e.kontrakAkhir < end) warnings.push(`Kontrak ${e.fullName} (${e.noKontrak}) berakhir ${e.kontrakAkhir}, sebelum akhir bulan ini.`);
    const aktifSampai = e.exitDate && e.exitDate < end ? e.exitDate : end;
    const dalam = own.filter((r) => r.tanggal >= e.joinDate && r.tanggal <= aktifSampai);
    if (dalam.length < own.length) warnings.push(`${e.fullName}: ${own.length - dalam.length} baris absen di luar masa kerja (masuk ${e.joinDate}${e.exitDate ? `, keluar ${e.exitDate}` : ''}) tidak dihitung.`);
    const rekap = rekapAbsen(dalam);
    if (rekap.hariPertama && rekap.hariPertama !== e.joinDate) {
      warnings.push(`${e.fullName}: absen menandai hari pertama masuk ${rekap.hariPertama}, sedangkan tanggal masuk di Master ${e.joinDate}.`);
    }
    if (!(toCents(e.gaji) > 0n)) errors.push(`Gaji ${e.fullName} di Master Karyawan masih kosong.`);
    const line = hitungBaris(e, rekap, param, year, month);
    if (toCents(line.bersih) < 0n) errors.push(`Gaji bersih ${e.fullName} minus. Periksa gaji dan absennya.`);
    lines.push(line);
  }
  if (rows.length && !lines.length && !errors.length) errors.push('Tidak ada karyawan aktif yang cocok dengan file absen.');
  // Saran pasangan hanya kalau yakin: semua kata di nama absen ada di nama Master (singkatan satu huruf boleh,
  // misalnya "Fauzi Ihsan A." untuk "Fauzi Ihsan Anshori"), minimal dua kata sama persis, dan kandidatnya cuma satu.
  // Satu kata yang sama ("Putri", "Dimas") tidak cukup. Kalau ragu, dibiarkan kosong supaya HRD memilih sendiri.
  const tokens = (s: string) => normName(s).split(' ').filter(Boolean);
  const cocok = (absen: string, master: string) => {
    const m = tokens(master);
    let persis = 0;
    for (const w of tokens(absen)) {
      if (m.includes(w)) persis++;
      else if (!(w.length === 1 && m.some((x) => x.startsWith(w)))) return false;
    }
    return persis >= 2;
  };
  const unmatched = [...unknown].map((nama) => {
    const kandidat = unusedEmployeeIds.filter((id) => cocok(nama, employees.find((x) => x.id === id)!.fullName));
    return { nama, saranEmployeeId: kandidat.length === 1 ? kandidat[0] : null };
  });
  return { lines, errors: [...new Set(errors)], warnings, unmatched, unusedEmployeeIds };
}

export function totals(lines: Pick<HonorLineCalc, 'gaji' | 'potongan' | 'bruto' | 'pph21' | 'bpjsKaryawan' | 'bpjsPmo' | 'bersih'>[]) {
  const sum = (k: keyof (typeof lines)[number]) => fromCents(lines.reduce((s, l) => s + toCents(l[k] as string), 0n));
  return {
    totalGaji: sum('gaji'),
    totalPotongan: sum('potongan'),
    totalBruto: sum('bruto'),
    totalPph21: sum('pph21'),
    totalBpjsKaryawan: sum('bpjsKaryawan'),
    totalBpjsPmo: sum('bpjsPmo'),
    totalBersih: sum('bersih'),
  };
}
