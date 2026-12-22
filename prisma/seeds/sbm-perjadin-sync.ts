/**
 * Isi tabel SbmTarif dari sbm-perjadin-2026.json (Peraturan Rektor UT No. 62 Tahun 2026, Lampiran IIC dan III).
 * Dipakai modul Perjalanan Dinas untuk menyusun rincian biaya otomatis.
 *
 * Aman dijalankan berulang dan tidak menyentuh data lain: tarif tahun yang sama dihapus lalu diisi ulang
 * dalam satu transaksi. Tarif yang sudah dipakai rincian perjadin dibiarkan supaya rincian lama tetap menunjuk tarifnya.
 *
 * Pakai: npx tsx prisma/seeds/sbm-perjadin-sync.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const dir = path.dirname(fileURLToPath(import.meta.url));

interface Row {
  tahun: number;
  kategori: string;
  provinsi: string | null;
  asal: string | null;
  tujuan: string | null;
  kelas: string | null;
  satuan: string;
  besaran: number;
  sifat: string;
  sumber: string;
}

const key = (r: Pick<Row, 'tahun' | 'kategori' | 'provinsi' | 'asal' | 'tujuan' | 'kelas'>) =>
  [r.tahun, r.kategori, r.provinsi ?? '', r.asal ?? '', r.tujuan ?? '', r.kelas ?? ''].join('|');

async function main() {
  const file = path.join(dir, 'sbm-perjadin-2026.json');
  const { tarif } = JSON.parse(fs.readFileSync(file, 'utf8')) as { tarif: Row[] };
  const tahun = [...new Set(tarif.map((r) => r.tahun))];

  await prisma.$transaction(
    async (tx) => {
      const existing = await tx.sbmTarif.findMany({ where: { tahun: { in: tahun } }, include: { _count: { select: { perjadinItems: true } } } });
      const used = existing.filter((e) => e._count.perjadinItems > 0);
      const usedKeys = new Set(used.map((e) => key(e)));
      await tx.sbmTarif.deleteMany({ where: { id: { in: existing.filter((e) => e._count.perjadinItems === 0).map((e) => e.id) } } });
      const fresh = tarif.filter((r) => !usedKeys.has(key(r)));
      await tx.sbmTarif.createMany({ data: fresh.map((r) => ({ ...r, besaran: r.besaran.toFixed(2) })) });
      console.log(`Tarif SBM ${tahun.join(', ')}: ${fresh.length} baris diisi, ${used.length} baris yang dipakai perjadin dibiarkan.`);
    },
    { timeout: 60_000 }
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
