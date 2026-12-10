/**
 * FIN-49: hitungan pajak di layar, sama dengan apps/api/src/modules/costrequest/pajak.ts.
 * Server tetap menghitung ulang. Angka di sini hanya pratinjau.
 */
export const PPN_RATE = 11;
export const PPH_OPTIONS = [
  { value: 'NONE', label: 'Tanpa PPh', rate: 0 },
  { value: 'PPH23', label: 'PPh Pasal 23 (jasa)', rate: 2 },
  { value: 'PPH4_2', label: 'PPh Pasal 4 ayat (2)', rate: 2 },
  { value: 'PPH22', label: 'PPh Pasal 22 (barang)', rate: 1.5 },
  { value: 'PPH21', label: 'PPh Pasal 21 (orang pribadi)', rate: 5 },
] as const;

export interface TaxInfo {
  filled: boolean;
  ppnIncluded: boolean;
  ppnRate: number;
  pphType: string | null;
  pphLabel: string | null;
  pphRate: number;
  total: number;
  dpp: number;
  ppn: number;
  pph: number;
  net: number;
  checkedByName: string | null;
  checkedAt: string | null;
}

export function previewTax(total: number, ppnIncluded: boolean, pphType: string, pphRate: number) {
  const cents = Math.round(total * 100);
  const dpp = ppnIncluded ? Math.round((cents * 100) / (100 + PPN_RATE)) : cents;
  const pph = pphType && pphType !== 'NONE' ? Math.round((dpp * Math.round(pphRate * 100)) / 10000) : 0;
  return { total: cents / 100, dpp: dpp / 100, ppn: (cents - dpp) / 100, pph: pph / 100, net: (cents - pph) / 100 };
}
