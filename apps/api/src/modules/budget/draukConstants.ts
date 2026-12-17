/** Konstanta DRAUK yang dipakai importer (drauk.ts) dan template (draukTemplate.ts). */

/** Label unit yang ditulis di template, per kode unit. */
export const UNIT_TEMPLATE_LABEL: Record<string, string> = {
  'BU-MICE': 'MICE',
  'BU-ITS': 'IT SOLUTION',
  'BU-TCI': 'TCI',
  'BU-KLINIK': 'KLINIK',
  'PMO-MGMT': 'KEUANGAN DAN UMUM',
  'BU-PUSAT': 'KEUANGAN DAN UMUM',
};

export const TW_MONTHS = [
  [1, 2, 3],
  [4, 5, 6],
  [7, 8, 9],
  [10, 11, 12],
];
export const TW_LABEL = ['Prognosis TW I', 'Prognosis TW II', 'Prognosis TW III', 'Prognosis TW IV'];
export const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

/**
 * 40 judul kolom laporan RKATU e-Budgeting UT, urutan sama persis dengan file ekspornya.
 * Template impor memakai kolom ini di A sampai AN, jadi baris dari ekspor RKATU bisa langsung ditempel.
 */
export const RKATU_HEADERS = [
  'Kode Dokumen Program Sastra - ( RKT )',
  'Program Sastra - ( RKT )',
  'Kode Dokumen Indikator Kinerja Program Strategis (KODE IKPS) - ( RKT )',
  'Indikator Kinerja Program Strategis - ( RKT )',
  'Kegiatan Unit',
  'Kegiatan Unit',
  'Kode Standar Kegiatan',
  'Standar Kegiatan',
  'Kode Sub Kegiatan Unit',
  'Sub Kegiatan Unit',
  'Kode Detil',
  'Jumlah Revisi',
  'Detil',
  'FTE',
  'Kelompok Pagu',
  'BAS',
  'COA',
  'Nama COA',
  'Status Barjas',
  'Sumber Dana',
  'Detail Sumber Dana',
  'Volume 1',
  'Satuan 1',
  'Volume 2',
  'Satuan 2',
  'Volume 3',
  'Satuan 3',
  'Volume 4',
  'Satuan 4',
  'Satuan Harga',
  'Jumlah',
  'Realisasi',
  'Prognosis TW I',
  'Realisasi TW I',
  'Prognosis TW II',
  'Realisasi TW II',
  'Prognosis TW III',
  'Realisasi TW III',
  'Prognosis TW IV',
  'Realisasi TW IV',
];
