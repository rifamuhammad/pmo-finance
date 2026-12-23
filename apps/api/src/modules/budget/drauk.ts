import { Router } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { buildDraukTemplate } from './draukTemplate.js';
import { BULAN, TW_LABEL, TW_MONTHS, UNIT_TEMPLATE_LABEL } from './draukConstants.js';

export { BULAN, TW_LABEL, TW_MONTHS, UNIT_TEMPLATE_LABEL };

/**
 * FIN-24: DRAUK (draft rencana anggaran keuangan) unit per tahun anggaran.
 * Bendahara mengimpor Excel DRAUK. Satu unit = satu dokumen anggaran `DRAUK-<tahun>-<kode unit>` berstatus
 * Disetujui, dan pos-posnya menjadi mata anggaran unit.
 *
 * Bentuk file yang diterima, kolom dicari dari judulnya:
 * - Template DRAUK: 40 kolom laporan RKATU e-Budgeting, ditambah Unit PMO dan Prognosis Januari-Desember.
 *   Ekspor RKATU dari e-Budgeting juga bisa langsung diimpor (unit dipilih untuk seluruh file).
 * - Tabel Semula-Menjadi lama (ada kolom No. dan Jumlah Pagu Semula).
 *
 * Prognosis (rencana per waktu) dibaca dengan urutan:
 * 1. Prognosis Januari-Desember (rupiah). Totalnya harus sama dengan Jumlah. TW dihitung dari bulan.
 * 2. Prognosis TW I-IV (rupiah). Totalnya harus sama dengan Jumlah. Rincian bulan tidak diketahui.
 * 3. File lama dengan centang bulan 1-12: Jumlah dibagi rata ke bulan yang dicentang.
 * Kolom Realisasi di file tidak dibaca. Realisasi dihitung aplikasi dari pembayaran yang dicatat Bendahara.
 *
 * Nominal dihitung dari volume x harga satuan. Aplikasi tidak mengisi harga yang kosong:
 * pos tanpa harga tetap masuk dengan pagu 0 dan ditandai, supaya Bendahara melengkapinya.
 */
export const draukRouter = Router();

export const FUND_SOURCE_CODE = 'FS-BLOCK-GRANT';
export const DRAUK_ACTIVE_STATUSES = ['APPROVED', 'REVISED'];
/** Batas ukuran file impor. Body JSON berisi base64, jadi harus tetap di bawah batas 5 MB express.json. */
export const DRAUK_MAX_FILE_BYTES = 3 * 1024 * 1024;

// Nama unit di kolom unit file DRAUK, dipetakan ke kode unit bisnis di aplikasi (kode pertama yang ada dipakai).
const UNIT_ALIASES: Record<string, string[]> = {
  'IT SOLUTION': ['BU-ITS'],
  IT: ['BU-ITS'],
  ITS: ['BU-ITS'],
  KLINIK: ['BU-KLINIK'],
  'KLINIK PRATAMA': ['BU-KLINIK'],
  MICE: ['BU-MICE'],
  TCI: ['BU-TCI'],
  'KEUANGAN SEKRETARIAT UMUM': ['KSU', 'BU-PUSAT'],
  KSU: ['KSU', 'BU-PUSAT'],
  'KEUANGAN DAN UMUM': ['KSU', 'BU-PUSAT'],
  'KEUANGAN & UMUM': ['KSU', 'BU-PUSAT'],
  'OPERASIONAL, MANAJEMEN, KEUANGAN & UMUM': ['KSU', 'BU-PUSAT'],
  'SEKRETARIAT KEUANGAN UMUM': ['KSU', 'BU-PUSAT'],
  'SEKRETARIAT KEUANGAN DAN UMUM': ['KSU', 'BU-PUSAT'],
  // Nama lama di RKATU e-Budgeting untuk pos di luar unit bisnis. Sekarang ditulis "PMO UTama Sekretariat Keuangan Umum".
  'NON OPERATIONAL': ['KSU', 'BU-PUSAT'],
  'NON OPERASIONAL': ['KSU', 'BU-PUSAT'],
};
/** Sub Kegiatan Unit PMO di ekspor RKATU UT: "PMO UTama IT Solution", "PMO UTama Klinik", dan seterusnya. */
const PMO_SUB = /^PMO\s*UTAMA\b\s*/i;
const ROMAN = ['I', 'II', 'III', 'IV'];
// Judul kolom centang bulan di file lama.
const MONTH_CHECK_HEADERS = [
  ['JAN', 'JANUARI'],
  ['FEB', 'FEBRUARI'],
  ['MAR', 'MARET'],
  ['APR', 'APRIL'],
  ['MEI'],
  ['JUN', 'JUNI'],
  ['JUL', 'JULI'],
  ['AGU', 'AGS', 'AGT', 'AGUSTUS'],
  ['SEP', 'SEPTEMBER'],
  ['OKT', 'OKTOBER'],
  ['NOV', 'NOVEMBER'],
  ['DES', 'DESEMBER'],
];

/** Jumlah per triwulan dari 12 angka bulanan. */
export function triwulanDariBulan(monthCents: bigint[]): bigint[] {
  return TW_MONTHS.map((q) => q.reduce((s, m) => s + (monthCents[m - 1] ?? 0n), 0n));
}

/**
 * Membagi pagu (dalam sen) rata ke bulan pelaksanaan. Tiap bulan dibulatkan ke bawah ke rupiah penuh,
 * sisa pembulatan masuk ke bulan pelaksanaan terakhir. Hasilnya selalu berjumlah sama dengan pagu.
 */
export function splitPerBulan(paguCents: bigint, months: number[]): bigint[] {
  const uniq = [...new Set(months)].filter((m) => m >= 1 && m <= 12).sort((a, b) => a - b);
  const out = Array.from({ length: 12 }, () => 0n);
  if (uniq.length === 0) return out;
  const each = (paguCents / BigInt(uniq.length) / 100n) * 100n;
  for (const m of uniq) out[m - 1] = each;
  out[uniq[uniq.length - 1] - 1] += paguCents - each * BigInt(uniq.length);
  return out;
}

/** Pembagian per triwulan dari bulan pelaksanaan (rata per bulan, lalu dijumlah per triwulan). */
export function splitPerTriwulan(paguCents: bigint, months: number[]): bigint[] {
  return triwulanDariBulan(splitPerBulan(paguCents, months));
}

export interface DraukIssue {
  rowNumber: number;
  column: string | null;
  message: string;
}

export interface DraukLine {
  rowNumber: number;
  unitLabel: string;
  businessUnitId: string | null;
  kodeProgramSastra: string;
  programSastra: string;
  kodeIkps: string;
  namaIkps: string;
  kegiatanUnit: string;
  kegiatanUnit2: string;
  activityCode: string;
  activityName: string;
  kodeSubKegiatan: string;
  subActivity: string;
  kodeDetil: string;
  jumlahRevisi: number | null;
  description: string;
  kelompokPagu: string;
  fte: string;
  basCode: string;
  accountCode: string;
  accountName: string;
  statusBarjas: string;
  sumberDana: string;
  detailSumberDana: string;
  vols: { vol: number; sat: string }[];
  totalVolume: number;
  unitPrice: number;
  semulaCents: bigint;
  menjadiCents: bigint;
  paguCents: bigint;
  /** Bulan yang punya prognosis lebih dari 0. */
  months: number[];
  /** Prognosis per bulan dalam sen. Null kalau file hanya berisi Prognosis TW atau tidak punya prognosis. */
  monthCents: bigint[] | null;
  /** Prognosis per triwulan dalam sen. Null kalau file tidak punya kolom prognosis sama sekali. */
  twCents: bigint[] | null;
  twSource: 'BULAN' | 'TW' | 'CENTANG' | null;
}

export interface ParsedDrauk {
  sheetName: string;
  /**
   * TEMPLATE: template lama 40 kolom ekspor e-Budgeting. SEMULA_MENJADI: format revisi lama.
   * RKATU_KAK: template sekarang (RKATU PMO hasil mapping COA dari KAK), 11 kolom, pagu = jumlah Prognosis TW I-IV.
   */
  format: 'TEMPLATE' | 'SEMULA_MENJADI' | 'RKATU_KAK';
  hasUnitColumn: boolean;
  /**
   * File ekspor RKATU tanpa kolom Unit PMO: unit dibaca dari Sub Kegiatan Unit "PMO UTama ...",
   * dan baris unit UT lain (bukan PMO UTama) dilewati.
   */
  unitFromSubKegiatan: boolean;
  /** Jumlah baris unit UT lain yang dilewati. */
  skippedRows: number;
  /** File punya kolom prognosis: Prognosis Januari-Desember, Prognosis TW I-IV, atau centang bulan. */
  hasTriwulan: boolean;
  lines: DraukLine[];
  errors: DraukIssue[];
}

function cellValue(v: ExcelJS.CellValue): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') {
    if (v instanceof Date) return v;
    const o = v as any;
    if ('result' in o) return o.result ?? null;
    if ('formula' in o || 'sharedFormula' in o) return null;
    if ('richText' in o) return (o.richText as { text: string }[]).map((t) => t.text).join('');
    if ('text' in o) return o.text;
  }
  return v;
}
const text = (v: unknown) => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim());
function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const plain = String(v).trim();
  if (/^-?\d+(\.\d+)?$/.test(plain)) return Number(plain);
  // Format Indonesia: titik pemisah ribuan, koma desimal. Selain angka, tanda, titik, koma, Rp, dan spasi berarti bukan angka.
  if (!/^-?\s*(Rp\.?)?\s*[\d.,\s]+$/i.test(plain)) return null;
  const s = plain.replace(/[^0-9,.-]/g, '').replace(/\./g, '').replace(',', '.');
  if (!s || s === '-') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
const norm = (s: string) => s.toUpperCase().replace(/\s+/g, ' ').trim();
const rp = (cents: bigint) => `Rp ${Number(fromCents(cents)).toLocaleString('id-ID', { maximumFractionDigits: 2 })}`;
function isChecked(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = norm(text(v));
  return s !== '' && !['0', '-', 'TIDAK', 'FALSE', 'N'].includes(s);
}
const twRange = (i: number) => `${BULAN[i * 3]}-${BULAN[i * 3 + 2]}`;

/** Membaca file Excel DRAUK. Kolom dicari dari judul kolom, bukan posisi tetap. */
export async function parseDraukXlsx(
  buf: Buffer,
  units: { id: string; code: string; name: string }[]
): Promise<ParsedDrauk> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as any);
  } catch {
    throw new AppError(400, 'INVALID_FILE', 'File tidak bisa dibaca. Pastikan formatnya Excel (.xlsx).');
  }

  for (const ws of wb.worksheets) {
    let headerRow = 0;
    let headers: string[] = [];
    for (let r = 1; r <= Math.min(ws.rowCount, 15); r++) {
      const vals = (ws.getRow(r).values as ExcelJS.CellValue[]).map((v) => norm(text(cellValue(v))));
      // Template lama punya Kelompok Pagu; template RKATU KAK cukup Detil dan Prognosis TW.
      if (vals.includes('DETIL') && (vals.includes('KELOMPOK PAGU') || vals.includes('PROGNOSIS TW I'))) {
        headerRow = r;
        headers = Array.from(vals, (h) => h ?? '');
        break;
      }
    }
    if (!headerRow) continue;

    const first = (names: string[], from = 0) => headers.findIndex((h, i) => i >= from && names.includes(h));
    const startsWith = (prefix: string) => headers.findIndex((h) => h.startsWith(prefix));
    const all = (name: string, from = 0, to = headers.length) =>
      headers.map((h, i) => (h === name && i >= from && i < to ? i : -1)).filter((i) => i >= 0);

    const semulaEnd = first(['JUMLAH PAGU SEMULA']);
    const kegiatanUnitCols = all('KEGIATAN UNIT');
    const col = {
      no: first(['NO.', 'NO']),
      kodeProgram: startsWith('KODE DOKUMEN PROGRAM SASTRA'),
      program: startsWith('PROGRAM SASTRA'),
      kodeIkps: headers.findIndex((h) => h === 'KODE IKPS' || h.startsWith('KODE DOKUMEN INDIKATOR KINERJA PROGRAM STRATEGIS')),
      namaIkps: headers.findIndex((h) => h === 'IKPS' || h.startsWith('INDIKATOR KINERJA PROGRAM STRATEGIS')),
      kegiatanUnit: kegiatanUnitCols[0] ?? -1,
      kegiatanUnit2: kegiatanUnitCols[1] ?? -1,
      kodeStandar: first(['KODE STANDAR KEGIATAN']),
      standar: first(['STANDAR KEGIATAN']),
      unit: headers.findIndex((h, i) => ['PMO', 'UNIT', 'UNIT PMO'].includes(h) && (semulaEnd < 0 || i < semulaEnd)),
      kodeSub: first(['KODE SUB KEGIATAN UNIT']),
      sub: first(['SUB KEGIATAN UNIT', 'SUB KEGIATAN']),
      kodeDetil: first(['KODE DETIL']),
      jumlahRevisi: first(['JUMLAH REVISI']),
      fte: first(['FTE']),
      detil: first(['DETIL']),
      kelompok: first(['KELOMPOK PAGU']),
      bas: first(['BAS/AKUN', 'BAS']),
      coa: first(['COA']),
      namaCoa: first(['NAMA COA']),
      statusBarjas: first(['STATUS BARJAS']),
      sumberDana: first(['SUMBER DANA']),
      detailSumberDana: first(['DETAIL SUMBER DANA']),
      harga: first(['HARGA SATUAN', 'SATUAN HARGA']),
      jumlah: semulaEnd >= 0 ? semulaEnd : first(['JUMLAH']),
      harga2: first(['HARGA SATUAN 2']),
    };
    // Format lama memakai judul "vol" berulang, template memakai "Volume 1" sampai "Volume 4". Satuan ada di kolom sesudahnya.
    let vols = all('VOL', 0, semulaEnd < 0 ? headers.length : semulaEnd).slice(0, 4);
    if (vols.length === 0) vols = [1, 2, 3, 4].map((k) => first([`VOLUME ${k}`])).filter((i) => i >= 0);
    const vols2 = all('VOL 2').slice(0, 4);
    const twCols = ROMAN.map((r) => first([`PROGNOSIS TW ${r}`, `TW ${r}`, `TRIWULAN ${r}`, `PROGNOSIS TRIWULAN ${r}`]));
    const hasTwCols = twCols.every((i) => i >= 0);
    const monthAmtCols = BULAN.map((b, i) => first([`PROGNOSIS ${norm(b)}`, ...MONTH_CHECK_HEADERS[i].map((h) => `PROGNOSIS ${h}`)]));
    const hasMonthAmt = monthAmtCols.every((i) => i >= 0);
    const monthCheckCols = MONTH_CHECK_HEADERS.map((names, i) => first([String(i + 1), ...names], col.detil));
    const hasMonthChecks = monthCheckCols.every((i) => i >= 0);

    // Template RKATU KAK: tanpa Volume dan Jumlah. Pagu baris = jumlah Prognosis TW I-IV, Harga Satuan hanya keterangan.
    const kak = vols.length === 0 && col.jumlah < 0 && hasTwCols;
    const missing = kak
      ? []
      : [col.harga < 0 && 'Satuan Harga', vols.length === 0 && 'Volume 1'].filter(Boolean);
    if (missing.length) {
      throw new AppError(
        400,
        'INVALID_DRAUK_FORMAT',
        `Sheet "${ws.name}" tidak sesuai format DRAUK. Kolom yang belum ada: ${missing.join(', ')}. Pakai template dari tombol Unduh Template.`
      );
    }

    const unitByAlias = (label: string) => {
      const key = norm(label);
      if (!key) return null;
      for (const code of UNIT_ALIASES[key] ?? []) {
        const u = units.find((x) => x.code === code);
        if (u) return u;
      }
      return units.find((u) => norm(u.code) === key || norm(u.name) === key) ?? null;
    };
    const knownUnitLabels = [...new Set(units.map((u) => UNIT_TEMPLATE_LABEL[u.code] ?? u.name))].join(', ');

    // Ekspor RKATU mentah tidak punya kolom Unit PMO dan bisa berisi semua unit UT.
    let fromSub = false;
    if (col.unit < 0 && col.sub >= 0) {
      for (let r = headerRow + 1; r <= ws.rowCount && !fromSub; r++) {
        const v = ws.getRow(r).values as ExcelJS.CellValue[];
        fromSub = PMO_SUB.test(text(cellValue(v[col.sub])));
      }
    }
    let skippedRows = 0;

    const lines: DraukLine[] = [];
    const errors: DraukIssue[] = [];
    const kodeDetilRow = new Map<string, number>();
    for (let r = headerRow + 1; r <= ws.rowCount; r++) {
      const v = ws.getRow(r).values as ExcelJS.CellValue[];
      const get = (i: number) => (i >= 0 ? cellValue(v[i]) : null);
      const detilText = text(get(col.detil));
      const subText = text(get(col.sub));
      const unitLabel = col.unit >= 0 ? text(get(col.unit)) : '';

      // Format lama: baris rincian ditandai nomor urut. Template: baris rincian adalah baris yang punya Detil.
      if (col.no >= 0) {
        const no = num(get(col.no));
        if (no === null || !Number.isInteger(no)) continue;
      } else {
        if (!detilText) {
          const hasMoney = text(get(col.harga)) !== '' || (col.jumlah >= 0 && text(get(col.jumlah)) !== '');
          // Baris kosong, judul kelompok, atau subtotal dilewati. Baris berisi harga tanpa Detil dilaporkan.
          if (hasMoney && subText && !/^(SUB ?TOTAL|TOTAL|JUMLAH)\b/i.test(subText) && !/^(SUB ?TOTAL|TOTAL)/i.test(unitLabel)) {
            errors.push({ rowNumber: r, column: 'Detil', message: 'Detil kosong. Isi nama rincian belanja.' });
          }
          continue;
        }
        if (/^(SUB ?TOTAL|TOTAL)\b/i.test(detilText)) continue;
      }
      if (fromSub && !PMO_SUB.test(subText)) {
        skippedRows++;
        continue;
      }

      const err = (column: string, message: string) => errors.push({ rowNumber: r, column, message });
      /** Angka di sel. undefined = sel kosong. Isi yang bukan angka dicatat sebagai error dan dianggap kosong. */
      const readNum = (i: number, label: string): number | undefined => {
        const raw = get(i);
        if (raw === null || text(raw) === '') return undefined;
        const n = num(raw);
        if (n === null) {
          err(label, `${label} harus berisi angka, bukan "${text(raw).slice(0, 40)}".`);
          return undefined;
        }
        return n;
      };

      if (!detilText && !subText) err('Detil', 'Detil kosong. Isi nama rincian belanja.');

      const readVols = (idxs: number[], prefix: string) =>
        idxs.map((i, k) => {
          const label = `${prefix} ${k + 1}`;
          const n = readNum(i, label);
          // Volume 0 dipakai RKATU untuk pos yang dinolkan, jadi boleh. Yang ditolak hanya minus.
          if (n !== undefined && n < 0) err(label, `${label} tidak boleh minus.`);
          // Volume minus dianggap 1 supaya tidak memunculkan error lanjutan di Jumlah dan prognosis.
          return { vol: n === undefined || n < 0 ? 1 : n, sat: text(get(i + 1)) };
        });
      // Error di volume, harga, atau Jumlah sudah cukup; prognosis baris itu tidak dibandingkan lagi supaya tidak muncul error ganda.
      const nominalStart = errors.length;
      if (kak) {
        const twNum = twCols.map((c, i) => {
          const n = readNum(c, TW_LABEL[i]) ?? 0;
          if (n < 0) err(TW_LABEL[i], `${TW_LABEL[i]} tidak boleh minus.`);
          return toCents(n < 0 ? 0 : n);
        });
        const pagu = twNum.reduce((a, c) => a + c, 0n);
        if (pagu === 0n && errors.length === nominalStart) err('Prognosis TW', 'Prognosis TW I sampai IV masih kosong. Isi rupiah per triwulan.');
        const subUnitLabelKak = fromSub ? subText.replace(PMO_SUB, '') : '';
        const unitKak = unitLabel ? unitByAlias(unitLabel) : fromSub ? unitByAlias(subUnitLabelKak) : null;
        if (unitLabel && !unitKak) err('Unit PMO', `Unit "${unitLabel}" tidak dikenal. Pakai salah satu: ${knownUnitLabels}.`);
        if (fromSub && !unitKak) err('Sub Kegiatan Unit', `Sub Kegiatan "${subText.slice(0, 60)}" belum dikenali sebagai unit PMO. Contoh yang dikenal: PMO UTama IT Solution, PMO UTama Sekretariat Keuangan Umum.`);
        const coaRawKak = text(get(col.coa));
        const coaDigitsKak = coaRawKak.replace(/\D/g, '');
        if (coaRawKak && coaDigitsKak.length < 6) err('COA', `COA "${coaRawKak.slice(0, 30)}" tidak valid. Isi kode akun angka, contoh 520901050100.`);
        const harga = num(get(col.harga));
        lines.push({
          rowNumber: r,
          unitLabel: unitLabel || subUnitLabelKak,
          businessUnitId: unitKak?.id ?? null,
          kodeProgramSastra: '',
          programSastra: '',
          kodeIkps: text(get(col.kodeIkps)),
          namaIkps: '',
          kegiatanUnit: '',
          kegiatanUnit2: '',
          activityCode: '',
          activityName: '',
          kodeSubKegiatan: '',
          subActivity: subText,
          kodeDetil: '',
          jumlahRevisi: null,
          description: detilText || subText || `Pos baris ${r}`,
          kelompokPagu: '',
          fte: '',
          basCode: '',
          accountCode: coaDigitsKak.length >= 6 ? coaDigitsKak : '',
          accountName: text(get(col.namaCoa)),
          statusBarjas: '',
          sumberDana: '',
          detailSumberDana: '',
          // Harga Satuan di template ini rata-rata per bulan, jadi volume dihitung dari pagu (jumlah bulan pelaksanaan).
          vols: [{ vol: harga && harga > 0 ? Math.round((Number(pagu) / 100 / harga) * 100) / 100 : 1, sat: harga && harga > 0 ? 'bulan' : '' }],
          totalVolume: harga && harga > 0 ? Math.round((Number(pagu) / 100 / harga) * 100) / 100 : 1,
          unitPrice: harga && harga > 0 ? harga : Number(pagu) / 100,
          semulaCents: pagu,
          menjadiCents: 0n,
          paguCents: pagu,
          months: [],
          monthCents: null,
          twCents: twNum,
          twSource: 'TW',
        });
        continue;
      }
      const semulaVols = readVols(vols, 'Volume');
      const totalVolume = semulaVols.reduce((p, x) => p * x.vol, 1);

      const hargaLabel = semulaEnd >= 0 ? 'Harga Satuan' : 'Satuan Harga';
      let harga = readNum(col.harga, hargaLabel) ?? 0;
      if (harga < 0) {
        err(hargaLabel, `${hargaLabel} tidak boleh minus.`);
        harga = 0;
      }
      const jumlahLabel = semulaEnd >= 0 ? 'Jumlah Pagu Semula' : 'Jumlah';
      const jumlah = col.jumlah >= 0 ? readNum(col.jumlah, jumlahLabel) : undefined;
      const calcCents = toCents(totalVolume * harga);
      if (jumlah !== undefined && jumlah < 0) err(jumlahLabel, `${jumlahLabel} tidak boleh minus.`);
      if (jumlah !== undefined && jumlah > 0 && harga > 0) {
        const diff = toCents(jumlah) - calcCents;
        if (diff > 100n || diff < -100n) {
          err(jumlahLabel, `${jumlahLabel} ${rp(toCents(jumlah))} tidak sama dengan volume x harga (${rp(calcCents)}).`);
        }
      }
      const semulaCents = jumlah !== undefined && jumlah > 0 ? toCents(jumlah) : calcCents;

      const harga2 = col.harga2 >= 0 ? num(get(col.harga2)) : null;
      const menjadiVols = readVols(vols2, 'Vol 2');
      const menjadiCents =
        harga2 && harga2 > 0 ? toCents(menjadiVols.reduce((p, x) => p * x.vol, 1) * harga2) : 0n;
      const paguCents = menjadiCents > 0n ? menjadiCents : semulaCents;
      const nominalBad = errors.length > nominalStart;

      const subUnitLabel = fromSub ? subText.replace(PMO_SUB, '') : '';
      const unit = unitLabel ? unitByAlias(unitLabel) : fromSub ? unitByAlias(subUnitLabel) : null;
      if (unitLabel && !unit) err('Unit PMO', `Unit "${unitLabel}" tidak dikenal. Pakai salah satu: ${knownUnitLabels}.`);
      if (fromSub && !unit) {
        err('Sub Kegiatan Unit', `Sub Kegiatan "${subText.slice(0, 60)}" belum dikenali sebagai unit PMO. Tambahkan kolom Unit PMO (${knownUnitLabels}).`);
      }

      const coaRaw = text(get(col.coa));
      const coaDigits = coaRaw.replace(/\D/g, '');
      if (coaRaw && coaDigits.length < 6) err('COA', `COA "${coaRaw.slice(0, 30)}" tidak valid. Isi kode akun angka, contoh 520201010100.`);

      const kodeDetil = text(get(col.kodeDetil));
      if (kodeDetil) {
        const seen = kodeDetilRow.get(kodeDetil);
        if (seen) err('Kode Detil', `Kode Detil ${kodeDetil} sudah dipakai di baris ${seen}.`);
        else kodeDetilRow.set(kodeDetil, r);
      }
      const revisi = col.jumlahRevisi >= 0 ? num(get(col.jumlahRevisi)) : null;

      // Prognosis: bulanan (rupiah), lalu TW (rupiah), lalu centang bulan dari file lama.
      let monthCents: bigint[] | null = null;
      let twCents: bigint[] | null = null;
      let twSource: DraukLine['twSource'] = null;
      const twFilled = hasTwCols && twCols.some((c) => text(get(c)) !== '');
      const readMoney = (c: number, label: string) => {
        const n = readNum(c, label) ?? 0;
        if (n < 0) err(label, `${label} tidak boleh minus.`);
        return toCents(n);
      };
      if (hasMonthAmt && monthAmtCols.some((c) => text(get(c)) !== '')) {
        monthCents = monthAmtCols.map((c, i) => readMoney(c, `Prognosis ${BULAN[i]}`));
        twCents = triwulanDariBulan(monthCents);
        twSource = 'BULAN';
        const sum = monthCents.reduce((a, b) => a + b, 0n);
        if (sum !== paguCents && !nominalBad) {
          err(
            'Prognosis Bulanan',
            `Total Prognosis Januari-Desember ${rp(sum)} tidak sama dengan Jumlah ${rp(paguCents)} (selisih ${rp(sum - paguCents)}).`
          );
        }
        if (twFilled) {
          twCols.forEach((c, i) => {
            const n = readNum(c, TW_LABEL[i]);
            if (n !== undefined && toCents(n) !== twCents![i]) {
              err(TW_LABEL[i], `${TW_LABEL[i]} ${rp(toCents(n))} tidak sama dengan jumlah prognosis ${twRange(i)} (${rp(twCents![i])}).`);
            }
          });
        }
      } else if (twFilled) {
        twCents = twCols.map((c, i) => readMoney(c, TW_LABEL[i]));
        twSource = 'TW';
        const sum = twCents.reduce((a, b) => a + b, 0n);
        if (sum !== paguCents && !nominalBad) {
          err('Prognosis TW', `Total Prognosis TW I-IV ${rp(sum)} tidak sama dengan Jumlah ${rp(paguCents)} (selisih ${rp(sum - paguCents)}).`);
        }
      } else if (hasMonthChecks && monthCheckCols.some((c) => isChecked(get(c)))) {
        monthCents = splitPerBulan(paguCents, monthCheckCols.flatMap((c, i) => (isChecked(get(c)) ? [i + 1] : [])));
        twCents = triwulanDariBulan(monthCents);
        twSource = 'CENTANG';
      } else if ((hasTwCols || hasMonthAmt || hasMonthChecks) && paguCents > 0n && !nominalBad) {
        err('Prognosis', 'Prognosis belum diisi. Isi Prognosis Januari sampai Desember, atau Prognosis TW I sampai IV.');
      }

      lines.push({
        rowNumber: r,
        unitLabel: unitLabel || subUnitLabel,
        businessUnitId: unit?.id ?? null,
        kodeProgramSastra: text(get(col.kodeProgram)),
        programSastra: text(get(col.program)),
        kodeIkps: text(get(col.kodeIkps)),
        namaIkps: text(get(col.namaIkps)),
        kegiatanUnit: text(get(col.kegiatanUnit)),
        kegiatanUnit2: text(get(col.kegiatanUnit2)),
        activityCode: text(get(col.kodeStandar)),
        activityName: text(get(col.standar)),
        kodeSubKegiatan: text(get(col.kodeSub)),
        subActivity: subText,
        kodeDetil,
        jumlahRevisi: revisi !== null && Number.isInteger(revisi) ? revisi : null,
        description: detilText || subText || `Pos baris ${r}`,
        kelompokPagu: text(get(col.kelompok)),
        fte: text(get(col.fte)),
        basCode: text(get(col.bas)),
        accountCode: coaDigits.length >= 6 ? coaDigits : '',
        accountName: text(get(col.namaCoa)),
        statusBarjas: text(get(col.statusBarjas)),
        sumberDana: text(get(col.sumberDana)),
        detailSumberDana: text(get(col.detailSumberDana)),
        vols: menjadiCents > 0n ? menjadiVols : semulaVols,
        totalVolume: menjadiCents > 0n ? menjadiVols.reduce((p, x) => p * x.vol, 1) : totalVolume,
        unitPrice: menjadiCents > 0n ? (harga2 as number) : harga,
        semulaCents,
        menjadiCents,
        paguCents,
        months: monthCents ? monthCents.flatMap((c, i) => (c > 0n ? [i + 1] : [])) : [],
        monthCents,
        twCents,
        twSource,
      });
    }
    return {
      sheetName: ws.name,
      format: kak ? 'RKATU_KAK' : semulaEnd >= 0 ? 'SEMULA_MENJADI' : 'TEMPLATE',
      hasUnitColumn: col.unit >= 0,
      unitFromSubKegiatan: fromSub,
      skippedRows,
      hasTriwulan: hasTwCols || hasMonthAmt || hasMonthChecks,
      lines,
      errors,
    };
  }
  throw new AppError(
    400,
    'INVALID_DRAUK_FORMAT',
    'Tidak ditemukan tabel DRAUK di file ini. Kolom Sub Kegiatan Unit, Detil, dan Prognosis TW I sampai IV wajib ada. Pakai template dari tombol Unduh Template.'
  );
}

// ----------------------------------------------------------------------------
const importSchema = z.object({
  fileBase64: z.string().min(10, 'Pilih file DRAUK (.xlsx).'),
  fileName: z.string().trim().max(255).optional(),
  fiscalYear: z.number().int().min(2020).max(2100),
  // Dipakai untuk baris tanpa kolom unit, misalnya file DRAUK satu unit.
  businessUnitId: z.string().optional(),
});

type ImportInput = z.infer<typeof importSchema>;

/** Isi file dicek dari tanda awalnya: .xlsx adalah arsip zip yang diawali "PK\x03\x04". */
function decodeXlsx(fileBase64: string): Buffer {
  const raw = fileBase64.includes(',') ? fileBase64.slice(fileBase64.indexOf(',') + 1) : fileBase64;
  const buf = Buffer.from(raw, 'base64');
  if (buf.length === 0) throw new AppError(400, 'EMPTY_FILE', 'File DRAUK kosong.');
  if (buf.length > DRAUK_MAX_FILE_BYTES) {
    throw new AppError(413, 'FILE_TOO_LARGE', `Ukuran file maksimal ${DRAUK_MAX_FILE_BYTES / 1024 / 1024} MB.`);
  }
  if (!(buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04)) {
    throw new AppError(400, 'INVALID_FILE', 'File bukan Excel .xlsx. Simpan ulang file sebagai Excel Workbook (.xlsx).');
  }
  return buf;
}

async function buildImportPlan(input: ImportInput) {
  const units = await prisma.businessUnit.findMany({ select: { id: true, code: true, name: true } });
  const parsed = await parseDraukXlsx(decodeXlsx(input.fileBase64), units);

  const fallback = input.businessUnitId ? units.find((u) => u.id === input.businessUnitId) : undefined;
  if (input.businessUnitId && !fallback) throw new AppError(404, 'UNIT_NOT_FOUND', 'Unit bisnis tidak ditemukan.');

  const errors = [...parsed.errors];
  for (const l of parsed.lines) {
    if (!l.businessUnitId && !l.unitLabel) {
      if (fallback) l.businessUnitId = fallback.id;
      else errors.push({ rowNumber: l.rowNumber, column: 'Unit PMO', message: 'Unit PMO kosong. Isi unitnya, atau pilih unit untuk seluruh file.' });
    }
  }
  errors.sort((a, b) => a.rowNumber - b.rowNumber);

  const period = await prisma.fiscalPeriod.findUnique({ where: { code: `FY-${input.fiscalYear}` } });
  const existing = await prisma.budget.findMany({
    where: { isDrauk: true, fiscalPeriod: { code: `FY-${input.fiscalYear}` } },
    include: { _count: { select: { allocations: true } } },
  });

  const unitPlans = units
    .map((u) => {
      const lines = parsed.lines.filter((l) => l.businessUnitId === u.id);
      if (lines.length === 0) return null;
      const doc = existing.find((b) => b.businessUnitId === u.id);
      const inUse = Boolean(doc && (doc._count.allocations > 0 || toCents(doc.totalCommitted) > 0n || toCents(doc.totalActual) > 0n));
      const withTw = lines.every((l) => l.twCents);
      return {
        businessUnitId: u.id,
        code: u.code,
        name: u.name,
        lines,
        lineCount: lines.length,
        pagu: Number(fromCents(lines.reduce((s, l) => s + l.paguCents, 0n))),
        triwulan: withTw ? [0, 1, 2, 3].map((i) => Number(fromCents(lines.reduce((s, l) => s + l.twCents![i], 0n)))) : null,
        zeroPaguLines: lines.filter((l) => l.paguCents === 0n).length,
        missingCoaLines: lines.filter((l) => !l.accountCode).length,
        existingDocNumber: doc?.docNumber ?? null,
        existingInUse: inUse,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  return { parsed, errors, period, unitPlans, units };
}

/** Tahun di nama file, misalnya "Data RKATU PMO Tahun 2027.xlsx". Dipakai untuk mengingatkan kalau beda dengan tahun yang dipilih. */
export function yearFromFileName(name?: string | null): number | null {
  const m = (name ?? '').match(/(?:^|[^0-9])(20[2-9][0-9])(?![0-9])/g);
  if (!m) return null;
  const years = [...new Set(m.map((x) => Number(x.replace(/[^0-9]/g, ''))))];
  return years.length === 1 ? years[0] : null;
}

const summarize = (plan: Awaited<ReturnType<typeof buildImportPlan>>, input: ImportInput) => {
  const tw = plan.unitPlans.every((u) => u.triwulan)
    ? [0, 1, 2, 3].map((i) => plan.unitPlans.reduce((s, u) => s + toCents(u.triwulan![i]), 0n)).map((c) => Number(fromCents(c)))
    : null;
  return {
    fileName: input.fileName ?? null,
    fiscalYear: input.fiscalYear,
    fileYear: yearFromFileName(input.fileName),
    sheetName: plan.parsed.sheetName,
    format: plan.parsed.format,
    hasUnitColumn: plan.parsed.hasUnitColumn,
    unitFromSubKegiatan: plan.parsed.unitFromSubKegiatan,
    skippedRows: plan.parsed.skippedRows,
    hasTriwulan: plan.parsed.hasTriwulan,
    periodReady: Boolean(plan.period && !plan.period.isClosed),
    totalLines: plan.parsed.lines.length,
    totalPagu: plan.unitPlans.reduce((s, u) => s + u.pagu, 0),
    totalTriwulan: plan.unitPlans.length ? tw : null,
    // Rincian per pos supaya Bendahara bisa mengecek sub kegiatan, detil, dan COA sebelum menyimpan.
    units: plan.unitPlans.map(({ lines, ...rest }) => ({
      ...rest,
      lines: lines.map((l) => ({
        rowNumber: l.rowNumber,
        kodeSubKegiatan: l.kodeSubKegiatan,
        subActivity: l.subActivity,
        description: l.description,
        accountCode: l.accountCode,
        accountName: l.accountName,
        pagu: Number(fromCents(l.paguCents)),
      })),
    })),
    errors: plan.errors.slice(0, 300),
    errorCount: plan.errors.length,
  };
};

draukRouter.get('/template', requirePermission('allocation:create'), async (req, res, next) => {
  try {
    const { fiscalYear } = z
      .object({ fiscalYear: z.coerce.number().int().min(2020).max(2100).default(new Date().getFullYear() + 1) })
      .parse(req.query);
    const [units, coas] = await Promise.all([
      prisma.businessUnit.findMany({ where: { isActive: true }, select: { code: true, name: true }, orderBy: { code: 'asc' } }),
      // Akun beban dan belanja (kepala 5) untuk pilihan COA di template.
      prisma.chartOfAccount.findMany({ where: { isActive: true, code: { startsWith: '5' }, isControlAccount: false }, select: { code: true, name: true }, orderBy: { code: 'asc' } }),
    ]);
    const buf = await buildDraukTemplate(fiscalYear, units, coas);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Template DRAUK ${fiscalYear}.xlsx"`);
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

draukRouter.post('/preview', requirePermission('allocation:create'), async (req, res, next) => {
  try {
    const input = importSchema.parse(req.body);
    const plan = await buildImportPlan(input);
    res.json({ success: true, data: summarize(plan, input), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

draukRouter.post('/import', requirePermission('allocation:create'), async (req, res, next) => {
  try {
    const input = importSchema.parse(req.body);
    const plan = await buildImportPlan(input);
    const user = req.user!;

    if (!plan.period) throw new AppError(404, 'PERIOD_NOT_FOUND', `Tahun buku FY-${input.fiscalYear} belum ada di master periode.`);
    if (plan.period.isClosed) throw new AppError(409, 'PERIOD_CLOSED', `Tahun buku FY-${input.fiscalYear} sudah ditutup.`);
    if (plan.errors.length > 0) {
      throw new AppError(400, 'DRAUK_ROW_ERRORS', `Ada ${plan.errors.length} masalah di file. Perbaiki di Excel lalu upload ulang.`);
    }
    if (plan.unitPlans.length === 0) throw new AppError(400, 'DRAUK_EMPTY', 'Tidak ada pos anggaran di file ini.');
    const blocked = plan.unitPlans.filter((u) => u.existingInUse);
    if (blocked.length > 0) {
      throw new AppError(
        409,
        'DRAUK_IN_USE',
        `DRAUK ${input.fiscalYear} untuk ${blocked.map((u) => u.name).join(', ')} sudah dipakai untuk alokasi atau pengajuan. Perubahan dilakukan lewat Revisi anggaran.`
      );
    }

    const costCenters = await prisma.costCenter.findMany({ where: { isActive: true }, orderBy: { code: 'asc' } });
    const results: { docNumber: string; unit: string; lines: number; pagu: number }[] = [];

    await prisma.$transaction(async (tx) => {
      const fundSource = await tx.fundSource.upsert({
        where: { code: FUND_SOURCE_CODE },
        update: {},
        create: {
          code: FUND_SOURCE_CODE,
          name: 'Dana Block Grant UT',
          type: 'BLOCK_GRANT',
          description: 'Dana block grant per triwulan, dibagi ke unit sesuai DRAUK (FIN-24).',
        },
      });

      for (const u of plan.unitPlans) {
        const cc = costCenters.find((c) => c.businessUnitId === u.businessUnitId);
        if (!cc) throw new AppError(409, 'COST_CENTER_MISSING', `${u.name} belum punya cost center. Tambahkan dulu di master.`);
        const docNumber = `DRAUK-${input.fiscalYear}-${u.code.replace(/^BU-/, '')}`;
        const pagu = fromCents(u.lines.reduce((s, l) => s + l.paguCents, 0n));

        // Dokumen lama yang belum dipakai diganti utuh oleh isi file baru.
        await tx.budget.deleteMany({ where: { docNumber } });
        const created = await tx.budget.create({
          data: {
            docNumber,
            title: `DRAUK ${input.fiscalYear} ${u.name}`,
            businessUnitId: u.businessUnitId,
            fiscalPeriodId: plan.period!.id,
            fundSourceId: fundSource.id,
            isDrauk: true,
            status: 'APPROVED',
            totalAllocated: pagu,
            totalCommitted: '0.00',
            totalActual: '0.00',
            notes: `Diimpor dari ${input.fileName ?? 'file DRAUK'} (sheet ${plan.parsed.sheetName}).`,
            isDemoData: false,
            createdById: user.userId,
            createdByName: user.fullName,
            approvedById: user.userId,
            approvedByName: user.fullName,
            approvedAt: new Date(),
            lines: {
              create: u.lines.map((l) => {
                const pagu = fromCents(l.paguCents);
                const tw = (i: number) => (l.twCents ? fromCents(l.twCents[i]) : null);
                return {
                  costCenterId: cc.id,
                  accountCode: l.accountCode,
                  category: l.accountCode.startsWith('53') ? 'CAPEX' : 'OPEX',
                  description: l.description.slice(0, 500),
                  activityCode: l.activityCode || null,
                  activityName: l.activityName || null,
                  subActivity: l.subActivity || null,
                  detailDescription: [l.basCode && `BAS ${l.basCode}`, l.accountName].filter(Boolean).join(' · ') || null,
                  kodeProgramSastra: l.kodeProgramSastra || null,
                  programSastra: l.programSastra || null,
                  namaIkps: l.namaIkps || null,
                  kegiatanUnit: l.kegiatanUnit || null,
                  kegiatanUnit2: l.kegiatanUnit2 || null,
                  kodeSubKegiatan: l.kodeSubKegiatan || null,
                  jumlahRevisi: l.jumlahRevisi,
                  basCode: l.basCode || null,
                  accountName: l.accountName || null,
                  detailSumberDana: l.detailSumberDana || null,
                  prognosisBulanan: l.monthCents ? l.monthCents.map((c) => fromCents(c)) : undefined,
                  kelompokPagu: l.kelompokPagu || null,
                  fte: l.fte || null,
                  vol1: l.vols[0]?.vol ?? 1,
                  satuan1: l.vols[0]?.sat || null,
                  vol2: l.vols[1]?.vol ?? 1,
                  satuan2: l.vols[1]?.sat || null,
                  vol3: l.vols[2]?.vol ?? 1,
                  satuan3: l.vols[2]?.sat || null,
                  vol4: l.vols[3]?.vol ?? 1,
                  satuan4: l.vols[3]?.sat || null,
                  totalVolume: l.totalVolume,
                  unitPrice: fromCents(toCents(l.unitPrice)),
                  semulaAmount: fromCents(l.semulaCents),
                  menjadiAmount: pagu,
                  pergeseranAmount: fromCents(l.paguCents - l.semulaCents),
                  allocatedAmount: pagu,
                  kodeIkps: l.kodeIkps || null,
                  kodeDetil: l.kodeDetil || null,
                  statusBarjas: l.statusBarjas || null,
                  sumberDana: l.sumberDana || null,
                  bulanPelaksanaan: l.months.length ? l.months.join(',') : null,
                  prognosisTw1: tw(0),
                  prognosisTw2: tw(1),
                  prognosisTw3: tw(2),
                  prognosisTw4: tw(3),
                };
              }),
            },
          },
        });

        await recordAuditLog(
          {
            actorId: user.userId,
            actorName: user.fullName,
            actorRole: user.roleCode,
            action: 'DRAUK_IMPORTED',
            module: 'BUDGET',
            entityType: 'Budget',
            entityId: created.id,
            entityCode: docNumber,
            summary: `Mengimpor DRAUK ${input.fiscalYear} ${u.name}: ${u.lineCount} pos, pagu Rp ${Number(pagu).toLocaleString('id-ID')}`,
            afterData: {
              fileName: input.fileName ?? null,
              lines: u.lineCount,
              pagu,
              zeroPaguLines: u.zeroPaguLines,
              triwulan: u.triwulan,
            },
            requestId: req.requestId,
          },
          tx as any
        );
        results.push({ docNumber, unit: u.name, lines: u.lineCount, pagu: Number(pagu) });
      }
    }, { timeout: 30000 });

    res.status(201).json({ success: true, data: { fiscalYear: input.fiscalYear, documents: results }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

type Db = Prisma.TransactionClient | typeof prisma;

/** DRAUK aktif semua unit untuk satu tahun anggaran. */
export function draukForYear(db: Db, fiscalYear: number) {
  return db.budget.findMany({
    where: { isDrauk: true, status: { in: DRAUK_ACTIVE_STATUSES }, fiscalPeriod: { code: `FY-${fiscalYear}` } },
    include: { businessUnit: { select: { id: true, code: true, name: true } }, allocations: true },
    orderBy: { businessUnit: { code: 'asc' } },
  });
}
