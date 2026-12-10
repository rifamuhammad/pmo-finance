/**
 * FIN-48: ekspor laporan keuangan ke PDF (A4 tegak) dengan kop, periode, nomor halaman, dan kolom tanda tangan.
 */
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { formatAccounting, type Statement } from './statements';

export interface PdfMeta {
  unitLabel: string;
  periodLabel: string;
  printedBy: string;
  /** FIN-58: bulan dalam periode ini belum semua ditutup, jadi angkanya belum final. */
  draft?: boolean;
}

const NAVY: [number, number, number] = [3, 70, 147];
const INK: [number, number, number] = [17, 24, 39];
const MUTED: [number, number, number] = [107, 114, 128];
const LINE: [number, number, number] = [209, 213, 219];

function header(doc: jsPDF, st: Statement, meta: PdfMeta) {
  const w = doc.internal.pageSize.getWidth();
  doc.setFillColor(...NAVY);
  doc.rect(0, 0, w, 4, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.setTextColor(...NAVY);
  doc.text('PMO UTama', 15, 16);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(...MUTED);
  doc.text('Finance ERP', 15, 20.5);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.setTextColor(...INK);
  doc.text(st.title.toUpperCase(), w / 2, 32, { align: 'center' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  doc.setTextColor(...MUTED);
  doc.text(meta.unitLabel, w / 2, 38, { align: 'center' });
  doc.text(meta.periodLabel, w / 2, 43, { align: 'center' });
  doc.text('(Dalam Rupiah)', w / 2, 48, { align: 'center' });
  if (meta.draft) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(185, 28, 28);
    doc.text('SEMENTARA, BELUM TUTUP BUKU', w - 15, 20.5, { align: 'right' });
    doc.setFont('helvetica', 'normal');
  }
  doc.setDrawColor(...LINE);
  doc.setLineWidth(0.3);
  doc.line(15, 52, w - 15, 52);
}

function signatures(doc: jsPDF, startY: number) {
  const w = doc.internal.pageSize.getWidth();
  const h = doc.internal.pageSize.getHeight();
  let y = startY + 14;
  if (y + 40 > h - 18) {
    doc.addPage();
    y = 30;
  }
  const today = new Date().toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  doc.setTextColor(...INK);
  doc.text(today, w - 15, y, { align: 'right' });
  const cols = [
    { x: 50, role: 'Disusun oleh,', title: 'Manager Keuangan' },
    { x: w - 50, role: 'Disetujui oleh,', title: 'General Manager PMO' },
  ];
  for (const c of cols) {
    doc.text(c.role, c.x, y + 8, { align: 'center' });
    doc.setDrawColor(...INK);
    doc.line(c.x - 28, y + 32, c.x + 28, y + 32);
    doc.text(c.title, c.x, y + 37, { align: 'center' });
  }
}

function footers(doc: jsPDF, meta: PdfMeta) {
  const pages = doc.getNumberOfPages();
  const w = doc.internal.pageSize.getWidth();
  const h = doc.internal.pageSize.getHeight();
  const printed = new Date().toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(...MUTED);
    doc.text(`Dicetak ${printed} oleh ${meta.printedBy} · Disusun sesuai ISAK 335`, 15, h - 10);
    doc.text(`Halaman ${i} dari ${pages}`, w - 15, h - 10, { align: 'right' });
  }
}

function addStatement(doc: jsPDF, st: Statement, meta: PdfMeta) {
  header(doc, st, meta);
  autoTable(doc, {
    startY: 56,
    margin: { left: 15, right: 15, top: 56 },
    head: [['Uraian', 'Kode Akun', 'Jumlah']],
    body: st.rows.map((r) => [
      { content: r.label, styles: { cellPadding: { left: 2 + r.level * 5, top: 1.6, bottom: 1.6, right: 2 } } },
      r.code ?? '',
      r.kind === 'heading' ? '' : formatAccounting(r.amount),
    ]),
    theme: 'plain',
    styles: { font: 'helvetica', fontSize: 9, textColor: INK, cellPadding: 1.6, valign: 'middle' },
    headStyles: { fillColor: [243, 244, 246], textColor: [55, 65, 81], fontStyle: 'bold', fontSize: 8.5 },
    columnStyles: { 0: { cellWidth: 'auto' }, 1: { cellWidth: 32, textColor: MUTED, fontSize: 8 }, 2: { cellWidth: 42, halign: 'right' } },
    didParseCell: (data) => {
      if (data.section === 'head' && data.column.index === 2) data.cell.styles.halign = 'right';
      if (data.section !== 'body') return;
      const r = st.rows[data.row.index];
      if (r.kind === 'heading') {
        data.cell.styles.fontStyle = 'bold';
        if (r.level === 0) data.cell.styles.textColor = NAVY;
      }
      if (r.kind === 'subtotal') data.cell.styles.fontStyle = 'bold';
      if (r.kind === 'total' || r.kind === 'grand') {
        data.cell.styles.fontStyle = 'bold';
        data.cell.styles.fillColor = r.kind === 'grand' ? [232, 240, 250] : [249, 250, 251];
      }
    },
    didDrawCell: (data) => {
      if (data.section !== 'body' || data.column.index !== 2) return;
      const r = st.rows[data.row.index];
      const { x, y, width, height } = data.cell;
      if (r.kind === 'subtotal' || r.kind === 'total') {
        data.doc.setDrawColor(...INK);
        data.doc.setLineWidth(0.2);
        data.doc.line(x + 4, y, x + width, y);
      }
      if (r.kind === 'grand') {
        // Garis ganda di bawah angka total akhir, kebiasaan laporan keuangan.
        data.doc.setDrawColor(...INK);
        data.doc.setLineWidth(0.25);
        data.doc.line(x + 4, y, x + width, y);
        data.doc.line(x + 4, y + height - 0.6, x + width, y + height - 0.6);
        data.doc.line(x + 4, y + height + 0.4, x + width, y + height + 0.4);
      }
    },
  });
  const endY = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY;
  if (st.note) {
    doc.setFontSize(8.5);
    doc.setTextColor(...(st.note.tone === 'ok' ? ([4, 120, 87] as [number, number, number]) : ([185, 28, 28] as [number, number, number])));
    doc.text(st.note.text, 15, endY + 6);
  }
  signatures(doc, endY + (st.note ? 6 : 0));
}

/** Unduh satu atau beberapa laporan dalam satu file PDF. */
export function downloadStatementsPdf(statements: Statement[], meta: PdfMeta, fileName: string) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });
  statements.forEach((st, i) => {
    if (i > 0) doc.addPage();
    addStatement(doc, st, meta);
  });
  footers(doc, meta);
  doc.setProperties({ title: fileName.replace(/\.pdf$/, ''), creator: 'PMO UTama Finance ERP' });
  doc.save(fileName);
}
