import ExcelJS from 'exceljs';
import { TW_LABEL } from './draukConstants.js';

/**
 * Template impor DRAUK (sejak 23 Des 2026): format "RKATU PMO - Mapping COA dari KAK", 11 kolom seperti file Syah.
 * Satu baris = satu detil KAK. Unit dibaca dari Sub Kegiatan Unit ("PMO UTama ..."), dan pagu baris = jumlah
 * Prognosis TW I sampai IV. Harga Satuan rata-rata per bulan, hanya keterangan. Kolom Realisasi tidak dibaca.
 * Importer masih menerima template lama (40 kolom ekspor e-Budgeting) supaya file lama tetap bisa dipakai.
 * Judul kolom di baris 1 dibaca importer, jadi jangan diubah.
 */
const HEADER_ROW = 1;
const FIRST_DATA_ROW = 2;
const LAST_DATA_ROW = 501;
const RP = '#,##0';

export const KAK_HEADERS = [
  'Kode IKPS',
  'Sub Kegiatan Unit',
  'Detil',
  'COA',
  'Nama COA',
  'Harga Satuan',
  ...TW_LABEL,
  'Realisasi',
] as const;
const WIDTHS = [12, 34, 60, 15, 48, 16, 16, 16, 16, 16, 12];

/** Sub Kegiatan Unit RKATU per kode unit aplikasi. Pos di luar unit bisnis ditulis
 * Sekretariat Keuangan Umum dan dipegang KSU (honor dan BPJS semua pegawai ada di sini). Nama lama Non Operational tetap dikenali. */
const SUB_KEGIATAN: Record<string, string> = {
  'BU-MICE': 'PMO UTama MICE',
  'BU-ITS': 'PMO UTama IT Solution',
  'BU-TCI': 'PMO UTama TCI',
  'BU-KLINIK': 'PMO UTama Klinik',
  KSU: 'PMO UTama Sekretariat Keuangan Umum',
};

export async function buildDraukTemplate(
  fiscalYear: number,
  units: { code: string; name: string }[],
  coas: { code: string; name: string }[] = []
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'PMO Finance';
  // Tampilan mengikuti file RKATU PMO hasil mapping KAK: judul tebal polos, baris judul dibekukan.
  const ws = wb.addWorksheet('DRAUK', { views: [{ state: 'frozen', ySplit: HEADER_ROW, xSplit: 0 }] });
  ws.columns = WIDTHS.map((width) => ({ width }));

  const head = ws.getRow(HEADER_ROW);
  head.values = [...KAK_HEADERS];
  head.eachCell((cell) => {
    cell.font = { bold: true, size: 11, name: 'Calibri' };
  });

  for (let r = FIRST_DATA_ROW; r <= LAST_DATA_ROW; r++) {
    const row = ws.getRow(r);
    row.getCell(4).numFmt = '@';
    // Nama COA terisi otomatis dari kode COA.
    row.getCell(5).value = { formula: `IF(D${r}="","",IFERROR(VLOOKUP(D${r},COA!$A:$B,2,FALSE),"COA tidak dikenal"))` } as ExcelJS.CellFormulaValue;
    row.getCell(6).numFmt = '#,##0.00';
    for (let c = 7; c <= 11; c++) row.getCell(c).numFmt = RP;
  }

  const subs = units.map((u) => SUB_KEGIATAN[u.code]).filter((s): s is string => Boolean(s));
  const dv = (ws as unknown as { dataValidations: { add(range: string, rule: ExcelJS.DataValidation): void } }).dataValidations;
  const range = (col: string) => `${col}${FIRST_DATA_ROW}:${col}${LAST_DATA_ROW}`;
  dv.add(range('B'), {
    type: 'list',
    allowBlank: true,
    formulae: [`"${subs.join(',')}"`],
    showErrorMessage: true,
    errorTitle: 'Sub Kegiatan Unit',
    error: `Pilih salah satu: ${subs.join(', ')}.`,
  });
  if (coas.length) {
    dv.add(range('D'), {
      type: 'list',
      allowBlank: true,
      formulae: [`COA!$A$2:$A$${coas.length + 1}`],
      showErrorMessage: true,
      errorStyle: 'warning',
      errorTitle: 'COA',
      error: 'Kode COA tidak ada di daftar sheet COA.',
    });
  }
  for (const col of ['F', 'G', 'H', 'I', 'J']) {
    dv.add(range(col), {
      type: 'decimal',
      operator: 'greaterThanOrEqual',
      allowBlank: true,
      formulae: [0],
      showErrorMessage: true,
      errorTitle: 'Angka',
      error: 'Isi angka rupiah, tidak boleh minus.',
    });
  }

  // ---------------- Sheet Alasan Mapping COA ----------------
  // Catatan kerja seperti di file RKATU PMO: alasan tiap detil KAK dipetakan ke COA. Tidak dibaca saat impor.
  const alasan = wb.addWorksheet('Alasan Mapping COA', { views: [{ state: 'frozen', ySplit: 1 }] });
  alasan.columns = [34, 60, 15, 40, 18, 16, 60, 14].map((width) => ({ width }));
  alasan.getRow(1).values = ['Sub Kegiatan Unit', 'Detil (KAK)', 'COA', 'Nama COA', 'Anggaran KAK', 'Bulan ceklis', 'Alasan', 'Perlu dicek'];
  alasan.getRow(1).font = { bold: true, size: 11, name: 'Calibri' };

  // ---------------- Sheet COA ----------------
  const coa = wb.addWorksheet('COA');
  coa.columns = [{ width: 16 }, { width: 56 }];
  coa.getRow(1).values = ['COA', 'Nama COA'];
  coa.getRow(1).font = { bold: true };
  coas.forEach((c, i) => {
    const cell = coa.getCell(i + 2, 1);
    cell.value = c.code;
    cell.numFmt = '@';
    coa.getCell(i + 2, 2).value = c.name;
  });

  // ---------------- Sheet Petunjuk ----------------
  const p = wb.addWorksheet('Petunjuk');
  p.columns = [{ width: 4 }, { width: 130 }];
  const lines: [string, boolean?][] = [
    [`PETUNJUK PENGISIAN TEMPLATE DRAUK ${fiscalYear}`, true],
    [''],
    ['1. Isi sheet DRAUK mulai baris 2. Satu baris untuk satu detil dari KAK.'],
    [`2. Sub Kegiatan Unit menentukan unit pemilik anggaran: ${subs.join(', ')}.`],
    ['   Pos di luar unit bisnis ditulis PMO UTama Sekretariat Keuangan Umum (KSU), termasuk honorarium dan BPJS seluruh pegawai PMO.'],
    ['3. COA diisi kode akun 12 angka dari sheet COA. Nama COA terisi otomatis.'],
    ['4. Prognosis TW I sampai TW IV diisi rupiah rencana pemakaian per triwulan:'],
    ['   TW I = Januari-Maret, TW II = April-Juni, TW III = Juli-September, TW IV = Oktober-Desember.'],
    ['   Pagu satu baris = TW I + TW II + TW III + TW IV. Triwulan yang tidak dipakai diisi 0.'],
    ['5. Harga Satuan diisi rata-rata per bulan, sebagai keterangan saja. Pagu tetap dihitung dari prognosis.'],
    ['6. Kolom Realisasi tidak dibaca. Realisasi dihitung aplikasi dari pembayaran yang dicatat Bendahara.'],
    ['7. Baris yang Detil-nya kosong dilewati. Kode IKPS boleh kosong.'],
    ['   Sheet Alasan Mapping COA untuk catatan alasan pemetaan COA. Sheet ini tidak dibaca saat impor.'],
    ['8. Simpan sebagai Excel Workbook (.xlsx), maksimal 3 MB, lalu upload lewat Ringkasan DRAUK > Impor DRAUK.'],
    ['9. Aplikasi memeriksa file dulu. Kalau ada yang salah, daftar baris, kolom, dan masalahnya muncul. Perbaiki di Excel lalu upload ulang.'],
    [''],
    ['CONTOH (IT Solution): Proyek Implementasi Promise, dilaksanakan Februari sampai Juli', true],
    ['   Sub Kegiatan Unit: PMO UTama IT Solution. COA: 520901070100 (Beban Perjalanan Dinas Unit Usaha).'],
    ['   Prognosis TW I = 160.000.000, TW II = 240.000.000, TW III = 80.000.000, TW IV = 0. Pagu = 480.000.000.'],
  ];
  lines.forEach(([t, bold], i) => {
    const c = p.getCell(i + 1, 2);
    c.value = t;
    c.font = bold ? { bold: true, size: i === 0 ? 14 : 11, color: { argb: 'FF0B2144' } } : { size: 11 };
  });

  return Buffer.from(await wb.xlsx.writeBuffer());
}
