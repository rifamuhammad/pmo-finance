import ExcelJS from 'exceljs';

/**
 * Peserta perjalanan dinas dari luar UT lewat Excel. Kolom: No, Nama*, Instansi*, Jabatan. Isian mulai baris 2, tanpa baris contoh.
 * Kelas perjalanannya tidak diisi di sini: Manager Unit memilihnya saat menyusun rincian biaya.
 */
export const PESERTA_LUAR_MAX_FILE_BYTES = 1024 * 1024;
export const PESERTA_MAX = 30;

const NAVY = 'FF0B2144';
const SHEET = 'Peserta Luar UT';

export async function buildTemplatePesertaLuar() {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'PMO Finance';
  const ws = wb.addWorksheet(SHEET, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = [{ width: 8 }, { width: 36 }, { width: 36 }, { width: 30 }];
  const head = ws.getRow(1);
  head.values = ['No', 'Nama*', 'Instansi*', 'Jabatan'];
  head.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
    cell.alignment = { vertical: 'middle' };
  });
  head.height = 20;
  for (let r = 2; r <= PESERTA_MAX + 1; r++) ws.getCell(`A${r}`).value = r - 1;

  const info = wb.addWorksheet('Petunjuk');
  info.columns = [{ width: 100 }];
  [
    `Isi satu peserta per baris di sheet "${SHEET}", mulai baris 2.`,
    'Khusus peserta dari luar UT. Pegawai UT di luar PMO ditambahkan langsung di form.',
    'Nama dan Instansi wajib diisi. Jabatan boleh kosong.',
    `Maksimal ${PESERTA_MAX} peserta dalam satu pengajuan, termasuk pegawai PMO.`,
  ].forEach((t, i) => (info.getCell(`A${i + 1}`).value = t));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    const o = v as any;
    if ('result' in o) return cellText(o.result);
    if ('richText' in o) return (o.richText as { text: string }[]).map((t) => t.text).join('').trim();
    if ('text' in o) return String(o.text).trim();
    return '';
  }
  return String(v).replace(/\s+/g, ' ').trim();
}
const norm = (s: string) => s.toUpperCase().replace(/[^A-Z]+/g, ' ').trim();

export interface PesertaLuarRow {
  baris: number;
  nama: string;
  instansi: string;
  jabatan: string | null;
}

/** Baca file Excel peserta dari luar UT. Baris yang salah dilaporkan per baris, supaya diperbaiki di file lalu diunggah ulang. */
export async function bacaPesertaLuar(buf: Buffer): Promise<{ rows: PesertaLuarRow[]; errors: string[] }> {
  if (buf.length === 0) return { rows: [], errors: ['File kosong.'] };
  if (buf.length > PESERTA_LUAR_MAX_FILE_BYTES) return { rows: [], errors: ['Ukuran file lebih dari 1 MB.'] };
  if (buf[0] !== 0x50 || buf[1] !== 0x4b) return { rows: [], errors: ['Bukan file Excel (.xlsx). Pakai template yang diunduh dari form ini.'] };
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as any);
  } catch {
    return { rows: [], errors: ['File tidak bisa dibaca. Pastikan formatnya Excel (.xlsx).'] };
  }
  for (const ws of wb.worksheets) {
    let headerRow = 0;
    let headers: string[] = [];
    for (let r = 1; r <= Math.min(ws.rowCount, 10); r++) {
      const vals = Array.from(ws.getRow(r).values as ExcelJS.CellValue[], (v) => norm(cellText(v)));
      if (vals.includes('NAMA') && vals.includes('INSTANSI')) {
        headerRow = r;
        headers = vals;
        break;
      }
    }
    if (!headerRow) continue;
    const col = (name: string) => headers.indexOf(name);
    const c = { nama: col('NAMA'), instansi: col('INSTANSI'), jabatan: col('JABATAN') };
    const rows: PesertaLuarRow[] = [];
    const errors: string[] = [];
    for (let r = headerRow + 1; r <= ws.rowCount; r++) {
      const v = ws.getRow(r).values as ExcelJS.CellValue[];
      const get = (i: number) => (i >= 0 ? cellText(v[i]) : '');
      const nama = get(c.nama);
      const instansi = get(c.instansi);
      const jabatan = get(c.jabatan);
      // Baris yang hanya berisi nomor urut dianggap kosong.
      if (!nama && !instansi && !jabatan) continue;
      const salah: string[] = [];
      if (nama.length < 2) salah.push('Nama wajib diisi');
      else if (nama.length > 120) salah.push('Nama maksimal 120 karakter');
      if (instansi.length < 2) salah.push('Instansi wajib diisi');
      else if (instansi.length > 120) salah.push('Instansi maksimal 120 karakter');
      if (jabatan.length > 120) salah.push('Jabatan maksimal 120 karakter');
      if (salah.length) errors.push(`Baris ${r}: ${salah.join(', ')}.`);
      else rows.push({ baris: r, nama, instansi, jabatan: jabatan || null });
    }
    const seen = new Map<string, number>();
    for (const row of rows) {
      const k = `${row.nama.toLowerCase()}|${row.instansi.toLowerCase()}`;
      if (seen.has(k)) errors.push(`Baris ${row.baris}: ${row.nama} (${row.instansi}) sudah ada di baris ${seen.get(k)}.`);
      else seen.set(k, row.baris);
    }
    if (!rows.length && !errors.length) errors.push(`Belum ada peserta di file. Isi mulai baris 2 di sheet ${SHEET}.`);
    if (rows.length > PESERTA_MAX) errors.push(`Maksimal ${PESERTA_MAX} peserta dalam satu pengajuan, file berisi ${rows.length}.`);
    return { rows: errors.length ? [] : rows, errors: errors.slice(0, 50) };
  }
  return { rows: [], errors: ['Kolom Nama dan Instansi tidak ditemukan. Pakai template yang diunduh dari form ini.'] };
}
