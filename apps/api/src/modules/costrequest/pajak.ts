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

export interface TaxBreakdown {
  totalCents: bigint;
  dppCents: bigint;
  ppnCents: bigint;
  pphCents: bigint;
  netCents: bigint;
}

/** Pembulatan bilangan bulat ke terdekat (setengah ke atas) untuk a / b, a dan b positif. */
const divRound = (a: bigint, b: bigint) => (a * 2n + b) / (b * 2n);

/** Hitung DPP, PPN, PPh, dan nilai bersih dari total tagihan. Tarif PPh dalam persen, maksimal 2 desimal. */
export function computeTax(totalCents: bigint, ppnIncluded: boolean, pphType: string | null, pphRate: string | number): TaxBreakdown {
  const dppCents = ppnIncluded ? divRound(totalCents * 100n, 100n + BigInt(PPN_RATE_PERCENT)) : totalCents;
  const ppnCents = totalCents - dppCents;
  // Tarif disimpan dua desimal, jadi dihitung dalam basis 1/10.000.
  const rateBp = pphType && pphType !== 'NONE' ? toCents(String(pphRate)) : 0n;
  const pphCents = divRound(dppCents * rateBp, 10_000n);
  return { totalCents, dppCents, ppnCents, pphCents, netCents: totalCents - pphCents };
}

export const pphAccountCode = (pphType: string | null) => (pphType && pphType in PPH_TYPES ? PPH_TYPES[pphType as PphType].accountCode : null);

export function serializeTax(cr: { totalAmount: unknown; ppnIncluded: boolean; pphType: string | null; pphRate: unknown; taxCheckedByName?: string | null; taxCheckedAt?: Date | null }) {
  const t = computeTax(toCents(String(cr.totalAmount)), cr.ppnIncluded, cr.pphType, String(cr.pphRate));
  return {
    filled: cr.pphType !== null,
    ppnIncluded: cr.ppnIncluded,
    ppnRate: PPN_RATE_PERCENT,
    pphType: cr.pphType,
    pphLabel: cr.pphType && cr.pphType in PPH_TYPES ? PPH_TYPES[cr.pphType as PphType].label : null,
    pphRate: Number(cr.pphRate),
    total: Number(fromCents(t.totalCents)),
    dpp: Number(fromCents(t.dppCents)),
    ppn: Number(fromCents(t.ppnCents)),
    pph: Number(fromCents(t.pphCents)),
    net: Number(fromCents(t.netCents)),
    checkedByName: cr.taxCheckedByName ?? null,
    checkedAt: cr.taxCheckedAt ?? null,
  };
}
