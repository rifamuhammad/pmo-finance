/** FIN-55: bentuk data antrean tugas Pengeluaran dari GET /pengeluaran/antrean. */
export interface Task {
  kind: 'PENGAJUAN' | 'BLOCK_GRANT' | 'ALOKASI' | 'PERJADIN';
  id: string;
  docNumber: string;
  title: string;
  unit: string | null;
  amount: number;
  status: string;
  action: string;
  since: string;
  link: string;
  lastStep?: { label: string; actorName: string; byMe: boolean; at: string } | null;
}

/** Posisi dokumen sekarang, per jenis tugas. Pengajuan ikut urutan STAGES di API (flow.ts). */
const CR_STAGE: Record<string, { label: string; step: number }> = {
  DIKEMBALIKAN: { label: 'Dikembalikan ke pengaju', step: 1 },
  DIAJUKAN: { label: 'Menunggu Manajer Unit', step: 2 },
  DISETUJUI_UNIT: { label: 'Di Purchasing', step: 3 },
  MENUNGGU_CC: { label: 'Menunggu Cost Control', step: 4 },
  MENUNGGU_KEUANGAN: { label: 'Menunggu Manajer Keuangan', step: 5 },
  MENUNGGU_GM: { label: 'Menunggu GM PMO', step: 6 },
  MENUNGGU_BENDAHARA: { label: 'Menunggu Bendahara', step: 7 },
};
export const CR_STAGE_TOTAL = 7;
const BG_STAGE: Record<string, string> = {
  MENUNGGU_REKONSILIASI: 'Perlu dicocokkan',
  SESUAI: 'Sudah cocok, belum dikirim',
  MENUNGGU_APPROVAL_GM: 'Menunggu konfirmasi GM PMO',
};
const ALOKASI_STAGE: Record<string, string> = {
  MENUNGGU: 'Menunggu dicek unit',
  DIKEMBALIKAN: 'Dikembalikan unit',
};
/** Tugas perjalanan dinas dari modul perjadin (perjadin/antrean.ts di API). */
const PERJADIN_STAGE: Record<string, string> = {
  DITOLAK: 'Ditolak',
  DIAJUKAN: 'Menunggu Manajer Unit',
  MENUNGGU_KEUANGAN: 'Menunggu Manajer Keuangan',
  MENUNGGU_GM: 'Menunggu GM PMO',
  MENUNGGU_PENCAIRAN: 'Menunggu pencairan',
  BERJALAN: 'Belum SPJ',
  SPJ_DIKEMBALIKAN: 'SPJ dikembalikan',
  SPJ_DIAJUKAN: 'SPJ menunggu dicek',
};

export function stageOf(t: Task): { label: string; step: number | null } {
  if (t.kind === 'PENGAJUAN') return CR_STAGE[t.status] ?? { label: t.status, step: null };
  if (t.kind === 'BLOCK_GRANT') return { label: BG_STAGE[t.status] ?? t.status, step: null };
  if (t.kind === 'PERJADIN') return { label: PERJADIN_STAGE[t.status] ?? t.status, step: null };
  return { label: ALOKASI_STAGE[t.status] ?? t.status, step: null };
}

/** Waktu relatif singkat: "baru saja", "5 menit lalu", "2 jam lalu", "3 hari lalu". */
export function ago(at: string) {
  const min = Math.floor((Date.now() - new Date(at).getTime()) / 60_000);
  if (min < 1) return 'baru saja';
  if (min < 60) return `${min} menit lalu`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} jam lalu`;
  return `${Math.floor(h / 24)} hari lalu`;
}

export const KIND_LABEL: Record<Task['kind'], string> = {
  PENGAJUAN: 'Pengajuan Biaya',
  BLOCK_GRANT: 'Dana Block Grant',
  ALOKASI: 'Alokasi Dana',
  PERJADIN: 'Perjalanan Dinas',
};

/** Lama menunggu dalam kalimat pendek: "hari ini", "3 hari". */
export function waited(since: string) {
  const days = Math.floor((Date.now() - new Date(since).getTime()) / 86_400_000);
  return days <= 0 ? 'hari ini' : `${days} hari`;
}
