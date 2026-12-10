/**
 * Nomor dokumen berurutan per awalan, misalnya BDG-FY-2026-001 atau PGJ-2026-0001.
 * Diambil dari nomor terbesar yang sudah ada, bukan dari jumlah baris. Menghitung baris membuat nomor bentrok
 * begitu ada dokumen yang dihapus atau dokumen lain ikut terhitung.
 */
export function nextDocNumber(existing: string[], prefix: string, pad: number) {
  let max = 0;
  for (const doc of existing) {
    if (!doc.startsWith(prefix)) continue;
    const n = Number(doc.slice(prefix.length));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(pad, '0')}`;
}

/**
 * Jalankan pembuatan dokumen, dan coba lagi kalau nomornya keburu dipakai request lain yang berjalan bersamaan.
 */
export async function withDocNumberRetry<T>(create: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await create();
    } catch (err) {
      const e = err as { code?: string; meta?: { target?: unknown } };
      const isDocNumberClash = e?.code === 'P2002' && JSON.stringify(e.meta?.target ?? '').includes('docNumber');
      if (!isDocNumberClash || i >= attempts) throw err;
    }
  }
}
