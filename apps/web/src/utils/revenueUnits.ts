/**
 * Tampilan unit pendapatan: ikon, warna, dan kode tampil.
 * Kode di sistem masih BU-*; nama tampil tidak diubah di sini (penggantian ke PMO-* ditunda).
 */
export interface UnitLook { icon: string; color: string; bg: string }

const LOOK: Record<string, UnitLook> = {
  MICE: { icon: 'hotel', color: '#d97706', bg: 'rgba(245, 158, 11, 0.12)' },
  KLINIK: { icon: 'heart', color: '#059669', bg: 'rgba(16, 185, 129, 0.12)' },
  ITS: { icon: 'monitor', color: '#0284c7', bg: 'rgba(14, 165, 233, 0.12)' },
  TCI: { icon: 'cap', color: '#034693', bg: 'rgba(3, 70, 147, 0.1)' },
};

export function unitLook(code: string | null | undefined): UnitLook {
  const key = String(code ?? '').replace(/^(BU|PMO)-/, '').toUpperCase();
  return LOOK[key] ?? { icon: 'grid', color: '#4b5563', bg: '#f3f4f6' };
}

export const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
export const QUARTERS = [
  { q: 1, label: 'Tw I', months: [1, 2, 3] },
  { q: 2, label: 'Tw II', months: [4, 5, 6] },
  { q: 3, label: 'Tw III', months: [7, 8, 9] },
  { q: 4, label: 'Tw IV', months: [10, 11, 12] },
];

/** Status capaian target. */
export function achievementTone(p: number | null | undefined): { tone: 'ok' | 'info' | 'warn' | 'bad' | 'muted'; label: string } {
  if (p == null) return { tone: 'muted', label: 'Belum ada target' };
  if (p >= 100) return { tone: 'ok', label: 'Tercapai' };
  if (p >= 80) return { tone: 'info', label: 'Mendekati target' };
  if (p >= 60) return { tone: 'warn', label: 'Perlu dikejar' };
  return { tone: 'bad', label: 'Jauh di bawah target' };
}
