/**
 * Isi dokumen perjalanan dinas: surat tugas dan rincian biaya.
 * Semua teks, angka, dan baris tabel disusun di sini, lalu digambar oleh suratTugasPdf.ts.
 * Kalimat surat cukup diubah di sini, terpisah dari urusan tata letak.
 *
 * Murni (tanpa impor aset Vite) supaya bisa dipanggil dari layar maupun skrip pratinjau.
 */
import { unitName } from '../../utils/unitName';

export interface PaguPosInfo {
  pagu: number;
  terpakaiSebelumnya: number;
  sppIni: number;
  totalSdIni: number;
  sisaPagu: number;
}

export interface SuratTugasData {
  docNumber: string;
  nomorSurat: string | null;
  status: string;
  provinsi: string;
  kotaTujuan: string;
  tanggalBerangkat: string;
  tanggalKembali: string;
  hari: number;
  keperluan: string;
  caraBayar: 'UANG_MUKA' | 'TALANGAN';
  totalAmount: number | null;
  advanceAmount: number;
  advancePaidAt: string | null;
  realizedAmount: number;
  /** Nilai realisasi langsung dari isian layar SPJ sebelum selesai, supaya Rampung bisa dicetak lebih dulu. */
  previewRealizedAmount?: number | null;
  createdByName: string;
  unitApprovedByName?: string | null;
  fmApprovedByName?: string | null;
  gmApprovedByName: string | null;
  gmApprovedAt: string | null;
  tahunAnggaran: number | null;
  businessUnit: { code: string; name: string };
  budget?: { docNumber: string };
  budgetLine: { description: string; accountCode?: string };
  coaName?: string | null;
  advanceBankAccount?: { bankName: string; accountNumberMasked: string; accountHolder?: string } | null;
  paguPos?: PaguPosInfo | null;
  adaPendukung?: boolean;
  peserta: { id: string; nama: string; instansi: string | null; jabatan?: string | null; kelasLabel: string; kategori: string; employee?: { nip: string } | null }[];
  items: { pesertaId: string; uraian: string; volume: number; satuan: string; hargaSatuan: number; total: number; sifat: string; realisasi?: number | null }[];
}

/** Gambar kop dan kaki surat (PNG). */
export type GambarSurat = import('../../utils/pmoPdfLayout').LetterheadImages;

/** Dokumen resmi yang dicetak dari sistem: Surat Tugas, SPP & SPTB, dan Rincian Biaya. */
export type BagianSurat = 'SURAT_TUGAS' | 'SPP' | 'RINCIAN';
export const SEMUA_BAGIAN: BagianSurat[] = ['SURAT_TUGAS', 'SPP', 'RINCIAN'];
export const NAMA_BAGIAN: Record<BagianSurat, string> = {
  SURAT_TUGAS: 'Surat Tugas',
  SPP: 'SPP & SPTB',
  RINCIAN: 'Rincian Biaya',
};

/** Nama berkas tanpa ekstensi, misalnya "Surat Tugas PJD-2026-0006". Semua bagian: "Dokumen Perjadin PJD-2026-0006". */
export function namaBerkas(docNumber: string, bagian: BagianSurat[]): string {
  const urut = SEMUA_BAGIAN.filter((b) => bagian.includes(b));
  return `${urut.length === 1 ? NAMA_BAGIAN[urut[0]] : 'Dokumen Perjadin'} ${docNumber}`;
}

// -------------------------------------------------------------
// Ketetapan
// -------------------------------------------------------------
export const ASAL = 'Kota Tangerang Selatan';
export const ASAL_SINGKAT = 'Tangerang Selatan';
export const PEMBERI_TUGAS = ['General Manager', 'Project Management Office UTama,'];
const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
/** Titik-titik untuk diisi tangan. */
export const titik = (n: number) => '.'.repeat(n);

// -------------------------------------------------------------
// Format
// -------------------------------------------------------------
/** "2026-11-10T00:00:00.000Z" jadi "10 November 2026", tanpa geser zona waktu. */
export function tanggal(iso: string | null | undefined): string {
  if (!iso) return '';
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return y && m && d ? `${d} ${BULAN[m - 1]} ${y}` : '';
}
/** Waktu kejadian (misalnya saat disahkan) dibaca di zona Jakarta. */
export function tanggalJakarta(iso: string | null | undefined): string {
  if (!iso) return '';
  return tanggal(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date(iso)));
}
/** Bilangan biasa, misalnya volume "1,5". */
export const angka = (n: number) => new Intl.NumberFormat('id-ID', { maximumFractionDigits: 2 }).format(Number(n) || 0);
/** Nominal uang: tanpa desimal, atau dua digit kalau ada sen ("100.000,50", bukan "100.000,5"). */
export const uang = (n: number) => {
  const v = Number(n) || 0;
  const sen = Math.round(v * 100) % 100 !== 0;
  return new Intl.NumberFormat('id-ID', { minimumFractionDigits: sen ? 2 : 0, maximumFractionDigits: 2 }).format(v);
};
export const rupiah = (n: number) => `Rp ${uang(n)}`;
/** "DI YOGYAKARTA" jadi "DI Yogyakarta", sama dengan layar. */
export function judul(s: string) {
  return s
    .toLowerCase()
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\bDki\b/, 'DKI')
    .replace(/\bDi\b/, 'DI');
}
/** Spasi, tab, dan baris baru berturut-turut jadi satu spasi. Isian dari kotak teks dicetak di dalam kalimat atau sel. */
export const rapikan = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Untuk disambung di tengah kalimat: "Monitoring kegiatan." jadi "monitoring kegiatan". Singkatan seperti PPG tetap. */
export function sambung(s: string) {
  const t = rapikan(s).replace(/[.\s]+$/, '');
  return /^[A-Z][a-z]/.test(t) ? t[0].toLowerCase() + t.slice(1) : t;
}

const SATUAN = ['', 'satu', 'dua', 'tiga', 'empat', 'lima', 'enam', 'tujuh', 'delapan', 'sembilan', 'sepuluh', 'sebelas'];
function kata(n: number): string {
  if (n < 12) return SATUAN[n];
  if (n < 20) return `${kata(n - 10)} belas`;
  if (n < 100) return `${kata(Math.floor(n / 10))} puluh ${kata(n % 10)}`;
  if (n < 200) return `seratus ${kata(n - 100)}`;
  if (n < 1000) return `${kata(Math.floor(n / 100))} ratus ${kata(n % 100)}`;
  if (n < 2000) return `seribu ${kata(n - 1000)}`;
  if (n < 1e6) return `${kata(Math.floor(n / 1000))} ribu ${kata(n % 1000)}`;
  if (n < 1e9) return `${kata(Math.floor(n / 1e6))} juta ${kata(n % 1e6)}`;
  if (n < 1e12) return `${kata(Math.floor(n / 1e9))} miliar ${kata(n % 1e9)}`;
  return `${kata(Math.floor(n / 1e12))} triliun ${kata(n % 1e12)}`;
}
/** 3 jadi "tiga". */
export function bilangan(n: number): string {
  const v = Math.floor(Math.abs(Number(n) || 0));
  return v === 0 ? 'nol' : kata(v).replace(/\s+/g, ' ').trim();
}
/** 4373000 jadi "Empat Juta Tiga Ratus Tujuh Puluh Tiga Ribu Rupiah". */
export function terbilang(n: number): string {
  const v = Math.abs(Number(n) || 0);
  const rp = Math.floor(v);
  const sen = Math.round((v - rp) * 100);
  return `${bilangan(rp)} rupiah${sen ? ` ${bilangan(sen)} sen` : ''}`.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

// -------------------------------------------------------------
// Data turunan
// -------------------------------------------------------------
export const namaUnit = (d: SuratTugasData) => unitName(d.businessUnit);
export const tahunDrauk = (d: SuratTugasData) => (d.tahunAnggaran ? ` Tahun Anggaran ${d.tahunAnggaran}` : '');
export const tanggalSah = (d: SuratTugasData) => tanggalJakarta(d.gmApprovedAt) || titik(30);
/** Nomor surat, atau titik-titik untuk ditulis tangan. */
export const nomorSurat = (d: SuratTugasData) => d.nomorSurat || titik(48);
/** "10 s.d. 12 September 2027"; beda bulan "28 Agustus s.d. 2 September 2027"; beda tahun ditulis lengkap; sehari satu tanggal. */
export function rentang(d: SuratTugasData): string {
  const a = d.tanggalBerangkat.slice(0, 10);
  const b = d.tanggalKembali.slice(0, 10);
  if (a === b) return tanggal(a);
  const [ya, ma, da] = a.split('-').map(Number);
  const [yb, mb] = b.split('-').map(Number);
  if (ya === yb && ma === mb) return `${da} s.d. ${tanggal(b)}`;
  if (ya === yb) return `${da} ${BULAN[ma - 1]} s.d. ${tanggal(b)}`;
  return `${tanggal(a)} s.d. ${tanggal(b)}`;
}

// -------------------------------------------------------------
// 1. Surat tugas
// -------------------------------------------------------------
export const KOLOM_SURAT_TUGAS = {
  no: 'No',
  nama: 'Nama',
  nip: 'NIP',
  dari: 'Berangkat Dari',
  tujuan: 'Tujuan',
  tanggal: 'Tanggal',
  berangkat: 'Berangkat',
  kembali: 'Kembali',
  lama: 'Lama Perjalanan (hari)',
};

export function isiSuratTugas(d: SuratTugasData) {
  return {
    judul: 'SURAT TUGAS',
    nomor: `Nomor: ${nomorSurat(d)}`,
    pembuka: 'General Manager Project Management Office UTama, dengan ini menugaskan:',
    /** Satu baris per peserta, urut kolom KOLOM_SURAT_TUGAS. Baris baru ditulis "\n". */
    baris: d.peserta.map((p, i) => [
      String(i + 1),
      p.kategori === 'PMO' || !p.instansi ? p.nama : `${p.nama}\n(${p.instansi})`,
      p.employee?.nip || '-',
      ASAL,
      `${d.kotaTujuan},\n${judul(d.provinsi)}`,
      tanggal(d.tanggalBerangkat),
      tanggal(d.tanggalKembali),
      String(d.hari),
    ]),
    maksud: `Perjalanan dinas dalam rangka ${sambung(d.keperluan)}.`,
    beban: `Biaya perjalanan dinas ini dibebankan pada pagu anggaran DRAUK ${namaUnit(d)}${tahunDrauk(d)}, pos ${sambung(d.budgetLine.description)}.`,
    penutup: 'Surat tugas ini dibuat untuk dilaksanakan dengan penuh tanggung jawab.',
    /** Baris di atas tanda tangan, lalu nama penanda tangan (null: dikosongkan untuk ditulis tangan). */
    ttd: [`${ASAL_SINGKAT}, ${tanggalSah(d)}`, ...PEMBERI_TUGAS],
    namaTtd: d.gmApprovedByName,
  };
}

// -------------------------------------------------------------
// 2. Rincian biaya, tanda terima, dan perhitungan rampung (sisa uang muka)
//    Lampiran surat tugas, dengan susunan yang sama: judul, nomor, kalimat pembuka, lalu tabel.
// -------------------------------------------------------------
export interface BarisRincian {
  no: string;
  uraian: string;
  volume: string;
  harga: string;
  jumlah: string;
  keterangan: string;
}

export function isiRincian(d: SuratTugasData) {
  const satu = d.peserta.length === 1;
  const kecil = (s: string) => (/^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);
  const kelompok = d.peserta.map((p, pi) => {
    const items = d.items.filter((i) => i.pesertaId === p.id);
    return {
      judul: `${satu ? '' : `Pelaksana ${pi + 1}: `}${p.nama}, ${p.kelasLabel}`,
      baris: items.map<BarisRincian>((i, ii) => ({
        no: String(ii + 1),
        uraian: i.uraian,
        volume: `${angka(i.volume)} ${kecil(i.satuan)}`,
        harga: uang(i.hargaSatuan),
        jumlah: uang(i.total),
        keterangan: i.sifat === 'AT_COST' ? 'At cost' : 'Lumsum',
      })),
      /** Jumlah per pelaksana, hanya kalau pelaksananya lebih dari satu. */
      subtotal: satu ? null : uang(items.reduce((s, i) => s + i.total, 0)),
    };
  });
  const total = d.totalAmount ?? d.items.reduce((s, i) => s + i.total, 0);

  // Tanda terima. Uang muka dibayar sebesar total yang disahkan; talangan dibayar saat SPJ selesai sebesar realisasi.
  const selesai = d.status === 'SELESAI';
  const dibayar = d.caraBayar === 'UANG_MUKA' ? total : selesai ? d.realizedAmount : null;
  const nominal = dibayar === null ? `Rp ${titik(30)}` : rupiah(dibayar);

  // Perhitungan rampung: langsung terisi saat pelaksana mengisi realisasi di layar SPJ, saat SPJ diajukan, atau selesai.
  const semuaItemTerisi = d.items.length > 0 && d.items.every((i) => i.realisasi !== undefined && i.realisasi !== null);
  const realisasiRampung = selesai
    ? d.realizedAmount
    : d.previewRealizedAmount !== undefined && d.previewRealizedAmount !== null
      ? d.previewRealizedAmount
      : semuaItemTerisi
        ? d.items.reduce((s, i) => s + (i.realisasi ?? 0), 0)
        : null;
  const dibayarSemula =
    d.caraBayar === 'UANG_MUKA'
      ? d.advancePaidAt
        ? d.advanceAmount
        : realisasiRampung !== null
          ? total
          : null
      : realisasiRampung !== null || selesai
        ? 0
        : null;
  const selisih = realisasiRampung !== null && dibayarSemula !== null ? dibayarSemula - realisasiRampung : null;
  const isi = (n: number | null) => (n === null ? `Rp ${titik(30)}` : rupiah(Math.abs(n)));
  const labelSelisih =
    selisih === null || selisih === 0
      ? 'Sisa lebih atau kurang'
      : selisih > 0
        ? 'Sisa lebih, dikembalikan pelaksana'
        : d.caraBayar === 'TALANGAN'
          ? 'Penggantian talangan, dibayar ke pelaksana'
          : 'Kekurangan, dibayar ke pelaksana';

  return {
    judul: 'RINCIAN BIAYA PERJALANAN DINAS',
    nomor: `Lampiran Surat Tugas Nomor: ${nomorSurat(d)}`,
    pembuka: `Rincian biaya perjalanan dinas ke ${d.kotaTujuan}, ${judul(d.provinsi)}, ${rentang(d)} (${d.hari} hari):`,
    kolom: ['No', 'Perincian Biaya', 'Volume', 'Harga Satuan (Rp)', 'Jumlah (Rp)', 'Keterangan'],
    kelompok,
    labelSubtotal: 'Jumlah',
    labelTotal: satu ? 'JUMLAH' : 'JUMLAH SELURUHNYA',
    total: uang(total),
    terbilang: `Terbilang: ${terbilang(total)}.`,
    /** Kiri: Bendahara (nama dikosongkan, ditulis tangan). */
    bendahara: ['Telah dibayar sejumlah', nominal, 'Bendahara,'],
    /** Kanan: pelaksana yang menerima uang. */
    penerima: [`${ASAL_SINGKAT}, ${titik(34)}`, 'Telah menerima jumlah uang sebesar', nominal, 'Yang menerima,'],
    namaPenerima: d.createdByName,
    judulRampung: 'Perhitungan rampung:',
    rampung: [
      ['Ditetapkan sejumlah (realisasi SPJ)', isi(realisasiRampung)],
      [d.caraBayar === 'UANG_MUKA' ? 'Yang telah dibayar semula (uang muka)' : 'Yang telah dibayar semula (talangan, tanpa uang muka)', isi(dibayarSemula)],
      [labelSelisih, isi(selisih)],
    ] as [string, string][],
  };
}

// -------------------------------------------------------------
// 3. Surat Permintaan Pembayaran (SPP) & SPTB versi PMO UTama
//    Format internal PMO UTama (tanpa istilah SPM/PPK UT Pusat), konsisten kop & tabel dengan surat lain.
// -------------------------------------------------------------
export function isiSpp(d: SuratTugasData) {
  const nomorSpp = `SPP/${d.docNumber}`;
  const total = d.totalAmount ?? d.items.reduce((s, i) => s + i.total, 0);
  const nilai = d.paguPos ? d.paguPos.sppIni : d.status === 'SELESAI' && d.caraBayar === 'TALANGAN' ? d.realizedAmount : total;
  const coaKode = d.budgetLine.accountCode || '-';
  const coaLengkap = d.coaName ? `${coaKode}\n${d.coaName}` : coaKode;
  const bankTeks = d.advanceBankAccount
    ? `${d.advanceBankAccount.bankName} (${d.advanceBankAccount.accountNumberMasked})`
    : 'Rekening operasional PMO UTama (ditentukan Bendahara)';
  const p = d.paguPos;
  const paguBaris = p
    ? [rupiah(p.pagu), rupiah(p.terpakaiSebelumnya), rupiah(p.sppIni), rupiah(p.totalSdIni), rupiah(p.sisaPagu)]
    : ['-', '-', rupiah(nilai), '-', '-'];

  const barisSptb = d.peserta.map((ps, idx) => {
    const subtotal = d.items.filter((i) => i.pesertaId === ps.id).reduce((s, i) => s + i.total, 0);
    const namaPelaksana = ps.kategori === 'PMO' || !ps.instansi ? ps.nama : `${ps.nama} (${ps.instansi})`;
    return [
      String(idx + 1),
      coaKode,
      namaPelaksana,
      `Perjalanan dinas ke ${d.kotaTujuan}, ${judul(d.provinsi)} (${rentang(d)})`,
      uang(subtotal),
    ];
  });

  return {
    spp: {
      judul: 'SURAT PERMINTAAN PEMBAYARAN',
      nomor: `Nomor: ${nomorSpp}`,
      kepada: ['Kepada Yth. Bendahara', 'Project Management Office UTama', `di ${ASAL_SINGKAT}`],
      pembuka: 'Dengan ini kami sampaikan Surat Permintaan Pembayaran (SPP) biaya perjalanan dinas dengan rincian sebagai berikut:',
      identitas4: [
        ['Unit Bisnis', `${namaUnit(d)} (${d.businessUnit.code})`, 'Pelaksana / Penerima', `${d.createdByName} (${d.peserta.length} orang)`],
        ['Tanggal SPP', tanggalSah(d), 'Jenis Pencairan', d.caraBayar === 'UANG_MUKA' ? 'Uang Muka Perjadin' : 'Penggantian (Talangan)'],
        ['Nomor Surat Tugas', d.nomorSurat || '-', 'Nomor Perjadin', d.docNumber],
        ['Anggaran DRAUK', `${d.budget?.docNumber || '-'}${tahunDrauk(d)}`, 'Kode Akun (COA)', coaLengkap],
      ] as [string, string, string, string][],
      identitas2: [
        ['Pos Anggaran', d.budgetLine.description],
        ['Tujuan & Jadwal', `${d.kotaTujuan}, ${judul(d.provinsi)} (${rentang(d)}, ${d.hari} hari)`],
        ['Rekening Sumber', bankTeks],
      ] as [string, string][],
      nilaiBaris: [
        ['Jumlah yang Dimintakan', rupiah(nilai)],
        ['Terbilang', terbilang(nilai)],
        ['Untuk Pembayaran', `Biaya perjalanan dinas dalam rangka ${sambung(d.keperluan)} ke ${d.kotaTujuan}, ${judul(d.provinsi)} (${d.peserta.length} pelaksana).`],
      ] as [string, string][],
      paguKolom: ['Pagu Pos DRAUK', 'Terpakai Sebelumnya', 'SPP Ini', 'Jumlah s.d. SPP Ini', 'Sisa Pagu'],
      paguBaris,
      lampiran: [
        { tanda: 'X', label: 'Surat Tugas' },
        { tanda: 'X', label: 'Rincian Biaya' },
        { tanda: 'X', label: 'SPTB' },
        { tanda: d.adaPendukung ? 'X' : '', label: 'Dokumen Pendukung' },
      ],
      ttdKiri: ['Mengetahui / Mengesahkan,', ...PEMBERI_TUGAS],
      namaKiri: d.gmApprovedByName,
      ttdKanan: [`${ASAL_SINGKAT}, ${tanggalSah(d)}`, 'Mengajukan,', `Manager ${namaUnit(d)},`],
      namaKanan: d.unitApprovedByName ?? null,
    },
    sptb: {
      judul: 'SURAT PERNYATAAN TANGGUNG JAWAB BELANJA',
      nomor: `Lampiran SPP Nomor: ${nomorSpp}`,
      meta: [
        ['1. Unit Bisnis', `${namaUnit(d)} (${d.businessUnit.code})`],
        ['2. Anggaran DRAUK', `${d.budget?.docNumber || '-'}${tahunDrauk(d)}`],
        ['3. Tanggal', tanggalSah(d)],
      ] as [string, string][],
      pernyataan:
        'Yang bertanda tangan di bawah ini selaku Penanggung Jawab Kegiatan pada Project Management Office UTama menyatakan bertanggung jawab secara formil dan materiil atas kebenaran perhitungan serta kewajaran pengeluaran biaya perjalanan dinas yang diajukan melalui SPP ini dengan rincian sebagai berikut:',
      kolom: ['No', 'Kode COA', 'Pelaksana / Penerima', 'Uraian', 'Jumlah (Rp)'],
      baris: barisSptb,
      total: uang(nilai),
      penutup: [
        'Bukti-bukti pengeluaran yang sah atas perjalanan dinas tersebut akan dipertanggungjawabkan melalui SPJ dan disimpan sesuai ketentuan keuangan Project Management Office UTama untuk keperluan pemeriksaan pengawas internal.',
        'Demikian surat pernyataan ini dibuat dengan sebenarnya sebagai bagian yang tidak terpisahkan dari Surat Permintaan Pembayaran.',
      ],
      ttd: [`${ASAL_SINGKAT}, ${tanggalSah(d)}`, 'Penanggung Jawab Kegiatan,', `Manager ${namaUnit(d)},`],
      namaTtd: d.unitApprovedByName ?? null,
    },
  };
}
