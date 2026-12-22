import type { Prisma, SbmTarif } from '@prisma/client';
import type { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { AppError } from '../../middleware/auth.js';

/**
 * Tarif perjalanan dinas dari SBM Peraturan Rektor UT No. 62 Tahun 2026 (tabel SbmTarif).
 * Acuan hanya Peraturan Rektor 62/2026. SK Perjadin PMO tidak dipakai (keputusan 16 dan 21 Des 2026).
 *
 * Data tarif diisi lewat prisma/seeds/sbm-perjadin-sync.ts (sumber: prisma/seeds/sbm-perjadin-2026.json).
 *
 * Kelas peserta = kolom eselon/golongan Peraturan Rektor 62/2026: moda transportasi (hal. 11) dan
 * Tabel 22 penginapan (Lampiran IIC hal. 80-81). Pegawai PMO (PUTPK) selalu kelas IV.
 * Peserta di luar PMO dipilih Manager Unit sesuai eselon/golongannya (hal. 12 c.3: non-ASN ditentukan PPK).
 * Tiket bisnis hanya eselon I.a, dan I.b ke Jayapura, Sorong, Manado, Gorontalo, Ternate, atau Kupang.
 * I.b dengan penerbangan langsung lebih dari 3 jam memakai alasan di atas plafon.
 *
 * Asal perjalanan selalu kantor UT Pusat (Tangerang Selatan). Tiket pesawat memakai rute dari Jakarta.
 */

type Db = Prisma.TransactionClient | typeof prisma;

export const KELAS = ['IA', 'IB', 'IC', 'IIA', 'IIB', 'IIC', 'III', 'IV'] as const;
export type Kelas = (typeof KELAS)[number];
export const KELAS_LABEL: Record<Kelas, string> = {
  IA: 'Kelas I.a',
  IB: 'Kelas I.b',
  IC: 'Kelas I.c',
  IIA: 'Kelas II.a',
  IIB: 'Kelas II.b',
  IIC: 'Kelas II.c',
  III: 'Kelas III',
  IV: 'Kelas IV',
};
/** Siapa yang masuk tiap kelas (hal. 11 dan Tabel 22), untuk membantu Manager Unit memilih kelas peserta luar PMO. */
export const KELAS_KET: Record<Kelas, string> = {
  IA: 'Eselon I.a',
  IB: 'Eselon I.b',
  IC: 'Eselon I.c',
  IIA: 'Eselon II.a',
  IIB: 'Eselon II.b',
  IIC: 'Eselon II.c',
  III: 'Eselon III, Gol IV, PPPK XIII-XVII',
  IV: 'Eselon IV, Gol III-I, PPPK I-XII, PUTPK, tenaga ahli',
};
/** Pegawai PMO (PUTPK) termasuk kelas IV (Peraturan Rektor 62 hal. 11). */
export const KELAS_PMO: Kelas = 'IV';
/** Kota tujuan yang membolehkan eselon I.b naik kelas bisnis (hal. 11). */
const BISNIS_IB = ['JAYAPURA', 'SORONG', 'MANADO', 'GORONTALO', 'TERNATE', 'KUPANG'];
export const kelasTiket = (kelas: Kelas, bandara: string | null) =>
  kelas === 'IA' || (kelas === 'IB' && BISNIS_IB.includes((bandara ?? '').toUpperCase())) ? 'BISNIS' : 'EKONOMI';
export const JENIS = ['LUAR_KOTA', 'DALAM_KOTA'] as const;
export const MODA = ['PESAWAT', 'KERETA', 'DARAT', 'KENDARAAN_DINAS'] as const;
export type Jenis = (typeof JENIS)[number];
export type Moda = (typeof MODA)[number];

export const KOMPONEN = {
  TIKET_PESAWAT: 'Tiket pesawat PP',
  TIKET_KERETA: 'Tiket kereta PP',
  TRANSPORT_BANDARA: 'Transport kantor ke bandara/stasiun',
  TRANSPORT_TERMINAL: 'Transport bandara/stasiun di kota tujuan',
  TRANSPORT_DARAT: 'Transport darat',
  TRANSPORT_LOKAL: 'Transport ibu kota provinsi ke kabupaten/kota',
  PENGINAPAN: 'Penginapan',
  UANG_HARIAN: 'Uang harian',
  LAINNYA: 'Biaya lain',
} as const;
export type Komponen = keyof typeof KOMPONEN;
export const KOMPONEN_KEYS = Object.keys(KOMPONEN) as Komponen[];

/** Kategori tarif SBM yang boleh dipakai tiap komponen. */
const KATEGORI_KOMPONEN: Record<Komponen, string[]> = {
  TIKET_PESAWAT: ['TIKET_PESAWAT'],
  TIKET_KERETA: [],
  TRANSPORT_BANDARA: ['TRANSPORT_UT_PUSAT'],
  TRANSPORT_TERMINAL: ['TRANSPORT_TERMINAL'],
  TRANSPORT_DARAT: ['TRANSPORT_UT_PUSAT', 'TRANSPORT_DKI_SEKITAR', 'TRANSPORT_DARAT_ESTIMASI'],
  TRANSPORT_LOKAL: ['TRANSPORT_KAB'],
  PENGINAPAN: ['PENGINAPAN'],
  UANG_HARIAN: ['UANG_HARIAN_LUAR_KOTA', 'UANG_HARIAN_DALAM_KOTA'],
  LAINNYA: [],
};
/** Komponen tanpa tarif SBM yang tetap boleh diajukan tanpa alasan (dibayar sesuai bukti). */
const TANPA_TARIF_BOLEH: Komponen[] = ['TIKET_KERETA', 'TRANSPORT_DARAT'];
const BANDARA_UT_PUSAT = 'Bandara/Terminal/Stasiun/Pelabuhan';
const ASAL_TIKET = 'JAKARTA';

const DAY = 86_400_000;
const dateOnly = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
/** Lama perjalanan: hari (tanggal berangkat dan kembali dihitung) dan malam menginap. */
export function lamaPerjalanan(berangkat: Date, kembali: Date) {
  const malam = Math.round((dateOnly(kembali) - dateOnly(berangkat)) / DAY);
  return { hari: malam + 1, malam };
}

const norm = (s: string | null | undefined) =>
  (s ?? '')
    .toLowerCase()
    .replace(/^(kab\.|kabupaten|kota)\s+/, '')
    .replace(/[^a-z ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
/** "Purwokerto/Semarang" cocok dengan tujuan "Semarang" atau "Kota Semarang". */
const cocokTujuan = (tarifTujuan: string | null, kota: string) => {
  const k = norm(kota);
  return Boolean(k) && (tarifTujuan ?? '').split('/').some((t) => norm(t) === k);
};

/** Tahun tarif: tahun berangkat kalau tarifnya ada, kalau tidak tahun tarif terbaru sebelumnya. */
export async function tahunTarif(db: Db, berangkat: Date) {
  const y = berangkat.getUTCFullYear();
  const row = await db.sbmTarif.findFirst({ where: { tahun: { lte: y } }, orderBy: { tahun: 'desc' }, select: { tahun: true } });
  const any = row ?? (await db.sbmTarif.findFirst({ orderBy: { tahun: 'asc' }, select: { tahun: true } }));
  if (!any) throw new AppError(409, 'SBM_EMPTY', 'Tarif SBM perjalanan dinas belum diisi. Minta admin menjalankan sinkron tarif SBM.');
  return any.tahun;
}

export interface Konteks {
  jenis: Jenis;
  provinsi: string;
  kotaTujuan: string;
  bandaraTujuan: string | null;
  moda: Moda;
  berangkat: Date;
  kembali: Date;
}

export interface RincianDraft {
  pesertaKey: string;
  komponen: Komponen;
  uraian: string;
  volume: number;
  satuan: string;
  sbmTarifId: string | null;
  plafon: string | null;
  hargaSatuan: string;
  sifat: 'LUMSUM' | 'AT_COST';
  sumber: string | null;
}

const money = (d: Prisma.Decimal) => d.toFixed(2);

const KATEGORI_DARAT = ['TRANSPORT_UT_PUSAT', 'TRANSPORT_DKI_SEKITAR', 'TRANSPORT_DARAT_ESTIMASI'];

/** Tarif transport darat dari UT Pusat ke kota tujuan: estimasi darat dulu, lalu tarif dari UT Pusat, lalu DKI dan sekitarnya. */
export function pilihTarifDarat(all: SbmTarif[], kota: string): SbmTarif | null {
  return (
    all.find((t) => t.kategori === 'TRANSPORT_DARAT_ESTIMASI' && cocokTujuan(t.tujuan, kota)) ??
    all.find((t) => t.kategori === 'TRANSPORT_UT_PUSAT' && t.tujuan !== BANDARA_UT_PUSAT && cocokTujuan(t.tujuan, kota)) ??
    all.find((t) => t.kategori === 'TRANSPORT_DKI_SEKITAR' && cocokTujuan(t.tujuan, kota)) ??
    null
  );
}

/**
 * Batas atas transport darat sekali jalan ke kota tujuan, dasar usulan pengaju untuk perjalanan dalam kota.
 * Null kalau kota itu tidak punya tarif SBM.
 */
export async function batasTransportDarat(db: Db, kota: string, berangkat: Date) {
  const tahun = await tahunTarif(db, berangkat);
  const all = await db.sbmTarif.findMany({ where: { tahun, kategori: { in: KATEGORI_DARAT } } });
  return pilihTarifDarat(all, kota);
}

/**
 * Susun rincian biaya otomatis tiap peserta dari tarif SBM. Hasilnya usulan: staff boleh menghapus komponen
 * yang tidak dipakai atau menurunkan nilainya sebelum mengajukan.
 */
export async function susunRincian(db: Db, ctx: Konteks, peserta: { key: string; kelas: Kelas }[]) {
  const tahun = await tahunTarif(db, ctx.berangkat);
  const { hari, malam } = lamaPerjalanan(ctx.berangkat, ctx.kembali);
  const all = await db.sbmTarif.findMany({
    where: {
      tahun,
      OR: [
        { provinsi: ctx.provinsi },
        { kategori: { in: KATEGORI_DARAT } },
        ...(ctx.bandaraTujuan ? [{ kategori: 'TIKET_PESAWAT', asal: ASAL_TIKET, tujuan: ctx.bandaraTujuan }] : []),
      ],
    },
  });
  const find = (f: (t: SbmTarif) => boolean) => all.find(f) ?? null;
  const item = (key: string, komponen: Komponen, uraian: string, volume: number, satuan: string, t: SbmTarif | null, sifat?: 'LUMSUM' | 'AT_COST'): RincianDraft => ({
    pesertaKey: key,
    komponen,
    uraian,
    volume,
    satuan,
    sbmTarifId: t?.id ?? null,
    plafon: t ? money(t.besaran) : null,
    hargaSatuan: t ? money(t.besaran) : '0.00',
    sifat: (t?.sifat as 'LUMSUM' | 'AT_COST') ?? sifat ?? 'AT_COST',
    sumber: t?.sumber ?? null,
  });

  const kePelabuhan = find((t) => t.kategori === 'TRANSPORT_UT_PUSAT' && t.tujuan === BANDARA_UT_PUSAT);
  const terminalTujuan = find((t) => t.kategori === 'TRANSPORT_TERMINAL' && t.provinsi === ctx.provinsi);
  const kab = find((t) => t.kategori === 'TRANSPORT_KAB' && t.provinsi === ctx.provinsi && cocokTujuan(t.tujuan, ctx.kotaTujuan));
  const darat = pilihTarifDarat(all, ctx.kotaTujuan);
  const uh = find((t) => t.kategori === (ctx.jenis === 'LUAR_KOTA' ? 'UANG_HARIAN_LUAR_KOTA' : 'UANG_HARIAN_DALAM_KOTA') && t.provinsi === ctx.provinsi);

  const items: RincianDraft[] = [];
  for (const p of peserta) {
    const k = p.key;
    if (ctx.jenis === 'LUAR_KOTA' && ctx.moda === 'PESAWAT') {
      const kelas = kelasTiket(p.kelas, ctx.bandaraTujuan);
      const tiket = find((t) => t.kategori === 'TIKET_PESAWAT' && t.asal === ASAL_TIKET && t.tujuan === ctx.bandaraTujuan && t.kelas === kelas);
      items.push(item(k, 'TIKET_PESAWAT', `Tiket pesawat PP Jakarta - ${titleCase(ctx.bandaraTujuan ?? ctx.kotaTujuan)} (${kelas.toLowerCase()})`, 1, 'PP', tiket));
    }
    if (ctx.jenis === 'LUAR_KOTA' && ctx.moda === 'KERETA') {
      items.push(item(k, 'TIKET_KERETA', `Tiket kereta PP ke ${ctx.kotaTujuan}`, 1, 'PP', null, 'AT_COST'));
    }
    if (ctx.jenis === 'LUAR_KOTA' && (ctx.moda === 'PESAWAT' || ctx.moda === 'KERETA')) {
      items.push(item(k, 'TRANSPORT_BANDARA', 'Transport kantor UT Pusat ke bandara/stasiun, pergi dan pulang', 2, 'Kali', kePelabuhan));
      if (terminalTujuan) items.push(item(k, 'TRANSPORT_TERMINAL', `Transport bandara/stasiun di ${titleCase(ctx.provinsi)}, datang dan kembali`, 2, 'Kali', terminalTujuan));
      if (kab) items.push(item(k, 'TRANSPORT_LOKAL', `Transport ${kab.asal} - ${kab.tujuan}, pergi dan pulang`, 2, 'Kali', kab));
    }
    if (ctx.moda === 'DARAT') {
      items.push(
        darat
          ? item(k, 'TRANSPORT_DARAT', `Transport darat Tangerang Selatan - ${darat.tujuan}, pergi dan pulang`, 2, 'Kali', darat)
          : item(k, 'TRANSPORT_DARAT', `Transport darat ke ${ctx.kotaTujuan}, pergi dan pulang`, 1, 'PP', null, 'AT_COST')
      );
    }
    if (ctx.jenis === 'LUAR_KOTA' && malam > 0) {
      const inap = find((t) => t.kategori === 'PENGINAPAN' && t.provinsi === ctx.provinsi && t.kelas === p.kelas);
      items.push(item(k, 'PENGINAPAN', `Penginapan di ${titleCase(ctx.provinsi)}`, malam, 'Malam', inap));
    }
    items.push(item(k, 'UANG_HARIAN', ctx.jenis === 'LUAR_KOTA' ? `Uang harian luar kota ${titleCase(ctx.provinsi)}` : `Uang harian dalam kota lebih dari 8 jam`, hari, 'Hari', uh));
  }
  return { tahun, hari, malam, items };
}

export const titleCase = (s: string) =>
  s
    .toLowerCase()
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\bDki\b/, 'DKI')
    .replace(/\bDi\b/, 'DI');

// -------------------------------------------------------------
// Validasi rincian yang dikirim (oleh staff, atau hasil revisi Manager Unit / GM PMO)
// -------------------------------------------------------------
export interface ItemMasuk {
  pesertaKey: string;
  komponen: Komponen;
  uraian: string;
  volume: number;
  sbmTarifId?: string | null;
  /** Nominal sebagai string desimal, maksimal 2 angka di belakang koma. */
  hargaSatuan: string;
}

/** Volume x harga satuan dalam sen (dibulatkan ke sen terdekat). Volume maksimal 2 angka desimal. */
export function kaliVolume(volume: number, hargaCents: bigint) {
  const per100 = BigInt(Math.round(volume * 100));
  return (hargaCents * per100 + 50n) / 100n;
}
export interface ItemValid {
  pesertaKey: string;
  komponen: Komponen;
  uraian: string;
  volume: string;
  satuan: string;
  sbmTarifId: string | null;
  plafon: string | null;
  hargaSatuan: string;
  total: string;
  sifat: string;
  totalCents: bigint;
}

const SATUAN: Record<Komponen, string> = {
  TIKET_PESAWAT: 'PP',
  TIKET_KERETA: 'PP',
  TRANSPORT_BANDARA: 'Kali',
  TRANSPORT_TERMINAL: 'Kali',
  TRANSPORT_DARAT: 'Kali',
  TRANSPORT_LOKAL: 'Kali',
  PENGINAPAN: 'Malam',
  UANG_HARIAN: 'Hari',
  LAINNYA: 'Paket',
};

/**
 * Cek tiap rincian terhadap tarif SBM. Tarif yang dirujuk harus cocok dengan tujuan, jenis perjalanan, dan kelas peserta.
 * Hasil `lebih` berisi hal yang wajib diberi alasan: nilai di atas plafon, volume lebih dari lama perjalanan,
 * atau komponen tanpa tarif SBM yang biasanya diatur.
 */
export async function validasiRincian(db: Db, ctx: Konteks, peserta: Map<string, { nama: string; kelas: Kelas }>, items: ItemMasuk[]) {
  const tahun = await tahunTarif(db, ctx.berangkat);
  const { hari, malam } = lamaPerjalanan(ctx.berangkat, ctx.kembali);
  const ids = [...new Set(items.map((i) => i.sbmTarifId).filter((x): x is string => Boolean(x)))];
  const tarif = new Map((await db.sbmTarif.findMany({ where: { id: { in: ids } } })).map((t) => [t.id, t]));
  const lebih: string[] = [];
  const out: ItemValid[] = [];

  for (const i of items) {
    const p = peserta.get(i.pesertaKey);
    if (!p) throw new AppError(400, 'PESERTA_TIDAK_ADA', 'Ada rincian biaya untuk peserta yang tidak terdaftar.');
    const label = `${KOMPONEN[i.komponen]} ${p.nama}`;
    if (ctx.jenis === 'DALAM_KOTA' && ['PENGINAPAN', 'TIKET_PESAWAT', 'TIKET_KERETA'].includes(i.komponen)) {
      throw new AppError(400, 'KOMPONEN_DALAM_KOTA', `${label}: perjalanan dinas dalam kota tidak dibiayai ${KOMPONEN[i.komponen].toLowerCase()}.`);
    }
    let t: SbmTarif | null = null;
    if (i.sbmTarifId) {
      t = tarif.get(i.sbmTarifId) ?? null;
      if (!t || t.tahun !== tahun || !KATEGORI_KOMPONEN[i.komponen].includes(t.kategori)) {
        throw new AppError(400, 'TARIF_TIDAK_COCOK', `${label}: tarif SBM yang dipakai tidak sesuai komponennya. Susun ulang rincian.`);
      }
      const salah = (pesan: string) => new AppError(400, 'TARIF_TIDAK_COCOK', `${label}: ${pesan} Susun ulang rincian.`);
      if (['PENGINAPAN', 'TRANSPORT_TERMINAL', 'TRANSPORT_KAB', 'UANG_HARIAN_LUAR_KOTA', 'UANG_HARIAN_DALAM_KOTA'].includes(t.kategori) && t.provinsi !== ctx.provinsi) {
        throw salah('tarif yang dipakai bukan untuk provinsi tujuan.');
      }
      if (t.kategori === 'UANG_HARIAN_LUAR_KOTA' && ctx.jenis !== 'LUAR_KOTA') throw salah('perjalanan dalam kota memakai uang harian dalam kota.');
      if (t.kategori === 'UANG_HARIAN_DALAM_KOTA' && ctx.jenis !== 'DALAM_KOTA') throw salah('perjalanan luar kota memakai uang harian luar kota.');
      if (t.kategori === 'PENGINAPAN' && t.kelas !== p.kelas) throw salah('tarif penginapan tidak sesuai kelas peserta.');
      if (t.kategori === 'TIKET_PESAWAT' && (t.asal !== ASAL_TIKET || t.tujuan !== ctx.bandaraTujuan)) throw salah('tarif tiket bukan untuk bandara tujuan.');
      if (t.kategori === 'TIKET_PESAWAT' && t.kelas === 'BISNIS' && kelasTiket(p.kelas, ctx.bandaraTujuan) !== 'BISNIS') {
        throw salah('kelas bisnis hanya untuk eselon I.a, atau I.b ke Jayapura, Sorong, Manado, Gorontalo, Ternate, dan Kupang.');
      }
    } else if (!TANPA_TARIF_BOLEH.includes(i.komponen)) {
      lebih.push(`${label} tidak memakai tarif SBM`);
    }

    const volume = Math.round(i.volume * 100) / 100;
    const harga = toCents(i.hargaSatuan);
    const totalCents = kaliVolume(volume, harga);
    if (t && harga > toCents(t.besaran)) lebih.push(`${label} di atas plafon SBM`);
    const maxVolume = i.komponen === 'UANG_HARIAN' ? hari : i.komponen === 'PENGINAPAN' ? malam : i.komponen.startsWith('TIKET') ? 1 : null;
    if (maxVolume !== null && volume > maxVolume) lebih.push(`${label} ${volume} ${SATUAN[i.komponen].toLowerCase()}, lebih dari lama perjalanan`);
    out.push({
      pesertaKey: i.pesertaKey,
      komponen: i.komponen,
      uraian: i.uraian,
      volume: String(volume),
      satuan: SATUAN[i.komponen],
      sbmTarifId: t?.id ?? null,
      plafon: t ? t.besaran.toString() : null,
      hargaSatuan: fromCents(harga),
      total: fromCents(totalCents),
      sifat: t?.sifat ?? 'AT_COST',
      totalCents,
    });
  }
  const totalCents = out.reduce((s, i) => s + i.totalCents, 0n);
  return { tahun, hari, malam, items: out, totalCents, lebih };
}
