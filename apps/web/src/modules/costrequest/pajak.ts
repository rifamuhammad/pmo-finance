/**
 * FIN-49: hitungan pajak di layar, sama dengan apps/api/src/modules/costrequest/pajak.ts.
 * Pajak pengadaan ditentukan Bendahara di halaman Pembayaran (21 Des 2026), bukan oleh Purchasing.
 * Server tetap menghitung ulang. Angka di sini hanya pratinjau.
 */
export const PPN_RATE = 11;
export const PPH_OPTIONS = [
  { value: 'NONE', label: 'Tanpa PPh', rate: 0, accountCode: null },
  { value: 'PPH23', label: 'PPh Pasal 23 (jasa)', rate: 2, accountCode: '210201010300' },
  { value: 'PPH4_2', label: 'PPh Pasal 4 ayat (2)', rate: 2, accountCode: '210201010500' },
  { value: 'PPH22', label: 'PPh Pasal 22 (barang)', rate: 1.5, accountCode: '210201010200' },
  { value: 'PPH21', label: 'PPh Pasal 21 (orang pribadi)', rate: 5, accountCode: '210201010100' },
] as const;

/**
 * Pajak otomatis dari jenis belanja, sama dengan SPEND_TYPES di API (costrequest/pajak.ts).
 * PPN ikut status PKP vendor terpilih. TODO: konfirmasi pemetaan ke atasan.
 */
export const SPEND_OPTIONS = [
  { value: 'BARANG', label: 'Barang', pphType: 'PPH22' },
  { value: 'JASA', label: 'Jasa (badan usaha)', pphType: 'PPH23' },
  { value: 'JASA_PERORANGAN', label: 'Jasa orang pribadi', pphType: 'PPH21' },
  { value: 'SEWA_KONSTRUKSI', label: 'Sewa atau jasa konstruksi', pphType: 'PPH4_2' },
] as const;

/** Tebakan jenis belanja, sama dengan guessSpendType di API. Tidak ada kata jasa atau sewa berarti Barang. */
const SPEND_RULES: { type: string; re: RegExp }[] = [
  { type: 'SEWA_KONSTRUKSI', re: /\b(sewa|rental|konstruksi|renovasi|bangunan|gedung)\b/i },
  { type: 'JASA', re: /\b(jasa|layanan|konsultan|konsultasi|pelatihan|training|servis|service|perawatan|maintenance|instalasi|katering|catering|desain|pengembangan)\b/i },
];
export function guessSpendType(sources: { from: string; text: string | null | undefined }[]): { type: string; from: string | null; word: string | null } {
  for (const rule of SPEND_RULES) {
    for (const s of sources) {
      const m = s.text ? rule.re.exec(s.text) : null;
      if (m) return { type: rule.type, from: s.from, word: m[1].toLowerCase() };
    }
  }
  return { type: 'BARANG', from: null, word: null };
}

export function autoTaxPreview(spendType: string, vendorIsPkp: boolean | null) {
  const spend = SPEND_OPTIONS.find((o) => o.value === spendType);
  if (!spend || vendorIsPkp === null) return null;
  const pph = PPH_OPTIONS.find((o) => o.value === spend.pphType)!;
  return { ppnIncluded: vendorIsPkp, pphType: pph.value as string, pphRate: pph.rate as number, pphLabel: pph.label as string };
}

/** Dasar harga vendor, sama dengan PRICE_BASES di API. Default ikut status PKP vendor. */
export const PRICE_BASIS_OPTIONS = [
  { value: 'INCL_PPN', label: 'Sudah termasuk PPN', hint: 'PPN ada di dalam harga' },
  { value: 'EXCL_PPN', label: 'Belum termasuk PPN', hint: 'PPN 11% ditambah di atas harga' },
  { value: 'NON_PKP', label: 'Vendor bukan PKP', hint: 'Tanpa PPN' },
] as const;
export const defaultBasis = (vendorIsPkp: boolean | null) => (vendorIsPkp === false ? 'NON_PKP' : 'INCL_PPN');

export interface TaxInfo {
  basis: string;
  basisLabel: string;
  defaultBasis: string;
  basisSet: boolean;
  pphBorne: boolean;
  price: number;
  beban: number;
  spendType: string | null;
  spendLabel: string | null;
  vendorIsPkp: boolean | null;
  manual: boolean;
  manualReason: string | null;
  auto: { ppnIncluded: boolean; pphType: string; pphRate: number; pphLabel: string } | null;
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

/**
 * Bagi tambahan beban pajak ke tiap item sebanding harganya, dalam rupiah dua desimal.
 * Sama dengan spreadCents di API: sisa pembulatan masuk ke item terakhir.
 */
export function spreadExtra(bases: number[], extra: number): number[] {
  // BigInt dalam sen supaya pembagiannya persis sama dengan API, juga untuk nominal besar.
  const parts = bases.map((b) => BigInt(Math.round(b * 100)));
  const sum = parts.reduce((s, p) => s + p, 0n);
  const e = BigInt(Math.round(extra * 100));
  if (e === 0n || sum === 0n) return parts.map(() => 0);
  const shares = parts.map((p) => (p * e) / sum);
  shares[shares.length - 1] += e - shares.reduce((s, x) => s + x, 0n);
  return shares.map((c) => Number(c) / 100);
}

/** Sama dengan computeTax di API. Gross-up kalau PPh ditanggung PMO. */
export function previewTax(price: number, basis: string, pphType: string, pphRate: number, pphBorne = false) {
  const p = Math.round(price * 100);
  const dpp = basis === 'INCL_PPN' ? Math.round((p * 100) / (100 + PPN_RATE)) : p;
  const ppn = basis === 'INCL_PPN' ? p - dpp : basis === 'EXCL_PPN' ? Math.round((p * PPN_RATE) / 100) : 0;
  const total = basis === 'EXCL_PPN' ? p + ppn : p;
  const bp = pphType && pphType !== 'NONE' ? Math.round(pphRate * 100) : 0;
  const pph = bp === 0 ? 0 : pphBorne ? Math.round((dpp * bp) / (10000 - bp)) : Math.round((dpp * bp) / 10000);
  const beban = total + (pphBorne ? pph : 0);
  return { price: p / 100, dpp: dpp / 100, ppn: ppn / 100, total: total / 100, pph: pph / 100, beban: beban / 100, net: (beban - pph) / 100 };
}
