/**
 * FIN-48: susunan laporan keuangan ISAK 335 dari respons /reports/financial.
 * Model yang sama dipakai untuk tampilan layar dan ekspor PDF, jadi angkanya selalu sama.
 */

export type RowKind = 'heading' | 'row' | 'subtotal' | 'total' | 'grand';

export interface StatementRow {
  kind: RowKind;
  label: string;
  code?: string;
  amount?: number;
  /** Indentasi: 0 judul bagian, 1 kelompok, 2 akun. */
  level: number;
}

export interface Statement {
  key: 'aktivitas' | 'posisi' | 'aruskas';
  title: string;
  subtitle: string;
  rows: StatementRow[];
  /** Catatan kecil di bawah laporan, misalnya status seimbang. */
  note?: { tone: 'ok' | 'bad'; text: string };
}

interface Account {
  code: string;
  name: string;
  balance: number;
}

const accounts = (list: Account[] | undefined, showZero: boolean): StatementRow[] =>
  (list ?? [])
    .filter((a) => showZero || Math.abs(a.balance) >= 0.005)
    .map((a) => ({ kind: 'row' as const, label: a.name, code: a.code, amount: a.balance, level: 2 }));

const emptyHint = (rows: StatementRow[], text: string): StatementRow[] =>
  rows.length ? rows : [{ kind: 'row', label: text, level: 2 }];

export function buildStatements(fin: any, showZero: boolean): Statement[] {
  if (!fin) return [];
  const act = fin.statementOfActivities ?? {};
  const pos = fin.statementOfFinancialPosition ?? {};
  const cf = fin.directCashFlowStatement ?? {};
  const na = pos.netAssets ?? {};

  const aktivitas: Statement = {
    key: 'aktivitas',
    title: 'Laporan Aktivitas',
    subtitle: 'Pendapatan dan beban periode berjalan, menghasilkan surplus atau defisit.',
    rows: [
      { kind: 'heading', label: 'Pendapatan', level: 0 },
      ...emptyHint(accounts(act.revenueAccounts, showZero), 'Belum ada pendapatan yang dijurnal.'),
      { kind: 'subtotal', label: 'Jumlah Pendapatan', amount: act.totalRevenue ?? 0, level: 1 },
      { kind: 'heading', label: 'Beban', level: 0 },
      ...emptyHint(accounts(act.expenseAccounts, showZero), 'Belum ada beban yang dijurnal.'),
      { kind: 'subtotal', label: 'Jumlah Beban', amount: act.totalExpense ?? 0, level: 1 },
      { kind: 'grand', label: 'Surplus (Defisit) Periode Berjalan', amount: act.surplusDeficit ?? 0, level: 0 },
    ],
  };

  const posisi: Statement = {
    key: 'posisi',
    title: 'Laporan Posisi Keuangan',
    subtitle: 'Aset, liabilitas, dan aset neto pada akhir periode.',
    rows: [
      { kind: 'heading', label: 'Aset', level: 0 },
      { kind: 'heading', label: 'Aset Lancar', level: 1 },
      ...emptyHint(accounts(pos.currentAssets, showZero), 'Tidak ada saldo.'),
      { kind: 'subtotal', label: 'Jumlah Aset Lancar', amount: pos.totalCurrentAssets ?? 0, level: 1 },
      { kind: 'heading', label: 'Aset Tidak Lancar', level: 1 },
      ...emptyHint(accounts(pos.nonCurrentAssets, showZero), 'Tidak ada saldo.'),
      { kind: 'subtotal', label: 'Jumlah Aset Tidak Lancar', amount: pos.totalNonCurrentAssets ?? 0, level: 1 },
      { kind: 'total', label: 'Jumlah Aset', amount: pos.totalAssets ?? 0, level: 0 },

      { kind: 'heading', label: 'Liabilitas', level: 0 },
      { kind: 'heading', label: 'Liabilitas Jangka Pendek', level: 1 },
      ...emptyHint(accounts(pos.currentLiabilities, showZero), 'Tidak ada saldo.'),
      { kind: 'subtotal', label: 'Jumlah Liabilitas Jangka Pendek', amount: pos.totalCurrentLiabilities ?? 0, level: 1 },
      { kind: 'heading', label: 'Liabilitas Jangka Panjang', level: 1 },
      ...emptyHint(accounts(pos.longTermLiabilities, showZero), 'Tidak ada saldo.'),
      { kind: 'subtotal', label: 'Jumlah Liabilitas Jangka Panjang', amount: pos.totalLongTermLiabilities ?? 0, level: 1 },
      { kind: 'total', label: 'Jumlah Liabilitas', amount: pos.totalLiabilities ?? 0, level: 0 },

      { kind: 'heading', label: 'Aset Neto', level: 0 },
      { kind: 'heading', label: 'Tanpa Pembatasan dari Pemberi Sumber Daya', level: 1 },
      { kind: 'row', label: 'Saldo awal', amount: na.unrestricted?.beginningBalance ?? 0, level: 2 },
      { kind: 'row', label: 'Surplus (defisit) periode berjalan', amount: na.unrestricted?.currentPeriodSurplus ?? 0, level: 2 },
      { kind: 'subtotal', label: 'Saldo akhir', amount: na.unrestricted?.endingBalance ?? 0, level: 1 },
      { kind: 'heading', label: 'Dengan Pembatasan dari Pemberi Sumber Daya', level: 1 },
      { kind: 'row', label: 'Saldo awal', amount: na.restricted?.beginningBalance ?? 0, level: 2 },
      { kind: 'subtotal', label: 'Saldo akhir', amount: na.restricted?.endingBalance ?? 0, level: 1 },
      { kind: 'total', label: 'Jumlah Aset Neto', amount: na.totalNetAssets ?? 0, level: 0 },
      { kind: 'grand', label: 'Jumlah Liabilitas dan Aset Neto', amount: pos.totalLiabilitiesAndNetAssets ?? (pos.totalLiabilities ?? 0) + (na.totalNetAssets ?? 0), level: 0 },
    ],
  };
  const balanced = Math.abs((pos.totalAssets ?? 0) - (posisi.rows[posisi.rows.length - 1].amount ?? 0)) < 1;
  posisi.note = balanced
    ? { tone: 'ok', text: 'Seimbang: jumlah aset sama dengan jumlah liabilitas dan aset neto.' }
    : { tone: 'bad', text: 'Belum seimbang: periksa jurnal yang belum lengkap atau akun yang belum terpetakan.' };

  const op = cf.operatingActivities ?? {};
  const inv = cf.investingActivities ?? {};
  const fn = cf.financingActivities ?? {};
  const rec = cf.reconciliation ?? {};
  const out = (n: number | undefined) => -(n ?? 0);
  const hasUnclassified = Boolean((rec.unclassifiedCount ?? 0) > 0 || Math.abs(rec.unclassifiedCashChange ?? 0) >= 0.005);
  const unclassifiedRefs = Array.isArray(rec.unclassifiedJournals)
    ? rec.unclassifiedJournals.map((j: { journalNumber?: string }) => j.journalNumber).filter(Boolean).slice(0, 5).join(', ')
    : '';
  const aruskas: Statement = {
    key: 'aruskas',
    title: 'Laporan Arus Kas',
    subtitle: 'Metode langsung: kas masuk dan keluar dari aktivitas operasi, investasi, dan pendanaan.',
    rows: [
      { kind: 'heading', label: 'Arus Kas dari Aktivitas Operasi', level: 0 },
      { kind: 'row', label: 'Penerimaan dari pelanggan', amount: op.inflows?.fromCustomers ?? 0, level: 2 },
      { kind: 'row', label: 'Penerimaan operasi lainnya', amount: op.inflows?.otherOperating ?? 0, level: 2 },
      { kind: 'row', label: 'Pembayaran kepada pemasok', amount: out(op.outflows?.toSuppliers), level: 2 },
      { kind: 'row', label: 'Pembayaran kepada pegawai', amount: out(op.outflows?.toEmployees), level: 2 },
      { kind: 'row', label: 'Pengeluaran kas kecil', amount: out(op.outflows?.pettyCashDisbursements), level: 2 },
      { kind: 'row', label: 'Pembayaran pajak dan lainnya', amount: out(op.outflows?.taxesAndOther), level: 2 },
      { kind: 'subtotal', label: 'Kas Neto dari Aktivitas Operasi', amount: op.netOperatingCashFlow ?? 0, level: 1 },
      { kind: 'heading', label: 'Arus Kas dari Aktivitas Investasi', level: 0 },
      { kind: 'row', label: 'Penjualan aset', amount: inv.inflows?.assetDisposals ?? 0, level: 2 },
      { kind: 'row', label: 'Perolehan aset tetap', amount: out(inv.outflows?.capitalExpenditures), level: 2 },
      { kind: 'subtotal', label: 'Kas Neto dari Aktivitas Investasi', amount: inv.netInvestingCashFlow ?? 0, level: 1 },
      { kind: 'heading', label: 'Arus Kas dari Aktivitas Pendanaan', level: 0 },
      { kind: 'row', label: 'Penerimaan dana dan kontribusi', amount: fn.inflows?.capitalContributions ?? 0, level: 2 },
      { kind: 'row', label: 'Penarikan dana', amount: out(fn.outflows?.capitalWithdrawals), level: 2 },
      { kind: 'subtotal', label: 'Kas Neto dari Aktivitas Pendanaan', amount: fn.netFinancingCashFlow ?? 0, level: 1 },
      { kind: 'total', label: 'Kenaikan (Penurunan) Neto Kas', amount: rec.netCashIncreaseDecrease ?? 0, level: 0 },
      ...(hasUnclassified ? [{ kind: 'row' as const, label: 'Mutasi kas belum terklasifikasi', amount: rec.unclassifiedCashChange ?? 0, level: 1 }] : []),
      { kind: 'row', label: 'Kas dan setara kas awal periode', amount: rec.beginningCashBalance ?? 0, level: 1 },
      { kind: 'grand', label: 'Kas dan Setara Kas Akhir Periode', amount: rec.endingCashBalance ?? 0, level: 0 },
    ],
  };
  const cfReconciled = rec.isReconciled !== false && !hasUnclassified;
  aruskas.note = cfReconciled
    ? { tone: 'ok', text: 'Cocok: saldo kas awal periode ditambah kenaikan (penurunan) neto sama dengan saldo kas akhir periode.' }
    : {
        tone: 'bad',
        text: `Belum cocok: ditemukan ${rec.unclassifiedCount || 1} mutasi kas belum masuk klasifikasi${unclassifiedRefs ? ` (${unclassifiedRefs})` : ''}. Periksa jurnal terkait di Daftar Jurnal.`,
      };

  return [aktivitas, posisi, aruskas];
}

/** Format akuntansi: negatif dalam kurung, nol jadi tanda strip. */
export function formatAccounting(n: number | undefined): string {
  if (n === undefined) return '';
  if (Math.abs(n) < 0.005) return '-';
  const s = Math.abs(n).toLocaleString('id-ID', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  return n < 0 ? `(${s})` : s;
}
