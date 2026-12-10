/** FIN-55: bentuk data antrean tugas Pengeluaran dari GET /pengeluaran/antrean. */
export interface Task {
  kind: 'PENGAJUAN' | 'BLOCK_GRANT' | 'ALOKASI';
  id: string;
  docNumber: string;
  title: string;
  unit: string | null;
  amount: number;
  status: string;
  action: string;
  since: string;
  link: string;
}

export const KIND_LABEL: Record<Task['kind'], string> = {
  PENGAJUAN: 'Pengajuan Cost',
  BLOCK_GRANT: 'Dana Block Grant',
  ALOKASI: 'Alokasi Dana',
};

/** Lama menunggu dalam kalimat pendek: "hari ini", "3 hari". */
export function waited(since: string) {
  const days = Math.floor((Date.now() - new Date(since).getTime()) / 86_400_000);
  return days <= 0 ? 'hari ini' : `${days} hari`;
}
