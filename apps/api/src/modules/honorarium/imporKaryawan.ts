import ExcelJS from 'exceljs';

/**
 * Impor Master Karyawan lewat Excel. Template berisi data karyawan yang sudah ada, jadi Manager Keuangan cukup
 * mengubah baris lama atau menambah baris baru lalu mengunggahnya kembali. Karyawan dikenali dari NIP:
 * NIP yang sudah ada diperbarui, NIP baru ditambahkan. Akun login dan nama di absen tidak diubah lewat Excel.
 * File ini hanya membaca dan menulis Excel. Validasi isi (skema, unit, NIP ganda) ada di routes.ts.
 */
export const IMPOR_MAX_FILE_BYTES = 1024 * 1024;
export const IMPOR_MAX_ROWS = 500;

const NAVY = 'FF0B2144';
export const SHEET_KARYAWAN = 'Karyawan';
const SHEET_REF = 'Referensi';

export const KELOMPOK_LABEL: Record<string, string> = { GM_MANAGER: 'GM dan Manager', KARYAWAN: 'Karyawan PMO', PEGAWAI_UT: 'Pegawai UT di PMO' };
export const KEPEGAWAIAN_LABEL: Record<string, string> = { PERMANENT: 'Tetap', CONTRACT: 'Kontrak', INTERN: 'Magang', PART_TIME: 'Paruh Waktu' };
export const STATUS_LABEL: Record<string, string> = { ACTIVE: 'Aktif', ON_LEAVE: 'Cuti panjang', RESIGNED: 'Keluar' };

type Kind = 'text' | 'id' | 'date' | 'money' | 'list';
interface Col {
  key: string;
  head: string;
  width: number;
  kind: Kind;
  /** Pilihan untuk kolom daftar: label di Excel ke nilai di sistem. */
  options?: Record<string, string>;
}
const COLS: Col[] = [
  { key: 'nip', head: 'NIP*', width: 18, kind: 'id' },
  { key: 'fullName', head: 'Nama Lengkap*', width: 30, kind: 'text' },
  { key: 'nik', head: 'NIK', width: 20, kind: 'id' },
  { key: 'unit', head: 'Kode Unit', width: 14, kind: 'text' },
  { key: 'department', head: 'Departemen', width: 22, kind: 'text' },
  { key: 'position', head: 'Jabatan*', width: 26, kind: 'text' },
  { key: 'employmentStatus', head: 'Status Kepegawaian', width: 20, kind: 'list', options: KEPEGAWAIAN_LABEL },
  { key: 'joinDate', head: 'Tanggal Masuk*', width: 16, kind: 'date' },
  { key: 'exitDate', head: 'Tanggal Keluar', width: 16, kind: 'date' },
  { key: 'gaji', head: 'Gaji per Bulan*', width: 18, kind: 'money' },
  { key: 'honorGroup', head: 'Kelompok Pos', width: 20, kind: 'list', options: KELOMPOK_LABEL },
  { key: 'ikutBpjs', head: 'Ikut BPJS', width: 11, kind: 'list', options: { YA: 'Ya', TIDAK: 'Tidak' } },
  { key: 'status', head: 'Status', width: 14, kind: 'list', options: STATUS_LABEL },
  { key: 'bankName', head: 'Bank', width: 18, kind: 'text' },
  { key: 'bankAccountNo', head: 'Nomor Rekening', width: 20, kind: 'id' },
  { key: 'npwp', head: 'NPWP', width: 22, kind: 'id' },
  { key: 'noKontrak', head: 'Nomor Kontrak', width: 26, kind: 'text' },
  { key: 'kontrakMulai', head: 'Mulai Kontrak', width: 16, kind: 'date' },
  { key: 'kontrakAkhir', head: 'Akhir Kontrak', width: 16, kind: 'date' },
];
const colLetter = (i: number) => String.fromCharCode(65 + i);

/** Satu baris template, dari data karyawan yang sudah ada. Tanggal dalam YYYY-MM-DD, gaji angka. */
export interface TemplateRow {
  nip: string;
  fullName: string;
  nik: string | null;
  unit: string | null;
  department: string | null;
  position: string;
  employmentStatus: string;
  joinDate: string | null;
  exitDate: string | null;
  gaji: number;
  honorGroup: string;
  ikutBpjs: boolean;
  status: string;
  bankName: string | null;
  bankAccountNo: string | null;
  npwp: string | null;
  noKontrak: string | null;
  kontrakMulai: string | null;
  kontrakAkhir: string | null;
}

const toDate = (v: string | null) => (v ? new Date(`${v}T00:00:00.000Z`) : null);

export async function buildTemplateKaryawan(rows: TemplateRow[], units: { code: string; name: string }[]) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'PMO Finance';
  const ws = wb.addWorksheet(SHEET_KARYAWAN, { views: [{ state: 'frozen', ySplit: 1, xSplit: 2 }] });
  ws.columns = COLS.map((c) => ({ width: c.width }));
  const head = ws.getRow(1);
  head.values = COLS.map((c) => c.head);
  head.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
    cell.alignment = { vertical: 'middle' };
  });
  head.height = 20;

  rows.forEach((r, i) => {
    const row = ws.getRow(i + 2);
    row.values = COLS.map((c) => {
      switch (c.key) {
        case 'employmentStatus':
          return KEPEGAWAIAN_LABEL[r.employmentStatus] ?? r.employmentStatus;
        case 'honorGroup':
          return KELOMPOK_LABEL[r.honorGroup] ?? r.honorGroup;
        case 'status':
          return STATUS_LABEL[r.status] ?? r.status;
        case 'ikutBpjs':
          return r.ikutBpjs ? 'Ya' : 'Tidak';
        case 'joinDate':
        case 'exitDate':
        case 'kontrakMulai':
        case 'kontrakAkhir':
          return toDate(r[c.key]);
        default:
          return (r as unknown as Record<string, string | number | null>)[c.key] ?? null;
      }
    });
  });

  // Format kolom sampai baris kosong di bawah data, supaya baris baru langsung benar formatnya.
  const lastRow = Math.max(rows.length + 1, 1) + 300;
  COLS.forEach((c, i) => {
    const col = ws.getColumn(i + 1);
    // NIK 16 angka harus teks: kalau angka, Excel memotong angka ke-16 menjadi 0.
    if (c.kind === 'id' || c.kind === 'text') col.numFmt = '@';
    if (c.kind === 'date') col.numFmt = 'yyyy-mm-dd';
    if (c.kind === 'money') col.numFmt = '#,##0';
    for (let r = 2; r <= lastRow; r++) {
      const cell = ws.getCell(`${colLetter(i)}${r}`);
      if (c.kind === 'list') cell.dataValidation = { type: 'list', allowBlank: true, formulae: [`"${Object.values(c.options!).join(',')}"`], showErrorMessage: true, errorTitle: 'Pilihan tidak dikenal', error: 'Pilih dari daftar.' };
      if (c.key === 'unit' && units.length) cell.dataValidation = { type: 'list', allowBlank: true, formulae: [`${SHEET_REF}!$A$2:$A$${units.length + 1}`], showErrorMessage: true, errorTitle: 'Unit tidak dikenal', error: `Pilih kode unit dari sheet ${SHEET_REF}.` };
      if (c.kind === 'date') cell.dataValidation = { type: 'date', operator: 'greaterThan', allowBlank: true, formulae: [new Date('1950-01-01T00:00:00Z')], showErrorMessage: true, errorTitle: 'Tanggal tidak valid', error: 'Isi tanggal, contoh 2027-01-15.' };
    }
  });

  const ref = wb.addWorksheet(SHEET_REF);
  ref.columns = [{ width: 14 }, { width: 44 }];
  ref.getRow(1).values = ['Kode Unit', 'Nama Unit'];
  ref.getRow(1).font = { bold: true };
  units.forEach((u, i) => (ref.getRow(i + 2).values = [u.code, u.name]));

  const info = wb.addWorksheet('Petunjuk');
  info.columns = [{ width: 110 }];
  [
    `Isi atau ubah data di sheet "${SHEET_KARYAWAN}", satu karyawan per baris, mulai baris 2.`,
    'Sheet ini sudah berisi karyawan yang terdaftar sekarang. Baris yang tidak diubah dilewati saat impor.',
    'Karyawan dikenali dari NIP. NIP yang sudah ada akan diperbarui, NIP baru akan ditambahkan. Jangan ubah NIP karyawan lama.',
    'Kolom bertanda * wajib diisi: NIP, Nama Lengkap, Jabatan, Tanggal Masuk, dan Gaji per Bulan (lebih dari 0).',
    `Kode Unit diambil dari sheet "${SHEET_REF}". Kosongkan kalau karyawan tidak terikat unit.`,
    'Tanggal ditulis 2027-01-15 atau 15/01/2027. Gaji ditulis angka saja, tanpa Rp.',
    'NIK harus 16 angka dan diketik sebagai teks. Kolom ini sudah berformat teks, jangan diubah menjadi angka.',
    'Pilihan Status Kepegawaian: Tetap, Kontrak, Magang, Paruh Waktu. Kosong dianggap Kontrak.',
    'Pilihan Kelompok Pos: GM dan Manager, Karyawan PMO, Pegawai UT di PMO. Kosong dianggap Karyawan PMO.',
    'Ikut BPJS: Ya atau Tidak. Kosong dianggap Ya. Status: Aktif, Cuti panjang, Keluar. Kosong dianggap Aktif.',
    'Kalau mengisi Nomor Kontrak, isi juga Mulai Kontrak dan Akhir Kontrak.',
    'Kolom yang dikosongkan pada karyawan lama ikut dikosongkan, kecuali Bank dan kontrak yang sudah tercatat.',
    'Akun login dan nama di mesin absen tidak diatur dari file ini. Atur lewat tombol Ubah di halaman Karyawan.',
    `Maksimal ${IMPOR_MAX_ROWS} karyawan dan 1 MB per file.`,
  ].forEach((t, i) => (info.getCell(`A${i + 1}`).value = t));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// -------------------------------------------------------------
// Membaca file
// -------------------------------------------------------------
function cellValue(v: ExcelJS.CellValue): ExcelJS.CellValue {
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const o = v as any;
    if ('result' in o) return cellValue(o.result);
    if ('richText' in o) return (o.richText as { text: string }[]).map((t) => t.text).join('');
    if ('text' in o) return String(o.text);
    return null;
  }
  return v;
}
const textOf = (v: ExcelJS.CellValue) => {
  const x = cellValue(v);
  if (x === null || x === undefined) return '';
  if (x instanceof Date) return x.toISOString().slice(0, 10);
  return String(x).replace(/\s+/g, ' ').trim();
};
const normHead = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
const normOpt = (s: string) => s.toUpperCase().replace(/[^A-Z]+/g, '');

function ymd(y: number, m: number, d: number) {
  const s = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return new Date(`${s}T00:00:00.000Z`).toISOString().startsWith(s) ? s : null;
}
/** Tanggal dari sel Excel: sel tanggal, teks 2027-01-15, atau 15/01/2027. */
function dateOf(v: ExcelJS.CellValue): { value: string | null; error?: string } {
  const x = cellValue(v);
  if (x === null || x === undefined || x === '') return { value: null };
  if (x instanceof Date) return Number.isNaN(x.getTime()) ? { value: null, error: 'tanggal tidak valid' } : { value: x.toISOString().slice(0, 10) };
  if (typeof x === 'number') {
    // Nomor seri tanggal Excel (hari sejak 30 Des 1899).
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(x) * 86_400_000);
    return x > 0 && x < 100_000 ? { value: d.toISOString().slice(0, 10) } : { value: null, error: 'tanggal tidak valid' };
  }
  const s = String(x).trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) {
    const out = ymd(+m[1], +m[2], +m[3]);
    return out ? { value: out } : { value: null, error: 'tanggal tidak valid' };
  }
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);
  if (m) {
    const out = ymd(+m[3], +m[2], +m[1]);
    return out ? { value: out } : { value: null, error: 'tanggal tidak valid' };
  }
  return { value: null, error: 'tulis tanggal seperti 2027-01-15' };
}
/** Gaji dari sel Excel: angka, atau teks seperti 6.000.000 / Rp 6.000.000,50 / 6000000. */
function moneyOf(v: ExcelJS.CellValue): { value: string | null; error?: string } {
  const x = cellValue(v);
  if (x === null || x === undefined || x === '') return { value: null };
  if (typeof x === 'number') return Number.isFinite(x) && x >= 0 ? { value: x.toFixed(2) } : { value: null, error: 'gaji harus angka positif' };
  const s = String(x).replace(/rp\.?/i, '').replace(/\s+/g, '');
  if (/^\d+$/.test(s)) return { value: `${s}.00` };
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(s) || /^\d+,\d{1,2}$/.test(s)) return { value: s.replace(/\./g, '').replace(',', '.') };
  if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(s) || /^\d+\.\d{1,2}$/.test(s)) return { value: s.replace(/,/g, '') };
  return { value: null, error: 'gaji harus angka, contoh 6000000' };
}
/** NIP, NIK, rekening, NPWP: harus teks. Angka panjang di Excel kehilangan digit terakhir. */
function idOf(v: ExcelJS.CellValue, label: string): { value: string; error?: string } {
  const x = cellValue(v);
  if (x === null || x === undefined) return { value: '' };
  if (typeof x === 'number') {
    if (Number.isInteger(x) && x >= 0 && String(x).length <= 15) return { value: String(x) };
    return { value: '', error: `${label} terbaca sebagai angka sehingga digitnya berubah. Format sel sebagai Teks lalu ketik ulang` };
  }
  if (x instanceof Date) return { value: '', error: `${label} terbaca sebagai tanggal` };
  return { value: String(x).replace(/\s+/g, ' ').trim() };
}
function optionOf(v: ExcelJS.CellValue, options: Record<string, string>): { value: string | null; error?: string } {
  const s = normOpt(textOf(v));
  if (!s) return { value: null };
  for (const [key, label] of Object.entries(options)) if (normOpt(label) === s || normOpt(key) === s) return { value: key };
  return { value: null, error: `pilihan "${textOf(v)}" tidak dikenal, pakai ${Object.values(options).join(' / ')}` };
}

/** Isi satu baris, belum divalidasi skema. Kunci sama dengan isian form Master Karyawan, kecuali unit (kode). */
export interface BarisImpor {
  baris: number;
  data: Record<string, string | boolean | null>;
  errors: string[];
}

export async function bacaImporKaryawan(buf: Buffer): Promise<{ rows: BarisImpor[]; errors: string[] }> {
  if (buf.length === 0) return { rows: [], errors: ['File kosong.'] };
  if (buf.length > IMPOR_MAX_FILE_BYTES) return { rows: [], errors: ['Ukuran file lebih dari 1 MB.'] };
  if (buf[0] !== 0x50 || buf[1] !== 0x4b) return { rows: [], errors: ['Bukan file Excel (.xlsx). Pakai template yang diunduh dari halaman Karyawan.'] };
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as any);
  } catch {
    return { rows: [], errors: ['File tidak bisa dibaca. Pastikan formatnya Excel (.xlsx).'] };
  }
  const sheets = [wb.getWorksheet(SHEET_KARYAWAN), ...wb.worksheets].filter((w): w is ExcelJS.Worksheet => Boolean(w));
  for (const ws of sheets) {
    let headerRow = 0;
    let headers: string[] = [];
    for (let r = 1; r <= Math.min(ws.rowCount, 10); r++) {
      const vals = Array.from(ws.getRow(r).values as ExcelJS.CellValue[], (v) => normHead(textOf(v)));
      if (vals.includes('NIP') && vals.includes('NAMA LENGKAP')) {
        headerRow = r;
        headers = vals;
        break;
      }
    }
    if (!headerRow) continue;
    const idx = Object.fromEntries(COLS.map((c) => [c.key, headers.indexOf(normHead(c.head))]));
    const missing = COLS.filter((c) => c.head.endsWith('*') && idx[c.key] < 0).map((c) => c.head.replace('*', ''));
    if (missing.length) return { rows: [], errors: [`Kolom ${missing.join(', ')} tidak ditemukan. Pakai template yang diunduh dari halaman Karyawan.`] };

    const rows: BarisImpor[] = [];
    for (let r = headerRow + 1; r <= ws.rowCount; r++) {
      const v = ws.getRow(r).values as ExcelJS.CellValue[];
      const cell = (key: string) => (idx[key] >= 0 ? v[idx[key]] : null);
      if (COLS.every((c) => !textOf(cell(c.key)))) continue;
      const errors: string[] = [];
      const data: Record<string, string | boolean | null> = {};
      for (const c of COLS) {
        const raw = cell(c.key);
        const label = c.head.replace('*', '');
        if (c.kind === 'date') {
          const d = dateOf(raw);
          if (d.error) errors.push(`${label}: ${d.error}`);
          data[c.key] = d.value;
        } else if (c.kind === 'money') {
          const m = moneyOf(raw);
          if (m.error) errors.push(`${label}: ${m.error}`);
          data[c.key] = m.value;
        } else if (c.kind === 'id') {
          const t = idOf(raw, label);
          if (t.error) errors.push(t.error);
          data[c.key] = t.value;
        } else if (c.kind === 'list') {
          const o = optionOf(raw, c.options!);
          if (o.error) errors.push(`${label}: ${o.error}`);
          data[c.key] = o.value;
        } else data[c.key] = textOf(raw);
      }
      rows.push({ baris: r, data: { ...data, ikutBpjs: data.ikutBpjs === null ? true : data.ikutBpjs === 'YA' }, errors });
    }
    if (!rows.length) return { rows: [], errors: [`Belum ada karyawan di file. Isi mulai baris 2 di sheet ${SHEET_KARYAWAN}.`] };
    if (rows.length > IMPOR_MAX_ROWS) return { rows: [], errors: [`Maksimal ${IMPOR_MAX_ROWS} karyawan dalam satu file, file berisi ${rows.length}.`] };
    return { rows, errors: [] };
  }
  return { rows: [], errors: ['Kolom NIP dan Nama Lengkap tidak ditemukan. Pakai template yang diunduh dari halaman Karyawan.'] };
}
