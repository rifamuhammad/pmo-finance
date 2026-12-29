import { fromCents, toCents } from './decimal.js';

/** Status jurnal yang dihitung di seluruh buku dan laporan (asli + pembalik saling menghapus pada tanggal masing-masing). */
export const POSTED_JOURNAL_STATUSES = ['POSTED', 'REVERSED'];

/** Tanggal kalender di zona Asia/Jakarta (YYYY-MM-DD). */
export const jakartaDayFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Jakarta',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Pembanding stabil: urut tanggal kalender Jakarta dulu, lalu nomor jurnal, lalu ID baris. */
export function compareJakartaJournalOrder(
  a: { entryDate: Date | string; journalNumber: string; id?: string },
  b: { entryDate: Date | string; journalNumber: string; id?: string }
): number {
  const dateA = jakartaDayFormatter.format(a.entryDate instanceof Date ? a.entryDate : new Date(a.entryDate));
  const dateB = jakartaDayFormatter.format(b.entryDate instanceof Date ? b.entryDate : new Date(b.entryDate));
  if (dateA !== dateB) return dateA.localeCompare(dateB);
  const numCmp = a.journalNumber.localeCompare(b.journalNumber);
  if (numCmp !== 0) return numCmp;
  return (a.id ?? '').localeCompare(b.id ?? '');
}

/**
 * Cakupan akun seragam untuk Buku Besar, Neraca Saldo, Neraca Lajur, dan Laporan Keuangan:
 * seluruh akun aktif resmi + akun lama/nonaktif yang masih memiliki baris jurnal pada cakupan yang diminta.
 */
export function reportableAccountsWhere(journalEntryWhere: Record<string, unknown>) {
  return {
    OR: [
      {
        isActive: true,
        code: { not: { contains: '-' } },
        name: { not: { startsWith: '[LEGACY]' } },
      },
      {
        journalLines: {
          some: {
            journalEntry: journalEntryWhere,
          },
        },
      },
    ],
  };
}

/** Akun kas dan bank resmi (1101*) serta alias historis (1-1110, 1-1120, 1-1130). Tidak memasukkan uang muka kegiatan (110501*). */
export const isCashAccount = (code: string): boolean => code.startsWith('1101') || code.startsWith('1-11');

export const isCurrentAsset = (code: string): boolean => code.startsWith('11') || code.startsWith('1-1');
export const isCurrentLiability = (code: string): boolean => code.startsWith('21') || code.startsWith('2-1');
export const isRestrictedEquity = (code: string): boolean => code.startsWith('32') || code.startsWith('3-2');
export const isUnrestrictedEquity = (acc: { type: string; code: string }): boolean =>
  acc.type === 'EQUITY' && !isRestrictedEquity(acc.code);

export type CashFlowBucket =
  | 'operating_in_customers'
  | 'operating_in_other'
  | 'investing_in_disposals'
  | 'financing_in_contributions'
  | 'operating_out_employees'
  | 'operating_out_petty_cash'
  | 'operating_out_suppliers'
  | 'operating_out_taxes_other'
  | 'investing_out_capex'
  | 'financing_out_withdrawals'
  | 'UNCLASSIFIED';

export interface CashFlowJournalLike {
  journalNumber: string;
  entryDate: Date;
  description: string;
  lines: Array<{ accountCode: string; debit: unknown; credit: unknown }>;
}

export interface UnclassifiedCashJournal {
  journalNumber: string;
  entryDate: string;
  description: string;
  netCashChange: number;
  counterpartAccounts: string[];
}

export interface CashFlowClassificationResult {
  bucket: CashFlowBucket;
  netCashCents: bigint;
  counterpartAccounts: string[];
}

const startsWithAny = (codes: string[], prefixes: string[]) =>
  codes.some((code) => prefixes.some((p) => code.startsWith(p)));

/**
 * Klasifikasikan satu jurnal terhadap Arus Kas metode langsung (ISAK 335).
 * Tidak memakai catch-all buta: jika akun lawan tidak cocok dengan kelompok kas mana pun,
 * dikembalikan sebagai UNCLASSIFIED agar terdeteksi di rekonsiliasi Arus Kas.
 */
export function classifyCashFlowJournal(jrn: CashFlowJournalLike): CashFlowClassificationResult | null {
  const cashLines = jrn.lines.filter((l) => isCashAccount(l.accountCode));
  if (cashLines.length === 0) return null;

  let netCashCents = 0n;
  for (const l of cashLines) {
    netCashCents += toCents(l.debit as never) - toCents(l.credit as never);
  }
  if (netCashCents === 0n) return null;

  const nonCashLines = jrn.lines.filter((l) => !isCashAccount(l.accountCode));
  const counterpartAccounts = [...new Set(nonCashLines.map((l) => l.accountCode))];
  if (counterpartAccounts.length === 0) {
    return { bucket: 'UNCLASSIFIED', netCashCents, counterpartAccounts };
  }

  if (netCashCents > 0n) {
    if (startsWithAny(counterpartAccounts, ['4', '1103', '1-12', '2103', '2104'])) {
      return { bucket: 'operating_in_customers', netCashCents, counterpartAccounts };
    }
    if (startsWithAny(counterpartAccounts, ['2102', '2-12', '2101', '2-11', '1104', '1105', '1106', '1-13', '5'])) {
      return { bucket: 'operating_in_other', netCashCents, counterpartAccounts };
    }
    if (startsWithAny(counterpartAccounts, ['12', '1-2'])) {
      return { bucket: 'investing_in_disposals', netCashCents, counterpartAccounts };
    }
    if (startsWithAny(counterpartAccounts, ['3', '22', '2-2'])) {
      return { bucket: 'financing_in_contributions', netCashCents, counterpartAccounts };
    }
    return { bucket: 'UNCLASSIFIED', netCashCents, counterpartAccounts };
  }

  // Arus kas keluar (netCashCents < 0n)
  if (startsWithAny(counterpartAccounts, ['5201', '5-11', '2105'])) {
    return { bucket: 'operating_out_employees', netCashCents, counterpartAccounts };
  }
  if (startsWithAny(counterpartAccounts, ['110501', '1104'])) {
    return { bucket: 'operating_out_petty_cash', netCashCents, counterpartAccounts };
  }
  if (
    startsWithAny(counterpartAccounts, [
      '2101',
      '2-11',
      '51',
      '5202',
      '5203',
      '5204',
      '5205',
      '5206',
      '5207',
      '5208',
      '5209',
      '53',
      '590101010100',
      '590101010300',
      '5-12',
      '5-13',
      '5-14',
      '5-15',
      '1102',
      '1106',
    ])
  ) {
    return { bucket: 'operating_out_suppliers', netCashCents, counterpartAccounts };
  }
  if (startsWithAny(counterpartAccounts, ['2102', '2-12', '110502', '1-1310', '590101010200', '2103', '2104', '4', '1103', '1-12'])) {
    return { bucket: 'operating_out_taxes_other', netCashCents, counterpartAccounts };
  }
  if (startsWithAny(counterpartAccounts, ['12', '1-2'])) {
    return { bucket: 'investing_out_capex', netCashCents, counterpartAccounts };
  }
  if (startsWithAny(counterpartAccounts, ['3', '22', '2-2'])) {
    return { bucket: 'financing_out_withdrawals', netCashCents, counterpartAccounts };
  }
  return { bucket: 'UNCLASSIFIED', netCashCents, counterpartAccounts };
}

export const centsToNumber = (cents: bigint): number => Number(fromCents(cents));
