import { reportTable } from '../../utils/pmoTable';
import { applyLetterhead, LETTER_TOP, LETTER_BOTTOM } from '../../utils/pmoPdfLayout';
import { loadLetterhead } from '../../utils/pmoLetterhead';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import type { LpjSnapshot, LpjVersionSummary } from './PaketLpjPage.vue';

function amount(value?: string | null) {
  if (!value) return '-';
  const [whole, cents = '00'] = value.split('.');
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + cents;
}

export function grantRows(data: LpjSnapshot) {
  return data.bankBooks.flatMap(bank => [
    ...bank.entries.filter(e => ['BLOCK_GRANT', 'BLOCK_GRANT_RECEIPT'].includes(e.sourceType))
      .map(e => [e.date, bank.account.code, e.reference, e.journalNumber, amount(e.debit), amount(e.credit)]),
    ...(bank.reconciliation.unpostedGrants ?? []).map(code =>
      ['-', bank.account.code, code, 'Belum dijurnal', '-', '-']),
  ]);
}

export async function createLpjPdf(data: LpjSnapshot, version?: LpjVersionSummary) {
  const pdf = new jsPDF({ format: 'a4', compress: true });
  const period = new Date(data.month + '-01T00:00:00Z').toLocaleDateString('id-ID', {
    timeZone: 'UTC', month: 'long', year: 'numeric',
  });
  const status = version ? (version.status === 'FINAL' ? 'Final' : 'Arsip') + ' v' + version.version : 'Draf';
  const titles: string[] = [];
  let y = 65;
  function section(title: string) {
    if (titles.length) pdf.addPage();
    titles[pdf.getNumberOfPages() - 1] = title;
    y = 65;
  }

  function table(head: string[], rows: string[][], numericFrom = head.length, widths: number[] = []) {
    autoTable(pdf, {
      startY: y, margin: { left: 14, right: 14, top: 65, bottom: LETTER_BOTTOM },
      head: [head], body: rows, theme: 'plain', rowPageBreak: 'avoid',
      styles: { fontSize: 8, cellPadding: 2.1, textColor: [27, 48, 72], overflow: 'linebreak' },
      ...reportTable,
      didParseCell(cell) {
        if (cell.section === 'body' && rows[cell.row.index]?.[1] === 'Total dan saldo akhir') {
          Object.assign(cell.cell.styles, reportTable.footStyles);
        }
        if (cell.column.index >= numericFrom) cell.cell.styles.halign = 'right';
        if (widths[cell.column.index]) cell.cell.styles.cellWidth = widths[cell.column.index];
      },
    });
    y = (pdf as jsPDF & {lastAutoTable: {finalY: number}}).lastAutoTable.finalY + 6;
  }

  const cash = data.cashBook;
  const tax = data.taxBook;
  const grants = grantRows(data);
  const physical = data.inspection;
  const cashOnly = data.cashOnly;
  const recon: Record<string, string> = {
    MATCHED: 'Cocok', DIFFERENCE: 'Selisih', INCOMPLETE: 'Bukti belum lengkap', PENDING: 'Menunggu',
  };
  section('Laporan Pertanggungjawaban Bulanan');
  const summary = (name: string, row: Pick<typeof cash, 'opening'|'totalIn'|'totalOut'|'closing'>) =>
    [name, amount(row.opening), amount(row.totalIn), amount(row.totalOut), amount(row.closing)];
  table(['Buku', 'Saldo awal', 'Masuk', 'Keluar', 'Saldo akhir'], [
    summary('Kas dan bank gabungan', cash),
    ...(cashOnly ? [summary('Kas tunai', cashOnly)] : []),
    summary('Rekening penerimaan', data.cashBookScopes.PENERIMAAN),
    summary('Rekening pengeluaran', data.cashBookScopes.PENGELUARAN),
  ], 1);
  table(['Kewajiban', 'Saldo awal', 'Potong / pungut', 'Setor / kurang', 'Saldo akhir'], [
    ['Pajak', amount(tax.openingBalance), amount(tax.totalWithheld), amount(tax.totalRemitted), amount(tax.closingBalance)],
  ], 1);
  table(['Pemeriksaan', 'Hasil'], [
    ['Periode', data.periodCode + ' · ' + ({ CLOSED: 'Ditutup', OPEN: 'Terbuka', LOCKED: 'Dikunci' }[data.periodStatus] ?? 'Belum tersedia')],
    ['Transfer internal', amount(cash.totalTransfer) + ' (terpisah dari arus masuk dan keluar gabungan)'],
    ['Kas fisik', physical ? amount(physical.total) + ' · Selisih ' + amount(physical.difference) : 'Belum ada data pemeriksaan'],
    ['Rekening cocok', data.bankBooks.filter(b => b.reconciliation.status === 'MATCHED').length + ' dari ' + data.bankBooks.length],
    ['Block Grant', grants.length ? grants.length + ' baris pada rincian Block Grant' : 'Tidak ada mutasi teridentifikasi di Buku Bank'],
    ['Lampiran', data.attachments.length + ' dokumen'],
    ['Pengesahan', version ? version.approvedByName + ' · ' + new Date(version.approvedAt).toLocaleString('id-ID', {timeZone:'Asia/Jakarta'}) + ' WIB' : 'Belum disahkan'],
    ...(version?.note ? [['Catatan', version.note]] : []),
  ], 2, [48]);
  if (y > 231) { pdf.addPage(); y = 65; }
  pdf.setFont('helvetica', 'normal').setFontSize(10).setTextColor(28, 48, 70);
  for (const [x, role] of [[55, 'Bendahara'], [155, 'Manajer Keuangan']] as const) {
    pdf.text(role, x, y + 6, { align: 'center' });
    pdf.line(x - 28, y + 32, x + 28, y + 32);
  }

  section('Berita Acara Pemeriksaan Kas dan Rekonsiliasi');
  table(['Pemeriksaan kas', 'Keterangan'], [
    ['Tanggal pemeriksaan', physical?.inspectedOn ?? 'Belum dicatat'],
    ['Dicatat oleh', physical?.recordedByName ?? '-'],
    ['Saldo buku kas tunai', amount(cashOnly?.closing)],
    ['Jumlah fisik', amount(physical?.total)],
    ['Selisih fisik dikurangi buku', amount(physical?.difference)],
    ['Penjelasan', physical?.note || '-'],
  ], 2, [55]);
  if (physical) table(['Pecahan', 'Satuan', 'Jumlah', 'Nilai'], physical.items.map(item => [
    amount(String(item.value)), item.unit, String(item.quantity), amount(String(item.quantity * item.value)),
  ]), 2);
  table(['Rekening', 'Status', 'Saldo akhir buku', 'Rekening koran', 'Buku - koran'], data.bankBooks.map(b => [
    b.account.name + ' ' + b.account.number, recon[b.reconciliation.status], amount(b.closingBalance),
    amount(b.reconciliation.evidence?.closingBalance), amount(b.reconciliation.closingDifference),
  ]), 2);
  if (cash.notices.length) table(['Rekening', 'Tindak lanjut'], cash.notices.map(n => [n.account, n.detail || recon[n.status] || n.status]));

  function cashLedger(title: string, book: typeof cash) {
    section(title);
    table(['Tanggal', 'Uraian dan jurnal', 'Masuk', 'Keluar', 'Transfer', 'Saldo'], [
      ['', 'Saldo awal', '', '', '', amount(book.opening)],
      ...book.rows.map(r => [r.date, r.description + '\n' + r.journalNumber, amount(r.cashIn), amount(r.cashOut), amount(r.transfer), amount(r.balance)]),
      ['', 'Total dan saldo akhir', amount(book.totalIn), amount(book.totalOut), amount(book.totalTransfer), amount(book.closing)],
    ], 2, [22, 48, 28, 28, 26, 30]);
  }
  cashLedger('Buku Kas Umum', cash);
  if (cashOnly) cashLedger('Buku Kas Tunai', cashOnly);
  if (grants.length) {
    section('Block Grant');
    table(['Tanggal', 'Rekening', 'Referensi', 'Jurnal', 'Debit', 'Kredit'], grants, 4);
  }
  for (const bank of data.bankBooks) {
    section('Buku Bank · ' + bank.account.code);
    table(['Rekening', 'Bukti saldo', 'Saldo awal koran', 'Saldo akhir koran'], [[
      bank.account.name + ' ' + bank.account.number, bank.reconciliation.evidence?.reference ?? 'Belum tersedia',
      amount(bank.reconciliation.evidence?.openingBalance), amount(bank.reconciliation.evidence?.closingBalance),
    ]], 2);
    table(['Tanggal', 'Uraian dan jurnal', 'Debit', 'Kredit', 'Saldo'], [
      ['', 'Saldo awal', '', '', amount(bank.openingBalance)],
      ...bank.entries.map(e => [e.date, e.description + '\n' + e.journalNumber, amount(e.debit), amount(e.credit), amount(e.runningBalance)]),
      ['', 'Total dan saldo akhir', amount(bank.totalDebit), amount(bank.totalCredit), amount(bank.closingBalance)],
    ], 2, [23, 66, 31, 31, 31]);
  }
  section('Buku Pajak');
  table(['Tanggal', 'Pajak dan jurnal', 'Potong / pungut', 'Setor / kurang', 'Saldo'], [
    ['', 'Saldo awal', '', '', amount(tax.openingBalance)],
    ...tax.entries.map(e => [e.date, e.taxLabel + ' · ' + e.description + '\n' + e.journalNumber, amount(e.withheld), amount(e.remitted), amount(e.runningBalance)]),
    ['', 'Total dan saldo akhir', amount(tax.totalWithheld), amount(tax.totalRemitted), amount(tax.closingBalance)],
  ], 2, [23, 66, 31, 31, 31]);
  if (tax.notices.length) table(['Catatan sumber pajak'], tax.notices.map(n => [n.message]));
  section('Daftar Lampiran');
  table(['Diunggah', 'Dokumen', 'Jenis', 'Modul', 'Jurnal sumber', 'Pengunggah'], data.attachments.length
    ? data.attachments.map(a => [a.uploadedAt, a.displayName, a.documentType, a.module, a.journals?.join(', ') ?? '-', a.uploadedByName])
    : [['', 'Belum ada lampiran', '', '', '', '']]);

  let title = '';
  for (let page = 1; page <= pdf.getNumberOfPages(); page++) {
    pdf.setPage(page);
    title = titles[page - 1] ?? title;
    pdf.setTextColor(19, 58, 99).setFont('helvetica', 'bold').setFontSize(12);
    pdf.text('LPJ Bulanan', 14, LETTER_TOP + 2);
    pdf.setFontSize(10).text(period + '  /  ' + status, 196, LETTER_TOP + 2, { align: 'right' });
    pdf.setDrawColor(190, 207, 225).line(14, 52, 196, 52);
    pdf.setFontSize(14).text(title, 14, 60, { maxWidth: 182 });
    pdf.setFontSize(8).setFont('helvetica', 'normal');
    pdf.text('LPJ PMO · Nominal dalam rupiah', 14, 281);
    pdf.text(page + ' / ' + pdf.getNumberOfPages(), 196, 281, { align: 'right' });
  }
  applyLetterhead(pdf, await loadLetterhead());
  return pdf;
}
