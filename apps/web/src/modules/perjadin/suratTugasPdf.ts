/**
 * Surat tugas dan rincian biaya perjalanan dinas sebagai PDF A4 tegak.
 * Rapat 22 Des 2026: berkop PMO UTama, format mengikuti contoh surat tugas UT (huruf Times, hitam, tabel bergaris).
 * Rincian biaya adalah lampiran surat tugas dan memakai gaya yang sama: judul polos, nomor, kalimat pembuka, tabel 9 pt.
 * Semua teks dan angka diambil dari suratTugasIsi.ts.
 * Nomor surat diisi GM PMO di sistem. Kalau belum diisi, dicetak titik-titik untuk ditulis tangan.
 *
 * Aturan tata letak:
 * - Tanda tangan tidak pernah sendirian di satu halaman. Selalu ada isi surat yang ikut bersamanya.
 * - Baris tabel tidak dibelah antarhalaman. Rincian tiap pelaksana (judul, item, jumlah) tetap utuh.
 * - Isi tidak pernah menimpa kaki surat.
 *
 * Fungsi ini murni (tanpa impor aset Vite) supaya bisa dipanggil dari layar maupun skrip pratinjau.
 */
import { jsPDF } from 'jspdf';
import autoTable, { type CellInput, type RowInput } from 'jspdf-autotable';
import {
  KOLOM_SURAT_TUGAS,
  SEMUA_BAGIAN,
  isiRincian,
  isiSpp,
  isiSuratTugas,
  namaBerkas,
  titik,
  type BagianSurat,
  type GambarSurat,
  type SuratTugasData,
} from './suratTugasIsi';

export type { BagianSurat, GambarSurat, SuratTugasData } from './suratTugasIsi';

// Ukuran dalam mm. Kop, isi, dan garis kaki sama lebar supaya rata kiri dan kanan.
const HAL_W = 210;
const HAL_H = 297;
const KIRI = 15;
const LEBAR = 180;
const KANAN = KIRI + LEBAR;
const TENGAH = KIRI + LEBAR / 2;
/** Isi berhenti di sini, di bawahnya kaki surat. */
const BATAS_BAWAH = 272;
const ATAS_LANJUTAN = 20;
const X_TTD = 118;
const PT = 0.3528;
const LH = 1.25;
const tinggiBaris = (size: number) => size * PT * LH;
/** Ruang tanda tangan basah: dari baseline baris jabatan terakhir sampai baseline nama. */
const RUANG_TTD = 24;

const HITAM: [number, number, number] = [0, 0, 0];
const GARIS = 0.25;
const MARGIN = { left: KIRI, right: HAL_W - KANAN, top: ATAS_LANJUTAN, bottom: HAL_H - BATAS_BAWAH };
/** Sel tabel seperti contoh surat tugas UT: huruf 9 pt, garis hitam, tanpa warna latar, isi di tengah tinggi baris. */
const SEL = { font: 'times', fontSize: 9, textColor: HITAM, lineColor: HITAM, lineWidth: GARIS, cellPadding: 1.4, valign: 'middle', overflow: 'linebreak', fillColor: false } as const;

type OpsiTabel = Parameters<typeof autoTable>[1];

// -------------------------------------------------------------
// Huruf yang bisa dicetak font standar PDF
// -------------------------------------------------------------
/**
 * Font standar PDF (Times) hanya mengenal huruf WinAnsi (cp1252). Satu huruf di luar itu membuat jsPDF
 * menulis seluruh baris sebagai UCS-2: baris tercetak berjarak, salah lebar, lalu meluber keluar sel.
 */
const CP1252_TAMBAHAN = new Set([...'€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'].map((c) => c.codePointAt(0)));
const bisaDicetak = (c: number) => (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff && c !== 0xad) || CP1252_TAMBAHAN.has(c);
/** Padanan untuk huruf yang tidak terurai lewat NFKD. */
const PADANAN: Record<string, string> = {
  'ʼ': "'",
  'ʻ': "'",
  'ʹ': "'",
  '′': "'",
  '‛': "'",
  '″': '"',
  '‟': '"',
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '―': '-',
  '−': '-',
  '→': '->',
  '←': '<-',
  '⇒': '=>',
  '≤': '<=',
  '≥': '>=',
  '✓': 'v',
  '✔': 'v',
  '✗': 'x',
  '✘': 'x',
  'ı': 'i',
  'Ł': 'L',
  'ł': 'l',
  'Đ': 'D',
  'đ': 'd',
  'Ħ': 'H',
  'ħ': 'h',
  '\u2028': '\n',
  '\u2029': '\n',
};
/** "Maʼruf" jadi "Ma'ruf", "Nguyễn" jadi "Nguyen", spasi lebar nol dibuang, huruf lain yang tidak terbaca jadi "?". */
function hurufCetak(teks: string): string {
  let hasil = '';
  for (const ch of teks.normalize('NFC').replace(/\r\n?/g, '\n').replace(/\t/g, ' ')) {
    const c = ch.codePointAt(0) ?? 0;
    if (ch === '\n' || bisaDicetak(c)) hasil += ch;
    else if (PADANAN[ch]) hasil += PADANAN[ch];
    else if (/[\p{Cc}\p{Cf}\p{M}]/u.test(ch)) continue;
    else {
      const urai = ch.normalize('NFKD').replace(/\p{M}/gu, '');
      hasil += urai && [...urai].every((u) => bisaDicetak(u.codePointAt(0) ?? 0)) ? urai : '?';
    }
  }
  return hasil;
}
/** Bersihkan semua teks di data secara rekursif (objek biasa dan larik saja). */
function bersihkan<T>(v: T): T {
  if (typeof v === 'string') return hurufCetak(v) as T;
  if (Array.isArray(v)) return v.map((x) => bersihkan(x)) as T;
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, bersihkan(x)])) as T;
  }
  return v;
}

// -------------------------------------------------------------
// Bagian surat
// -------------------------------------------------------------
function huruf(doc: jsPDF, size: number, style: 'normal' | 'bold' = 'normal') {
  doc.setFont('times', style);
  doc.setFontSize(size);
  doc.setTextColor(...HITAM);
}

/** Kop di atas halaman pertama tiap dokumen. Mengembalikan posisi bawah garis kop. */
function kop(doc: jsPDF, g: GambarSurat) {
  const p = doc.getImageProperties(g.kop);
  const h = (LEBAR * p.height) / p.width;
  doc.addImage(g.kop, 'PNG', KIRI, 10, LEBAR, h, 'kop-pmo-utama', 'FAST');
  return 10 + h;
}

/** Garis kaki resmi PMO UTama di semua halaman (bersih tanpa teks tambahan di atasnya). */
function kaki(doc: jsPDF, g: GambarSurat) {
  const p = doc.getImageProperties(g.footer);
  const h = (LEBAR * p.height) / p.width;
  const y = HAL_H - 12 - h;
  doc.addImage(g.footer, 'PNG', KIRI, y, LEBAR, h, 'footer-pmo-utama', 'FAST');
}

/**
 * Judul tengah 12 pt tanpa huruf tebal dan baris nomor di bawahnya, seperti contoh surat tugas UT.
 * Mengembalikan baseline baris nomor terakhir.
 */
function judulSurat(doc: jsPDF, teks: string, nomor: string, y: number) {
  huruf(doc, 12);
  doc.text(teks, TENGAH, y, { align: 'center' });
  const yNomor = y + tinggiBaris(12);
  const baris = doc.splitTextToSize(nomor, LEBAR) as string[];
  baris.forEach((b, i) => doc.text(b, TENGAH, yNomor + i * tinggiBaris(12), { align: 'center' }));
  return yNomor + (baris.length - 1) * tinggiBaris(12);
}

/**
 * Paragraf 12 pt rata kiri. y = baseline baris pertama, kembali baseline baris berikutnya.
 * Baris yang lewat batas bawah pindah ke halaman berikut, jadi teks tidak pernah menimpa kaki surat.
 */
function paragraf(doc: jsPDF, teks: string, y: number) {
  huruf(doc, 12);
  const baris = doc.splitTextToSize(teks, LEBAR) as string[];
  let yy = y;
  for (const b of baris) {
    if (yy > BATAS_BAWAH) {
      doc.addPage();
      yy = ATAS_LANJUTAN + 5;
      huruf(doc, 12);
    }
    doc.text(b, KIRI, yy);
    yy += tinggiBaris(12);
  }
  return yy;
}

/**
 * Nama penanda tangan tebal bergaris bawah, atau tempat kosong untuk ditulis tangan.
 * Nama yang lebih lebar dari tempatnya dikecilkan sampai 9 pt. Kalau masih belum muat, dibungkus ke atas
 * supaya baris terakhir nama tetap di posisi y.
 */
function namaTtd(doc: jsPDF, nama: string | null, x: number, y: number) {
  const lebar = KANAN - x;
  if (!nama) {
    huruf(doc, 12);
    doc.text(`(${titik(52)})`, x, y);
    return;
  }
  let s = 12;
  huruf(doc, s, 'bold');
  while (s > 9 && doc.getTextWidth(nama) > lebar) {
    s -= 0.5;
    huruf(doc, s, 'bold');
  }
  const baris = doc.getTextWidth(nama) > lebar ? (doc.splitTextToSize(nama, lebar) as string[]) : [nama];
  doc.setLineWidth(GARIS);
  doc.setDrawColor(...HITAM);
  baris.forEach((b, i) => {
    const by = y - (baris.length - 1 - i) * tinggiBaris(s);
    doc.text(b, x, by);
    doc.line(x, by + 0.9, x + doc.getTextWidth(b), by + 0.9);
  });
}

/** Jarak baseline baris pertama sampai baseline nama pada tandaTangan(). */
const tinggiTandaTangan = (jumlahBaris: number) => (jumlahBaris - 1) * tinggiBaris(12) + RUANG_TTD;

/** Blok tanda tangan: baris jabatan, ruang tanda tangan, lalu nama. Mengembalikan baseline nama. */
function tandaTangan(doc: jsPDF, x: number, y: number, baris: string[], nama: string | null) {
  huruf(doc, 12);
  let yy = y;
  for (const b of baris) {
    doc.text(b, x, yy);
    yy += tinggiBaris(12);
  }
  yy += RUANG_TTD - tinggiBaris(12);
  namaTtd(doc, nama, x, yy);
  return yy;
}

/** Pindah halaman kalau sisa tempat kurang. */
function cukup(doc: jsPDF, y: number, perlu: number) {
  if (y + perlu <= BATAS_BAWAH) return y;
  doc.addPage();
  return ATAS_LANJUTAN + 5;
}

const akhirTabel = (doc: jsPDF) => (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY;

/** Tabel resmi bergaya contoh surat tugas UT. Baris tidak dibelah antarhalaman kecuali lebih tinggi dari satu halaman. */
function tabel(doc: jsPDF, opts: OpsiTabel) {
  autoTable(doc, {
    theme: 'grid',
    margin: MARGIN,
    rowPageBreak: 'avoid',
    styles: SEL,
    headStyles: { ...SEL, fontStyle: 'bold', halign: 'center' },
    footStyles: { ...SEL, fontStyle: 'bold' },
    ...opts,
  });
  return akhirTabel(doc);
}

/** Margin bawah ditambah tinggi blok sesudah tabel, supaya baris terakhir tabel selalu satu halaman dengan blok itu. */
const marginDenganEkor = (ekor: number) => ({ ...MARGIN, bottom: HAL_H - BATAS_BAWAH + ekor });

/** Tinggi tabel kalau digambar di halaman kosong. Infinity kalau tidak muat satu halaman. */
function ukurTabel(opts: OpsiTabel): number {
  const uji = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const akhir = tabel(uji, { ...opts, startY: ATAS_LANJUTAN });
  return uji.getNumberOfPages() > 1 ? Infinity : akhir - ATAS_LANJUTAN;
}

// -------------------------------------------------------------
// 1. Surat tugas
// -------------------------------------------------------------
function suratTugas(doc: jsPDF, d: SuratTugasData, g: GambarSurat) {
  const isi = isiSuratTugas(d);
  const k = KOLOM_SURAT_TUGAS;
  const lh = tinggiBaris(12);
  let y = judulSurat(doc, isi.judul, isi.nomor, kop(doc, g) + 11) + 11;
  y = paragraf(doc, isi.pembuka, y);

  // Lebar kolom dihitung supaya NIP 18 digit, "Perjalanan", dan tanggal seperti "12 September" tidak terpotong di tengah kata.
  const akhir = tabel(doc, {
    startY: y - 2,
    head: [
      [
        { content: k.no, rowSpan: 2 },
        { content: k.nama, rowSpan: 2 },
        { content: k.nip, rowSpan: 2 },
        { content: k.dari, rowSpan: 2 },
        { content: k.tujuan, rowSpan: 2 },
        { content: k.tanggal, colSpan: 2 },
        { content: k.lama, rowSpan: 2 },
      ],
      [k.berangkat, k.kembali],
    ],
    body: isi.baris,
    columnStyles: {
      0: { cellWidth: 7, halign: 'center' },
      1: { cellWidth: 32 },
      2: { cellWidth: 32.5 },
      3: { cellWidth: 24 },
      4: { cellWidth: 25.5 },
      5: { cellWidth: 20.5 },
      6: { cellWidth: 20.5 },
      7: { cellWidth: 18, halign: 'center' },
    },
  });

  // Paragraf penutup dan tanda tangan selalu satu halaman, supaya tanda tangan tidak berdiri sendiri.
  // Dengan batas keperluan di API (1000 karakter), blok ini selalu muat di satu halaman kosong.
  huruf(doc, 12);
  const jumlahBaris = (t: string) => (doc.splitTextToSize(t, LEBAR) as string[]).length;
  const tinggiPenutup = (jumlahBaris(isi.maksud) + jumlahBaris(isi.beban) + 1 + jumlahBaris(isi.penutup)) * lh;
  y = cukup(doc, akhir + 8, tinggiPenutup + 10 + tinggiTandaTangan(isi.ttd.length));
  y = paragraf(doc, isi.maksud, y);
  y = paragraf(doc, isi.beban, y);
  y = paragraf(doc, isi.penutup, y + lh);
  tandaTangan(doc, X_TTD, y + 10, isi.ttd, isi.namaTtd);
}

// -------------------------------------------------------------
// 2. Rincian biaya (lampiran surat tugas), tanda terima, dan perhitungan rampung (sisa uang muka)
// -------------------------------------------------------------
function rincian(doc: jsPDF, d: SuratTugasData, g: GambarSurat) {
  const isi = isiRincian(d);
  const lh = tinggiBaris(12);
  let y = judulSurat(doc, isi.judul, isi.nomor, kop(doc, g) + 11) + 11;
  y = paragraf(doc, isi.pembuka, y);

  // Uraian dibuat lebar supaya uraian biaya biasa (sekitar 82 mm) cukup satu baris. Angka sampai ratusan juta
  // bersen tetap muat 22 mm, dan judul kolom "Harga Satuan (Rp)" terbagi rapi jadi dua baris.
  const columnStyles = {
    0: { cellWidth: 7 },
    1: { cellWidth: 93 },
    2: { cellWidth: 16 },
    3: { cellWidth: 22 },
    4: { cellWidth: 22 },
    5: { cellWidth: 20 },
  };
  type Kelompok = (typeof isi.kelompok)[number];
  const barisKelompok = (k: Kelompok) => {
    const body: RowInput[] = [[{ content: k.judul, colSpan: 6, styles: { fontStyle: 'bold' } }]];
    for (const b of k.baris) {
      body.push([
        { content: b.no, styles: { halign: 'center' } },
        b.uraian,
        b.volume,
        { content: b.harga, styles: { halign: 'right' } },
        { content: b.jumlah, styles: { halign: 'right' } },
        b.keterangan,
      ]);
    }
    if (k.subtotal !== null) {
      const jumlah: CellInput[] = [
        { content: isi.labelSubtotal, colSpan: 4, styles: { halign: 'right', fontStyle: 'bold' } },
        { content: k.subtotal, styles: { halign: 'right', fontStyle: 'bold' } },
        '',
      ];
      body.push(jumlah);
    }
    return body;
  };
  const foot: RowInput[] = [[{ content: isi.labelTotal, colSpan: 4, styles: { halign: 'right' } }, { content: isi.total, styles: { halign: 'right' } }, '']];

  // Kalimat terbilang selalu satu halaman dengan jumlah seluruhnya.
  huruf(doc, 12);
  const ekor = 7 + (doc.splitTextToSize(isi.terbilang, LEBAR) as string[]).length * lh;

  // Tiap pelaksana digambar utuh: judul, item, dan jumlahnya tidak terpisah halaman.
  // Kelompok yang tidak muat lagi pindah ke halaman baru, lengkap dengan judul kolom.
  const kelompok: (Kelompok | null)[] = isi.kelompok.length ? isi.kelompok : [null];
  let akhir = y - 2;
  kelompok.forEach((k, i) => {
    const terakhir = i === kelompok.length - 1;
    const opsi: OpsiTabel = {
      body: k ? barisKelompok(k) : [],
      columnStyles,
      ...(terakhir ? { foot, showFoot: 'lastPage' as const, margin: marginDenganEkor(ekor) } : {}),
    };
    let judulKolom = i === 0;
    if (i > 0 && akhir + ukurTabel(opsi) + (terakhir ? ekor : 0) > BATAS_BAWAH) {
      doc.addPage();
      akhir = ATAS_LANJUTAN;
      judulKolom = true;
    }
    akhir = tabel(doc, { ...opsi, startY: akhir, ...(judulKolom ? { head: [isi.kolom], showHead: 'everyPage' as const } : {}) });
  });
  y = paragraf(doc, isi.terbilang, akhir + 7);

  // Tanda terima: kiri Bendahara, kanan pelaksana yang menerima. Baris nama keduanya sejajar.
  const tinggiTerima = Math.max(lh + tinggiTandaTangan(isi.bendahara.length), tinggiTandaTangan(isi.penerima.length));
  y = cukup(doc, y + 8, tinggiTerima);
  tandaTangan(doc, KIRI, y + lh, isi.bendahara, null);
  const namaY = tandaTangan(doc, X_TTD, y, isi.penerima, isi.namaPenerima);

  // Perhitungan rampung: diisi sistem setelah Bendahara menyelesaikan SPJ. Kalimat dan tabelnya satu halaman.
  const opsiRampung: OpsiTabel = { body: isi.rampung, columnStyles: { 0: { cellWidth: 110 }, 1: { cellWidth: 70, halign: 'right' } } };
  y = cukup(doc, namaY + 10, 2.5 + ukurTabel(opsiRampung));
  huruf(doc, 12);
  doc.text(isi.judulRampung, KIRI, y);
  tabel(doc, { ...opsiRampung, startY: y + 2.5 });
}

// -------------------------------------------------------------
// 3. Surat Permintaan Pembayaran (SPP) + SPTB (2 halaman berkop PMO UTama)
// -------------------------------------------------------------
function sppDanSptb(doc: jsPDF, d: SuratTugasData, g: GambarSurat) {
  const { spp, sptb } = isiSpp(d);
  const lh10 = tinggiBaris(10.5);
  const lh12 = tinggiBaris(12);

  // --- Halaman 1: SPP ---
  let y = judulSurat(doc, spp.judul, spp.nomor, kop(doc, g) + 9) + 7;
  huruf(doc, 10.5);
  for (const b of spp.kepada) {
    doc.text(b, KIRI, y);
    y += lh10;
  }
  y += 2;
  const pembukaBaris = doc.splitTextToSize(spp.pembuka, LEBAR) as string[];
  for (const b of pembukaBaris) {
    doc.text(b, KIRI, y);
    y += lh10;
  }

  // Tabel Identitas Unit & SPP
  let akhir = tabel(doc, {
    startY: y - 1,
    body: [
      ...spp.identitas4.map(([l1, v1, l2, v2]) => [
        { content: l1, styles: { fontStyle: 'bold' as const } },
        v1,
        { content: l2, styles: { fontStyle: 'bold' as const } },
        v2,
      ]),
      ...spp.identitas2.map(([l, v]) => [
        { content: l, styles: { fontStyle: 'bold' as const } },
        { content: v, colSpan: 3 },
      ]),
    ],
    columnStyles: {
      0: { cellWidth: 34 },
      1: { cellWidth: 56 },
      2: { cellWidth: 34 },
      3: { cellWidth: 56 },
    },
  });

  // Nilai Permintaan & Terbilang
  akhir = tabel(doc, {
    startY: akhir + 3,
    body: spp.nilaiBaris.map(([l, v], idx) => [
      { content: l, styles: { fontStyle: 'bold' as const } },
      { content: v, styles: idx === 0 ? { fontStyle: 'bold' as const } : {} },
    ]),
    columnStyles: { 0: { cellWidth: 44 }, 1: { cellWidth: 136 } },
  });

  // Posisi Pagu Pos DRAUK
  akhir = tabel(doc, {
    startY: akhir + 3,
    head: [spp.paguKolom],
    body: [spp.paguBaris],
    columnStyles: {
      0: { cellWidth: 36, halign: 'right' },
      1: { cellWidth: 36, halign: 'right' },
      2: { cellWidth: 36, halign: 'right', fontStyle: 'bold' },
      3: { cellWidth: 36, halign: 'right' },
      4: { cellWidth: 36, halign: 'right', fontStyle: 'bold' },
    },
  });

  // Checklist Lampiran
  const rowLampiran: CellInput[] = [];
  for (const item of spp.lampiran) {
    rowLampiran.push({ content: item.tanda, styles: { halign: 'center', fontStyle: 'bold' } });
    rowLampiran.push(item.label);
  }
  akhir = tabel(doc, {
    startY: akhir + 3,
    body: [rowLampiran],
    columnStyles: {
      0: { cellWidth: 7 },
      1: { cellWidth: 38 },
      2: { cellWidth: 7 },
      3: { cellWidth: 38 },
      4: { cellWidth: 7 },
      5: { cellWidth: 38 },
      6: { cellWidth: 7 },
      7: { cellWidth: 38 },
    },
  });

  // Tanda tangan SPP (kiri GM PMO, kanan Manager Unit)
  const tinggiTtd = Math.max(tinggiTandaTangan(spp.ttdKiri.length), tinggiTandaTangan(spp.ttdKanan.length));
  y = cukup(doc, akhir + 8, tinggiTtd);
  tandaTangan(doc, KIRI, y, spp.ttdKiri, spp.namaKiri);
  tandaTangan(doc, X_TTD, y, spp.ttdKanan, spp.namaKanan);

  // --- Halaman 2: SPTB ---
  doc.addPage();
  y = judulSurat(doc, sptb.judul, sptb.nomor, kop(doc, g) + 10) + 9;
  huruf(doc, 11);
  const lh11 = tinggiBaris(11);
  for (const [label, nilai] of sptb.meta) {
    doc.text(label, KIRI, y);
    doc.text(`: ${nilai}`, KIRI + 42, y);
    y += lh11;
  }
  y = paragraf(doc, sptb.pernyataan, y + 3);

  akhir = tabel(doc, {
    startY: y - 1,
    head: [sptb.kolom],
    body: sptb.baris,
    foot: [[{ content: 'JUMLAH', colSpan: 4, styles: { halign: 'right' } }, { content: sptb.total, styles: { halign: 'right' } }]],
    showFoot: 'lastPage',
    columnStyles: {
      0: { cellWidth: 10, halign: 'center' },
      1: { cellWidth: 32 },
      2: { cellWidth: 46 },
      3: { cellWidth: 62 },
      4: { cellWidth: 30, halign: 'right' },
    },
  });

  huruf(doc, 12);
  const tinggiPenutup = sptb.penutup.reduce((s, p) => s + (doc.splitTextToSize(p, LEBAR) as string[]).length * lh12, 0) + lh12;
  y = cukup(doc, akhir + 8, tinggiPenutup + 8 + tinggiTandaTangan(sptb.ttd.length));
  for (const p of sptb.penutup) y = paragraf(doc, p, y) + 2;
  tandaTangan(doc, X_TTD, y + 6, sptb.ttd, sptb.namaTtd);
}

/**
 * Susun PDF surat tugas, SPP & SPTB, rincian biaya, atau gabungannya.
 * Urutan selalu tetap. Tiap dokumen mulai di halaman baru dengan kop.
 */
export function susunSuratTugas(d: SuratTugasData, g: GambarSurat, bagian: BagianSurat[] = SEMUA_BAGIAN): jsPDF {
  const data = bersihkan(d);
  const pilih = SEMUA_BAGIAN.filter((b) => bagian.includes(b));
  const urut = pilih.length ? pilih : SEMUA_BAGIAN;
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });
  doc.setProperties({ title: namaBerkas(data.docNumber, urut), subject: 'Dokumen resmi perjalanan dinas PMO UTama', author: 'PMO UTama', creator: 'Sistem Keuangan PMO UTama' });
  urut.forEach((b, i) => {
    if (i > 0) doc.addPage();
    if (b === 'SURAT_TUGAS') suratTugas(doc, data, g);
    else if (b === 'SPP') sppDanSptb(doc, data, g);
    else rincian(doc, data, g);
  });
  for (let i = 1; i <= doc.getNumberOfPages(); i++) {
    doc.setPage(i);
    kaki(doc, g);
  }
  return doc;
}
