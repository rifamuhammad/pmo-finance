/**
 * Nama tampil unit PMO. Kode di sistem tetap BU-ITS, BU-KLINIK, dan seterusnya (dipakai impor DRAUK, RKATU, dan data lain),
 * tapi layar menampilkan "PMO IT Solution", bukan kodenya.
 */
const NAMES: Record<string, string> = {
  ITS: 'PMO IT Solution',
  KLINIK: 'PMO Klinik Pratama',
  MICE: 'PMO MICE',
  TCI: 'PMO TCI',
  KSU: 'PMO KSU',
  // Kode lama Keuangan dan Umum.
  PUSAT: 'PMO KSU',
  MGMT: 'PMO KSU',
  DIKLAT: 'PMO Diklat',
};

type UnitLike = { code?: string | null; name?: string | null } | string | null | undefined;

/** Terima objek unit ({ code, name }) atau kode saja ("BU-ITS", "ITS", "PMO-ITS"). */
export function unitName(u: UnitLike): string {
  const code = typeof u === 'string' ? u : u?.code ?? '';
  const name = typeof u === 'string' ? '' : u?.name ?? '';
  if (code === 'ALL') return 'Semua unit';
  const key = code.trim().toUpperCase().replace(/^(BU|PMO)-/, '');
  if (NAMES[key]) return NAMES[key];
  if (name) return name;
  return key ? `PMO ${key}` : '-';
}
