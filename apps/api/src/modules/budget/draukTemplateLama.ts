import ExcelJS from 'exceljs';
import { BULAN, RKATU_HEADERS, TW_LABEL, UNIT_TEMPLATE_LABEL } from './draukConstants.js';

/**
 * Template DRAUK lama (sebelum 23 Des 2026), 40 kolom ekspor e-Budgeting. Tidak lagi diunduh pengguna: template
 * sekarang ada di draukTemplate.ts. Importer masih menerimanya, dan tes FIN-24 memakainya supaya file lama tetap terbaca.
 * Kolom A sampai AN sama persis dengan ekspor RKATU e-Budgeting UT (judul dan urutan), jadi baris RKATU bisa ditempel
 * langsung. Sesudahnya ada Unit PMO (unit bisnis di aplikasi) dan Prognosis Januari-Desember dalam rupiah.
 * Prognosis TW I-IV di template menjumlahkan tiga bulannya, tetapi boleh juga diketik langsung.
 * Kolom Realisasi tidak dibaca saat impor; realisasi dihitung aplikasi dari pembayaran.
 * Judul kolom di baris 4 dibaca importer, jadi jangan diubah.
 */
const HEADER_ROW = 4;
const FIRST_DATA_ROW = 5;
const LAST_DATA_ROW = 504;
const RP = '#,##0';

type Kind = 'rincian' | 'wajib' | 'uang' | 'realisasi' | 'tw' | 'unit' | 'bulan' | 'cek';
interface Col {
  header: string;
  width: number;
  kind: Kind;
}

const WIDTH: Record<string, number> = {
  'Program Sastra - ( RKT )': 30,
  'Indikator Kinerja Program Strategis - ( RKT )': 30,
  'Kegiatan Unit': 28,
  'Standar Kegiatan': 24,
  'Sub Kegiatan Unit': 34,
  Detil: 44,
  'Nama COA': 30,
};
const COLS: Col[] = [
  ...RKATU_HEADERS.map((h): Col => {
    const kind: Kind = h.startsWith('Realisasi')
      ? 'realisasi'
      : h.startsWith('Prognosis TW')
        ? 'tw'
        : ['Detil', 'Volume 1', 'Satuan Harga'].includes(h)
          ? 'wajib'
          : h === 'Jumlah'
            ? 'uang'
            : 'rincian';
    const width =
      WIDTH[h] ??
      (h.startsWith('Kode Dokumen') ? 16 : kind === 'tw' || kind === 'uang' || kind === 'wajib' ? 16 : /^(Volume|Satuan) \d$/.test(h) ? 9 : 13);
    return { header: h, width, kind };
  }),
  { header: 'Unit PMO', width: 20, kind: 'unit' },
  ...BULAN.map((b): Col => ({ header: `Prognosis ${b}`, width: 15, kind: 'bulan' })),
  { header: 'Cek Prognosis', width: 14, kind: 'cek' },
];

function letter(n: number) {
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}
const colNo = (header: string) => COLS.findIndex((c) => c.header === header) + 1;
const L = (header: string) => letter(colNo(header));
const fill = (argb: string): ExcelJS.Fill => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const thin: Partial<ExcelJS.Border> = { style: 'thin', color: { argb: 'FFD1D5DB' } };
const border: Partial<ExcelJS.Borders> = { top: thin, left: thin, bottom: thin, right: thin };
const HEAD_FILL: Record<Kind, string> = {
  rincian: 'FFF3F4F6',
  wajib: 'FFF3F4F6',
  uang: 'FFF3F4F6',
  realisasi: 'FFE5E7EB',
  tw: 'FFE0F2F1',
  unit: 'FFFFF7E6',
  bulan: 'FFE8EEF8',
  cek: 'FFF3F4F6',
};

export async function buildDraukTemplateLama(fiscalYear: number, units: { code: string; name: string }[]): Promise<Buffer> {
  const unitLabels = [...new Set(units.map((u) => UNIT_TEMPLATE_LABEL[u.code] ?? u.name))];
  const wb = new ExcelJS.Workbook();
  wb.creator = 'PMO Finance';
  wb.created = new Date();
  // Rumus Jumlah, Prognosis TW, dan Cek Prognosis dihitung ulang saat file dibuka.
  wb.calcProperties = { fullCalcOnLoad: true };

  // ---------------- Sheet DRAUK (yang dibaca aplikasi) ----------------
  const ws = wb.addWorksheet('DRAUK', { properties: { defaultRowHeight: 18 } });
  ws.columns = COLS.map((c) => ({ width: c.width }));
  ws.getCell('A1').value = `TEMPLATE IMPOR DRAUK ${fiscalYear} (FORMAT RKATU)`;
  ws.getCell('A1').font = { bold: true, size: 14, color: { argb: 'FF0B2144' } };
  ws.getCell('A2').value =
    'Kolom A sampai AN sama dengan ekspor RKATU e-Budgeting, jadi barisnya bisa langsung ditempel. Lalu isi Unit PMO dan Prognosis per bulan. Judul berwarna merah wajib diisi. Petunjuk ada di sheet Petunjuk.';
  ws.getCell('A2').font = { italic: true, color: { argb: 'FF6B7280' } };

  const groups: { from: string; to: string; label: string; color: string }[] = [
    { from: RKATU_HEADERS[0], to: 'Realisasi TW IV', label: 'Kolom RKATU (judul dan urutan sama dengan ekspor e-Budgeting UT)', color: 'FF034693' },
    { from: 'Unit PMO', to: 'Unit PMO', label: 'Unit di aplikasi PMO', color: 'FFB45309' },
    {
      from: `Prognosis ${BULAN[0]}`,
      to: `Prognosis ${BULAN[11]}`,
      label: `Prognosis per bulan ${fiscalYear} (rupiah). Prognosis TW terisi otomatis dari sini`,
      color: 'FF0E7490',
    },
    { from: 'Cek Prognosis', to: 'Cek Prognosis', label: 'Cek', color: 'FF6B7280' },
  ];
  const groupRow = ws.getRow(3);
  for (const g of groups) {
    const from = colNo(g.from);
    const to = colNo(g.to);
    if (to > from) ws.mergeCells(3, from, 3, to);
    const cell = groupRow.getCell(from);
    cell.value = g.label;
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = fill(g.color);
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  }
  groupRow.height = 32;

  const head = ws.getRow(HEADER_ROW);
  COLS.forEach((c, i) => {
    const cell = head.getCell(i + 1);
    cell.value = c.header;
    const required = c.kind === 'wajib' || c.kind === 'unit';
    cell.font = { bold: true, color: { argb: required ? 'FFB91C1C' : c.kind === 'realisasi' ? 'FF6B7280' : 'FF111827' } };
    cell.fill = fill(HEAD_FILL[c.kind]);
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = border;
    if (c.kind === 'realisasi') cell.note = 'Tidak dibaca saat impor. Realisasi dihitung aplikasi dari pembayaran yang dicatat Bendahara.';
    if (c.kind === 'tw') cell.note = 'Terisi otomatis dari Prognosis per bulan. Boleh diketik langsung kalau rincian bulan tidak ada.';
  });
  head.height = 48;

  const vols = ['Volume 1', 'Volume 2', 'Volume 3', 'Volume 4'].map(L);
  const month = BULAN.map((b) => L(`Prognosis ${b}`));
  const tw = TW_LABEL.map(L);
  for (let r = FIRST_DATA_ROW; r <= LAST_DATA_ROW; r++) {
    const row = ws.getRow(r);
    COLS.forEach((c, i) => {
      const cell = row.getCell(i + 1);
      cell.border = border;
      if (['uang', 'tw', 'bulan', 'realisasi', 'cek'].includes(c.kind) || c.header === 'Satuan Harga') cell.numFmt = RP;
      if (c.kind === 'realisasi') cell.fill = fill('FFF3F4F6');
    });
    // Jumlah = volume x harga. Volume kosong dianggap 1.
    const volExpr = vols.map((v) => `IF(${v}${r}="",1,${v}${r})`).join('*');
    row.getCell(colNo('Jumlah')).value = {
      formula: `IF(OR(${L('Detil')}${r}="",${L('Satuan Harga')}${r}=""),"",${volExpr}*${L('Satuan Harga')}${r})`,
    } as ExcelJS.CellFormulaValue;
    // Prognosis TW = jumlah tiga bulannya.
    TW_LABEL.forEach((h, i) => {
      const months = `${month[i * 3]}${r}:${month[i * 3 + 2]}${r}`;
      row.getCell(colNo(h)).value = { formula: `IF(COUNT(${months})=0,"",SUM(${months}))` } as ExcelJS.CellFormulaValue;
    });
    const twCells = tw.map((t) => `${t}${r}`);
    row.getCell(colNo('Cek Prognosis')).value = {
      formula: `IF(COUNT(${twCells.join(',')})=0,"",${twCells.map((c) => `N(${c})`).join('+')}-N(${L('Jumlah')}${r}))`,
    } as ExcelJS.CellFormulaValue;
  }

  const range = (header: string) => `${L(header)}${FIRST_DATA_ROW}:${L(header)}${LAST_DATA_ROW}`;
  // dataValidations ada di exceljs 4 tetapi belum ada di typing-nya.
  const dv = (ws as unknown as { dataValidations: { add(range: string, rule: ExcelJS.DataValidation): void } }).dataValidations;
  const list = (header: string, values: string[], strict: boolean) =>
    dv.add(range(header), {
      type: 'list',
      allowBlank: true,
      formulae: [`"${values.join(',')}"`],
      showErrorMessage: true,
      errorStyle: strict ? 'stop' : 'warning',
      errorTitle: header,
      error: `Pilih salah satu: ${values.join(', ')}.`,
    });
  list('Unit PMO', unitLabels, true);
  list('Kelompok Pagu', ['Layanan Dasar', 'Rumah Tangga'], false);
  list('Status Barjas', ['BARJAS', 'NON BARJAS'], false);
  const nonNegative = (h: string) =>
    dv.add(range(h), {
      type: 'decimal',
      operator: 'greaterThanOrEqual',
      allowBlank: true,
      formulae: [0],
      showErrorMessage: true,
      errorTitle: h,
      error: `${h} harus angka, tidak boleh minus.`,
    });
  ['Volume 1', 'Volume 2', 'Volume 3', 'Volume 4', 'Satuan Harga', ...TW_LABEL, ...BULAN.map((b) => `Prognosis ${b}`)].forEach(nonNegative);
  const cek = L('Cek Prognosis');
  ws.addConditionalFormatting({
    ref: range('Cek Prognosis'),
    rules: [
      {
        type: 'expression',
        priority: 1,
        formulae: [`AND(ISNUMBER(${cek}${FIRST_DATA_ROW}),${cek}${FIRST_DATA_ROW}<>0)`],
        style: { fill: fill('FFFEE2E2'), font: { color: { argb: 'FFB91C1C' }, bold: true } },
      },
    ],
  });
  ws.views = [{ state: 'normal', activeCell: 'A5' }];

  // ---------------- Sheet Petunjuk ----------------
  const p = wb.addWorksheet('Petunjuk');
  p.columns = [{ width: 4 }, { width: 130 }];
  const lines: [string, boolean?][] = [
    [`PETUNJUK PENGISIAN TEMPLATE DRAUK ${fiscalYear}`, true],
    [''],
    ['1. Isi sheet DRAUK mulai baris 5. Satu baris untuk satu detil (rincian belanja).'],
    ['2. Kolom A sampai AN sama dengan ekspor RKATU e-Budgeting UT. Kalau datanya sudah ada di e-Budgeting, ekspor RKATU lalu tempel barisnya ke sini.'],
    ['3. Kolom wajib: Detil, Volume 1, Satuan Harga, dan Unit PMO. Kolom RKATU lain sebaiknya ikut diisi supaya laporan lengkap.'],
    [`4. Unit PMO diisi salah satu: ${unitLabels.join(', ')}.`],
    ['5. Jumlah terisi otomatis dari Volume 1 x Volume 2 x Volume 3 x Volume 4 x Satuan Harga. Volume kosong dianggap 1. Volume 0 berarti pos dinolkan.'],
    ['6. Prognosis = rencana pemakaian anggaran per waktu. Isi salah satu:'],
    ['   a. Prognosis Januari sampai Desember dalam rupiah (disarankan, sama seperti Lihat Prognosis di e-Budgeting).'],
    ['      Prognosis TW I sampai IV terisi otomatis: TW I = Januari-Maret, TW II = April-Juni, TW III = Juli-September, TW IV = Oktober-Desember.'],
    ['   b. Kalau rincian bulan tidak ada, ketik langsung Prognosis TW I sampai IV.'],
    ['   Total prognosis harus sama persis dengan Jumlah. Kolom Cek Prognosis harus 0 (merah kalau belum pas).'],
    ['7. Kolom Realisasi dan Realisasi TW tidak dibaca. Realisasi dihitung aplikasi dari pembayaran yang dicatat Bendahara.'],
    ['8. Kode Detil tidak boleh sama di dua baris. COA diisi kode akun angka, contoh 520201010100.'],
    ['9. Baris yang kolom Detil-nya kosong dilewati, jadi baris judul atau subtotal boleh ada.'],
    ['10. Simpan sebagai Excel Workbook (.xlsx), maksimal 3 MB, lalu upload lewat Ringkasan DRAUK > Impor DRAUK.'],
    ['11. Aplikasi memeriksa file dulu. Kalau ada yang salah, daftar baris, kolom, dan masalahnya muncul. Perbaiki di Excel lalu upload ulang.'],
    [''],
    ['CONTOH (IT Solution, KAK 2027): Proyek Implementasi Promise, Rp 480.000.000, dilaksanakan Februari sampai Juli', true],
    ['   Prognosis Februari sampai Juli masing-masing Rp 80.000.000, bulan lain dikosongkan.'],
    ['   Hasilnya TW I = Rp 160.000.000, TW II = Rp 240.000.000, TW III = Rp 80.000.000, TW IV = Rp 0.'],
  ];
  lines.forEach(([t, bold], i) => {
    const c = p.getCell(i + 1, 2);
    c.value = t;
    c.font = bold ? { bold: true, size: i === 0 ? 14 : 11, color: { argb: 'FF0B2144' } } : { size: 11 };
  });

  return Buffer.from(await wb.xlsx.writeBuffer());
}
