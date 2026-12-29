/**
 * FIN-48: olah data /accounting/ledger menjadi Neraca Saldo dan Buku Besar per akun.
 */
export interface LedgerEntry {
  id: string;
  journalNumber: string;
  entryDate: string;
  sourceType: string | null;
  sourceDocNumber: string | null;
  businessUnitCode: string;
  description: string;
  debit: number;
  credit: number;
  runningBalance: number;
}

export interface LedgerAccount {
  accountCode: string;
  accountName: string;
  accountType: string;
  normalBalance: 'DEBIT' | 'CREDIT';
  openingBalance?: number;
  totalDebit: number;
  totalCredit: number;
  endingBalance: number;
  entries: LedgerEntry[];
}

export const TYPE_LABEL: Record<string, string> = {
  ASSET: 'Aset',
  LIABILITY: 'Liabilitas',
  EQUITY: 'Aset Neto',
  REVENUE: 'Pendapatan',
  EXPENSE: 'Beban',
};
export const TYPE_ORDER = ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'];

export interface TrialRow {
  code: string;
  name: string;
  type: string;
  normal: 'DEBIT' | 'CREDIT';
  opening: number;
  debit: number;
  credit: number;
  /** Saldo akhir ditaruh di kolom sesuai tandanya: saldo normal debit positif masuk kolom debit. */
  endDebit: number;
  endCredit: number;
  hasActivity: boolean;
}

export interface TrialGroup {
  type: string;
  label: string;
  rows: TrialRow[];
  endDebit: number;
  endCredit: number;
}

export function buildTrial(accounts: LedgerAccount[], showEmpty: boolean) {
  const rows: TrialRow[] = accounts.map((a) => {
    const end = a.endingBalance;
    const debitSide = a.normalBalance === 'DEBIT' ? end >= 0 : end < 0;
    const opening = a.openingBalance ?? 0;
    return {
      code: a.accountCode,
      name: a.accountName,
      type: a.accountType,
      normal: a.normalBalance,
      opening,
      debit: a.totalDebit,
      credit: a.totalCredit,
      endDebit: debitSide ? Math.abs(end) : 0,
      endCredit: debitSide ? 0 : Math.abs(end),
      hasActivity: a.totalDebit !== 0 || a.totalCredit !== 0 || opening !== 0,
    };
  });
  const visible = rows.filter((r) => showEmpty || r.hasActivity);
  const groups: TrialGroup[] = TYPE_ORDER.map((t) => {
    const rs = visible.filter((r) => r.type === t);
    return { type: t, label: TYPE_LABEL[t] ?? t, rows: rs, endDebit: sum(rs, 'endDebit'), endCredit: sum(rs, 'endCredit') };
  }).filter((g) => g.rows.length);
  const other = visible.filter((r) => !TYPE_ORDER.includes(r.type));
  if (other.length) groups.push({ type: 'OTHER', label: 'Lainnya', rows: other, endDebit: sum(other, 'endDebit'), endCredit: sum(other, 'endCredit') });
  const totals = {
    debit: sum(rows, 'debit'),
    credit: sum(rows, 'credit'),
    endDebit: sum(rows, 'endDebit'),
    endCredit: sum(rows, 'endCredit'),
  };
  return {
    groups,
    totals,
    balanced: Math.round(totals.endDebit * 100) === Math.round(totals.endCredit * 100) && Math.round(totals.debit * 100) === Math.round(totals.credit * 100),
    activeCount: rows.filter((r) => r.hasActivity).length,
  };
}

function sum<T>(rows: T[], key: keyof T) {
  return Math.round(rows.reduce((s, r) => s + Number(r[key]), 0) * 100) / 100;
}

const SOURCE_LABEL: Record<string, string> = {
  COST_REQUEST_PAYMENT: 'Pembayaran pengadaan',
  COST_REQUEST_PAYMENT_REVERSAL: 'Pembatalan pembayaran',
  TAX_REMITTANCE: 'Setor pajak',
  MANUAL: 'Jurnal umum',
  MANUAL_JOURNAL: 'Jurnal umum',
  JOURNAL_REVERSAL: 'Jurnal pembalik',
  ADJUSTMENT: 'Jurnal koreksi',
  ASSET_DEPRECIATION: 'Penyusutan aset',
  BLOCK_GRANT: 'Block grant',
  BLOCK_GRANT_RECEIPT: 'Penerimaan Block Grant',
  CUSTOMER_INVOICE: 'Tagihan pelanggan',
  CUSTOMER_INVOICE_VOID: 'Pembatalan tagihan',
  DIRECT_RECEIPT: 'Penerimaan langsung',
  PAYMENT: 'Pelunasan tagihan',
  PAYMENT_VOID: 'Pembatalan pelunasan',
  CASH_DEPOSIT: 'Setoran kas',
  REFUND: 'Pengembalian dana',
  PETTY_CASH: 'Kas kecil',
  PURCHASE_REQUEST: 'Permintaan pembelian',
  GOODS_RECEIPT: 'Penerimaan barang',
  EXPENSE: 'Beban',
  EXPENSE_REVERSAL: 'Pembatalan beban',
  PERJADIN_ADVANCE: 'Uang muka perjadin',
  PERJADIN_SETTLEMENT: 'Penyelesaian perjadin',
  PERJADIN_CANCEL: 'Pembatalan perjadin',
};
export const sourceLabel = (s: string | null) => (s ? SOURCE_LABEL[s] ?? s.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : '-');

export const fmtDate = (d: string) => new Date(d).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' });

/** Angka akuntansi: negatif dalam kurung, nol jadi tanda strip. */
export function acc(n: number) {
  if (!n) return '-';
  const s = Math.abs(n).toLocaleString('id-ID', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  return n < 0 ? `(${s})` : s;
}
