/**
 * FIN-48: ekspor Neraca Saldo (A4 tegak) dan Buku Besar per akun (A4 mendatar) ke PDF.
 */
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { acc, fmtDate, sourceLabel, TYPE_LABEL, type LedgerAccount, type buildTrial } from './ledger';

interface Meta {
  unitLabel: string;
  periodLabel: string;
  printedBy: string;
}

const NAVY: [number, number, number] = [3, 70, 147];
const INK: [number, number, number] = [17, 24, 39];
const MUTED: [number, number, number] = [107, 114, 128];

function header(doc: jsPDF, title: string, meta: Meta) {
  const w = doc.internal.pageSize.getWidth();
  doc.setFillColor(...NAVY);
  doc.rect(0, 0, w, 4, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.setTextColor(...NAVY);
  doc.text('PMO UTama', 15, 15);
  doc.setFontSize(14);
  doc.setTextColor(...INK);
  doc.text(title, w / 2, 24, { align: 'center' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  doc.setTextColor(...MUTED);
  doc.text(`${meta.unitLabel} · ${meta.periodLabel} · (Dalam Rupiah)`, w / 2, 30, { align: 'center' });
}

function footer(doc: jsPDF, meta: Meta) {
  const pages = doc.getNumberOfPages();
  const printed = new Date().toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    const w = doc.internal.pageSize.getWidth();
    const h = doc.internal.pageSize.getHeight();
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(...MUTED);
    doc.text(`Dicetak ${printed} oleh ${meta.printedBy}`, 15, h - 8);
    doc.text(`Halaman ${i} dari ${pages}`, w - 15, h - 8, { align: 'right' });
  }
}

const base = {
  theme: 'plain' as const,
  styles: { font: 'helvetica', fontSize: 8.5, cellPadding: 1.8, textColor: INK },
  headStyles: { fillColor: [243, 244, 246] as [number, number, number], textColor: [55, 65, 81] as [number, number, number], fontStyle: 'bold' as const },
  margin: { left: 15, right: 15 },
};

export function downloadTrialPdf(trial: ReturnType<typeof buildTrial>, meta: Meta, fileName: string) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });
  header(doc, 'NERACA SALDO', meta);
  const body: (string | { content: string; colSpan?: number; styles?: object })[][] = [];
  for (const g of trial.groups) {
    body.push([{ content: g.label, colSpan: 6, styles: { fontStyle: 'bold', textColor: NAVY } }]);
    for (const r of g.rows) body.push([r.code, r.name, acc(r.debit), acc(r.credit), acc(r.endDebit), acc(r.endCredit)]);
  }
  autoTable(doc, {
    ...base,
    startY: 36,
    head: [['Kode Akun', 'Nama Akun', 'Mutasi Debit', 'Mutasi Kredit', 'Saldo Debit', 'Saldo Kredit']],
    body,
    foot: [['', 'Jumlah', acc(trial.totals.debit), acc(trial.totals.credit), acc(trial.totals.endDebit), acc(trial.totals.endCredit)]],
    footStyles: { fillColor: [232, 240, 250], fontStyle: 'bold', textColor: [11, 33, 68] },
    columnStyles: { 0: { cellWidth: 26, textColor: MUTED }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' } },
    didParseCell: (d) => {
      if ((d.section === 'head' || d.section === 'foot') && d.column.index >= 2) d.cell.styles.halign = 'right';
    },
  });
  const y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 6;
  doc.setFontSize(8.5);
  doc.setTextColor(...(trial.balanced ? [4, 120, 87] : [185, 28, 28]) as [number, number, number]);
  doc.text(trial.balanced ? 'Neraca saldo seimbang: jumlah debit sama dengan jumlah kredit.' : 'Neraca saldo tidak seimbang. Periksa jurnal pada periode ini.', 15, y);
  footer(doc, meta);
  doc.setProperties({ title: fileName.replace(/\.pdf$/, ''), creator: 'PMO UTama Finance ERP' });
  doc.save(fileName);
}

export function downloadLedgerPdf(accounts: LedgerAccount[], meta: Meta, fileName: string) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'landscape' });
  header(doc, 'BUKU BESAR', meta);
  let y = 38;
  const h = doc.internal.pageSize.getHeight();
  accounts.forEach((a) => {
    if (y > h - 45) {
      doc.addPage();
      y = 20;
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(...NAVY);
    doc.text(`${a.accountCode}  ${a.accountName}`, 15, y);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(...MUTED);
    doc.text(`${TYPE_LABEL[a.accountType] ?? a.accountType} · saldo normal ${a.normalBalance === 'DEBIT' ? 'debit' : 'kredit'}`, 15, y + 4.5);
    const opening = a.openingBalance ?? 0;
    autoTable(doc, {
      ...base,
      startY: y + 7,
      head: [['Tanggal', 'No. Jurnal', 'Sumber', 'Unit', 'Keterangan', 'Debit', 'Kredit', 'Saldo']],
      body: [
        ['', '', '', '', { content: 'Saldo awal', styles: { fontStyle: 'italic', textColor: MUTED } } as never, '', '', acc(opening)],
        ...a.entries.map((e) => [fmtDate(e.entryDate), e.journalNumber, e.sourceDocNumber ?? sourceLabel(e.sourceType), e.businessUnitCode, e.description, acc(e.debit), acc(e.credit), acc(e.runningBalance)]),
      ],
      foot: [['', '', '', '', 'Jumlah mutasi dan saldo akhir', acc(a.totalDebit), acc(a.totalCredit), acc(a.endingBalance)]],
      footStyles: { fillColor: [232, 240, 250], fontStyle: 'bold', textColor: [11, 33, 68] },
      columnStyles: { 0: { cellWidth: 22 }, 1: { cellWidth: 34 }, 2: { cellWidth: 34 }, 3: { cellWidth: 20 }, 5: { halign: 'right', cellWidth: 28 }, 6: { halign: 'right', cellWidth: 28 }, 7: { halign: 'right', cellWidth: 30 } },
      didParseCell: (d) => {
        if ((d.section === 'head' || d.section === 'foot') && d.column.index >= 5) d.cell.styles.halign = 'right';
      },
    });
    y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 10;
  });
  footer(doc, meta);
  doc.setProperties({ title: fileName.replace(/\.pdf$/, ''), creator: 'PMO UTama Finance ERP' });
  doc.save(fileName);
}

/** FIN-58: neraca lajur 10 kolom, A4 mendatar. */
export interface WorksheetRow {
  code: string;
  name: string;
  tbDebit: number;
  tbCredit: number;
  adjDebit: number;
  adjCredit: number;
  adjustedDebit: number;
  adjustedCredit: number;
  actDebit: number;
  actCredit: number;
  posDebit: number;
  posCredit: number;
}
export type WorksheetTotals = Omit<WorksheetRow, 'code' | 'name'>;
const WS_COLS = ['tbDebit', 'tbCredit', 'adjDebit', 'adjCredit', 'adjustedDebit', 'adjustedCredit', 'actDebit', 'actCredit', 'posDebit', 'posCredit'] as const;

export function downloadWorksheetPdf(rows: WorksheetRow[], totals: WorksheetTotals, surplus: number, meta: Meta, fileName: string) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'landscape' });
  header(doc, 'NERACA LAJUR', meta);
  const groupHead = [
    { content: 'Kode', rowSpan: 2 },
    { content: 'Nama Akun', rowSpan: 2 },
    { content: 'Neraca Saldo', colSpan: 2 },
    { content: 'Penyesuaian', colSpan: 2 },
    { content: 'NS Disesuaikan', colSpan: 2 },
    { content: 'Lap. Aktivitas', colSpan: 2 },
    { content: 'Posisi Keuangan', colSpan: 2 },
  ];
  const dk = Array.from({ length: 5 }, () => ['Debit', 'Kredit']).flat();
  const surplusRow = ['', surplus >= 0 ? 'Surplus tahun berjalan' : 'Defisit tahun berjalan', '', '', '', '', '', '', surplus >= 0 ? acc(surplus) : '', surplus < 0 ? acc(-surplus) : '', surplus < 0 ? acc(-surplus) : '', surplus >= 0 ? acc(surplus) : ''];
  const finalAct = [totals.actDebit + Math.max(surplus, 0), totals.actCredit + Math.max(-surplus, 0)];
  const finalPos = [totals.posDebit + Math.max(-surplus, 0), totals.posCredit + Math.max(surplus, 0)];
  autoTable(doc, {
    ...base,
    styles: { ...base.styles, fontSize: 6.6, cellPadding: 1.2 },
    margin: { left: 10, right: 10 },
    startY: 36,
    head: [groupHead as never, dk],
    body: [...rows.map((r) => [r.code, r.name, ...WS_COLS.map((k) => acc(r[k]))]), surplusRow],
    foot: [['', 'Jumlah', ...WS_COLS.slice(0, 6).map((k) => acc(totals[k])), acc(finalAct[0]), acc(finalAct[1]), acc(finalPos[0]), acc(finalPos[1])]],
    footStyles: { fillColor: [232, 240, 250], fontStyle: 'bold', textColor: [11, 33, 68] },
    columnStyles: { 0: { cellWidth: 19, textColor: MUTED }, 1: { cellWidth: 'auto' as const }, ...Object.fromEntries(WS_COLS.map((_, i) => [i + 2, { halign: 'right' as const, cellWidth: 20 }])) },
    didParseCell: (d) => {
      if (d.section === 'head') d.cell.styles.halign = 'center';
      if (d.section === 'foot' && d.column.index >= 2) d.cell.styles.halign = 'right';
      if (d.section === 'body' && d.row.index === rows.length) d.cell.styles.fontStyle = 'italic';
    },
  });
  footer(doc, meta);
  doc.setProperties({ title: fileName.replace(/\.pdf$/, ''), creator: 'PMO UTama Finance ERP' });
  doc.save(fileName);
}
