import { reportTable } from '../../utils/pmoTable';
import { applyLetterhead, LETTER_TOP, LETTER_BOTTOM } from '../../utils/pmoPdfLayout';
import { loadLetterhead } from '../../utils/pmoLetterhead';
/**
 * FIN-54: ekspor Buku Pajak ke PDF (A4 mendatar): rekap per masa lalu rincian pemotongan.
 */
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';

interface Input {
  year: number;
  masa: { period: string; pphLabel: string; accountCode: string | null; count: number; dpp: number; withheld: number; remitted: number; outstanding: number; status: string; remittances: { reference: string }[] }[];
  rows: { paidAt: string; docNumber: string; unit: { code: string }; vendor: string; npwp: string | null; pphLabel: string; dpp: number; rate: number; pph: number; ppn: number; period: string }[];
  monthName: (p: string) => string;
  printedBy: string;
}

const NAVY: [number, number, number] = [3, 70, 147];
const MUTED: [number, number, number] = [107, 114, 128];
const num = (n: number) => n.toLocaleString('id-ID', { maximumFractionDigits: 0 });
const STATUS: Record<string, string> = { DISETOR: 'Sudah disetor', BELUM_DISETOR: 'Belum disetor', SEBAGIAN: 'Sebagian', LEBIH_SETOR: 'Lebih setor' };

export async function downloadBukuPajakPdf(input: Input, fileName: string) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'landscape' });
  const w = doc.internal.pageSize.getWidth();
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.setTextColor(17, 24, 39);
  doc.text('BUKU PAJAK PENGELUARAN', w / 2, 50, { align: 'center' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  doc.setTextColor(...MUTED);
  doc.text(`PPh yang dipotong dari vendor · Tahun pajak ${input.year} · (Dalam Rupiah)`, w / 2, 56, { align: 'center' });

  const common = {
    theme: 'plain' as const,
    styles: { font: 'helvetica', fontSize: 8.5, cellPadding: 1.8, textColor: [17, 24, 39] as [number, number, number] },
    ...reportTable,
    margin: { left: 15, right: 15, top: LETTER_TOP, bottom: LETTER_BOTTOM },
  };

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor(...NAVY);
  doc.text('Rekap per Masa Pajak', 15, 66);
  const tot = input.masa.reduce((s, m) => ({ dpp: s.dpp + m.dpp, w: s.w + m.withheld, r: s.r + m.remitted, o: s.o + m.outstanding }), { dpp: 0, w: 0, r: 0, o: 0 });
  autoTable(doc, {
    ...common,
    startY: 69,
    head: [['Masa', 'Jenis PPh', 'Akun', 'Trx', 'DPP', 'PPh Dipotong', 'Disetor', 'Sisa', 'Status', 'NTPN']],
    body: input.masa.map((m) => [input.monthName(m.period), m.pphLabel, m.accountCode ?? '', String(m.count), num(m.dpp), num(m.withheld), num(m.remitted), num(m.outstanding), STATUS[m.status] ?? m.status, m.remittances.map((t) => t.reference).join(', ')]),
    foot: [['Jumlah', '', '', '', num(tot.dpp), num(tot.w), num(tot.r), num(tot.o), '', '']],
    columnStyles: { 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right' } },
    didParseCell: (d) => {
      if ((d.section === 'head' || d.section === 'foot') && d.column.index >= 3 && d.column.index <= 7) d.cell.styles.halign = 'right';
    },
  });

  let y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 10;
  if (y > 156) {
    doc.addPage();
    y = LETTER_TOP + 3;
  }
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor(...NAVY);
  doc.text('Rincian Pemotongan', 15, y);
  autoTable(doc, {
    ...common,
    startY: y + 3,
    head: [['Tanggal Bayar', 'Pengadaan', 'Unit', 'Vendor', 'NPWP', 'Jenis', 'DPP', 'Tarif', 'PPh', 'PPN']],
    body: input.rows.map((r) => [
      new Date(r.paidAt).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' }),
      r.docNumber,
      r.unit.code,
      r.vendor,
      r.npwp ?? '-',
      r.pphLabel,
      num(r.dpp),
      `${r.rate.toLocaleString('id-ID')}%`,
      num(r.pph),
      num(r.ppn),
    ]),
    columnStyles: { 6: { halign: 'right' }, 7: { halign: 'right' }, 8: { halign: 'right' }, 9: { halign: 'right' } },
    didParseCell: (d) => {
      if (d.section === 'head' && d.column.index >= 6) d.cell.styles.halign = 'right';
    },
  });

  const pages = doc.getNumberOfPages();
  const h = doc.internal.pageSize.getHeight();
  const printed = new Date().toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(...MUTED);
    doc.text(`Dicetak ${printed} oleh ${input.printedBy}`, 15, h - 16);
    doc.text(`Halaman ${i} dari ${pages}`, w - 15, h - 16, { align: 'right' });
  }
  doc.setProperties({ title: fileName.replace(/\.pdf$/, ''), creator: 'PMO UTama Finance ERP' });
  applyLetterhead(doc, await loadLetterhead());
  doc.save(fileName);
}
