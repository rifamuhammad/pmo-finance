import { toCents, fromCents } from '../../shared/decimal.js';

/**
 * FIN-49 Pajak pengadaan.
 *
 * - Harga final dari Purchasing adalah total tagihan vendor, dan itu yang membebani pagu DRAUK.
 * - Kalau harga final sudah termasuk PPN 11%, DPP = total / 1,11 dan PPN = total - DPP.
 *   PPN sementara dicatat sebagai bagian beban unit (TODO konfirmasi: dikreditkan sebagai PPN Masukan atau tidak).
 * - PPh dipotong dari DPP dengan tarif yang diisi Purchasing. Nilai yang ditransfer ke vendor = total - PPh,
 *   dan PPh yang dipotong dicatat sebagai utang pajak di jurnal pembayaran.
 */
export const PPN_RATE_PERCENT = 11;

export const PPH_TYPES = {
  NONE: { label: 'Tanpa PPh', accountCode: null, defaultRate: 0 },
  PPH23: { label: 'PPh Pasal 23', accountCode: '210201010300', defaultRate: 2 },
  PPH4_2: { label: 'PPh Pasal 4 ayat (2)', accountCode: '210201010500', defaultRate: 2 },
  PPH22: { label: 'PPh Pasal 22', accountCode: '210201010200', defaultRate: 1.5 },
  PPH21: { label: 'PPh Pasal 21', accountCode: '210201010100', defaultRate: 5 },
} as const;
export type PphType = keyof typeof PPH_TYPES;
export const PPH_TYPE_KEYS = Object.keys(PPH_TYPES) as [PphType, ...PphType[]];

/**
 * Dasar harga vendor yang dipilih Purchasing sebelum meneruskan ke Cost Control.
 * Default ikut status PKP vendor: PKP berarti harga sudah termasuk PPN, bukan PKP berarti tanpa PPN.
 */
export const PRICE_BASES = {
  INCL_PPN: { label: 'Harga sudah termasuk PPN' },
  EXCL_PPN: { label: 'Harga belum termasuk PPN' },
  NON_PKP: { label: 'Vendor bukan PKP, tanpa PPN' },
} as const;
export type PriceBasis = keyof typeof PRICE_BASES;
export const PRICE_BASIS_KEYS = Object.keys(PRICE_BASES) as [PriceBasis, ...PriceBasis[]];
export const defaultBasis = (vendorIsPkp: boolean | null): PriceBasis => (vendorIsPkp === false ? 'NON_PKP' : 'INCL_PPN');

export interface TaxInput {
  /** Jumlah harga vendor (harga final dari Purchasing). */
  priceCents: bigint;
  basis: PriceBasis;
  pphType: string | null;
  pphRate: string | number;
  /** PPh ditanggung PMO: vendor menerima tagihan penuh, PPh dibayar PMO di atasnya. */
  pphBorne: boolean;
}

export interface TaxBreakdown {
  priceCents: bigint;
  dppCents: bigint;
  ppnCents: bigint;
  /** Total tagihan vendor (harga, ditambah PPN kalau harga belum termasuk PPN). */
  totalCents: bigint;
  pphCents: bigint;
  /** Beban PMO yang membebani pagu: tagihan, ditambah PPh kalau ditanggung PMO. */
  bebanCents: bigint;
  /** Yang ditransfer ke vendor. Selalu beban dikurangi PPh. */
  netCents: bigint;
}

/** Pembulatan bilangan bulat ke terdekat (setengah ke atas) untuk a / b, a dan b positif. */
const divRound = (a: bigint, b: bigint) => (a * 2n + b) / (b * 2n);

/**
 * Hitung DPP, PPN, tagihan, PPh, beban PMO, dan nilai bersih ke vendor. Tarif PPh dalam persen, maksimal 2 desimal.
 * - INCL_PPN: DPP = harga / 1,11, PPN ada di dalam harga, tagihan = harga.
 * - EXCL_PPN: DPP = harga, PPN 11% ditambah, tagihan = harga + PPN.
 * - NON_PKP: DPP = harga, tanpa PPN, tagihan = harga.
 * - PPh dipotong: PPh = tarif x DPP, vendor menerima tagihan - PPh.
 * - PPh ditanggung PMO (gross-up): PPh = DPP x tarif / (100 - tarif), vendor menerima tagihan penuh.
 *   TODO: konfirmasi rumus gross-up ke Manager Keuangan.
 */
export function computeTax(i: TaxInput): TaxBreakdown {
  const { priceCents, basis } = i;
  const dppCents = basis === 'INCL_PPN' ? divRound(priceCents * 100n, 100n + BigInt(PPN_RATE_PERCENT)) : priceCents;
  const ppnCents = basis === 'INCL_PPN' ? priceCents - dppCents : basis === 'EXCL_PPN' ? divRound(priceCents * BigInt(PPN_RATE_PERCENT), 100n) : 0n;
  const totalCents = basis === 'EXCL_PPN' ? priceCents + ppnCents : priceCents;
  // Tarif disimpan dua desimal, jadi dihitung dalam basis 1/10.000.
  const rateBp = i.pphType && i.pphType !== 'NONE' ? toCents(String(i.pphRate)) : 0n;
  const pphCents = rateBp === 0n ? 0n : i.pphBorne ? divRound(dppCents * rateBp, 10_000n - rateBp) : divRound(dppCents * rateBp, 10_000n);
  const bebanCents = totalCents + (i.pphBorne ? pphCents : 0n);
  return { priceCents, dppCents, ppnCents, totalCents, pphCents, bebanCents, netCents: bebanCents - pphCents };
}

/** Dasar harga yang tersimpan. Data lama tanpa priceBasis mengikuti ppnIncluded. */
export function basisOf(cr: { priceBasis?: string | null; ppnIncluded: boolean }): PriceBasis {
  if (cr.priceBasis && cr.priceBasis in PRICE_BASES) return cr.priceBasis as PriceBasis;
  return cr.ppnIncluded ? 'INCL_PPN' : 'NON_PKP';
}

/** Isian computeTax dari data pengajuan. Data lama tanpa priceAmount: harga = totalAmount. */
export function taxInputOf(cr: {
  totalAmount: unknown;
  priceAmount?: unknown;
  priceBasis?: string | null;
  ppnIncluded: boolean;
  pphType: string | null;
  pphRate: unknown;
  pphBorne?: boolean;
}): TaxInput {
  const price = cr.priceAmount !== null && cr.priceAmount !== undefined ? cr.priceAmount : cr.totalAmount;
  return { priceCents: toCents(String(price)), basis: basisOf(cr), pphType: cr.pphType, pphRate: String(cr.pphRate), pphBorne: cr.pphBorne ?? false };
}

/** Bagi tambahan beban ke tiap item sebanding harganya. Sisa pembulatan masuk ke item terakhir. */
export function spreadCents(parts: bigint[], extra: bigint): bigint[] {
  const sum = parts.reduce((s, p) => s + p, 0n);
  if (extra === 0n || sum === 0n) return parts.map(() => 0n);
  const shares = parts.map((p) => (p * extra) / sum);
  shares[shares.length - 1] += extra - shares.reduce((s, x) => s + x, 0n);
  return shares;
}

/**
 * Pajak otomatis dari jenis belanja yang dipilih Purchasing (permintaan atasan, 11 Desember 2026).
 * PPN: harga vendor PKP dianggap sudah termasuk PPN 11%. PPh: dari jenis belanja, tarif bawaan PPH_TYPES.
 * TODO: konfirmasi ke atasan. Pemetaan ini usulan standar, terutama Barang ke PPh 22 dan tarif sewa bangunan.
 */
export const SPEND_TYPES = {
  BARANG: { label: 'Barang', pphType: 'PPH22' },
  JASA: { label: 'Jasa (badan usaha)', pphType: 'PPH23' },
  JASA_PERORANGAN: { label: 'Jasa orang pribadi', pphType: 'PPH21' },
  SEWA_KONSTRUKSI: { label: 'Sewa atau jasa konstruksi', pphType: 'PPH4_2' },
} as const satisfies Record<string, { label: string; pphType: PphType }>;
export type SpendType = keyof typeof SPEND_TYPES;
export const SPEND_TYPE_KEYS = Object.keys(SPEND_TYPES) as [SpendType, ...SpendType[]];

/**
 * Tebakan jenis belanja dari kata di nama item dan kategori vendor, supaya pajak langsung terhitung
 * tanpa Purchasing memilih apa pun. Tidak ada kata jasa atau sewa berarti Barang. Purchasing tetap bisa mengganti.
 * Sama dengan guessSpendType di apps/web/src/modules/costrequest/pajak.ts.
 */
const SPEND_RULES: { type: SpendType; re: RegExp }[] = [
  { type: 'SEWA_KONSTRUKSI', re: /\b(sewa|rental|konstruksi|renovasi|bangunan|gedung)\b/i },
  { type: 'JASA', re: /\b(jasa|layanan|konsultan|konsultasi|pelatihan|training|servis|service|perawatan|maintenance|instalasi|katering|catering|desain|pengembangan)\b/i },
];
export function guessSpendType(sources: { from: string; text: string | null | undefined }[]): { type: SpendType; from: string | null; word: string | null } {
  for (const rule of SPEND_RULES) {
    for (const s of sources) {
      const m = s.text ? rule.re.exec(s.text) : null;
      if (m) return { type: rule.type, from: s.from, word: m[1].toLowerCase() };
    }
  }
  return { type: 'BARANG', from: null, word: null };
}

export interface TaxChoice {
  ppnIncluded: boolean;
  pphType: PphType;
  pphRate: string;
}

/** Hasil otomatis. null kalau jenis belanja atau vendor terpilih belum ada. */
export function autoTax(spendType: string | null, vendorIsPkp: boolean | null): TaxChoice | null {
  if (!spendType || !(spendType in SPEND_TYPES) || vendorIsPkp === null) return null;
  const pphType = SPEND_TYPES[spendType as SpendType].pphType;
  return { ppnIncluded: vendorIsPkp, pphType, pphRate: String(PPH_TYPES[pphType].defaultRate) };
}

export const pphAccountCode = (pphType: string | null) => (pphType && pphType in PPH_TYPES ? PPH_TYPES[pphType as PphType].accountCode : null);

export function serializeTax(
  cr: {
    totalAmount: unknown;
    ppnIncluded: boolean;
    pphType: string | null;
    pphRate: unknown;
    taxCheckedByName?: string | null;
    taxCheckedAt?: Date | null;
    spendType?: string | null;
    taxManual?: boolean;
    taxManualReason?: string | null;
    priceAmount?: unknown;
    priceBasis?: string | null;
    pphBorne?: boolean;
  },
  vendorIsPkp: boolean | null = null
) {
  const t = computeTax(taxInputOf(cr));
  const basis = basisOf(cr);
  const auto = autoTax(cr.spendType ?? null, vendorIsPkp);
  return {
    spendType: cr.spendType ?? null,
    spendLabel: cr.spendType && cr.spendType in SPEND_TYPES ? SPEND_TYPES[cr.spendType as SpendType].label : null,
    vendorIsPkp,
    manual: cr.taxManual ?? false,
    manualReason: cr.taxManualReason ?? null,
    /** Hasil otomatis untuk dibandingkan saat pajak diubah manual. */
    auto: auto ? { ...auto, pphLabel: PPH_TYPES[auto.pphType].label, pphRate: Number(auto.pphRate) } : null,
    filled: cr.pphType !== null,
    basis,
    basisLabel: PRICE_BASES[basis].label,
    defaultBasis: defaultBasis(vendorIsPkp),
    /** false = dasar harga belum pernah disimpan (data lama), jadi klien memakai default. */
    basisSet: Boolean(cr.priceBasis),
    pphBorne: cr.pphBorne ?? false,
    ppnIncluded: cr.ppnIncluded,
    ppnRate: PPN_RATE_PERCENT,
    pphType: cr.pphType,
    pphLabel: cr.pphType && cr.pphType in PPH_TYPES ? PPH_TYPES[cr.pphType as PphType].label : null,
    pphRate: Number(cr.pphRate),
    price: Number(fromCents(t.priceCents)),
    total: Number(fromCents(t.totalCents)),
    beban: Number(fromCents(t.bebanCents)),
    dpp: Number(fromCents(t.dppCents)),
    ppn: Number(fromCents(t.ppnCents)),
    pph: Number(fromCents(t.pphCents)),
    net: Number(fromCents(t.netCents)),
    checkedByName: cr.taxCheckedByName ?? null,
    checkedAt: cr.taxCheckedAt ?? null,
  };
}
