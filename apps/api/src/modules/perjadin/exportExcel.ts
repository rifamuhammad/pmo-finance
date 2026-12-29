import ExcelJS from 'exceljs';

export interface ExportRow {
  docNumber: string;
  unitName: string;
  unitCode: string;
  status: string;
  statusLabel: string;
  kotaTujuan: string;
  provinsi: string;
  tanggalBerangkat: string;
  tanggalKembali: string;
  hari: number;
  moda: string;
  pesertaTeks: string;
  jumlahPeserta: number;
  drauk: string;
  posDrauk: string;
  caraBayar: 'UANG_MUKA' | 'TALANGAN';
  totalAmount: number | null;
  advanceAmount: number;
  realizedAmount: number | null;
  selisih: number | null;
  hariPascaKembali: number;
  terlambatSpj: boolean;
  nomorSurat: string;
  advanceRef: string;
  settleRef: string;
  createdByName: string;
  keperluan: string;
  diSpj: boolean;
}

const RUPIAH = '#,##0';
const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
const TOTAL_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
const LATE_FONT: Partial<ExcelJS.Font> = { color: { argb: 'FFB91C1C' }, bold: true };
const BORDER_THIN: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
  bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
};

function styleHeader(ws: ExcelJS.Worksheet) {
  const row = ws.getRow(1);
  row.font = { bold: true, color: { argb: 'FF0B2144' } };
  row.fill = HEADER_FILL;
  row.alignment = { vertical: 'middle' };
  row.height = 24;
  ws.views = [{ state: 'frozen', ySplit: 1 }];
}

function fmtTanggal(iso: string) {
  if (!iso) return '-';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return y && m && d ? `${d}/${m}/${y}` : iso;
}

function statusTenggat(r: ExportRow) {
  if (r.status === 'SELESAI') return 'Selesai';
  if (r.status === 'DIBATALKAN') return 'Dibatalkan';
  if (r.status === 'SPJ_DIAJUKAN' || r.status === 'SPJ_MENUNGGU_KEUANGAN' || r.status === 'SPJ_MENUNGGU_GM') return 'SPJ Diajukan';
  if (r.hariPascaKembali < 0) return 'Belum pulang';
  if (r.hariPascaKembali === 0) return 'Pulang hari ini';
  return r.terlambatSpj ? `Terlambat (${r.hariPascaKembali} hari)` : `${r.hariPascaKembali} hari pasca pulang`;
}

export async function buildPerjadinExport(rows: ExportRow[], tab: 'pengajuan' | 'spj' | 'semua'): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'PMO UTama ERP';
  wb.created = new Date();

  const listPengajuan = rows.filter((r) => !r.diSpj);
  const listSpj = rows.filter((r) => r.diSpj);

  if (tab === 'pengajuan' || tab === 'semua') {
    const ws = wb.addWorksheet('Pengajuan Perjadin');
    ws.columns = [
      { header: 'Nomor', key: 'docNumber', width: 17 },
      { header: 'Unit', key: 'unit', width: 22 },
      { header: 'Tujuan', key: 'tujuan', width: 28 },
      { header: 'Berangkat', key: 'berangkat', width: 13 },
      { header: 'Kembali', key: 'kembali', width: 13 },
      { header: 'Hari', key: 'hari', width: 7 },
      { header: 'Moda', key: 'moda', width: 15 },
      { header: 'Peserta', key: 'peserta', width: 32 },
      { header: 'Pos DRAUK', key: 'pos', width: 28 },
      { header: 'Cara Bayar', key: 'caraBayar', width: 13 },
      { header: 'Total Disetujui (Rp)', key: 'total', width: 20, style: { numFmt: RUPIAH } },
      { header: 'Status', key: 'status', width: 24 },
      { header: 'No. Surat Tugas', key: 'nomorSurat', width: 22 },
      { header: 'Pengaju', key: 'pengaju', width: 22 },
      { header: 'Keperluan', key: 'keperluan', width: 38 },
    ];
    styleHeader(ws);

    let sumTotal = 0;
    for (const r of listPengajuan) {
      if (r.totalAmount !== null && r.status !== 'DIBATALKAN' && r.status !== 'DITOLAK') sumTotal += r.totalAmount;
      ws.addRow({
        docNumber: r.docNumber,
        unit: `${r.unitCode} - ${r.unitName}`,
        tujuan: `${r.kotaTujuan}, ${r.provinsi}`,
        berangkat: fmtTanggal(r.tanggalBerangkat),
        kembali: fmtTanggal(r.tanggalKembali),
        hari: r.hari,
        moda: r.moda || '-',
        peserta: r.pesertaTeks,
        pos: `${r.posDrauk} (${r.drauk})`,
        caraBayar: r.caraBayar === 'UANG_MUKA' ? 'Uang Muka' : 'Talangan',
        total: r.totalAmount,
        status: r.statusLabel,
        nomorSurat: r.nomorSurat || '-',
        pengaju: r.createdByName,
        keperluan: r.keperluan,
      });
    }

    const foot = ws.addRow({
      docNumber: 'TOTAL AKTIF',
      unit: `${listPengajuan.length} pengajuan`,
      total: sumTotal,
    });
    foot.font = { bold: true };
    foot.fill = TOTAL_FILL;
    foot.border = BORDER_THIN;
  }

  if (tab === 'spj' || tab === 'semua') {
    const ws = wb.addWorksheet('SPJ & Uang Muka');
    ws.columns = [
      { header: 'Nomor', key: 'docNumber', width: 17 },
      { header: 'Unit', key: 'unit', width: 22 },
      { header: 'Tujuan', key: 'tujuan', width: 28 },
      { header: 'Tanggal Kembali', key: 'kembali', width: 15 },
      { header: 'Status Tenggat (Batas 5 Hari)', key: 'tenggat', width: 26 },
      { header: 'Pelaksana', key: 'pelaksana', width: 28 },
      { header: 'Cara Bayar', key: 'caraBayar', width: 13 },
      { header: 'Disetujui (Rp)', key: 'disetujui', width: 18, style: { numFmt: RUPIAH } },
      { header: 'Uang Muka (Rp)', key: 'uangMuka', width: 18, style: { numFmt: RUPIAH } },
      { header: 'Realisasi SPJ (Rp)', key: 'realisasi', width: 18, style: { numFmt: RUPIAH } },
      { header: 'Selisih / Kembali (Rp)', key: 'selisih', width: 20, style: { numFmt: RUPIAH } },
      { header: 'Status', key: 'status', width: 26 },
      { header: 'Bukti Uang Muka', key: 'advanceRef', width: 18 },
      { header: 'Bukti Pelunasan / Batal', key: 'settleRef', width: 20 },
    ];
    styleHeader(ws);

    let sumDisetujui = 0;
    let sumUm = 0;
    let sumReal = 0;
    for (const r of listSpj) {
      if (r.status !== 'DIBATALKAN') {
        sumDisetujui += r.totalAmount ?? 0;
        sumUm += r.advanceAmount;
        sumReal += r.realizedAmount ?? 0;
      }
      const row = ws.addRow({
        docNumber: r.docNumber,
        unit: `${r.unitCode} - ${r.unitName}`,
        tujuan: `${r.kotaTujuan}, ${r.provinsi}`,
        kembali: fmtTanggal(r.tanggalKembali),
        tenggat: statusTenggat(r),
        pelaksana: r.pesertaTeks,
        caraBayar: r.caraBayar === 'UANG_MUKA' ? 'Uang Muka' : 'Talangan',
        disetujui: r.totalAmount ?? 0,
        uangMuka: r.advanceAmount,
        realisasi: r.status === 'DIBATALKAN' ? 0 : r.realizedAmount,
        selisih: r.status === 'DIBATALKAN' ? 0 : r.selisih,
        status: r.statusLabel,
        advanceRef: r.advanceRef || '-',
        settleRef: r.settleRef || '-',
      });
      if (r.terlambatSpj) row.getCell('tenggat').font = LATE_FONT;
    }

    const foot = ws.addRow({
      docNumber: 'TOTAL AKTIF',
      unit: `${listSpj.length} perjalanan`,
      disetujui: sumDisetujui,
      uangMuka: sumUm,
      realisasi: sumReal,
      selisih: sumUm - sumReal,
    });
    foot.font = { bold: true };
    foot.fill = TOTAL_FILL;
    foot.border = BORDER_THIN;
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}
