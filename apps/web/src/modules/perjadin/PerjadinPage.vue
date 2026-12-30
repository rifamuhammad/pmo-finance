<script setup lang="ts">
/**
 * Perjalanan Dinas (alur di docs/usulan/flow-honorarium-perjadin.drawio halaman 2).
 * Staf Unit mengajukan tujuan, tanggal, keperluan, peserta (pegawai PMO, pegawai UT di luar PMO, atau dari luar UT lewat
 * Excel di popup), pos DRAUK, dan cara bayar.
 * Manajer Unit memilih moda dan menyusun rincian biaya dari SBM Peraturan Rektor UT No. 62 Tahun 2026 saat menyetujui.
 * Manajer Keuangan lalu GM PMO menyetujui (boleh mengubah langsung, tercatat di riwayat) atau menolak (kembali ke staff).
 * Pengaju baru melihat moda, rincian, dan total setelah disahkan GM PMO. Bendahara mencairkan uang muka,
 * pelaksana mengirim SPJ, Bendahara mengecek dan menyelesaikan.
 */
import { ref, computed, watch, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useSorot } from '../../composables/useSorot';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError, downloadApiBlob } from '../../services/api';
import { formatRupiah, formatRupiahCompact, formatDate, formatDateTime } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';
import AlertBanner from '../../components/AlertBanner.vue';
import StateBanner from '../../components/StateBanner.vue';
import CurrencyInput from '../../components/CurrencyInput.vue';
import TablePagination from '../../components/TablePagination.vue';
import SearchSelect, { type SearchOption } from '../../components/SearchSelect.vue';
import { unitName } from '../../utils/unitName';
import LampiranPanel from '../../components/LampiranPanel.vue';
import DokumenPerjadinModal from './DokumenPerjadinModal.vue';
import type { BagianSurat, PaguPosInfo, SuratTugasData } from './suratTugasIsi';
import DokumenBernamaForm from './DokumenBernamaForm.vue';
import DokumenSpj from './DokumenSpj.vue';

/** Kelas Peraturan Rektor 62/2026 (eselon/golongan). Pegawai PMO selalu IV. */
type Kelas = 'IA' | 'IB' | 'IC' | 'IIA' | 'IIB' | 'IIC' | 'III' | 'IV';
/** PMO: Master Karyawan. UT: pegawai UT di luar PMO (instansi = unit UT). LUAR: dari luar UT. */
type KategoriPeserta = 'PMO' | 'UT' | 'LUAR';
const KATEGORI_LABEL: Record<KategoriPeserta, string> = { PMO: 'pegawai PMO', UT: 'pegawai UT', LUAR: 'luar UT' };
interface Peserta {
  id: string;
  employeeId: string | null;
  /** NIP dari Master Karyawan, untuk surat tugas. Kosong untuk peserta luar PMO. */
  employee: { nip: string } | null;
  nama: string;
  instansi: string | null;
  jabatan: string | null;
  kelas: Kelas;
  kelasLabel: string;
  kategori: KategoriPeserta;
  pihakLuar: boolean;
  usulanTransport: string | null;
}
interface Item {
  id: string;
  pesertaId: string;
  komponen: string;
  komponenLabel: string;
  uraian: string;
  volume: number;
  satuan: string;
  sbmTarifId: string | null;
  plafon: number | null;
  hargaSatuan: number;
  total: number;
  sifat: string;
  realisasi: number | null;
  buktiRef: string | null;
  sumber: string | null;
}
interface Bank { id: string; code: string; bankName: string; accountNumberMasked: string; accountHolder: string }
interface Perubahan {
  totalSebelum?: number;
  totalSesudah?: number;
  pesertaDihapus?: string[];
  rincian?: { peserta: string; uraian: string; sebelum: { volume: number; hargaSatuan: number; total: number }; sesudah: { volume: number; hargaSatuan: number; total: number } | null }[];
}
interface Log { id: string; aksi: string; actorName: string; actorRole: string; catatan: string | null; createdAt: string; perubahan: Perubahan | null }
interface Perjadin {
  id: string;
  docNumber: string;
  status: string;
  jenis: 'LUAR_KOTA' | 'DALAM_KOTA';
  provinsi: string;
  kotaTujuan: string;
  bandaraTujuan: string | null;
  /** Kosong sampai Manajer Unit menyusun rincian, atau disembunyikan dari pengaju sebelum disahkan. */
  moda: string | null;
  tanggalBerangkat: string;
  tanggalKembali: string;
  hari: number;
  malam: number;
  keperluan: string;
  output: string | null;
  caraBayar: 'UANG_MUKA' | 'TALANGAN';
  alasanLebihPlafon: string | null;
  /** null: pengaju belum boleh melihat (sebelum disahkan GM PMO). */
  totalAmount: number | null;
  submittedAmount: number | null;
  advanceAmount: number;
  realizedAmount: number;
  biayaTersembunyi: boolean;
  createdByName: string;
  createdAt: string;
  unitApprovedByName: string | null;
  fmApprovedByName: string | null;
  gmApprovedByName: string | null;
  gmApprovedAt: string | null;
  /** Nomor surat tugas, diisi manual GM PMO. */
  nomorSurat: string | null;
  /** Tahun anggaran DRAUK, untuk surat tugas. */
  tahunAnggaran: number | null;
  rejectNote: string | null;
  rejectedByName: string | null;
  advanceRef: string | null;
  advancePaidAt: string | null;
  spjReport: string | null;
  alasanLebihRealisasi?: string | null;
  spjReturnNote: string | null;
  hariPascaKembali?: number;
  terlambatSpj?: boolean;
  settleRef: string | null;
  settledAt: string | null;
  cancelNote?: string | null;
  cancelledByName?: string | null;
  cancelledAt?: string | null;
  businessUnit: { id: string; code: string; name: string };
  budget: { id: string; docNumber: string };
  budgetId: string;
  budgetLine: { id: string; description: string; accountCode: string };
  budgetLineId: string;
  advanceBankAccount: Bank | null;
  settleBankAccount: Bank | null;
  peserta: Peserta[];
  items: Item[];
  stage: number;
  actions: {
    canEdit: boolean;
    canSubmit: boolean;
    canDelete: boolean;
    canWithdraw: boolean;
    canUnitDecide: boolean;
    canFmDecide: boolean;
    canGmDecide: boolean;
    canCair: boolean;
    canSpj: boolean;
    canSpjFmDecide: boolean;
    canSpjGmDecide: boolean;
    canSettle: boolean;
    /** GM PMO mengisi atau mengganti nomor surat setelah disahkan. */
    canNomorSurat: boolean;
    /** Membatalkan perjalanan setelah disahkan GM PMO (sebelum selesai). */
    canCancel: boolean;
  };
  logs?: Log[];
  fundProblems?: string[];
  /** Dana yang masih bisa dipakai perjadin ini, untuk penyetuju. */
  dana?: { unit: number; pos: number } | null;
  bendahara?: { today: string; accounts: Bank[]; problems: string[]; uangMuka: number; realisasi: number; advance: number; selisih: number } | null;
  paguPos?: PaguPosInfo | null;
  coaName?: string | null;
  adaPendukung?: boolean;
}
interface DraukOption {
  budgetId: string;
  docNumber: string;
  fiscalYear: number;
  funds: { released: number; available: number };
  lines: { id: string; description: string; accountCode: string; pagu: number; available: number }[];
}
interface Options {
  units: { id: string; code: string; name: string }[];
  businessUnitId: string | null;
  drauks: DraukOption[];
  tahunTarif: number;
  provinsi: string[];
  bandara: { kota: string; provinsi: string | null }[];
  kabupaten: { kota: string; provinsi: string }[];
  darat: string[];
  pegawai: { id: string; nama: string; jabatan: string; unit: string | null }[];
  /** Karyawan yang tertaut ke akun yang sedang login. */
  pegawaiSaya: string | null;
  kelas: { value: Kelas; label: string; sub: string }[];
  /** Kelas semua pegawai PMO (IV). */
  kelasPmo: Kelas;
}

const STATUS: Record<string, { label: string; tone: string }> = {
  DRAFT: { label: 'Draft', tone: 'tone-neutral' },
  DIAJUKAN: { label: 'Menunggu Manajer Unit', tone: 'tone-warn' },
  MENUNGGU_KEUANGAN: { label: 'Menunggu Manajer Keuangan', tone: 'tone-warn' },
  MENUNGGU_GM: { label: 'Menunggu GM PMO', tone: 'tone-warn' },
  MENUNGGU_PENCAIRAN: { label: 'Menunggu Pencairan', tone: 'tone-warn' },
  BERJALAN: { label: 'Berjalan', tone: 'tone-info' },
  SPJ_MENUNGGU_KEUANGAN: { label: 'Kelebihan SPJ · Keuangan', tone: 'tone-warn' },
  SPJ_MENUNGGU_GM: { label: 'Kelebihan SPJ · GM PMO', tone: 'tone-warn' },
  SPJ_DIAJUKAN: { label: 'SPJ Diajukan', tone: 'tone-warn' },
  SPJ_DIKEMBALIKAN: { label: 'SPJ Dikembalikan', tone: 'tone-info' },
  SELESAI: { label: 'Selesai', tone: 'tone-ok' },
  DITOLAK: { label: 'Ditolak', tone: 'tone-bad' },
  DIBATALKAN: { label: 'Dibatalkan', tone: 'tone-bad' },
};
interface Filter { key: string; label: string; statuses: string[]; match?: (r: Perjadin) => boolean }
/** Menu Pengajuan: dari draf sampai dicairkan Bendahara. */
const FILTERS: Filter[] = [
  { key: 'all', label: 'Semua', statuses: [] },
  { key: 'draft', label: 'Draft dan Ditolak', statuses: ['DRAFT', 'DITOLAK'] },
  { key: 'setuju', label: 'Persetujuan', statuses: ['DIAJUKAN', 'MENUNGGU_KEUANGAN', 'MENUNGGU_GM'] },
  { key: 'cair', label: 'Menunggu Pencairan', statuses: ['MENUNGGU_PENCAIRAN'] },
  { key: 'batal', label: 'Dibatalkan', statuses: ['DIBATALKAN'] },
];
/** Menu SPJ: sesudah dicairkan sampai selesai. */
const FILTERS_SPJ: Filter[] = [
  { key: 'all', label: 'Semua', statuses: [] },
  { key: 'belum', label: 'Belum SPJ', statuses: ['BERJALAN', 'SPJ_DIKEMBALIKAN'] },
  { key: 'telat', label: 'Lewat Tenggat', statuses: [], match: (r) => Boolean(r.terlambatSpj) },
  { key: 'cek', label: 'Menunggu Dicek', statuses: ['SPJ_MENUNGGU_KEUANGAN', 'SPJ_MENUNGGU_GM', 'SPJ_DIAJUKAN'] },
  { key: 'done', label: 'Selesai', statuses: ['SELESAI'] },
  { key: 'batal', label: 'Dibatalkan', statuses: ['DIBATALKAN'] },
];
const MODA_LABEL: Record<string, string> = { PESAWAT: 'Pesawat', KERETA: 'Kereta api', DARAT: 'Transport darat', KENDARAAN_DINAS: 'Kendaraan dinas' };
/** Komponen tanpa tarif SBM yang boleh diajukan tanpa alasan, sama dengan tarif.ts di API. */
const TANPA_TARIF_BOLEH = ['TIKET_KERETA', 'TRANSPORT_DARAT'];
/** Provinsi yang dekat dengan UT Pusat: tujuan darat SBM ikut disarankan sebagai kota tujuan. */
const PROVINSI_DARAT = ['DKI JAKARTA', 'BANTEN', 'JAWA BARAT', 'JAWA TENGAH', 'DI YOGYAKARTA', 'LAMPUNG'];
const MAX_PESERTA = 30;

const auth = useAuthStore();
const canCreate = computed(() => auth.hasPermission('costrequest:create'));

// Halaman: dua daftar (menu Pengajuan dan SPJ), pengajuan baru, detail, dan ubah punya rute sendiri tapi memakai
// komponen yang sama. Detail perjalanan yang sudah dicairkan ada di bawah menu SPJ (/spj/:id).
const route = useRoute();
const router = useRouter();
const RUTE = {
  daftar: 'pengeluaran-perjadin',
  spj: 'pengeluaran-perjadin-spj',
  baru: 'pengeluaran-perjadin-baru',
  detail: 'pengeluaran-perjadin-detail',
  spjDetail: 'pengeluaran-perjadin-spj-detail',
  ubah: 'pengeluaran-perjadin-ubah',
} as const;
const mode = computed<'daftar' | 'spj' | 'form' | 'detail'>(() => {
  if (route.name === RUTE.baru || route.name === RUTE.ubah) return 'form';
  if (route.name === RUTE.detail || route.name === RUTE.spjDetail) return 'detail';
  return route.name === RUTE.spj ? 'spj' : 'daftar';
});
const ruteId = computed(() => (typeof route.params.id === 'string' ? route.params.id : ''));
/** Sudah dicairkan: perjalanan pindah dari menu Pengajuan ke menu SPJ (sama dengan diFaseSpj di API). */
const FASE_SPJ = ['BERJALAN', 'SPJ_MENUNGGU_KEUANGAN', 'SPJ_MENUNGGU_GM', 'SPJ_DIAJUKAN', 'SPJ_DIKEMBALIKAN', 'SELESAI'];
const diSpj = (status: string, advancePaidAt?: string | null) => FASE_SPJ.includes(status) || (status === 'DIBATALKAN' && Boolean(advancePaidAt));
const ruteDetailUntuk = (status: string, advancePaidAt?: string | null) => (diSpj(status, advancePaidAt) ? RUTE.spjDetail : RUTE.detail);
/** Detail yang sedang dibuka milik menu SPJ. Sebelum datanya ada, ikuti alamatnya. */
const faseSpj = computed(() => (detail.value ? diSpj(detail.value.status, detail.value.advancePaidAt) : route.name === RUTE.spjDetail));
/** Dari detail kembali ke daftar menu perjalanan itu. Dari form selalu ke daftar Pengajuan. */
const keDaftar = () => router.push({ name: mode.value === 'detail' && faseSpj.value ? RUTE.spj : RUTE.daftar });
const keDetail = (id: string, status = 'DRAFT', advancePaidAt?: string | null) => router.push({ name: ruteDetailUntuk(status, advancePaidAt), params: { id } });
/** Dari daftar: buka halaman detail atau pengajuan baru. Pesan berhasil sebelumnya tidak ikut terbawa. */
function bukaDetail(r: Perjadin) {
  notice.value = '';
  keDetail(r.id, r.status, r.advancePaidAt);
}
function bukaPengajuanBaru() {
  notice.value = '';
  router.push({ name: RUTE.baru });
}

// Lampiran (notulen 22 Des 2026): dokumen pendukung dari pengaju (diunggah lewat form, bernama), bukti transfer dari
// Bendahara ke pelaksana (diunggah di kartu Bendahara saat ada uang yang ditransfer). Keduanya tampil di Keterangan
// hanya kalau ada berkasnya. Empat dokumen SPJ dari pengaju punya kartunya sendiri (DokumenSpj).
const LAMPIRAN_PENDUKUNG = [{ value: 'PENDUKUNG', label: 'Dokumen pendukung' }];
const LAMPIRAN_BUKTI = [{ value: 'BUKTI_TRANSFER', label: 'Bukti transfer' }];
/** Surat tugas dan rincian biaya bisa dibuka semua yang membuka perjadin, setelah disahkan GM PMO. */
const STATUS_SURAT = ['MENUNGGU_PENCAIRAN', 'BERJALAN', 'SPJ_MENUNGGU_KEUANGAN', 'SPJ_MENUNGGU_GM', 'SPJ_DIAJUKAN', 'SPJ_DIKEMBALIKAN', 'SELESAI'];
const suratSiap = (p: Perjadin) => !p.biayaTersembunyi && STATUS_SURAT.includes(p.status);
const tampilSurat = computed(() => Boolean(detail.value && suratSiap(detail.value)));
/** Popup dokumen PDF, dibuka dari ikon PDF di daftar maupun tombol di halaman detail. */
const dokumen = ref<SuratTugasData | null>(null);
const dokumenTab = ref<BagianSurat>('SURAT_TUGAS');
async function bukaDokumen(p: Perjadin, tab: BagianSurat = 'SURAT_TUGAS') {
  if (!suratSiap(p)) return;
  dokumenTab.value = tab;
  const liveRealisasi = detail.value?.id === p.id && detail.value.actions.canSpj ? spjSum.value : undefined;
  dokumen.value = { ...p, previewRealizedAmount: liveRealisasi };
  // Jika dibuka dari tabel daftar (belum memuat paguPos/coaName), ambil detail terbaru untuk melengkapi SPP.
  if (p.paguPos === undefined) {
    try {
      const res = await api.get<Perjadin>(`/perjadin/${p.id}`);
      if (res.data && dokumen.value?.docNumber === p.docNumber) {
        dokumen.value = { ...res.data, previewRealizedAmount: liveRealisasi };
      }
    } catch {
      // Tetap tampilkan pratinjau dengan data yang sudah ada di layar.
    }
  }
}

const loading = ref(true);
const listError = ref('');
const formLoadError = ref('');
function loadMessage(err: unknown, fallback: string) {
  if (!(err instanceof ApiClientError)) return fallback;
  const message = err.status >= 500 ? 'Server gagal memuat data. Silakan coba lagi.' : err.message;
  return err.requestId ? `${message} ID permintaan ${err.requestId}` : message;
}
const errorMsg = ref('');
const notice = ref('');
const rows = ref<Perjadin[]>([]);
const errMsg = (err: unknown, fallback: string) => (err instanceof ApiClientError ? err.message : fallback);

/** Satu daftar (menu Pengajuan atau SPJ) dengan filter status, pencarian, dan halaman tabelnya sendiri. */
function buatDaftar(sumber: () => Perjadin[], filters: Filter[]) {
  const filter = ref('all');
  const cari = ref('');
  const page = ref(1);
  const pageSize = ref(15);
  const cocok = (r: Perjadin, key: string) => {
    const f = filters.find((x) => x.key === key);
    if (!f) return true;
    if (f.match) return f.match(r);
    return f.statuses.length === 0 || f.statuses.includes(r.status);
  };
  const filtered = computed(() => {
    const q = cari.value.trim().toLowerCase();
    return sumber().filter(
      (r) =>
        cocok(r, filter.value) &&
        (!q || [r.docNumber, r.kotaTujuan, r.provinsi, r.keperluan, r.createdByName, ...r.peserta.map((p) => p.nama)].some((v) => v.toLowerCase().includes(q)))
    );
  });
  const paged = computed(() => filtered.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value));
  watch([filter, cari], () => (page.value = 1));
  const countFor = (k: string) => sumber().filter((r) => cocok(r, k)).length;
  return { sumber, filter, cari, page, pageSize, filtered, paged, countFor };
}
type Daftar = ReturnType<typeof buatDaftar>;
const rowsPengajuan = computed(() => rows.value.filter((r) => !diSpj(r.status, r.advancePaidAt)));
const rowsSpj = computed(() => rows.value.filter((r) => diSpj(r.status, r.advancePaidAt)));
const dPengajuan = buatDaftar(() => rowsPengajuan.value, FILTERS);
const dSpj = buatDaftar(() => rowsSpj.value, FILTERS_SPJ);
const { filter: statusFilter, cari: search, page, pageSize, filtered, paged, countFor } = dPengajuan;
const { filter: spjFilter, cari: spjSearch, page: spjPage, pageSize: spjPageSize, filtered: spjFiltered, paged: spjPaged, countFor: spjCountFor } = dSpj;

const sumOf = (list: Perjadin[]) => list.reduce((t, r) => t + (r.totalAmount ?? 0), 0);
const kpi = computed(() => {
  const all = rowsPengajuan.value;
  const saya = all.filter((r) => r.actions.canUnitDecide || r.actions.canFmDecide || r.actions.canGmDecide || r.actions.canCair);
  const setuju = all.filter((r) => ['DIAJUKAN', 'MENUNGGU_KEUANGAN', 'MENUNGGU_GM'].includes(r.status));
  const cair = all.filter((r) => r.status === 'MENUNGGU_PENCAIRAN');
  const fix = all.filter((r) => r.status === 'DRAFT' || r.status === 'DITOLAK');
  return {
    saya: { count: saya.length, amount: sumOf(saya) },
    setuju: { count: setuju.length, amount: sumOf(setuju), tersembunyi: setuju.filter((r) => r.biayaTersembunyi).length },
    cair: { count: cair.length, amount: sumOf(cair) },
    fix: { count: fix.length, ditolak: all.filter((r) => r.status === 'DITOLAK').length },
  };
});
/** Realisasi yang sudah diisi pelaksana: angka final setelah selesai, isian SPJ sebelum itu. */
const realisasiOf = (r: Perjadin) => (r.status === 'SELESAI' ? r.realizedAmount : r.items.reduce((s, i) => s + (i.realisasi ?? 0), 0));
const kpiSpj = computed(() => {
  const all = rowsSpj.value;
  const belum = all.filter((r) => r.status === 'BERJALAN' || r.status === 'SPJ_DIKEMBALIKAN');
  const telat = belum.filter((r) => r.terlambatSpj).length;
  const cek = all.filter((r) => ['SPJ_MENUNGGU_KEUANGAN', 'SPJ_MENUNGGU_GM', 'SPJ_DIAJUKAN'].includes(r.status));
  const done = all.filter((r) => r.status === 'SELESAI');
  return {
    saya: all.filter((r) => r.actions.canSpj || r.actions.canSpjFmDecide || r.actions.canSpjGmDecide || r.actions.canSettle).length,
    belum: { count: belum.length, telat, uangMuka: belum.reduce((t, r) => t + r.advanceAmount, 0) },
    cek: { count: cek.length, amount: cek.reduce((t, r) => t + realisasiOf(r), 0) },
    done: { count: done.length, amount: done.reduce((t, r) => t + r.realizedAmount, 0) },
  };
});
const exportBusy = ref(false);
async function eksporExcel(tab: 'pengajuan' | 'spj') {
  if (exportBusy.value) return;
  exportBusy.value = true;
  errorMsg.value = '';
  try {
    const name = tab === 'pengajuan' ? 'Rekap Pengajuan Perjadin.xlsx' : 'Rekap SPJ Perjadin.xlsx';
    await downloadApiBlob(`/perjadin/export?tab=${tab}`, name);
  } catch (err) {
    errorMsg.value = errMsg(err, 'Gagal mengekspor Excel.');
  } finally {
    exportBusy.value = false;
  }
}
/** "pulang 3 hari lalu" untuk SPJ yang belum selesai. Uang muka yang belum di-SPJ-kan perlu dipantau umurnya (Pertor 310). */
function keteranganKembali(r: Perjadin) {
  if (r.status === 'SELESAI') return r.settledAt ? `selesai ${formatDate(r.settledAt)}` : 'selesai';
  if (r.status === 'DIBATALKAN') return r.settledAt ? `dibatalkan ${formatDate(r.settledAt)}` : 'dibatalkan';
  const t = new Date();
  const hari = Math.round((Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()) - Date.parse(r.tanggalKembali.slice(0, 10))) / 86_400_000);
  return hari < 0 ? 'belum pulang' : hari === 0 ? 'pulang hari ini' : `pulang ${hari} hari lalu`;
}
const tanggalRentang = (p: { tanggalBerangkat: string; tanggalKembali: string }) =>
  p.tanggalBerangkat.slice(0, 10) === p.tanggalKembali.slice(0, 10) ? formatDate(p.tanggalBerangkat) : `${formatDate(p.tanggalBerangkat)} s.d. ${formatDate(p.tanggalKembali)}`;
const angka = (n: number) => Number(n).toLocaleString('id-ID', { maximumFractionDigits: 2 });
/** Nominal ke API sebagai string desimal. */
const uang = (n: number) => (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
/** "DI YOGYAKARTA" jadi "DI Yogyakarta", sama dengan titleCase di API. */
const judul = (s: string) =>
  s
    .toLowerCase()
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\bDki\b/, 'DKI')
    .replace(/\bDi\b/, 'DI');
const sama = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

async function load() {
  loading.value = true;
  listError.value = '';
  errorMsg.value = '';
  try {
    const res = await api.get<Perjadin[]>('/perjadin');
    rows.value = res.data ?? [];
  } catch (err) {
    listError.value = loadMessage(err, 'Periksa koneksi lalu coba lagi.');
  } finally {
    loading.value = false;
  }
}

// =====================================================================
// Pesan per isian: tampil di bawah isian sesudah isian ditinggalkan, atau sesudah tombolnya diklik.
// =====================================================================
type Errs = Record<string, string>;
const touchedKeys = ref(new Set<string>());
const triedForms = ref(new Set<string>());
const touchKey = (k: string) => {
  if (!touchedKeys.value.has(k)) touchedKeys.value = new Set(touchedKeys.value).add(k);
};
const errShown = (form: string, errs: Errs, k: string) => (triedForms.value.has(form) || touchedKeys.value.has(k) ? errs[k] ?? '' : '');
function resetErrs() {
  touchedKeys.value = new Set();
  triedForms.value = new Set();
}
/** Gulir ke isian dengan id itu lalu fokuskan (input di dalamnya kalau isiannya komponen). */
function fokusIsian(id: string) {
  const el = document.getElementById(id);
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  (el?.querySelector('input') ?? el)?.focus();
}
/** Tandai form sudah dicoba. Kalau masih ada pesan, fokus ke isian pertama yang salah dan kembalikan false. */
function tryForm(form: string, errs: Errs, order: [string, string][]) {
  triedForms.value = new Set(triedForms.value).add(form);
  const bad = order.find(([k]) => errs[k]);
  if (bad) fokusIsian(bad[1]);
  return !bad;
}

// =====================================================================
// Data pendukung (dipakai form staff dan susun rincian Manajer Unit)
// =====================================================================
const options = ref<Options | null>(null);
let seq = 0;
const kunci = () => `k${Date.now().toString(36)}${(seq++).toString(36)}`;
const kelasLabel = (k: Kelas) => options.value?.kelas.find((x) => x.value === k)?.label ?? k;
/** Kelas semua pegawai PMO, dari server (Peraturan Rektor 62 hal. 11). */
const kelasPmoLabel = computed(() => (options.value ? kelasLabel(options.value.kelasPmo) : '-'));
async function ambilOptions(unitId = '') {
  const q = unitId ? `?businessUnitId=${encodeURIComponent(unitId)}` : '';
  const res = await api.get<Options>(`/perjadin/options${q}`);
  options.value = res.data ?? null;
  return options.value;
}

// =====================================================================
// Form pengajuan staff (popup): tujuan, tanggal, peserta, pos DRAUK, cara bayar. Tanpa moda dan rincian biaya.
// =====================================================================
/** usulanTransport: usulan transport dalam kota sekali jalan, 0 = tidak diusulkan. */
interface FormPeserta { key: string; kategori: KategoriPeserta; employeeId: string; nama: string; instansi: string; jabatan: string; usulanTransport: number }
const formOpen = ref(false);
const formError = ref('');
const formBusy = ref(false);
const editingId = ref<string | null>(null);

// Dokumen pendukung di form pengajuan. Komponen dibuat ulang setiap form dibuka (formKey).
const dokumenForm = ref<InstanceType<typeof DokumenBernamaForm> | null>(null);
const formKey = ref(0);
const dokumenAwalId = ref<string | null>(null);
// Dokumen SPJ di kartu SPJ halaman detail, diunggah saat SPJ dikirim.
const dokSpj = ref<InstanceType<typeof DokumenSpj> | null>(null);
/** Dokumen SPJ untuk dilihat: sesudah SPJ pernah dikirim, oleh yang tidak sedang mengisinya. */
const lihatDokSpj = computed(() => Boolean(detail.value && ['SPJ_MENUNGGU_KEUANGAN', 'SPJ_MENUNGGU_GM', 'SPJ_DIAJUKAN', 'SPJ_DIKEMBALIKAN', 'SELESAI'].includes(detail.value.status) && !detail.value.actions.canSpj));

/** Ringkasan di samping form: terisi sambil pengguna mengisi. */
const ringkasan = computed(() => {
  const f = form.value;
  const d = drauk.value;
  const nama = f.peserta.map((p) => (p.kategori === 'PMO' ? options.value?.pegawai.find((g) => g.id === p.employeeId)?.nama ?? '' : p.nama.trim())).filter(Boolean);
  const tanggal = f.tanggalBerangkat
    ? f.tanggalKembali && f.tanggalKembali !== f.tanggalBerangkat
      ? `${formatDate(f.tanggalBerangkat)} s.d. ${formatDate(f.tanggalKembali)}`
      : formatDate(f.tanggalBerangkat)
    : '';
  return {
    jenis: f.jenis === 'LUAR_KOTA' ? 'Luar kota' : 'Dalam kota',
    tujuan: f.kotaTujuan.trim() ? `${f.kotaTujuan.trim()}${f.provinsi ? `, ${judul(f.provinsi)}` : ''}` : '',
    tanggal,
    lama: lama.value ? `${lama.value.hari} hari${lama.value.malam ? `, ${lama.value.malam} malam` : ''}` : '',
    peserta: nama,
    jumlahPeserta: f.peserta.length,
    drauk: d?.docNumber ?? '',
    pos: d?.lines.find((l) => l.id === f.budgetLineId)?.description ?? '',
    caraBayar: f.caraBayar === 'UANG_MUKA' ? 'Uang muka sebelum berangkat' : 'Talangan, diganti setelah SPJ',
    dokumen: dokumenForm.value?.jumlah ?? 0,
  };
});

const kosong = () => ({
  businessUnitId: '',
  budgetId: '',
  budgetLineId: '',
  jenis: 'LUAR_KOTA' as 'LUAR_KOTA' | 'DALAM_KOTA',
  provinsi: '',
  kotaTujuan: '',
  tanggalBerangkat: '',
  tanggalKembali: '',
  keperluan: '',
  output: '',
  caraBayar: 'UANG_MUKA' as 'UANG_MUKA' | 'TALANGAN',
  peserta: [] as FormPeserta[],
});
const form = ref(kosong());
const pesertaPmo = computed(() => form.value.peserta.filter((p) => p.kategori === 'PMO'));
/** Peserta yang bukan pegawai PMO: isian nama, unit UT atau instansi, dan jabatan. */
const GRUP_NON_PMO = [
  { kategori: 'UT' as const, label: 'Pegawai UT di luar PMO', instansi: 'Unit UT', contoh: 'Contoh: FHISIP, UT Daerah Bandung' },
  { kategori: 'LUAR' as const, label: 'Luar UT', instansi: 'Instansi', contoh: 'Contoh: Universitas Gadjah Mada' },
];
const pesertaGrup = (k: KategoriPeserta) => form.value.peserta.filter((p) => p.kategori === k);

// Notulen 22 Des 2026: untuk dalam kota, pengaju boleh mengusulkan transport tiap peserta, paling tinggi batas atas SBM.
const batasTransport = ref<{ besaran: number; tujuan: string } | null>(null);
const batasMemuat = ref(false);
const usulanAktif = computed(() => form.value.jenis === 'DALAM_KOTA');
let batasSeq = 0;
async function muatBatasTransport() {
  const kota = form.value.kotaTujuan.trim();
  const seq = ++batasSeq;
  if (!formOpen.value || !usulanAktif.value || kota.length < 2) {
    batasTransport.value = null;
    return;
  }
  batasMemuat.value = true;
  try {
    const q = new URLSearchParams({ kota, ...(form.value.tanggalBerangkat ? { tanggal: form.value.tanggalBerangkat } : {}) });
    const res = await api.get<{ besaran: number; tujuan: string } | null>(`/perjadin/batas-transport?${q}`);
    if (seq === batasSeq) batasTransport.value = res.data ?? null;
  } catch {
    if (seq === batasSeq) batasTransport.value = null;
  } finally {
    if (seq === batasSeq) batasMemuat.value = false;
  }
}
watch(() => [form.value.jenis, form.value.kotaTujuan, form.value.tanggalBerangkat, formOpen.value], muatBatasTransport);
const batasHint = computed(() => {
  if (batasMemuat.value) return 'Memeriksa batas atas SBM...';
  if (!form.value.kotaTujuan.trim()) return 'Pilih kota tujuan dulu untuk melihat batas atasnya.';
  if (!batasTransport.value) return 'Kota ini belum punya batas atas transport di SBM. Nilainya ditentukan Manajer Unit.';
  return `Batas atas SBM ${formatRupiah(batasTransport.value.besaran)} sekali jalan. Kosongkan kalau mengikuti tarif SBM.`;
});

const drauk = computed(() => options.value?.drauks.find((d) => d.budgetId === form.value.budgetId) ?? null);
const unitPilihan = computed<SearchOption[]>(() => (options.value?.units ?? []).map((u) => ({ value: u.id, label: unitName(u) })));
const draukPilihan = computed<SearchOption[]>(() =>
  (options.value?.drauks ?? []).map((d) => ({ value: d.budgetId, label: d.docNumber, sub: `Tahun ${d.fiscalYear} · dana unit tersedia ${formatRupiah(d.funds.available)}` }))
);
const posPilihan = computed<SearchOption[]>(() => (drauk.value?.lines ?? []).map((l) => ({ value: l.id, label: l.description, sub: `${l.accountCode} · sisa ${formatRupiah(l.available)}` })));
const provinsiPilihan = computed<SearchOption[]>(() => (options.value?.provinsi ?? []).map((p) => ({ value: p, label: judul(p) })));
const kotaPilihan = computed<SearchOption[]>(() => {
  const o = options.value;
  if (!o) return [];
  const prov = form.value.provinsi;
  const out = new Map<string, SearchOption>();
  const tambah = (kota: string, sub: string) => {
    const k = kota.replace(/\s+/g, ' ').trim();
    if (k && ![...out.keys()].some((x) => sama(x, k))) out.set(k, { value: k, label: k, sub });
  };
  o.bandara.filter((b) => b.provinsi === prov).forEach((b) => tambah(judul(b.kota), 'Kota bandara'));
  o.kabupaten.filter((k) => k.provinsi === prov).forEach((k) => tambah(k.kota, judul(k.provinsi)));
  // Tujuan darat SBM ditulis tanpa awalan ("Depok"), daftar kabupaten memakai "Kota Depok". Kalau kotanya sudah ada,
  // jangan tampilkan dua kali: batas atas transport untuk "Kota Depok" tetap dibaca dari tarif darat yang sama.
  const tanpaAwalan = (k: string) => k.replace(/^(kota|kab\.?|kabupaten)\s+/i, '');
  if (form.value.jenis === 'DALAM_KOTA' || PROVINSI_DARAT.includes(prov))
    o.darat.forEach((d) => {
      if (![...out.keys()].some((x) => sama(tanpaAwalan(x), d))) tambah(d, 'Tujuan darat dari UT Pusat');
    });
  return [...out.values()];
});
const pegawaiPilihan = (p: FormPeserta) =>
  (options.value?.pegawai ?? []).map((g) => ({
    value: g.id,
    label: g.nama,
    sub: [g.unit ? unitName(g.unit) : null, g.jabatan].filter(Boolean).join(' · '),
    disabled: form.value.peserta.some((x) => x.key !== p.key && x.employeeId === g.id),
  }));
/** Jabatan pegawai dari Master Karyawan, hanya ditampilkan. */
const jabatanPegawai = (id: string) => options.value?.pegawai.find((g) => g.id === id)?.jabatan ?? '';
const lama = computed(() => {
  const a = Date.parse(`${form.value.tanggalBerangkat}T00:00:00Z`);
  const b = Date.parse(`${form.value.tanggalKembali}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return null;
  const malam = Math.round((b - a) / 86_400_000);
  return { hari: malam + 1, malam };
});

/** Pesan isian form pengajuan. Kunci = nama isian, nilainya pesan. */
const formErrors = computed<Errs>(() => {
  const f = form.value;
  const e: Errs = {};
  if (!f.provinsi) e.provinsi = 'Pilih provinsi tujuan.';
  if (f.kotaTujuan.trim().length < 2) e.kota = 'Isi kota tujuan.';
  if (!f.tanggalBerangkat) e.tglB = 'Tanggal berangkat wajib diisi.';
  if (!f.tanggalKembali) e.tglK = 'Tanggal kembali wajib diisi.';
  else if (f.tanggalBerangkat && f.tanggalKembali < f.tanggalBerangkat) e.tglK = 'Tanggal kembali tidak boleh sebelum tanggal berangkat.';
  else if (lama.value && lama.value.hari > 30) e.tglK = 'Paling lama 30 hari dalam satu pengajuan.';
  if (f.keperluan.trim().length < 10) e.keperluan = 'Tulis keperluan perjalanan, minimal 10 karakter.';
  if (!f.peserta.length) e.peserta = 'Tambahkan minimal satu peserta.';
  else if (f.peserta.length > MAX_PESERTA) e.peserta = `Maksimal ${MAX_PESERTA} peserta dalam satu pengajuan.`;
  for (const p of f.peserta) {
    if (usulanAktif.value && p.usulanTransport > 0) {
      if (!batasTransport.value) e[`usulan-${p.key}`] = 'Kota ini belum punya batas atas SBM. Kosongkan usulannya.';
      else if (p.usulanTransport > batasTransport.value.besaran) e[`usulan-${p.key}`] = `Paling tinggi ${formatRupiah(batasTransport.value.besaran)}.`;
    }
    if (p.kategori === 'PMO') {
      if (!p.employeeId) e[`peserta-${p.key}`] = 'Pilih pegawai.';
      continue;
    }
    if (p.nama.trim().length < 2) e[`peserta-${p.key}`] = 'Isi nama peserta.';
    if (p.instansi.trim().length < 2) e[`instansi-${p.key}`] = p.kategori === 'UT' ? 'Isi unit UT-nya.' : 'Isi instansinya.';
  }
  if (!f.budgetId) e.drauk = 'Pilih DRAUK unit.';
  if (!f.budgetLineId) e.pos = 'Pilih pos DRAUK yang dibebani.';
  return e;
});
const fErr = (k: string) => errShown('pengajuan', formErrors.value, k);
const formOrder = computed<[string, string][]>(() => [
  ['provinsi', 'pj-prov'],
  ['kota', 'pj-kota'],
  ['tglB', 'pj-tglb'],
  ['tglK', 'pj-tglk'],
  ['keperluan', 'pj-keperluan'],
  ['peserta', 'pj-peserta-head'],
  ...form.value.peserta.flatMap((p): [string, string][] => [
    [`peserta-${p.key}`, `pj-peserta-${p.key}`],
    [`instansi-${p.key}`, `pj-instansi-${p.key}`],
    [`usulan-${p.key}`, `pj-usulan-${p.key}`],
  ]),
  ['drauk', 'pj-drauk'],
  ['pos', 'pj-pos'],
]);

async function loadOptions(unitId = '') {
  const o = await ambilOptions(unitId);
  if (!o) return;
  form.value.businessUnitId = o.businessUnitId ?? unitId;
  if (!o.drauks.some((d) => d.budgetId === form.value.budgetId)) form.value.budgetId = o.drauks[0]?.budgetId ?? '';
  pilihPosAwal();
}
function pilihPosAwal() {
  const lines = drauk.value?.lines ?? [];
  if (!lines.some((l) => l.id === form.value.budgetLineId)) {
    form.value.budgetLineId = (lines.find((l) => /perjalanan|perjadin/i.test(l.description)) ?? null)?.id ?? '';
  }
}

async function openForm(existing?: Perjadin) {
  formOpen.value = false;
  formLoadError.value = '';
  formError.value = '';
  uploadInfo.value = '';
  resetErrs();
  formKey.value++;
  dokumenAwalId.value = existing?.id ?? null;
  editingId.value = existing?.id ?? null;
  const f = kosong();
  if (existing) {
    Object.assign(f, {
      businessUnitId: existing.businessUnit.id,
      budgetId: existing.budgetId,
      budgetLineId: existing.budgetLineId,
      jenis: existing.jenis,
      provinsi: existing.provinsi,
      kotaTujuan: existing.kotaTujuan,
      tanggalBerangkat: existing.tanggalBerangkat.slice(0, 10),
      tanggalKembali: existing.tanggalKembali.slice(0, 10),
      keperluan: existing.keperluan,
      output: existing.output ?? '',
      caraBayar: existing.caraBayar,
      peserta: existing.peserta.map((p) => ({ key: p.id, kategori: p.kategori, employeeId: p.employeeId ?? '', nama: p.nama, instansi: p.instansi ?? '', jabatan: p.jabatan ?? '', usulanTransport: Number(p.usulanTransport ?? 0) })),
    });
  }
  form.value = f;
  try {
    await loadOptions(f.businessUnitId);
    if (!options.value) throw new Error('Data pendukung tidak tersedia.');
    if (!existing) {
      const me = options.value?.pegawaiSaya ?? '';
      form.value.peserta = [{ key: kunci(), kategori: 'PMO', employeeId: me, nama: '', instansi: '', jabatan: '', usulanTransport: 0 }];
    }
    formOpen.value = true;
  } catch (err) {
    formLoadError.value = loadMessage(err, 'Gagal memuat data pendukung.');
  }
}
async function retryForm() {
  if (route.name === RUTE.baru) return openForm();
  formLoadError.value = '';
  const existing = await ambilDetail(ruteId.value);
  if (existing?.actions.canEdit) return openForm(existing);
  formLoadError.value = existing ? 'Pengajuan ini sudah tidak dapat diubah.' : detailGagal.value;
}
/** Batal: kembali ke detail kalau sedang mengubah (atau draf sudah sempat tersimpan), selain itu ke daftar. */
function closeForm() {
  if (formBusy.value) return;
  if (editingId.value) keDetail(editingId.value);
  else keDaftar();
}

watch(
  () => form.value.businessUnitId,
  async (id, prev) => {
    if (formOpen.value && id && prev && id !== prev) {
      form.value.budgetId = '';
      form.value.budgetLineId = '';
      try {
        await loadOptions(id);
      } catch (err) {
        formError.value = errMsg(err, 'Gagal memuat DRAUK unit.');
      }
    }
  }
);
watch(() => form.value.budgetId, () => formOpen.value && pilihPosAwal());

function tambahPeserta(kategori: KategoriPeserta) {
  form.value.peserta.push({ key: kunci(), kategori, employeeId: '', nama: '', instansi: '', jabatan: '', usulanTransport: 0 });
}
function hapusPeserta(key: string) {
  form.value.peserta = form.value.peserta.filter((p) => p.key !== key);
}

// ---------------- Peserta luar UT dari Excel (popup) ----------------
interface BarisExcel { nama: string; instansi: string; jabatan: string | null }
const uploadInfo = ref('');
const excelOpen = ref(false);
const excelBusy = ref(false);
const excelFile = ref('');
const excelRows = ref<BarisExcel[]>([]);
const excelErrors = ref<string[]>([]);
function bukaExcel() {
  excelFile.value = '';
  excelRows.value = [];
  excelErrors.value = [];
  excelOpen.value = true;
}
async function unduhTemplate() {
  try {
    await downloadApiBlob('/perjadin/peserta-luar/template', 'Template Peserta Luar UT.xlsx');
  } catch (err) {
    excelErrors.value = [errMsg(err, 'Gagal mengunduh template.')];
  }
}
function bacaBase64(f: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error(`${f.name} tidak bisa dibaca.`));
    reader.readAsDataURL(f);
  });
}
/** Peserta luar UT yang sudah ada di form tidak ditambah dua kali. */
const sudahAda = (r: BarisExcel) => form.value.peserta.some((p) => p.kategori === 'LUAR' && sama(p.nama, r.nama) && sama(p.instansi, r.instansi));
const excelBaru = computed(() => excelRows.value.filter((r) => !sudahAda(r)));
async function bacaExcel(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  excelFile.value = file.name;
  excelRows.value = [];
  excelErrors.value = [];
  if (file.size > 1024 * 1024) {
    excelErrors.value = [`${file.name} lebih dari 1 MB.`];
    return;
  }
  excelBusy.value = true;
  try {
    const res = await api.post<{ rows: BarisExcel[]; errors: string[] }>('/perjadin/peserta-luar/baca', { fileName: file.name, contentBase64: await bacaBase64(file) });
    excelErrors.value = res.data!.errors;
    excelRows.value = res.data!.rows;
  } catch (err) {
    excelErrors.value = [errMsg(err, 'Gagal membaca file.')];
  } finally {
    excelBusy.value = false;
  }
}
function tambahkanExcel() {
  if (!excelRows.value.length) {
    if (!excelErrors.value.length) excelErrors.value = ['Pilih file Excel dulu.'];
    document.getElementById('pj-excel')?.focus();
    return;
  }
  // Baris luar UT yang masih kosong diganti isi file.
  const sisa = form.value.peserta.filter((p) => !(p.kategori === 'LUAR' && !p.nama.trim() && !p.instansi.trim()));
  const baru = excelBaru.value;
  if (sisa.length + baru.length > MAX_PESERTA) {
    excelErrors.value = [`Maksimal ${MAX_PESERTA} peserta. Sekarang ada ${sisa.length}, di file ${baru.length} peserta baru.`];
    return;
  }
  form.value.peserta = [...sisa, ...baru.map((r) => ({ key: kunci(), kategori: 'LUAR' as const, employeeId: '', nama: r.nama, instansi: r.instansi, jabatan: r.jabatan ?? '', usulanTransport: 0 }))];
  const lewat = excelRows.value.length - baru.length;
  uploadInfo.value = `${baru.length} peserta luar UT ditambahkan dari ${excelFile.value}${lewat ? `, ${lewat} sudah ada di daftar` : ''}.`;
  excelOpen.value = false;
}

async function saveForm(submit: boolean) {
  formError.value = '';
  if (!tryForm('pengajuan', formErrors.value, formOrder.value)) return;
  if (dokumenForm.value && !dokumenForm.value.cek()) return;
  const body = {
    budgetId: form.value.budgetId,
    budgetLineId: form.value.budgetLineId,
    jenis: form.value.jenis,
    provinsi: form.value.provinsi,
    kotaTujuan: form.value.kotaTujuan.trim(),
    tanggalBerangkat: form.value.tanggalBerangkat,
    tanggalKembali: form.value.tanggalKembali,
    keperluan: form.value.keperluan.trim(),
    output: form.value.output.trim() || undefined,
    caraBayar: form.value.caraBayar,
    peserta: form.value.peserta.map((p) => {
      const usulan = usulanAktif.value && p.usulanTransport > 0 ? (Math.round(p.usulanTransport * 100) / 100).toFixed(2) : undefined;
      return p.kategori === 'PMO'
        ? { key: p.key, kategori: p.kategori, employeeId: p.employeeId, usulanTransport: usulan }
        : { key: p.key, kategori: p.kategori, nama: p.nama.trim(), instansi: p.instansi.trim(), jabatan: p.jabatan.trim() || undefined, usulanTransport: usulan };
    }),
  };
  formBusy.value = true;
  let saved: Perjadin | null = null;
  let tahap: 'simpan' | 'dokumen' | 'ajukan' = 'simpan';
  try {
    const res = editingId.value ? await api.put<Perjadin>(`/perjadin/${editingId.value}`, body) : await api.post<Perjadin>('/perjadin', body);
    saved = res.data!;
    editingId.value = saved.id;
    // Dokumen pendukung diunggah selagi masih draf, sebelum diajukan.
    tahap = 'dokumen';
    await dokumenForm.value?.unggah(saved.id);
    tahap = 'ajukan';
    if (submit) await api.post<Perjadin>(`/perjadin/${saved.id}/submit`);
    notice.value = submit ? `${saved.docNumber} sudah diajukan. Manajer Unit menyusun rincian biayanya.` : `${saved.docNumber} tersimpan sebagai draft.`;
    formOpen.value = false;
    // Sesudah disimpan, lanjut ke halaman detailnya.
    await keDetail(saved.id);
    await load();
  } catch (err) {
    // Kalau draf sudah tersimpan tapi unggah dokumen atau Ajukan gagal, popup tetap terbuka. Simpan lagi hanya
    // mengulang yang belum berhasil.
    if (!saved) formError.value = errMsg(err, 'Gagal menyimpan pengajuan.');
    else if (tahap === 'dokumen') formError.value = `Draf ${saved.docNumber} tersimpan, tapi ${err instanceof Error ? err.message : 'dokumen pendukung belum terunggah.'} Simpan lagi untuk mengulang.`;
    else formError.value = `Draf ${saved.docNumber} tersimpan, tapi belum bisa diajukan. ${errMsg(err, '')}`;
    if (saved) await load();
  } finally {
    formBusy.value = false;
  }
}

// =====================================================================
// Detail (halaman /pengeluaran/perjadin/:id)
// =====================================================================
const detail = ref<Perjadin | null>(null);
/** Pesan kalau halaman detail gagal dimuat (tidak ditemukan atau tanpa akses). */
const detailGagal = ref('');
const memuatDetail = ref(false);
const detailError = ref('');
const busy = ref(false);
const note = ref('');
// Ubah rincian oleh Manajer Keuangan / GM PMO: volume, nilai, atau hapus.
const revisiOn = ref(false);
const revisi = ref<Record<string, { volume: number; hargaSatuan: number; hapus: boolean }>>({});
const revisiAlasan = ref('');
const spj = ref<{ items: Record<string, { realisasi: number; buktiRef: string }> }>({ items: {} });
const spjAlasan = ref('');
const bayar = ref({ bankAccountId: '', tanggal: '', ref: '' });
/** Nomor surat tugas yang diketik GM PMO, saat mengesahkan atau menyusul. */
const nomorSurat = ref('');
/** Nomor yang ditolak server karena sudah dipakai perjalanan lain. Pesannya tampil di bawah isian sampai nomornya diubah. */
const nomorDipakai = ref<{ nilai: string; pesan: string } | null>(null);

const canDecide = computed(() => Boolean(detail.value && (detail.value.actions.canUnitDecide || detail.value.actions.canFmDecide || detail.value.actions.canGmDecide)));
const canSpjDecide = computed(() => Boolean(detail.value && (detail.value.actions.canSpjFmDecide || detail.value.actions.canSpjGmDecide)));
const canSusun = computed(() => Boolean(detail.value?.actions.canUnitDecide));
const pesertaItems = (p: Perjadin, pesertaId: string) => p.items.filter((i) => i.pesertaId === pesertaId);
const itemTotal = (i: { volume: number; hargaSatuan: number }) => Math.round((Number(i.volume) || 0) * (Number(i.hargaSatuan) || 0) * 100) / 100;
const revisiTotal = (i: Item) => {
  const r = revisi.value[i.id];
  return !r || r.hapus ? 0 : itemTotal(r);
};
const revisiSum = computed(() => (detail.value ? detail.value.items.reduce((s, i) => s + revisiTotal(i), 0) : 0));
const revisiBerubah = computed(() =>
  Boolean(
    detail.value?.items.some((i) => {
      const r = revisi.value[i.id];
      return r && (r.hapus || Number(r.volume) !== i.volume || Number(r.hargaSatuan) !== i.hargaSatuan);
    })
  )
);
const spjSum = computed(() => Object.values(spj.value.items).reduce((s, i) => s + (Number(i.realisasi) || 0), 0));
const adaLebihRealisasi = computed(() => {
  const p = detail.value;
  if (!p) return false;
  return p.items.some((i) => Number(spj.value.items[i.id]?.realisasi ?? 0) > i.total) || spjSum.value > (p.totalAmount ?? 0);
});
const spjMelebihiTersimpan = computed(() => {
  const p = detail.value;
  if (!p || p.actions.canSpj) return false;
  const r = totalRealisasiTampil.value;
  if (r === null) return false;
  return p.items.some((i) => (i.realisasi ?? 0) > i.total) || r > (p.totalAmount ?? 0);
});
// Isi nomor surat bukan langkah alur, jadi tombol Tutup tetap muncul untuk GM PMO.
const hasAction = computed(() => (detail.value ? Object.entries(detail.value.actions).some(([k, v]) => k !== 'canNomorSurat' && v) : false));

// Tampilan halaman detail: dokumen yang kosong disembunyikan, riwayat diringkas ke 2 terakhir.
const jumlahDok = ref({ pendukung: 0, bukti: 0 });
const riwayatSemua = ref(false);
watch(
  () => detail.value?.id,
  () => {
    jumlahDok.value = { pendukung: 0, bukti: 0 };
    riwayatSemua.value = false;
  },
);
const riwayatTampil = computed(() => {
  const logs = detail.value?.logs ?? [];
  return riwayatSemua.value ? logs : logs.slice(-2);
});
/** Plafon dan sifat biaya hanya berguna saat memeriksa rincian, jadi tidak tampil di tahap lain. */
const lihatPlafon = computed(() => canDecide.value);
const adaKolomRealisasi = computed(() => Boolean(detail.value && (detail.value.actions.canSpj || detail.value.items.some((i) => i.realisasi !== null))));
const adaKolomBukti = computed(() => Boolean(detail.value && (detail.value.actions.canSpj || detail.value.items.some((i) => i.buktiRef))));
/** Jumlah kolom sebelum kolom Jumlah di tabel rincian, untuk baris total di tfoot. */
const kolomSebelumTotal = computed(() => 3 + (lihatPlafon.value ? 1 : 0));
/** Jumlah kolom tabel rincian, untuk baris nama peserta yang membentang. */
const kolomRincian = computed(() => {
  const p = detail.value;
  if (!p) return 4;
  return 4 + (lihatPlafon.value ? 1 : 0) + (adaKolomRealisasi.value ? 1 : 0) + (adaKolomBukti.value ? 1 : 0) + (revisiOn.value ? 1 : 0);
});
const totalRincianTampil = computed(() => {
  const p = detail.value;
  if (!p) return 0;
  if (revisiOn.value) return revisiSum.value;
  return p.totalAmount ?? p.items.reduce((s, i) => s + i.total, 0);
});
const totalRealisasiTampil = computed<number | null>(() => {
  const p = detail.value;
  if (!p) return null;
  if (p.actions.canSpj) return spjSum.value;
  if (p.status === 'SELESAI') return p.realizedAmount;
  if (p.items.some((i) => i.realisasi !== null)) return p.items.reduce((s, i) => s + (i.realisasi ?? 0), 0);
  return null;
});
const selisihRealisasiKet = computed(() => {
  const p = detail.value;
  const r = totalRealisasiTampil.value;
  if (!p || r === null) return '';
  if (p.caraBayar === 'TALANGAN') return p.status === 'SELESAI' ? 'Sudah diganti' : 'Diganti ke pelaksana';
  if (!p.advancePaidAt) return '';
  const diff = p.advanceAmount - r;
  if (diff > 0) return `Sisa ${formatRupiah(diff)} dikembalikan`;
  if (diff < 0) return `Kurang ${formatRupiah(Math.abs(diff))}`;
  return 'Sesuai uang muka';
});
const settlementRingkas = computed(() => {
  const p = detail.value;
  const r = totalRealisasiTampil.value;
  if (!p || !faseSpj.value || r === null || p.actions.canSpj) return null;
  if (p.caraBayar === 'UANG_MUKA') {
    const diff = p.advanceAmount - r;
    return {
      label: diff > 0 ? 'Sisa uang muka dikembalikan pelaksana' : diff < 0 ? 'Kekurangan dibayar ke pelaksana' : 'Realisasi sesuai uang muka',
      formula: `Uang muka ${formatRupiah(p.advanceAmount)} − Realisasi ${formatRupiah(r)}`,
      amount: formatRupiah(Math.abs(diff)),
    };
  }
  return {
    label: p.status === 'SELESAI' ? 'Penggantian talangan dibayar' : 'Penggantian talangan ke pelaksana',
    formula: p.settleRef ? `Ref. ${p.settleRef}` : 'Tanpa uang muka',
    amount: formatRupiah(r),
  };
});
const nilaiUtama = computed(() => {
  const p = detail.value;
  if (!p || p.biayaTersembunyi) return null;
  if (p.status === 'DIBATALKAN') {
    return {
      label: 'Status dana',
      amount: 'Rp 0',
      sub: p.advanceAmount > 0 ? 'Uang muka dikembalikan' : 'Komitmen DRAUK dilepas',
    };
  }
  if (canSusun.value) return { label: 'Total rincian', amount: formatRupiah(susunTotal.value), sub: `${susun.value.items.length} komponen` };
  if (faseSpj.value && totalRealisasiTampil.value !== null) {
    return { label: 'Realisasi SPJ', amount: formatRupiah(totalRealisasiTampil.value), sub: selisihRealisasiKet.value || (p.caraBayar === 'UANG_MUKA' ? 'Uang muka' : 'Talangan') };
  }
  return {
    label: 'Total disetujui',
    amount: p.totalAmount ? formatRupiah(p.totalAmount) : 'Belum disusun',
    sub: p.caraBayar === 'UANG_MUKA' ? (p.advancePaidAt ? `Uang muka cair ${formatDate(p.advancePaidAt)}` : 'Uang muka') : 'Talangan',
  };
});
const perluBankCair = computed(() => detail.value?.actions.canCair && detail.value.caraBayar === 'UANG_MUKA');
const perluBankSelesai = computed(() => Boolean(detail.value?.actions.canSettle && (detail.value.bendahara?.selisih ?? 0) !== 0));
const bankPilihan = computed<SearchOption[]>(() =>
  (detail.value?.bendahara?.accounts ?? []).map((a) => ({ value: a.id, label: `${a.bankName} ${a.accountNumberMasked}`, sub: a.accountHolder }))
);
const pesertaSub = (p: Peserta, kelasLuar = true) => [p.jabatan, p.instansi, !p.pihakLuar || kelasLuar ? p.kelasLabel : null, p.pihakLuar ? KATEGORI_LABEL[p.kategori] : null].filter(Boolean).join(' · ');

// ---------------- Susun rincian oleh Manajer Unit ----------------
interface SusunItem {
  key: string;
  pesertaId: string;
  komponen: string;
  uraian: string;
  volume: number;
  satuan: string;
  sbmTarifId: string | null;
  plafon: number | null;
  hargaSatuan: number;
  sifat: string;
  sumber: string | null;
}
const susun = ref({ moda: '', bandaraTujuan: '', kelas: {} as Record<string, string>, items: [] as SusunItem[], alasan: '' });
const susunBusy = ref(false);
const susunTanda = ref('');
const modaPilihan = computed<SearchOption[]>(() =>
  (detail.value?.jenis === 'DALAM_KOTA' ? ['DARAT', 'KENDARAAN_DINAS'] : ['PESAWAT', 'KERETA', 'DARAT', 'KENDARAAN_DINAS']).map((m) => ({ value: m, label: MODA_LABEL[m] }))
);
const bandaraPilihan = computed<SearchOption[]>(() => {
  const all = options.value?.bandara ?? [];
  const prov = detail.value?.provinsi;
  const urut = [...all.filter((b) => b.provinsi === prov), ...all.filter((b) => b.provinsi !== prov)];
  return urut.map((b) => ({ value: b.kota, label: judul(b.kota), sub: b.provinsi ? judul(b.provinsi) : undefined }));
});
const kelasPilihan = computed<SearchOption[]>(() => (options.value?.kelas ?? []).map((k) => ({ value: k.value, label: k.label, sub: k.sub })));
const kelasSusun = (p: Peserta): Kelas => (p.pihakLuar ? ((susun.value.kelas[p.id] as Kelas | undefined) ?? p.kelas) : p.kelas);
const susunItemsOf = (pesertaId: string) => susun.value.items.filter((i) => i.pesertaId === pesertaId);
const susunTotal = computed(() => susun.value.items.reduce((s, i) => s + itemTotal(i), 0));
/** Tanda isian saat rincian disusun. Kalau moda, bandara, atau kelas berubah, rincian perlu disusun ulang. */
const tandaSusun = computed(() =>
  JSON.stringify([susun.value.moda, susun.value.moda === 'PESAWAT' ? susun.value.bandaraTujuan : '', (detail.value?.peserta ?? []).map((p) => [p.id, kelasSusun(p)])])
);
const perluSusunUlang = computed(() => susun.value.items.length > 0 && susunTanda.value !== tandaSusun.value);
/** Hal yang wajib diberi alasan, sama dengan validasiRincian di API. */
function lebihItem(i: SusunItem): string | null {
  if (i.plafon !== null && Number(i.hargaSatuan) > i.plafon) return 'Di atas plafon SBM, wajib isi alasan.';
  if (!i.sbmTarifId && !TANPA_TARIF_BOLEH.includes(i.komponen)) return 'Tanpa tarif SBM, wajib isi alasan.';
  const d = detail.value;
  const max = !d ? null : i.komponen === 'UANG_HARIAN' ? d.hari : i.komponen === 'PENGINAPAN' ? d.malam : i.komponen.startsWith('TIKET') ? 1 : null;
  if (max !== null && Number(i.volume) > max) return 'Lebih dari lama perjalanan, wajib isi alasan.';
  return null;
}
const adaLebih = computed(() => susun.value.items.some((i) => lebihItem(i)));
const danaKurang = computed(() => {
  const dana = detail.value?.dana;
  if (!dana) return '';
  const t = susunTotal.value;
  if (t > dana.pos) return `Sisa pos ${formatRupiah(Math.max(dana.pos, 0))}, rincian ${formatRupiah(t)}. Kurangi rincian, atau tolak.`;
  if (t > dana.unit) return `Dana unit tersedia ${formatRupiah(Math.max(dana.unit, 0))}, rincian ${formatRupiah(t)}. Kurangi rincian, atau tolak.`;
  return '';
});
const susunErrors = computed<Errs>(() => {
  const s = susun.value;
  const p = detail.value;
  const e: Errs = {};
  if (!p) return e;
  if (!s.moda) e.moda = 'Pilih moda transportasi.';
  if (s.moda === 'PESAWAT' && !s.bandaraTujuan) e.bandara = 'Pilih kota bandara tujuan.';
  if (!s.items.length) e.rincian = 'Klik Susun Rincian dulu.';
  else if (perluSusunUlang.value) e.rincian = 'Moda, bandara, atau kelas berubah. Klik Susun Ulang Rincian.';
  else {
    const tanpa = p.peserta.find((x) => !s.items.some((i) => i.pesertaId === x.id));
    if (tanpa) e.rincian = `${tanpa.nama} belum punya rincian biaya. Susun ulang, atau tolak kalau peserta ini tidak ikut.`;
  }
  for (const i of s.items) {
    if (i.komponen === 'LAINNYA' && i.uraian.trim().length < 3) e[`uraian-${i.key}`] = 'Tulis uraian biaya, minimal 3 karakter.';
    if (!(Number(i.volume) > 0)) e[`item-${i.key}`] = 'Volume harus lebih dari 0.';
    else if (!(Number(i.hargaSatuan) > 0)) e[`item-${i.key}`] = 'Isi nilainya, atau hapus rincian ini.';
  }
  if (adaLebih.value && s.alasan.trim().length < 10) e.alasan = 'Tulis alasan lebih plafon, minimal 10 karakter.';
  if (!e.rincian && danaKurang.value) e.dana = danaKurang.value;
  return e;
});
const sErr = (k: string) => errShown('susun', susunErrors.value, k);
const susunOrder = computed<[string, string][]>(() => [
  ['moda', 'pj-moda'],
  ['bandara', 'pj-bandara'],
  ['rincian', 'pj-susun'],
  ...susun.value.items.flatMap((i): [string, string][] => [
    [`uraian-${i.key}`, `pj-uraian-${i.key}`],
    [`item-${i.key}`, `pj-harga-${i.key}`],
  ]),
  ['alasan', 'pj-alasan'],
  ['dana', 'pj-susun-total'],
]);

function resetSusun(p: Perjadin) {
  const bandaraProv = (options.value?.bandara ?? []).filter((b) => b.provinsi === p.provinsi);
  susun.value = {
    moda: p.moda ?? (p.jenis === 'DALAM_KOTA' ? 'DARAT' : 'PESAWAT'),
    bandaraTujuan: p.bandaraTujuan ?? (bandaraProv.length === 1 ? bandaraProv[0].kota : ''),
    kelas: Object.fromEntries(p.peserta.filter((x) => x.pihakLuar).map((x) => [x.id, x.kelas])),
    // Pernah disusun (ditolak lalu diajukan ulang): rincian lama jadi titik awal.
    items: p.items.map((i) => ({
      key: i.id,
      pesertaId: i.pesertaId,
      komponen: i.komponen,
      uraian: i.uraian,
      volume: i.volume,
      satuan: i.satuan,
      sbmTarifId: i.sbmTarifId,
      plafon: i.plafon,
      hargaSatuan: i.hargaSatuan,
      sifat: i.sifat,
      sumber: i.sumber,
    })),
    alasan: p.alasanLebihPlafon ?? '',
  };
  susunTanda.value = p.items.length ? tandaSusun.value : '';
}

/** Susun Rincian: moda dan bandara harus dipilih dulu. */
async function susunRincian() {
  const p = detail.value;
  if (!p) return;
  detailError.value = '';
  const keys = ['moda', 'bandara'];
  keys.forEach(touchKey);
  const errs = Object.fromEntries(Object.entries(susunErrors.value).filter(([k]) => keys.includes(k)));
  if (!tryForm('susunKonteks', errs, susunOrder.value.filter(([k]) => keys.includes(k)))) return;
  susunBusy.value = true;
  try {
    const res = await api.post<{ items: (Omit<SusunItem, 'key' | 'pesertaId' | 'plafon' | 'hargaSatuan'> & { pesertaKey: string; plafon: string | null; hargaSatuan: string })[] }>(
      '/perjadin/rincian',
      {
        jenis: p.jenis,
        provinsi: p.provinsi,
        kotaTujuan: p.kotaTujuan,
        tanggalBerangkat: p.tanggalBerangkat.slice(0, 10),
        tanggalKembali: p.tanggalKembali.slice(0, 10),
        moda: susun.value.moda,
        bandaraTujuan: susun.value.moda === 'PESAWAT' ? susun.value.bandaraTujuan || null : null,
        peserta: p.peserta.map((x) => ({ key: x.id, kelas: kelasSusun(x) })),
      }
    );
    susun.value.items = (res.data?.items ?? []).map(({ pesertaKey, ...i }) => {
      // Usulan transport pengaju (dalam kota) jadi nilai awal transport darat. Manajer Unit tetap bisa mengubahnya.
      const usulan = i.komponen === 'TRANSPORT_DARAT' ? usulanPeserta(pesertaKey) : null;
      return {
        ...i,
        key: kunci(),
        pesertaId: pesertaKey,
        plafon: i.plafon === null ? null : Number(i.plafon),
        hargaSatuan: usulan ?? Number(i.hargaSatuan),
      };
    });
    susunTanda.value = tandaSusun.value;
  } catch (err) {
    detailError.value = errMsg(err, 'Gagal menyusun rincian.');
  } finally {
    susunBusy.value = false;
  }
}
/** Usulan transport dalam kota dari pengaju untuk satu peserta, null kalau tidak diusulkan. */
function usulanPeserta(pesertaId: string): number | null {
  const v = detail.value?.peserta.find((x) => x.id === pesertaId)?.usulanTransport;
  return v ? Number(v) : null;
}
function hapusSusunItem(key: string) {
  susun.value.items = susun.value.items.filter((i) => i.key !== key);
}
function tambahBiayaLain(pesertaId: string) {
  susun.value.items.push({ key: kunci(), pesertaId, komponen: 'LAINNYA', uraian: '', volume: 1, satuan: 'Paket', sbmTarifId: null, plafon: null, hargaSatuan: 0, sifat: 'AT_COST', sumber: null });
}

function resetDetailState(p: Perjadin) {
  note.value = '';
  revisiOn.value = false;
  revisiAlasan.value = '';
  resetErrs();
  revisi.value = Object.fromEntries(p.items.map((i) => [i.id, { volume: i.volume, hargaSatuan: i.hargaSatuan, hapus: false }]));
  spj.value = {
    items: Object.fromEntries(p.items.map((i) => [i.id, { realisasi: i.realisasi ?? i.total, buktiRef: i.buktiRef ?? '' }])),
  };
  spjAlasan.value = p.alasanLebihRealisasi ?? p.spjReport ?? '';
  const b = p.bendahara;
  bayar.value = { bankAccountId: b?.accounts.length === 1 ? b.accounts[0].id : '', tanggal: b?.today ?? '', ref: '' };
  nomorSurat.value = p.nomorSurat ?? '';
  nomorDipakai.value = null;
  if (p.actions.canUnitDecide) resetSusun(p);
}

/** Ambil satu perjalanan dinas. null kalau gagal (pesannya di detailGagal). */
async function ambilDetail(id: string): Promise<Perjadin | null> {
  try {
    return (await api.get<Perjadin>(`/perjadin/${id}`)).data ?? null;
  } catch (err) {
    detailGagal.value = errMsg(err, 'Gagal membuka perjalanan dinas.');
    return null;
  }
}

/** Nomor panggilan openDetail terakhir: hasil panggilan yang sudah usang dibuang. */
let detailSeq = 0;
/** Id yang rutenya baru saja dipindah openDetail sendiri (Pengajuan ke SPJ), supaya tidak dimuat dua kali. */
let pindahSendiri = '';

async function openDetail(id: string) {
  const seq = ++detailSeq;
  tandai(id);
  detailError.value = '';
  detailGagal.value = '';
  memuatDetail.value = true;
  try {
    const p = await ambilDetail(id);
    // Manajer Unit butuh daftar bandara dan kelas untuk menyusun rincian.
    if (p?.actions.canUnitDecide && !options.value) await ambilOptions();
    // Pengguna sudah pindah halaman, atau ada pemuatan yang lebih baru.
    const diDetail = route.name === RUTE.detail || route.name === RUTE.spjDetail;
    if (seq !== detailSeq || ruteId.value !== id || !diDetail) return;
    detail.value = p;
    if (p) {
      resetDetailState(p);
      // Daftar ikut status terbaru, supaya perjalanan ada di menu yang benar saat kembali.
      const { logs: _logs, fundProblems: _f, dana: _d, bendahara: _b, ...ringkas } = p;
      rows.value = rows.value.map((r) => (r.id === p.id ? { ...r, ...ringkas } : r));
      // Detail selalu di bawah menu yang sesuai statusnya: setelah dicairkan pindah ke menu SPJ.
      const nama = ruteDetailUntuk(p.status, p.advancePaidAt);
      if (route.name !== nama) {
        pindahSendiri = id;
        router.replace({ name: nama, params: { id } });
      }
    }
  } catch (err) {
    detailGagal.value = errMsg(err, 'Gagal membuka perjalanan dinas.');
  } finally {
    if (seq === detailSeq) memuatDetail.value = false;
  }
}

/**
 * Jalankan aksi pada perjalanan dinas yang sedang dibuka, lalu muat ulang halamannya.
 * tangani: kembalikan true kalau kesalahannya sudah ditampilkan di bawah isian, sehingga tidak perlu banner.
 * id: perjalanan yang dituju, kalau sudah ditetapkan sebelum menunggu proses lain (unggah bukti SPJ).
 */
async function jalankan(path: string, body: object, pesan: string, tangani?: (err: unknown) => boolean, id = detail.value?.id) {
  if (!id) return;
  detailError.value = '';
  busy.value = true;
  try {
    await api.post(`/perjadin/${id}/${path}`, body);
    notice.value = pesan;
    // Halaman detailnya dimuat ulang hanya kalau pengguna masih di sana.
    await Promise.all([ruteId.value === id ? openDetail(id) : Promise.resolve(), load()]);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    if (!tangani?.(err)) detailError.value = errMsg(err, 'Aksi gagal.');
  } finally {
    busy.value = false;
  }
}

// Catatan wajib hanya untuk Tolak dan Kembalikan SPJ, jadi pesannya muncul sesudah tombol itu diklik.
const noteErr = computed(() => ((triedForms.value.has('tolak') || triedForms.value.has('kembalikan')) && note.value.trim().length < 5 ? (triedForms.value.has('tolak') ? 'Tulis alasan penolakan, minimal 5 karakter.' : 'Tulis apa yang perlu dilengkapi, minimal 5 karakter.') : ''));
const revisiErrors = computed<Errs>(() => {
  const e: Errs = {};
  const p = detail.value;
  if (!p || !revisiOn.value || !revisiBerubah.value) return e;
  if (p.items.every((i) => revisi.value[i.id]?.hapus)) e.revItems = 'Semua rincian dihapus. Kalau perjalanan ini tidak disetujui, pakai Tolak.';
  for (const i of p.items) {
    const r = revisi.value[i.id];
    if (r && !r.hapus && (!(Number(r.volume) > 0) || !(Number(r.hargaSatuan) > 0))) e[`rev-${i.id}`] = 'Volume dan nilai harus lebih dari 0.';
  }
  if (revisiAlasan.value.trim().length < 5) e.revAlasan = 'Tulis alasan perubahan, minimal 5 karakter.';
  return e;
});
const revErr = (k: string) => errShown('setuju', revisiErrors.value, k);

function putuskan(keputusan: 'SETUJU' | 'TOLAK') {
  const p = detail.value;
  if (!p) return;
  const path = p.actions.canGmDecide ? 'putuskan-gm' : p.actions.canFmDecide ? 'putuskan-keuangan' : 'putuskan-unit';
  if (keputusan === 'TOLAK') {
    triedForms.value = new Set(triedForms.value).add('tolak');
    if (note.value.trim().length < 5) return document.getElementById('pj-note')?.focus();
    return jalankan(path, { keputusan, note: note.value.trim() }, `${p.docNumber} ditolak dan kembali ke ${p.createdByName}.`);
  }
  const body: Record<string, unknown> = { keputusan, note: note.value.trim() || undefined };
  if (p.actions.canUnitDecide) {
    if (!tryForm('susun', susunErrors.value, susunOrder.value)) return;
    const s = susun.value;
    body.rincian = {
      moda: s.moda,
      bandaraTujuan: s.moda === 'PESAWAT' ? s.bandaraTujuan || null : null,
      kelas: p.peserta.filter((x) => x.pihakLuar).map((x) => ({ pesertaId: x.id, kelas: kelasSusun(x) })),
      items: s.items.map((i) => ({ pesertaId: i.pesertaId, komponen: i.komponen, uraian: i.uraian.trim(), volume: Number(i.volume), sbmTarifId: i.sbmTarifId, hargaSatuan: uang(i.hargaSatuan) })),
      alasanLebihPlafon: adaLebih.value ? s.alasan.trim() : undefined,
    };
    return jalankan(path, body, `${p.docNumber} disetujui dengan total ${formatRupiah(susunTotal.value)} dan diteruskan ke Manajer Keuangan.`);
  }
  const order: [string, string][] = [['revItems', 'pj-rev-head'], ...p.items.map((i): [string, string] => [`rev-${i.id}`, `pj-rev-${i.id}`]), ['revAlasan', 'pj-rev-alasan']];
  if (!tryForm('setuju', revisiErrors.value, order)) return;
  if (p.actions.canGmDecide) {
    // Nomor surat boleh dikosongkan saat mengesahkan, lalu diisi menyusul.
    if (!tryForm('nomor', nomorErrors.value, [['nomor', 'pj-nomor-sah']])) return;
    if (nomorSurat.value.trim()) body.nomorSurat = nomorSurat.value.trim();
  }
  if (revisiOn.value && revisiBerubah.value) {
    const items = p.items.filter((i) => !revisi.value[i.id]?.hapus).map((i) => ({ id: i.id, volume: Number(revisi.value[i.id].volume), hargaSatuan: uang(revisi.value[i.id].hargaSatuan) }));
    body.revisi = { items, alasan: revisiAlasan.value.trim() };
  }
  const lanjut = p.actions.canGmDecide ? 'disahkan, dana jadi komitmen, dan diteruskan ke Bendahara' : 'disetujui dan diteruskan ke GM PMO';
  const tangani = p.actions.canGmDecide ? (err: unknown) => nomorDitolak(err, 'pj-nomor-sah') : undefined;
  return jalankan(path, body, `${p.docNumber} ${lanjut}${body.revisi ? ' dengan perubahan rincian' : ''}.`, tangani);
}

const bayarErrors = computed<Errs>(() => {
  const e: Errs = {};
  const perluBank = perluBankCair.value || perluBankSelesai.value;
  if (perluBank && !bayar.value.bankAccountId) e.bank = 'Pilih rekening.';
  if (!bayar.value.tanggal) e.tgl = 'Tanggal wajib diisi.';
  else if (detail.value?.bendahara && bayar.value.tanggal > detail.value.bendahara.today) e.tgl = 'Tanggal tidak boleh setelah hari ini.';
  if (perluBank && bayar.value.ref.trim().length < 3) e.ref = 'Nomor bukti transfer minimal 3 karakter.';
  return e;
});
const bayarErr = (k: string) => errShown('bayar', bayarErrors.value, k);
const BAYAR_ORDER: [string, string][] = [['bank', 'pj-bank'], ['tgl', 'pj-tgl'], ['ref', 'pj-ref']];

function cairkan() {
  const p = detail.value;
  if (!p || !tryForm('bayar', bayarErrors.value, BAYAR_ORDER)) return;
  const uangMuka = p.caraBayar === 'UANG_MUKA';
  const body = { tanggal: bayar.value.tanggal, ...(uangMuka ? { bankAccountId: bayar.value.bankAccountId, ref: bayar.value.ref.trim() } : {}) };
  return jalankan('cair', body, uangMuka ? `Uang muka ${p.docNumber} dicatat dan dijurnal. Status jadi Berjalan.` : `${p.docNumber} dicatat sebagai talangan. Status jadi Berjalan.`);
}

const spjErrors = computed<Errs>(() => {
  const e: Errs = {};
  const p = detail.value;
  if (!p) return e;
  for (const i of p.items) {
    const s = spj.value.items[i.id];
    if (!s) continue;
    if (Number(s.realisasi) < 0) e[`spj-${i.id}`] = 'Realisasi tidak boleh negatif.';
    else if (i.sifat === 'AT_COST' && Number(s.realisasi) > 0 && s.buktiRef.trim().length < 3) e[`bukti-${i.id}`] = 'Isi nomor bukti (e-ticket, invoice, kuitansi).';
  }
  if (adaLebihRealisasi.value && spjAlasan.value.trim().length < 10) {
    e.spjAlasan = 'Realisasi melebihi rincian disetujui. Tulis alasan kelebihan biaya, minimal 10 karakter.';
  }
  return e;
});
const spjErr = (k: string) => errShown('spj', spjErrors.value, k);

async function kirimSpj() {
  const p = detail.value;
  if (!p) return;
  const order: [string, string][] = [
    ...p.items.flatMap((i): [string, string][] => [[`spj-${i.id}`, `pj-spj-${i.id}`], [`bukti-${i.id}`, `pj-bukti-${i.id}`]]),
    ['spjAlasan', 'pj-spj-alasan'],
  ];
  const isianBenar = tryForm('spj', spjErrors.value, order);
  const dokBenar = dokSpj.value?.cek() ?? true;
  if (!isianBenar || !dokBenar) return;
  const items = p.items.map((i) => ({ id: i.id, realisasi: uang(spj.value.items[i.id]?.realisasi ?? 0), buktiRef: spj.value.items[i.id]?.buktiRef.trim() || undefined }));
  const lebih = adaLebihRealisasi.value;
  const body = { items, ...(lebih ? { alasanLebihRealisasi: spjAlasan.value.trim() } : {}) };
  detailError.value = '';
  busy.value = true;
  try {
    await dokSpj.value?.unggah(p.id);
  } catch (err) {
    detailError.value = `SPJ belum dikirim: ${err instanceof Error ? err.message : 'dokumen gagal diunggah.'}`;
    return;
  } finally {
    busy.value = false;
  }
  const pesan = lebih
    ? `SPJ ${p.docNumber} dikirim ke Manajer Keuangan untuk persetujuan kelebihan biaya.`
    : `SPJ ${p.docNumber} dikirim ke Bendahara.`;
  return jalankan('spj', body, pesan, undefined, p.id);
}

function putuskanSpjLebih(keputusan: 'SETUJU' | 'TOLAK') {
  const p = detail.value;
  if (!p) return;
  const path = p.actions.canSpjGmDecide ? 'putuskan-spj-gm' : 'putuskan-spj-keuangan';
  if (keputusan === 'TOLAK') {
    triedForms.value = new Set(triedForms.value).add('kembalikan');
    if (note.value.trim().length < 5) return document.getElementById('pj-note')?.focus();
    return jalankan(path, { keputusan, note: note.value.trim() }, `Kelebihan SPJ ${p.docNumber} dikembalikan ke ${p.createdByName}.`);
  }
  const msg = p.actions.canSpjGmDecide
    ? `Kelebihan SPJ ${p.docNumber} disahkan GM PMO dan diteruskan ke Bendahara.`
    : `Kelebihan SPJ ${p.docNumber} disetujui Manajer Keuangan dan diteruskan ke GM PMO.`;
  return jalankan(path, { keputusan, ...(note.value.trim() ? { note: note.value.trim() } : {}) }, msg);
}

function kembalikanSpj() {
  const p = detail.value;
  if (!p) return;
  triedForms.value = new Set(triedForms.value).add('kembalikan');
  if (note.value.trim().length < 5) return document.getElementById('pj-note')?.focus();
  return jalankan('spj-kembalikan', { note: note.value.trim() }, `SPJ ${p.docNumber} dikembalikan ke ${p.createdByName}.`);
}

// ---------------- Surat tugas dan rincian biaya (rapat 22 Des 2026) ----------------
/** Sama dengan aturan API: huruf, angka, spasi, dan / . - _ ( ) : #. */
const NOMOR_POLA = /^[A-Za-z0-9 ./\-_():#]+$/;
const nomorErrors = computed<Errs>(() => {
  const e: Errs = {};
  const s = nomorSurat.value.trim();
  // Saat mengesahkan boleh kosong. Saat mengisi menyusul, nomor wajib diisi.
  if (!s) {
    if (detail.value?.actions.canNomorSurat) e.nomor = 'Isi nomor surat.';
  } else if (s.length < 3) e.nomor = 'Nomor surat minimal 3 karakter.';
  else if (s.length > 50) e.nomor = 'Nomor surat maksimal 50 karakter.';
  else if (!NOMOR_POLA.test(s)) e.nomor = 'Hanya huruf, angka, spasi, dan tanda / . - _ ( ) : #.';
  else if (nomorDipakai.value?.nilai === s) e.nomor = nomorDipakai.value.pesan;
  return e;
});
const nomorErr = computed(() => errShown('nomor', nomorErrors.value, 'nomor'));

/** Nomor sudah dipakai perjalanan lain: pesannya tampil di bawah isian nomor dan kursor pindah ke sana. */
function nomorDitolak(err: unknown, inputId: string) {
  if (!(err instanceof ApiClientError) || err.code !== 'NOMOR_SURAT_DIPAKAI') return false;
  nomorDipakai.value = { nilai: nomorSurat.value.trim(), pesan: err.message };
  tryForm('nomor', nomorErrors.value, [['nomor', inputId]]);
  return true;
}

async function simpanNomor() {
  const p = detail.value;
  if (!p || !tryForm('nomor', nomorErrors.value, [['nomor', 'pj-nomor']])) return;
  detailError.value = '';
  busy.value = true;
  try {
    // Jawaban sudah berisi data terbaru beserta riwayatnya, jadi tidak perlu memuat ulang.
    const res = await api.put<Perjadin>(`/perjadin/${p.id}/nomor-surat`, { nomorSurat: nomorSurat.value.trim() });
    const baru = res.data;
    if (baru) {
      const { logs: _logs, ...ringkas } = baru;
      rows.value = rows.value.map((r) => (r.id === p.id ? { ...r, ...ringkas } : r));
      // Drawer bisa sudah pindah ke perjalanan lain selama menunggu. Dana dan data Bendahara tidak ikut di jawaban,
      // jadi digabung. Isian lain yang sedang diketik (SPJ, pembayaran, catatan) tidak disentuh.
      if (detail.value?.id === p.id) {
        detail.value = { ...detail.value, ...baru };
        nomorSurat.value = baru.nomorSurat ?? '';
      }
    }
    notice.value = `Nomor surat ${p.docNumber} disimpan.`;
  } catch (err) {
    if (!nomorDitolak(err, 'pj-nomor')) detailError.value = errMsg(err, 'Nomor surat gagal disimpan.');
  } finally {
    busy.value = false;
  }
}

function selesaikan() {
  const p = detail.value;
  if (!p || !tryForm('bayar', bayarErrors.value, BAYAR_ORDER)) return;
  const body = { tanggal: bayar.value.tanggal, ...(perluBankSelesai.value ? { bankAccountId: bayar.value.bankAccountId, ref: bayar.value.ref.trim() } : {}) };
  return jalankan('selesaikan', body, `${p.docNumber} selesai. Realisasi dicatat ke pos DRAUK dan jurnal dibuat.`);
}

// ---------------- Pembatalan perjalanan dinas (lepas komitmen DRAUK + jurnal pembalik bila uang muka sudah cair) ----------------
const batalOpen = ref(false);
const batalError = ref('');
const batalForm = ref({ alasan: '', bankAccountId: '', tanggal: '', ref: '' });
const perluBankBatal = computed(() => Boolean(detail.value && detail.value.advanceAmount > 0));
const batalErrors = computed<Errs>(() => {
  const e: Errs = {};
  if (batalForm.value.alasan.trim().length < 5) e.bAlasan = 'Tulis alasan pembatalan, minimal 5 karakter.';
  if (perluBankBatal.value) {
    if (!batalForm.value.bankAccountId) e.bBank = 'Pilih rekening penerima pengembalian uang muka.';
    if (!batalForm.value.tanggal) e.bTgl = 'Pilih tanggal pengembalian.';
    else if (detail.value?.bendahara?.today && batalForm.value.tanggal > detail.value.bendahara.today) e.bTgl = 'Tanggal tidak boleh setelah hari ini.';
    if (batalForm.value.ref.trim().length < 3) e.bRef = 'Isi nomor bukti transfer, minimal 3 karakter.';
  }
  return e;
});
const bErr = (k: string) => errShown('batal', batalErrors.value, k);
const BATAL_ORDER: [string, string][] = [
  ['bAlasan', 'pj-batal-alasan'],
  ['bBank', 'pj-batal-bank'],
  ['bTgl', 'pj-batal-tgl'],
  ['bRef', 'pj-batal-ref'],
];
function bukaBatal() {
  const p = detail.value;
  if (!p || !p.actions.canCancel) return;
  batalError.value = '';
  const nextTried = new Set(triedForms.value);
  nextTried.delete('batal');
  triedForms.value = nextTried;
  const nextTouched = new Set(touchedKeys.value);
  for (const k of ['bAlasan', 'bBank', 'bTgl', 'bRef']) nextTouched.delete(k);
  touchedKeys.value = nextTouched;
  const b = p.bendahara;
  batalForm.value = {
    alasan: '',
    bankAccountId: b?.accounts.length === 1 ? b.accounts[0].id : '',
    tanggal: b?.today ?? '',
    ref: '',
  };
  batalOpen.value = true;
}
async function jalankanBatal() {
  const p = detail.value;
  if (!p || !tryForm('batal', batalErrors.value, BATAL_ORDER)) return;
  batalError.value = '';
  busy.value = true;
  try {
    const body = {
      alasan: batalForm.value.alasan.trim(),
      ...(perluBankBatal.value
        ? { bankAccountId: batalForm.value.bankAccountId, tanggal: batalForm.value.tanggal, ref: batalForm.value.ref.trim() }
        : {}),
    };
    await api.post(`/perjadin/${p.id}/batalkan`, body);
    batalOpen.value = false;
    notice.value = perluBankBatal.value
      ? `${p.docNumber} dibatalkan. Komitmen DRAUK dilepas dan jurnal pengembalian uang muka dicatat.`
      : `${p.docNumber} dibatalkan. Komitmen DRAUK sudah dilepas kembali ke pos anggaran.`;
    await Promise.all([ruteId.value === p.id ? openDetail(p.id) : Promise.resolve(), load()]);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    batalError.value = errMsg(err, 'Gagal membatalkan perjalanan dinas.');
  } finally {
    busy.value = false;
  }
}

async function hapus() {
  const p = detail.value;
  if (!p || !window.confirm(`Hapus ${p.docNumber}?`)) return;
  busy.value = true;
  try {
    await api.delete(`/perjadin/${p.id}`);
    notice.value = `${p.docNumber} sudah dihapus.`;
    detail.value = null;
    await keDaftar();
    await load();
  } catch (err) {
    detailError.value = errMsg(err, 'Gagal menghapus.');
  } finally {
    busy.value = false;
  }
}
function ubah() {
  const p = detail.value;
  if (!p) return;
  router.push({ name: RUTE.ubah, params: { id: p.id } });
}

const { sorotId, tandai, tampilkan } = useSorot();

/**
 * Baris yang terakhir dibuka tetap ditandai, dan daftar pindah ke halaman tabel tempat baris itu berada.
 * Hanya kalau barisnya memang ada di daftar ini, supaya filter daftar lain tidak ikut direset.
 */
async function tampilkanSorotan(d: Daftar) {
  if (!d.sumber().some((r) => r.id === sorotId.value)) return;
  await tampilkan({
    terlihat: () => d.filtered.value.some((r) => r.id === sorotId.value),
    tampilkanSemua: () => {
      d.filter.value = 'all';
      d.cari.value = '';
    },
  });
  const idx = d.filtered.value.findIndex((r) => r.id === sorotId.value);
  if (idx >= 0) d.page.value = Math.floor(idx / d.pageSize.value) + 1;
}

// Isi halaman mengikuti rute. Komponen dipakai ulang antarrute, jadi daftar dan filternya tetap terjaga.
let ruteSeq = 0;
watch(
  () => [route.name, ruteId.value] as const,
  async ([nama, id], lama) => {
    const seq = ++ruteSeq;
    formLoadError.value = '';
    if (nama === RUTE.baru) {
      if (!canCreate.value) return void router.replace({ name: RUTE.daftar });
      await openForm();
    } else if (nama === RUTE.ubah) {
      formOpen.value = false;
      const p = detail.value?.id === id ? detail.value : await ambilDetail(id);
      if (seq !== ruteSeq) return;
      // Hanya pengaju yang boleh mengubah, selama draf atau ditolak.
      if (!p?.actions.canEdit) return void router.replace({ name: ruteDetailUntuk(p?.status ?? 'DRAFT', p?.advancePaidAt), params: { id } });
      await openForm(p);
    } else if (nama === RUTE.detail || nama === RUTE.spjDetail) {
      formOpen.value = false;
      // openDetail baru saja memindah rute ke menu yang sesuai status: datanya sudah dimuat.
      // Perpindahan lain (klik notifikasi, tombol kembali browser) tetap memuat ulang.
      if (pindahSendiri === id) {
        pindahSendiri = '';
        return;
      }
      pindahSendiri = '';
      if (detail.value?.id !== id) detail.value = null;
      await openDetail(id);
    } else {
      formOpen.value = false;
      // Baris yang terakhir dibuka ditandai hanya saat kembali dari detail. Pindah menu tidak mengubah filter.
      const dariDetail = lama?.[0] === RUTE.detail || lama?.[0] === RUTE.spjDetail;
      if (rows.value.length && dariDetail) await tampilkanSorotan(nama === RUTE.spj ? dSpj : dPengajuan);
    }
  },
  { immediate: true },
);

/** ?buka=<id> dari tautan lama, dibaca sekali saat halaman dipasang. */
const bukaAwal = typeof route.query.buka === 'string' ? route.query.buka : '';
onMounted(async () => {
  await load();
  if (listError.value || !bukaAwal || (mode.value !== 'daftar' && mode.value !== 'spj')) return;
  await tampilkanSorotan(mode.value === 'spj' ? dSpj : dPengajuan);
  // Langsung ke halaman detailnya. Kembali ke daftar, barisnya tetap ditandai.
  const r = rows.value.find((x) => x.id === bukaAwal);
  router.replace({ name: ruteDetailUntuk(r?.status ?? 'DRAFT', r?.advancePaidAt), params: { id: bukaAwal } });
});
</script>

<template>
  <div class="pgd-page">
    <template v-if="mode === 'daftar' || mode === 'spj'">
      <section class="overview-header">
        <div>
          <h1 class="page-title">{{ mode === 'spj' ? 'SPJ' : 'Pengajuan' }} Perjalanan Dinas</h1>
          <p v-if="mode === 'spj'" class="page-subtitle">Pelaksana mengirim SPJ setelah pulang. Bendahara memeriksa dan menyelesaikannya.</p>
          <p v-else class="page-subtitle">Pantau pengajuan hingga pencairan oleh Bendahara. Lanjutkan pelaporan di menu SPJ.</p>
        </div>
        <div class="header-actions">
          <button type="button" class="ghost-btn" :disabled="exportBusy || loading || !!listError" @click="eksporExcel(mode === 'spj' ? 'spj' : 'pengajuan')">
            <i class="pi" :class="exportBusy ? 'pi-spin pi-spinner' : 'pi-file-excel'"></i>
            Ekspor Excel
          </button>
          <button v-if="!listError" type="button" class="ghost-btn" :disabled="loading" @click="load">
            <i class="pi pi-refresh" :class="{ 'pi-spin': loading }"></i>
            Muat Ulang
          </button>
          <button v-if="mode === 'daftar' && canCreate" type="button" class="primary-btn" @click="bukaPengajuanBaru">
            <i class="pi pi-plus"></i>
            Buat Pengajuan
          </button>
        </div>
      </section>

      <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />
      <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />
      <StateBanner v-if="loading" state="loading" title="Memuat perjalanan dinas" message="Mengambil daftar dan ringkasan…" />
      <StateBanner v-else-if="listError" state="error" :title="mode === 'spj' ? 'SPJ gagal dimuat' : 'Daftar pengajuan gagal dimuat'"
        :message="listError" action-label="Coba lagi" @action="load" />
    </template>

    <template v-if="mode === 'daftar' && !loading && !listError">
    <section class="kpi-metric-row" aria-label="Ringkasan perjalanan dinas">
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Perlu Tindakan Saya</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-bell"></i></span>
        </div>
        <div class="kpi-value">{{ kpi.saya.count }} perjalanan</div>
        <span class="kpi-foot">{{ kpi.saya.amount ? `Senilai ${formatRupiah(kpi.saya.amount)}` : kpi.saya.count ? 'Rincian biaya belum disusun' : 'Tidak ada yang menunggu Anda' }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Dalam Persetujuan</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-clock"></i></span>
        </div>
        <template v-if="kpi.setuju.count && kpi.setuju.tersembunyi === kpi.setuju.count">
          <div class="kpi-value">{{ kpi.setuju.count }} perjalanan</div>
          <span class="kpi-foot">Total tampil setelah disahkan GM PMO</span>
        </template>
        <template v-else>
          <div class="kpi-value" :title="formatRupiah(kpi.setuju.amount)">{{ formatRupiahCompact(kpi.setuju.amount) }}</div>
          <span class="kpi-foot">{{ kpi.setuju.count }} perjalanan menunggu persetujuan</span>
        </template>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Menunggu Pencairan</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-wallet"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.cair.amount)">{{ formatRupiahCompact(kpi.cair.amount) }}</div>
        <span class="kpi-foot">{{ kpi.cair.count }} perjalanan sudah disahkan</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Draft dan Ditolak</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-pencil"></i></span>
        </div>
        <div class="kpi-value">{{ kpi.fix.count }} perjalanan</div>
        <span class="kpi-foot">{{ kpi.fix.ditolak }} ditolak, perlu diperbaiki</span>
      </article>
    </section>

    <article class="poital-card">
      <div class="card-header-bar">
        <div class="card-title-wrap">
          <h2 class="card-title">Daftar Pengajuan</h2>
          <span class="count-chip">{{ filtered.length }} dari {{ rowsPengajuan.length }}</span>
        </div>
        <div class="search-wrap">
          <i class="pi pi-search search-ico"></i>
          <input v-model="search" type="search" class="search-input" maxlength="100" placeholder="Cari nomor, tujuan, atau peserta" aria-label="Cari pengajuan perjalanan dinas" />
        </div>
      </div>

      <div class="range-pills" role="group" aria-label="Filter status">
        <button v-for="f in FILTERS" :key="f.key" type="button" class="range-btn" :class="{ active: statusFilter === f.key }" @click="statusFilter = f.key">
          {{ f.label }}
          <span class="range-count">{{ countFor(f.key) }}</span>
        </button>
      </div>

      <StateBanner
        v-if="filtered.length === 0"
        state="empty"
        :title="rowsPengajuan.length === 0 ? 'Belum Ada Pengajuan' : 'Tidak Ada yang Cocok'"
        :message="rowsPengajuan.length === 0 ? (canCreate ? 'Pilih Buat Pengajuan untuk memulai perjalanan dinas.' : 'Pengajuan yang sudah dicairkan tersedia di menu SPJ.') : 'Coba pilih filter lain atau ubah kata kunci.'"
      />
      <div v-else class="table-wrap">
        <table class="clean-products-table">
          <thead>
            <tr>
              <th>Nomor</th>
              <th>Tujuan</th>
              <th>Tanggal</th>
              <th>Peserta</th>
              <th class="col-price">Total</th>
              <th>Status</th>
              <th class="col-dok">Dokumen</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in paged" :key="r.id" class="unit-row" :class="{ 'is-sorot': r.id === sorotId }" @click="bukaDetail(r)">
              <td class="doc-no">
                {{ r.docNumber }}
                <div class="cell-sub">{{ $unit(r.businessUnit) }}</div>
              </td>
              <td>
                <strong>{{ r.kotaTujuan }}, {{ judul(r.provinsi) }}</strong>
                <div class="cell-sub clamp">{{ r.keperluan }}</div>
              </td>
              <td>
                {{ tanggalRentang(r) }}
                <div class="cell-sub">{{ r.hari }} hari{{ r.malam ? `, ${r.malam} malam` : '' }}{{ r.moda ? ` · ${MODA_LABEL[r.moda] ?? r.moda}` : '' }}</div>
              </td>
              <td>
                {{ r.peserta[0]?.nama ?? '-' }}
                <div v-if="r.peserta.length > 1" class="cell-sub">dan {{ r.peserta.length - 1 }} lainnya</div>
              </td>
              <td class="col-price">
                <span v-if="r.totalAmount === null" class="cell-sub">Tampil setelah disahkan</span>
                <span v-else-if="!r.totalAmount" class="cell-sub">Belum disusun</span>
                <template v-else>
                  <strong>{{ formatRupiah(r.totalAmount) }}</strong>
                  <div class="cell-sub">{{ r.caraBayar === 'UANG_MUKA' ? 'uang muka' : 'talangan' }}</div>
                </template>
              </td>
              <td><span class="tag" :class="STATUS[r.status]?.tone">{{ STATUS[r.status]?.label ?? r.status }}</span></td>
              <!-- Klik di kolom ini tidak membuka halaman detail. -->
              <td class="col-dok" @click.stop>
                <div class="dok-icons" :title="suratSiap(r) ? undefined : 'Surat tugas tersedia setelah disahkan GM PMO'">
                  <button type="button" class="dok-btn pdf" :disabled="!suratSiap(r)" :title="suratSiap(r) ? 'Pratinjau dan unduh PDF' : undefined" :aria-label="`PDF surat tugas ${r.docNumber}`" @click="bukaDokumen(r)">
                    <i class="pi pi-file-pdf"></i>
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <TablePagination v-if="filtered.length" v-model:page="page" v-model:page-size="pageSize" :total-items="filtered.length" item-label="pengajuan" />
    </article>
    </template>

    <template v-if="mode === 'spj' && !loading && !listError">
    <section class="kpi-metric-row" aria-label="Ringkasan SPJ perjalanan dinas">
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Perlu Tindakan Saya</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-bell"></i></span>
        </div>
        <div class="kpi-value">{{ kpiSpj.saya }} perjalanan</div>
        <span class="kpi-foot">{{ kpiSpj.saya ? 'SPJ untuk dikirim atau dicek' : 'Tidak ada yang menunggu Anda' }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Belum SPJ</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-clock"></i></span>
        </div>
        <div class="kpi-value">{{ kpiSpj.belum.count }} perjalanan</div>
        <span class="kpi-foot">
          <template v-if="kpiSpj.belum.telat">{{ kpiSpj.belum.telat }} lewat tenggat (&gt; 5 hari) · </template>
          {{ kpiSpj.belum.uangMuka ? `Uang muka ${formatRupiah(kpiSpj.belum.uangMuka)}` : 'Tidak ada uang muka tertahan' }}
        </span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Menunggu Dicek</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-search"></i></span>
        </div>
        <div class="kpi-value">{{ kpiSpj.cek.count }} SPJ</div>
        <span class="kpi-foot">Realisasi {{ formatRupiah(kpiSpj.cek.amount) }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Selesai</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-check-circle"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpiSpj.done.amount)">{{ formatRupiahCompact(kpiSpj.done.amount) }}</div>
        <span class="kpi-foot">Realisasi {{ kpiSpj.done.count }} perjalanan</span>
      </article>
    </section>

    <article class="poital-card">
      <div class="card-header-bar">
        <div class="card-title-wrap">
          <h2 class="card-title">Daftar SPJ</h2>
          <span class="count-chip">{{ spjFiltered.length }} dari {{ rowsSpj.length }}</span>
        </div>
        <div class="search-wrap">
          <i class="pi pi-search search-ico"></i>
          <input v-model="spjSearch" type="search" class="search-input" maxlength="100" placeholder="Cari nomor, tujuan, atau peserta" aria-label="Cari SPJ perjalanan dinas" />
        </div>
      </div>

      <div class="range-pills" role="group" aria-label="Filter status SPJ">
        <button v-for="f in FILTERS_SPJ" :key="f.key" type="button" class="range-btn" :class="{ active: spjFilter === f.key }" @click="spjFilter = f.key">
          {{ f.label }}
          <span class="range-count">{{ spjCountFor(f.key) }}</span>
        </button>
      </div>

      <StateBanner
        v-if="spjFiltered.length === 0"
        state="empty"
        :title="rowsSpj.length === 0 ? 'Belum Ada SPJ' : 'Tidak Ada yang Cocok'"
        :message="rowsSpj.length === 0 ? 'Perjalanan masuk ke sini setelah dicairkan Bendahara.' : 'Coba pilih filter lain atau ubah kata kunci.'"
      />
      <div v-else class="table-wrap">
        <table class="clean-products-table">
          <thead>
            <tr>
              <th>Nomor</th>
              <th>Tujuan</th>
              <th>Kembali</th>
              <th>Pelaksana</th>
              <th class="col-price">Uang Muka</th>
              <th class="col-price">Realisasi</th>
              <th>Status</th>
              <th class="col-dok">Dokumen</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in spjPaged" :key="r.id" class="unit-row" :class="{ 'is-sorot': r.id === sorotId }" @click="bukaDetail(r)">
              <td class="doc-no">
                {{ r.docNumber }}
                <div class="cell-sub">{{ $unit(r.businessUnit) }}</div>
              </td>
              <td>
                <strong>{{ r.kotaTujuan }}, {{ judul(r.provinsi) }}</strong>
                <div class="cell-sub clamp">{{ r.keperluan }}</div>
              </td>
              <td>
                {{ formatDate(r.tanggalKembali) }}
                <div v-if="r.terlambatSpj" class="cell-sub text-late">Terlambat {{ r.hariPascaKembali }} hari (&gt; 5 hari)</div>
                <div v-else class="cell-sub">{{ keteranganKembali(r) }}</div>
              </td>
              <td>
                {{ r.peserta[0]?.nama ?? '-' }}
                <div v-if="r.peserta.length > 1" class="cell-sub">dan {{ r.peserta.length - 1 }} lainnya</div>
              </td>
              <td class="col-price">
                <template v-if="r.caraBayar === 'UANG_MUKA'"><strong>{{ formatRupiah(r.advanceAmount) }}</strong></template>
                <span v-else class="cell-sub">Talangan</span>
              </td>
              <td class="col-price">
                <template v-if="['SPJ_MENUNGGU_KEUANGAN', 'SPJ_MENUNGGU_GM', 'SPJ_DIAJUKAN', 'SELESAI'].includes(r.status)">
                  <strong>{{ formatRupiah(realisasiOf(r)) }}</strong>
                  <div class="cell-sub">
                    {{
                      r.caraBayar === 'TALANGAN'
                        ? 'diganti ke pelaksana'
                        : r.advanceAmount > realisasiOf(r)
                          ? `sisa ${formatRupiah(r.advanceAmount - realisasiOf(r))}`
                          : realisasiOf(r) > r.advanceAmount
                            ? `kurang ${formatRupiah(realisasiOf(r) - r.advanceAmount)}`
                            : 'pas'
                    }}
                  </div>
                </template>
                <template v-else-if="r.status === 'DIBATALKAN'">
                  <span class="cell-sub">{{ r.advanceAmount > 0 ? 'Dikembalikan' : 'Dibatalkan' }}</span>
                </template>
                <span v-else class="cell-sub">Belum SPJ</span>
              </td>
              <td><span class="tag" :class="STATUS[r.status]?.tone">{{ STATUS[r.status]?.label ?? r.status }}</span></td>
              <!-- Klik di kolom ini tidak membuka halaman detail. -->
              <td class="col-dok" @click.stop>
                <div class="dok-icons">
                  <button type="button" class="dok-btn pdf" :disabled="!suratSiap(r)" :title="suratSiap(r) ? 'Pratinjau dan unduh PDF' : 'Dokumen tidak aktif pada perjalanan yang dibatalkan'" :aria-label="`PDF surat tugas ${r.docNumber}`" @click="bukaDokumen(r)">
                    <i class="pi pi-file-pdf"></i>
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <TablePagination v-if="spjFiltered.length" v-model:page="spjPage" v-model:page-size="spjPageSize" :total-items="spjFiltered.length" item-label="SPJ" />
    </article>
    </template>

    <!-- ============================== Pengajuan baru / ubah (halaman /baru dan /:id/ubah) ============================== -->
    <template v-if="mode === 'form'">
      <div class="pf-head">
        <button type="button" class="crumb-back" :disabled="formBusy" @click="closeForm"><i class="pi pi-arrow-left"></i> {{ editingId ? 'Kembali ke detail' : 'Daftar Pengajuan' }}</button>
        <h1 class="page-title">{{ route.name === RUTE.ubah ? 'Ubah Pengajuan' : 'Pengajuan Perjalanan Dinas' }}</h1>
      </div>
      <StateBanner v-if="formLoadError" state="error" title="Formulir gagal dimuat" :message="formLoadError"
        action-label="Coba lagi" @action="retryForm" />
      <div v-else-if="!formOpen || !options" class="pjd-memuat"><i class="pi pi-spin pi-spinner"></i> Memuat...</div>
      <div v-else class="pf-layout">
        <div class="pf-main">
          <!-- Tujuan dan tanggal -->
          <section class="pf-card">
            <header class="pf-card-head">
              <span class="pf-ikon"><i class="pi pi-map-marker"></i></span>
              <h2>Tujuan dan tanggal</h2>
              <div class="seg pf-ujung" role="radiogroup" aria-label="Jenis perjalanan">
                <button type="button" class="seg-btn" :class="{ active: form.jenis === 'LUAR_KOTA' }" role="radio" :aria-checked="form.jenis === 'LUAR_KOTA'" @click="form.jenis = 'LUAR_KOTA'">Luar kota</button>
                <button type="button" class="seg-btn" :class="{ active: form.jenis === 'DALAM_KOTA' }" role="radio" :aria-checked="form.jenis === 'DALAM_KOTA'" @click="form.jenis = 'DALAM_KOTA'">Dalam kota</button>
              </div>
            </header>
            <p v-if="form.jenis === 'DALAM_KOTA'" class="pf-catatan"><i class="pi pi-info-circle"></i> Hanya untuk tugas lebih dari 8 jam. Kurang dari itu, lewat Pengajuan Biaya.</p>
            <div class="form-grid">
              <div class="field">
                <label class="form-label" for="pj-prov">Provinsi <span class="req">*</span></label>
                <SearchSelect id="pj-prov" v-model="form.provinsi" :options="provinsiPilihan" placeholder="Pilih provinsi" :invalid="Boolean(fErr('provinsi'))" @blur="touchKey('provinsi')" />
                <small v-if="fErr('provinsi')" class="field-error">{{ fErr('provinsi') }}</small>
              </div>
              <div class="field">
                <label class="form-label" for="pj-kota">Kota <span class="req">*</span></label>
                <SearchSelect
                  id="pj-kota"
                  v-model="form.kotaTujuan"
                  :options="kotaPilihan"
                  allow-custom
                  :placeholder="form.provinsi ? 'Pilih atau ketik kota' : 'Pilih provinsi dulu'"
                  empty-text="Ketik nama kotanya"
                  :invalid="Boolean(fErr('kota'))"
                  @blur="touchKey('kota')"
                />
                <small v-if="fErr('kota')" class="field-error">{{ fErr('kota') }}</small>
              </div>
              <div class="field">
                <label class="form-label" for="pj-tglb">Berangkat <span class="req">*</span></label>
                <input id="pj-tglb" v-model="form.tanggalBerangkat" type="date" class="form-input" :class="{ 'is-invalid': fErr('tglB') }" @blur="touchKey('tglB')" />
                <small v-if="fErr('tglB')" class="field-error">{{ fErr('tglB') }}</small>
              </div>
              <div class="field">
                <label class="form-label" for="pj-tglk">Kembali <span class="req">*</span></label>
                <input id="pj-tglk" v-model="form.tanggalKembali" type="date" class="form-input" :class="{ 'is-invalid': fErr('tglK') }" :min="form.tanggalBerangkat || undefined" @blur="touchKey('tglK')" />
                <small v-if="fErr('tglK')" class="field-error">{{ fErr('tglK') }}</small>
                <small v-else-if="lama" class="field-hint">{{ lama.hari }} hari{{ lama.malam ? `, ${lama.malam} malam` : '' }}</small>
              </div>
              <div class="field span-2">
                <label class="form-label" for="pj-keperluan">Keperluan <span class="req">*</span></label>
                <textarea id="pj-keperluan" v-model="form.keperluan" class="form-input pg-notes" :class="{ 'is-invalid': fErr('keperluan') }" rows="2" maxlength="1000" placeholder="Contoh: Monitoring kegiatan di UT Surabaya" @blur="touchKey('keperluan')" />
                <small v-if="fErr('keperluan')" class="field-error">{{ fErr('keperluan') }}</small>
              </div>
              <div class="field span-2">
                <label class="form-label" for="pj-output">Hasil yang diharapkan <span class="pf-opsi">opsional</span></label>
                <input id="pj-output" v-model="form.output" class="form-input" maxlength="1000" placeholder="Contoh: Laporan monitoring" />
              </div>
            </div>
          </section>

          <!-- Peserta -->
          <section class="pf-card">
            <header id="pj-peserta-head" class="pf-card-head" tabindex="-1">
              <span class="pf-ikon"><i class="pi pi-users"></i></span>
              <h2>Peserta</h2>
              <span class="pf-jumlah">{{ form.peserta.length }}</span>
            </header>
            <small v-if="fErr('peserta')" class="field-error">{{ fErr('peserta') }}</small>
            <p v-if="usulanAktif" class="pf-catatan"><i class="pi pi-info-circle"></i> Boleh mengusulkan transport tiap peserta. {{ batasHint }}</p>

            <div v-if="pesertaPmo.length" class="pf-grup">
              <div class="pf-grup-kepala pmo" aria-hidden="true"><span>Pegawai PMO</span><span>Jabatan</span><span>Kelas</span><span></span></div>
              <div v-for="p in pesertaPmo" :key="p.key" class="pf-baris pmo">
                <div class="field">
                  <label class="sr-only" :for="`pj-peserta-${p.key}`">Pegawai PMO</label>
                  <SearchSelect :id="`pj-peserta-${p.key}`" v-model="p.employeeId" :options="pegawaiPilihan(p)" placeholder="Cari nama pegawai" :invalid="Boolean(fErr(`peserta-${p.key}`))" @blur="touchKey(`peserta-${p.key}`)" />
                  <small v-if="fErr(`peserta-${p.key}`)" class="field-error">{{ fErr(`peserta-${p.key}`) }}</small>
                </div>
                <span class="pf-statis">{{ jabatanPegawai(p.employeeId) || '-' }}</span>
                <span class="pf-statis" :title="`Semua pegawai PMO ${kelasPmoLabel} (Peraturan Rektor 62)`">{{ p.employeeId ? kelasPmoLabel : '-' }}</span>
                <button type="button" class="icon-btn" aria-label="Hapus peserta" :disabled="form.peserta.length === 1" @click="hapusPeserta(p.key)"><i class="pi pi-trash"></i></button>
                <div v-if="usulanAktif" class="field usulan-field">
                  <label class="form-label" :for="`pj-usulan-${p.key}`">Usulan transport sekali jalan</label>
                  <div :id="`pj-usulan-${p.key}`" class="money-cell" :class="{ invalid: fErr(`usulan-${p.key}`) }">
                    <CurrencyInput v-model="p.usulanTransport" :min="0" :disabled="!batasTransport" @focusout="touchKey(`usulan-${p.key}`)" />
                  </div>
                  <small v-if="fErr(`usulan-${p.key}`)" class="field-error">{{ fErr(`usulan-${p.key}`) }}</small>
                </div>
              </div>
            </div>

            <template v-for="g in GRUP_NON_PMO" :key="g.kategori">
              <div v-if="pesertaGrup(g.kategori).length" class="pf-grup">
                <div class="pf-grup-kepala" aria-hidden="true"><span>{{ g.label }}</span><span>{{ g.instansi }}</span><span>Jabatan</span><span>Kelas</span><span></span></div>
                <div v-for="p in pesertaGrup(g.kategori)" :key="p.key" class="pf-baris">
                  <div class="field">
                    <label class="sr-only" :for="`pj-peserta-${p.key}`">Nama</label>
                    <input :id="`pj-peserta-${p.key}`" v-model="p.nama" class="form-input" :class="{ 'is-invalid': fErr(`peserta-${p.key}`) }" maxlength="120" placeholder="Nama lengkap" @blur="touchKey(`peserta-${p.key}`)" />
                    <small v-if="fErr(`peserta-${p.key}`)" class="field-error">{{ fErr(`peserta-${p.key}`) }}</small>
                  </div>
                  <div class="field">
                    <label class="sr-only" :for="`pj-instansi-${p.key}`">{{ g.instansi }}</label>
                    <input :id="`pj-instansi-${p.key}`" v-model="p.instansi" class="form-input" :class="{ 'is-invalid': fErr(`instansi-${p.key}`) }" maxlength="120" :placeholder="g.contoh" @blur="touchKey(`instansi-${p.key}`)" />
                    <small v-if="fErr(`instansi-${p.key}`)" class="field-error">{{ fErr(`instansi-${p.key}`) }}</small>
                  </div>
                  <div class="field">
                    <label class="sr-only" :for="`pj-jab-${p.key}`">Jabatan</label>
                    <input :id="`pj-jab-${p.key}`" v-model="p.jabatan" class="form-input" maxlength="120" placeholder="Opsional" />
                  </div>
                  <span class="pf-statis kelas-nanti" title="Manajer Unit memilih kelasnya sesuai eselon/golongan saat menyusun rincian.">Dipilih Manajer Unit</span>
                  <button type="button" class="icon-btn" :aria-label="`Hapus peserta ${p.nama || g.label}`" :disabled="form.peserta.length === 1" @click="hapusPeserta(p.key)"><i class="pi pi-trash"></i></button>
                  <div v-if="usulanAktif" class="field usulan-field">
                    <label class="form-label" :for="`pj-usulan-${p.key}`">Usulan transport sekali jalan</label>
                    <div :id="`pj-usulan-${p.key}`" class="money-cell" :class="{ invalid: fErr(`usulan-${p.key}`) }">
                      <CurrencyInput v-model="p.usulanTransport" :min="0" :disabled="!batasTransport" @focusout="touchKey(`usulan-${p.key}`)" />
                    </div>
                    <small v-if="fErr(`usulan-${p.key}`)" class="field-error">{{ fErr(`usulan-${p.key}`) }}</small>
                  </div>
                </div>
              </div>
            </template>

            <div class="pf-tambah">
              <button type="button" class="add-row" @click="tambahPeserta('PMO')"><i class="pi pi-plus"></i> Pegawai PMO</button>
              <button type="button" class="add-row" @click="tambahPeserta('UT')"><i class="pi pi-plus"></i> Pegawai UT</button>
              <button type="button" class="add-row" @click="tambahPeserta('LUAR')"><i class="pi pi-plus"></i> Luar UT</button>
              <button type="button" class="add-row solid pf-ujung" @click="bukaExcel"><i class="pi pi-file-excel"></i> Excel luar UT</button>
            </div>
            <small v-if="uploadInfo" class="field-hint ok">{{ uploadInfo }}</small>
          </section>

          <!-- Anggaran -->
          <section class="pf-card">
            <header class="pf-card-head">
              <span class="pf-ikon"><i class="pi pi-wallet"></i></span>
              <h2>Anggaran</h2>
            </header>
            <div class="form-grid three">
              <div v-if="options.units.length > 1" class="field">
                <label class="form-label" for="pj-unit">Unit</label>
                <SearchSelect id="pj-unit" v-model="form.businessUnitId" :options="unitPilihan" placeholder="Pilih unit" :disabled="Boolean(editingId)" />
              </div>
              <div class="field">
                <label class="form-label" for="pj-drauk">DRAUK <span class="req">*</span></label>
                <SearchSelect
                  id="pj-drauk"
                  v-model="form.budgetId"
                  :options="draukPilihan"
                  :placeholder="options.drauks.length ? 'Pilih DRAUK' : 'Belum ada DRAUK aktif'"
                  :invalid="Boolean(fErr('drauk'))"
                  @blur="touchKey('drauk')"
                />
                <small v-if="fErr('drauk')" class="field-error">{{ fErr('drauk') }}</small>
              </div>
              <div class="field" :class="{ 'span-2': options.units.length <= 1 }">
                <label class="form-label" for="pj-pos">Pos yang dibebani <span class="req">*</span></label>
                <SearchSelect id="pj-pos" v-model="form.budgetLineId" :options="posPilihan" :placeholder="drauk ? 'Cari pos' : 'Pilih DRAUK dulu'" :invalid="Boolean(fErr('pos'))" @blur="touchKey('pos')" />
                <small v-if="fErr('pos')" class="field-error">{{ fErr('pos') }}</small>
              </div>
            </div>
            <div class="field">
              <span class="form-label">Cara bayar</span>
              <div class="seg" role="radiogroup" aria-label="Cara bayar">
                <button type="button" class="seg-btn" :class="{ active: form.caraBayar === 'UANG_MUKA' }" role="radio" :aria-checked="form.caraBayar === 'UANG_MUKA'" @click="form.caraBayar = 'UANG_MUKA'">Uang muka</button>
                <button type="button" class="seg-btn" :class="{ active: form.caraBayar === 'TALANGAN' }" role="radio" :aria-checked="form.caraBayar === 'TALANGAN'" @click="form.caraBayar = 'TALANGAN'">Talangan</button>
              </div>
            </div>
          </section>

          <!-- Dokumen pendukung -->
          <section class="pf-card">
            <header class="pf-card-head">
              <span class="pf-ikon"><i class="pi pi-paperclip"></i></span>
              <h2>Dokumen pendukung</h2>
              <span class="pf-opsi-label">Opsional</span>
            </header>
            <DokumenBernamaForm :key="formKey" ref="dokumenForm" :perjadin-id="dokumenAwalId" :disabled="formBusy" />
          </section>
        </div>

        <!-- Ringkasan dan tombol simpan, menempel di kanan -->
        <aside class="pf-side">
          <div class="pf-card pf-ringkasan">
            <h3 class="ringkas-judul">Ringkasan</h3>
            <dl class="ringkas-list">
              <div>
                <dt>Tujuan</dt>
                <dd :class="{ kosong: !ringkasan.tujuan }">
                  {{ ringkasan.tujuan || 'Belum diisi' }}
                  <span class="ringkas-sub">{{ ringkasan.jenis }}</span>
                </dd>
              </div>
              <div>
                <dt>Tanggal</dt>
                <dd :class="{ kosong: !ringkasan.tanggal }">
                  {{ ringkasan.tanggal || 'Belum diisi' }}
                  <span v-if="ringkasan.lama" class="ringkas-sub">{{ ringkasan.lama }}</span>
                </dd>
              </div>
              <div>
                <dt>Peserta</dt>
                <dd>
                  {{ ringkasan.jumlahPeserta }} orang
                  <span v-if="ringkasan.peserta.length" class="ringkas-sub">{{ ringkasan.peserta.slice(0, 3).join(', ') }}{{ ringkasan.peserta.length > 3 ? `, +${ringkasan.peserta.length - 3}` : '' }}</span>
                </dd>
              </div>
              <div>
                <dt>Anggaran</dt>
                <dd :class="{ kosong: !ringkasan.drauk }">
                  {{ ringkasan.pos || ringkasan.drauk || 'Belum dipilih' }}
                  <span class="ringkas-sub">{{ ringkasan.pos ? `${ringkasan.drauk} · ` : '' }}{{ form.caraBayar === 'UANG_MUKA' ? 'Uang muka' : 'Talangan' }}</span>
                </dd>
              </div>
              <div>
                <dt>Dokumen</dt>
                <dd :class="{ kosong: !ringkasan.dokumen }">{{ ringkasan.dokumen ? `${ringkasan.dokumen} berkas` : 'Belum ada' }}</dd>
              </div>
            </dl>
            <AlertBanner v-if="formError" variant="danger" title="Gagal" :message="formError" @dismiss="formError = ''" />
            <div class="pf-tombol">
              <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="formBusy" @click="saveForm(true)"><i class="pi" :class="formBusy ? 'pi-spin pi-spinner' : 'pi-send'"></i> {{ formBusy ? 'Menyimpan...' : 'Ajukan' }}</button>
              <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="formBusy" @click="saveForm(false)"><i class="pi pi-save"></i> Simpan draf</button>
            </div>
            <p class="pf-kecil">Rincian biaya disusun Manajer Unit.</p>
          </div>
        </aside>
      </div>
    </template>

    <!-- Unggah peserta luar UT (popup di atas form pengajuan) -->
    <ModalDialog :open="excelOpen" title="Unggah Peserta Luar UT" maxWidth="720px" @close="excelOpen = false">
      <div class="excel-modal">
        <div class="excel-pick">
          <div class="field">
            <label class="form-label" for="pj-excel">File Excel <span class="req">*</span></label>
            <input id="pj-excel" type="file" class="form-input" :class="{ 'is-invalid': excelErrors.length }" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" @change="bacaExcel" />
            <small class="field-hint">{{ excelBusy ? 'Membaca file...' : excelFile || 'Isi template, lalu pilih filenya. Maksimal 1 MB.' }}</small>
          </div>
          <button type="button" class="btn-drawer-action btn-drawer-ghost" @click="unduhTemplate"><i class="pi pi-download"></i> Unduh template</button>
        </div>
        <div v-if="excelErrors.length" class="field-error">
          <span>File belum bisa dipakai. Perbaiki di Excel lalu pilih lagi:</span>
          <ul class="err-list"><li v-for="m in excelErrors" :key="m">{{ m }}</li></ul>
        </div>
        <div v-if="excelRows.length" class="table-wrap">
          <table class="clean-products-table">
            <thead><tr><th>Nama</th><th>Instansi</th><th>Jabatan</th></tr></thead>
            <tbody>
              <tr v-for="r in excelRows" :key="`${r.nama}|${r.instansi}`" :class="{ 'row-muted': sudahAda(r) }">
                <td>{{ r.nama }}<div v-if="sudahAda(r)" class="cell-sub">Sudah ada di daftar</div></td>
                <td>{{ r.instansi }}</td>
                <td>{{ r.jabatan || '-' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="drawer-actions-bar">
          <span class="spacer"></span>
          <button type="button" class="btn-drawer-action btn-drawer-ghost" @click="excelOpen = false">Batal</button>
          <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="excelBusy" @click="tambahkanExcel"><i class="pi pi-check"></i> Tambahkan {{ excelBaru.length || '' }} Peserta</button>
        </div>
      </div>
    </ModalDialog>

    <!-- ============================== Detail (halaman /:id, atau /spj/:id setelah dicairkan) ============================== -->
    <template v-if="mode === 'detail'">
      <button type="button" class="crumb-back" @click="keDaftar"><i class="pi pi-arrow-left"></i> {{ faseSpj ? 'Daftar SPJ' : 'Daftar Pengajuan' }}</button>
      <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />
      <div v-if="!detail && memuatDetail" class="pjd-memuat"><i class="pi pi-spin pi-spinner"></i> Memuat...</div>
      <div v-else-if="!detail" class="pd-card pjd-kosong">
        <i class="pi pi-exclamation-circle"></i>
        <p>{{ detailGagal || 'Perjalanan dinas tidak ditemukan.' }}</p>
        <button type="button" class="btn-drawer-action btn-drawer-ghost" @click="keDaftar">Kembali ke daftar</button>
      </div>

      <div v-if="detail" class="pd">
        <!-- Kepala halaman langsung di atas kanvas (#f9fafb): judul & identitas di kiri, angka utama di kanan (gaya dokumen keuangan) -->
        <header class="pd-head-bar">
          <div class="pd-head-left">
            <div class="pd-header-meta">
              <span class="pd-nomor">{{ detail.docNumber }}</span>
              <span class="tag" :class="STATUS[detail.status]?.tone">{{ STATUS[detail.status]?.label ?? detail.status }}</span>
              <span v-if="detail.nomorSurat" class="pd-surat-tag">No. {{ detail.nomorSurat }}</span>
            </div>
            <h1 class="pd-judul">{{ detail.kotaTujuan }}<span>, {{ judul(detail.provinsi) }}</span></h1>
            <p class="pd-meta-line">
              {{ tanggalRentang(detail) }} ({{ detail.hari }} hari)<template v-if="detail.moda"> · {{ MODA_LABEL[detail.moda] }}{{ detail.bandaraTujuan ? ` ke ${judul(detail.bandaraTujuan)}` : '' }}</template> · {{ detail.peserta.length }} peserta · {{ detail.createdByName }} ({{ $unit(detail.businessUnit) }})
            </p>
          </div>

          <div v-if="nilaiUtama" class="pd-head-total">
            <span class="pd-head-total-label">{{ nilaiUtama.label }}</span>
            <strong class="pd-head-total-val">{{ nilaiUtama.amount }}</strong>
            <span class="pd-head-total-sub">{{ nilaiUtama.sub }}</span>
          </div>
        </header>

        <p v-if="detail.biayaTersembunyi" class="pd-lock-note">Rincian dan total biaya tampil setelah disahkan GM PMO.</p>
        <p v-if="detail.status === 'DIBATALKAN'" class="note-box bad">
          <strong>Dibatalkan {{ detail.cancelledByName ?? detail.rejectedByName ?? '' }}:</strong>
          {{ detail.cancelNote ?? detail.rejectNote ?? 'Perjalanan dinas dibatalkan.' }}
          <template v-if="detail.advanceAmount > 0"> Uang muka {{ formatRupiah(detail.advanceAmount) }} telah dikembalikan{{ detail.settleRef ? ` (${detail.settleRef})` : '' }} dan komitmen DRAUK dilepas.</template>
          <template v-else> Komitmen DRAUK telah dilepas kembali ke pos anggaran.</template>
        </p>
        <p v-if="detail.status === 'DITOLAK' && detail.rejectNote" class="note-box bad"><strong>Ditolak {{ detail.rejectedByName }}:</strong> {{ detail.rejectNote }}</p>
        <p v-if="detail.status === 'SPJ_DIKEMBALIKAN' && detail.spjReturnNote" class="note-box bad"><strong>SPJ perlu dilengkapi:</strong> {{ detail.spjReturnNote }}</p>
        <p v-if="spjMelebihiTersimpan && (detail.alasanLebihRealisasi || detail.spjReport)" class="note-box warn">
          <strong>Realisasi melebihi rincian disetujui
            <template v-if="totalRealisasiTampil !== null && (detail.totalAmount ?? 0) < totalRealisasiTampil">(+{{ formatRupiah(totalRealisasiTampil - (detail.totalAmount ?? 0)) }})</template>:
          </strong>
          {{ detail.alasanLebihRealisasi || detail.spjReport }}
        </p>
        <div v-if="detail.fundProblems?.length" class="note-box bad">
          <strong>Dana belum cukup:</strong>
          <ul><li v-for="p in detail.fundProblems" :key="p">{{ p }}</li></ul>
        </div>

        <div class="pd-grid">
          <!-- Kolom utama: dokumen & rincian biaya -->
          <div class="pd-utama">
            <!-- DOKUMEN PENGUSULAN: 3 PDF resmi dalam satu kartu bersih (tanpa kotak ikon warna-warni) -->
            <section v-if="tampilSurat" class="pd-card pd-card-flush">
              <div class="pd-card-kepala pd-flush-head">
                <h3 class="pd-card-judul">Dokumen Pengusulan</h3>
                <span class="pd-muted-meta">3 berkas PDF</span>
              </div>
              <div class="pd-usul-grid">
                <button type="button" class="pd-usul-item" @click="bukaDokumen(detail, 'SURAT_TUGAS')">
                  <span class="pd-usul-text"><strong>Surat Tugas</strong><small>Penugasan GM PMO</small></span>
                  <span class="pd-pdf-tag">PDF</span>
                </button>
                <button type="button" class="pd-usul-item" @click="bukaDokumen(detail, 'SPP')">
                  <span class="pd-usul-text"><strong>SPP &amp; SPTB</strong><small>Permintaan bayar &amp; pagu</small></span>
                  <span class="pd-pdf-tag">PDF</span>
                </button>
                <button type="button" class="pd-usul-item" @click="bukaDokumen(detail, 'RINCIAN')">
                  <span class="pd-usul-text"><strong>Rincian Biaya</strong><small>{{ faseSpj ? 'Lampiran biaya & rampung' : 'Estimasi & tanda terima' }}</small></span>
                  <span class="pd-pdf-tag">PDF</span>
                </button>
              </div>
            </section>

            <!-- Saat perjalanan masih berlangsung (dilihat selain pelaksana) -->
            <p v-if="detail.status === 'BERJALAN' && !detail.actions.canSpj" class="pd-wait-bar">
              Menunggu pelaksana ({{ detail.createdByName }}) mengisi realisasi biaya dan mengunggah dokumen SPJ.
            </p>

            <!-- FASE SPJ (lihat / verifikasi Bendahara / selesai): Checklist Dokumen SPJ -->
            <DokumenSpj
              v-if="lihatDokSpj"
              :key="`spj-lihat-${detail.id}-${detail.status}`"
              :perjadin-id="detail.id"
              :cara-bayar="detail.caraBayar"
              :bisa-cetak="tampilSurat"
              :sisa-pengembalian="detail.caraBayar === 'UANG_MUKA' ? Math.max(0, detail.advanceAmount - realisasiOf(detail)) : 0"
              :bank-pengembalian="detail.advanceBankAccount"
              @cetak="bukaDokumen(detail, $event)"
            />

            <!-- Manajer Unit: susun rincian biaya -->
                    <section v-if="canSusun" class="pd-card pd-kerja">
                      <div class="section-header-custom">
                        <div class="section-title-wrap">
                          <span class="pf-ikon"><i class="pi pi-calculator"></i></span>
                          <div>
                            <h3>Susun Rincian Biaya</h3>
                            <p class="section-hint">Pilih moda, lalu Susun Rincian. Nilai dari SBM, boleh dikurangi.</p>
                          </div>
                        </div>
                        <button id="pj-susun" type="button" class="btn-drawer-action btn-drawer-primary" :disabled="susunBusy" @click="susunRincian">
                          <i class="pi pi-calculator"></i> {{ susunBusy ? 'Menyusun...' : susun.items.length ? 'Susun Ulang Rincian' : 'Susun Rincian' }}
                        </button>
                      </div>
                      <div class="form-grid three">
                        <div class="field">
                          <label class="form-label" for="pj-moda">Moda transportasi <span class="req">*</span></label>
                          <SearchSelect id="pj-moda" v-model="susun.moda" :options="modaPilihan" placeholder="Pilih moda" :invalid="Boolean(sErr('moda'))" @blur="touchKey('moda')" />
                          <small v-if="sErr('moda')" class="field-error">{{ sErr('moda') }}</small>
                        </div>
                        <div v-if="susun.moda === 'PESAWAT'" class="field">
                          <label class="form-label" for="pj-bandara">Bandara tujuan <span class="req">*</span></label>
                          <SearchSelect id="pj-bandara" v-model="susun.bandaraTujuan" :options="bandaraPilihan" placeholder="Cari kota bandara" :invalid="Boolean(sErr('bandara'))" @blur="touchKey('bandara')" />
                          <small v-if="sErr('bandara')" class="field-error">{{ sErr('bandara') }}</small>
                        </div>
                      </div>
                      <div v-if="detail.peserta.some((p) => p.pihakLuar)" class="kelas-list">
                        <span class="group-label">Kelas peserta luar PMO</span>
                        <small class="field-hint">Sesuai eselon/golongan orangnya (Peraturan Rektor 62 hal. 11). Pegawai PMO {{ kelasPmoLabel }}.</small>
                        <div v-for="p in detail.peserta.filter((x) => x.pihakLuar)" :key="p.id" class="kelas-row">
                          <div class="kelas-nama">
                            <strong>{{ p.nama }}</strong>
                            <span class="cell-sub">{{ [p.jabatan, p.instansi].filter(Boolean).join(' · ') }}</span>
                          </div>
                          <SearchSelect v-model="susun.kelas[p.id]" :options="kelasPilihan" :aria-label="`Kelas perjalanan ${p.nama}`" />
                        </div>
                      </div>
                      <div v-if="!susun.items.length" class="kelas-list">
                        <span class="group-label">Peserta ({{ detail.peserta.length }})</span>
                        <ul class="peserta-list">
                          <li v-for="p in detail.peserta" :key="p.id">
                            <strong>{{ p.nama }}</strong>
                            <span class="cell-sub">{{ pesertaSub(p, false) || 'Pegawai PMO' }}</span>
                            <span v-if="p.usulanTransport" class="usulan-badge">Usulan transport pengaju {{ formatRupiah(Number(p.usulanTransport)) }} sekali jalan</span>
                          </li>
                        </ul>
                      </div>
                      <small v-if="sErr('rincian')" class="field-error">{{ sErr('rincian') }}</small>
                      <p v-else-if="!susun.items.length" class="section-hint">Belum ada rincian. Klik Susun Rincian.</p>

                      <div v-for="p in detail.peserta.filter((x) => susunItemsOf(x.id).length)" :key="p.id" class="peserta-block">
                        <div class="peserta-head">
                          <strong>{{ p.nama }}</strong>
                          <span class="cell-sub">{{ [p.jabatan, p.instansi, kelasLabel(kelasSusun(p)), p.pihakLuar ? KATEGORI_LABEL[p.kategori] : null].filter(Boolean).join(' · ') }}</span>
                        </div>
                        <div class="table-wrap">
                          <table class="drawer-table">
                            <thead>
                              <tr><th>Komponen</th><th class="money-col">Volume</th><th class="money-col">Plafon SBM</th><th class="money-col">Nilai satuan</th><th class="money-col">Jumlah</th><th></th></tr>
                            </thead>
                            <tbody>
                              <tr v-for="i in susunItemsOf(p.id)" :key="i.key">
                                <td>
                                  <input v-if="i.komponen === 'LAINNYA'" :id="`pj-uraian-${i.key}`" v-model="i.uraian" class="form-input" :class="{ 'is-invalid': sErr(`uraian-${i.key}`) }" maxlength="200" placeholder="Uraian biaya lain" @blur="touchKey(`uraian-${i.key}`)" />
                                  <div v-else class="cell-main">{{ i.uraian }}</div>
                                  <small v-if="sErr(`uraian-${i.key}`)" class="field-error">{{ sErr(`uraian-${i.key}`) }}</small>
                                  <div class="cell-sub">{{ i.sifat === 'AT_COST' ? 'At cost' : 'Lumsum' }}<template v-if="i.sumber"> · {{ i.sumber }}</template></div>
                                </td>
                                <td class="money-col">
                                  <div class="vol-cell"><input v-model.number="i.volume" type="number" min="0.5" step="0.5" class="form-input vol-input" :aria-label="`Volume ${i.uraian}`" /> <span class="cell-sub">{{ i.satuan }}</span></div>
                                </td>
                                <td class="money-col cell-sub">{{ i.plafon !== null ? formatRupiah(i.plafon) : 'Tanpa tarif' }}</td>
                                <td class="money-col">
                                  <div :id="`pj-harga-${i.key}`" class="money-cell end" :class="{ invalid: sErr(`item-${i.key}`) }">
                                    <CurrencyInput v-model="i.hargaSatuan" :min="0" @focusout="touchKey(`item-${i.key}`)" />
                                  </div>
                                  <small v-if="sErr(`item-${i.key}`)" class="field-error">{{ sErr(`item-${i.key}`) }}</small>
                                  <small v-else-if="lebihItem(i)" class="field-warn">{{ lebihItem(i) }}</small>
                                  <small v-else-if="i.komponen === 'TRANSPORT_DARAT' && usulanPeserta(i.pesertaId)" class="field-hint">Usulan pengaju {{ formatRupiah(usulanPeserta(i.pesertaId)!) }}</small>
                                </td>
                                <td class="money-col strong">{{ formatRupiah(itemTotal(i)) }}</td>
                                <td><button type="button" class="icon-btn" :aria-label="`Hapus ${i.uraian || 'rincian'}`" @click="hapusSusunItem(i.key)"><i class="pi pi-times"></i></button></td>
                              </tr>
                            </tbody>
                          </table>
                        </div>
                        <button type="button" class="add-row" @click="tambahBiayaLain(p.id)"><i class="pi pi-plus"></i> Biaya lain</button>
                      </div>

                      <div v-if="adaLebih" class="field">
                        <label class="form-label" for="pj-alasan">Alasan lebih plafon <span class="req">*</span></label>
                        <textarea id="pj-alasan" v-model="susun.alasan" class="form-input pg-notes" :class="{ 'is-invalid': sErr('alasan') }" rows="2" maxlength="1000" placeholder="Contoh: Hotel sesuai tarif penuh karena ada acara wisuda" @blur="touchKey('alasan')" />
                        <small v-if="sErr('alasan')" class="field-error">{{ sErr('alasan') }}</small>
                      </div>
                      <div v-if="susun.items.length" id="pj-susun-total" class="compare-bar" :class="danaKurang ? 'warn' : 'ok'" tabindex="-1">
                        <div><span class="box-label">Total rincian</span><strong>{{ formatRupiah(susunTotal) }}</strong></div>
                        <div><span class="box-label">Sisa pos {{ detail.budgetLine.description }}</span><strong>{{ detail.dana ? formatRupiah(detail.dana.pos) : '-' }}</strong></div>
                        <div><span class="box-label">Dana unit tersedia</span><strong>{{ detail.dana ? formatRupiah(detail.dana.unit) : '-' }}</strong></div>
                      </div>
                      <small v-if="sErr('dana')" class="field-error">{{ sErr('dana') }}</small>
                    </section>
            <!-- Pengaju sebelum disahkan: hanya daftar peserta -->
            <section v-else-if="detail.biayaTersembunyi" class="pd-card pd-card-flush">
              <div class="pd-card-kepala pd-flush-head">
                <h3 class="pd-card-judul">Peserta</h3>
                <span class="pd-doc-count">{{ detail.peserta.length }} orang</span>
              </div>
              <ul class="pd-orang-list">
                <li v-for="(p, idx) in detail.peserta" :key="p.id">
                  <span class="pd-orang-no">{{ idx + 1 }}</span>
                  <div class="pd-orang-info">
                    <strong>{{ p.nama }}</strong>
                    <span class="cell-sub">{{ pesertaSub(p, false) || 'Pegawai PMO' }}</span>
                  </div>
                  <span v-if="p.usulanTransport" class="usulan-badge">Usulan transport {{ formatRupiah(Number(p.usulanTransport)) }}</span>
                </li>
              </ul>
            </section>

            <!-- Rincian biaya (dan isian realisasi saat SPJ) -->
            <section v-else class="pd-card pd-card-flush" :class="{ 'pd-kerja': detail.actions.canSpj }">
              <div id="pj-rev-head" class="pd-card-kepala pd-flush-head">
                <div>
                  <h3 class="pd-card-judul">{{ faseSpj ? 'Rincian & Realisasi Biaya' : 'Rincian Biaya' }}</h3>
                  <p v-if="detail.actions.canSpj" class="pd-head-sub">Isi realisasi tiap komponen biaya, lalu unggah dokumen SPJ di bawah.</p>
                </div>
                <label v-if="canDecide && detail.items.length" class="revisi-toggle"><input v-model="revisiOn" type="checkbox" /> Ubah rincian</label>
                <span v-else-if="detail.items.length" class="pd-muted-meta">{{ detail.items.length }} komponen</span>
              </div>
              <p v-if="!detail.items.length" class="pd-kosong-kecil pd-flush-pad">Belum disusun Manajer Unit.</p>
              <small v-if="revErr('revItems')" class="field-error pd-flush-pad">{{ revErr('revItems') }}</small>
              <div v-if="detail.items.length" class="table-wrap">
                <table class="drawer-table pd-tabel">
                  <thead>
                    <tr>
                      <th>Komponen</th>
                      <th class="money-col">Volume</th>
                      <th v-if="lihatPlafon" class="money-col">Plafon</th>
                      <th class="money-col">Harga</th>
                      <th class="money-col">Jumlah</th>
                      <th v-if="adaKolomRealisasi" class="money-col">Realisasi</th>
                      <th v-if="adaKolomBukti">No. bukti</th>
                      <th v-if="revisiOn"></th>
                    </tr>
                  </thead>
                  <tbody v-for="p in detail.peserta" :key="p.id">
                    <tr class="pd-grup-baris">
                      <td :colspan="kolomRincian">
                        <div class="pd-grup-inner">
                          <strong>{{ p.nama }}</strong>
                          <span class="cell-sub">{{ pesertaSub(p) }}</span>
                        </div>
                      </td>
                    </tr>
                    <tr v-for="i in pesertaItems(detail, p.id)" :key="i.id" :class="{ 'row-hapus': revisiOn && revisi[i.id]?.hapus }">
                                        <td>
                                          <div class="cell-main" :title="i.sumber || undefined">{{ i.uraian }}</div>
                                          <span v-if="lihatPlafon" class="pd-sifat">{{ i.sifat === 'AT_COST' ? 'At cost' : 'Lumsum' }}</span>
                                        </td>
                                        <td class="money-col">
                                          <input v-if="revisiOn && !revisi[i.id].hapus" v-model.number="revisi[i.id].volume" type="number" min="0.5" step="0.5" class="form-input vol-input" :aria-label="`Volume ${i.uraian}`" />
                                          <template v-else>{{ angka(i.volume) }} {{ i.satuan }}</template>
                                        </td>
                                        <td v-if="lihatPlafon" class="money-col cell-sub">{{ i.plafon !== null ? formatRupiah(i.plafon) : 'Tanpa tarif' }}</td>
                                        <td class="money-col">
                                          <div v-if="revisiOn && !revisi[i.id].hapus" :id="`pj-rev-${i.id}`" class="money-cell end" :class="{ invalid: revErr(`rev-${i.id}`) }"><CurrencyInput v-model="revisi[i.id].hargaSatuan" :min="0" /></div>
                                          <span v-else :class="{ 'text-warn': i.plafon !== null && i.hargaSatuan > i.plafon }">{{ formatRupiah(i.hargaSatuan) }}</span>
                                          <small v-if="revErr(`rev-${i.id}`)" class="field-error">{{ revErr(`rev-${i.id}`) }}</small>
                                        </td>
                                        <td class="money-col strong">
                                          <template v-if="revisiOn">
                                            <div v-if="revisiTotal(i) !== i.total" class="struck cell-sub">{{ formatRupiah(i.total) }}</div>
                                            {{ formatRupiah(revisiTotal(i)) }}
                                          </template>
                                          <template v-else>{{ formatRupiah(i.total) }}</template>
                                        </td>
                                        <td v-if="detail.actions.canSpj" class="money-col">
                                          <div :id="`pj-spj-${i.id}`" class="money-cell end" :class="{ invalid: spjErr(`spj-${i.id}`) }"><CurrencyInput v-model="spj.items[i.id].realisasi" :min="0" @focusout="touchKey(`spj-${i.id}`)" /></div>
                                          <small v-if="spjErr(`spj-${i.id}`)" class="field-error">{{ spjErr(`spj-${i.id}`) }}</small>
                                        </td>
                                        <td v-else-if="adaKolomRealisasi" class="money-col">{{ i.realisasi !== null ? formatRupiah(i.realisasi) : '-' }}</td>
                                        <td v-if="detail.actions.canSpj">
                                          <input :id="`pj-bukti-${i.id}`" v-model="spj.items[i.id].buktiRef" class="form-input bukti-input" :class="{ 'is-invalid': spjErr(`bukti-${i.id}`) }" maxlength="120" :placeholder="i.sifat === 'AT_COST' ? 'No. tiket / invoice' : 'Opsional'" @blur="touchKey(`bukti-${i.id}`)" />
                                          <small v-if="spjErr(`bukti-${i.id}`)" class="field-error">{{ spjErr(`bukti-${i.id}`) }}</small>
                                        </td>
                                        <td v-else-if="adaKolomBukti" class="cell-sub">{{ i.buktiRef ?? '-' }}</td>
                                        <td v-if="revisiOn">
                                          <button type="button" class="icon-btn" :aria-label="revisi[i.id].hapus ? `Batal hapus ${i.uraian}` : `Hapus ${i.uraian}`" @click="revisi[i.id].hapus = !revisi[i.id].hapus">
                                            <i class="pi" :class="revisi[i.id].hapus ? 'pi-undo' : 'pi-trash'"></i>
                                          </button>
                                        </td>
                                      </tr>
                  </tbody>
                  <tfoot>
                    <tr class="pd-total-row">
                      <td :colspan="kolomSebelumTotal">Total</td>
                      <td class="money-col strong">{{ formatRupiah(totalRincianTampil) }}</td>
                      <td v-if="adaKolomRealisasi" class="money-col strong">{{ totalRealisasiTampil !== null ? formatRupiah(totalRealisasiTampil) : '-' }}</td>
                      <td v-if="adaKolomBukti"></td>
                      <td v-if="revisiOn"></td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              <!-- Selisih SPJ dihitung langsung sambil realisasi diisi, atau ringkasan penyelesaian setelah SPJ masuk -->
              <div v-if="detail.actions.canSpj" class="pd-selisih">
                <span>
                  {{
                    detail.caraBayar === 'UANG_MUKA'
                      ? detail.advanceAmount >= spjSum
                        ? 'Sisa uang muka dikembalikan'
                        : 'Kekurangan dibayar ke pelaksana (perlu persetujuan Keuangan & GM)'
                      : 'Diganti ke pelaksana'
                  }}
                </span>
                <strong>{{ formatRupiah(detail.caraBayar === 'UANG_MUKA' ? Math.abs(detail.advanceAmount - spjSum) : spjSum) }}</strong>
              </div>
              <div v-if="detail.actions.canSpj && adaLebihRealisasi" class="pd-flush-body">
                <p class="note-box warn">
                  <strong>Realisasi melebihi rincian yang disetujui.</strong> SPJ akan diteruskan ke Manajer Keuangan dan GM PMO untuk persetujuan kelebihan biaya serta pengecekan sisa pagu DRAUK.
                </p>
                <div class="field">
                  <label class="form-label" for="pj-spj-alasan">Alasan kelebihan biaya SPJ <span class="req">*</span></label>
                  <textarea
                    id="pj-spj-alasan"
                    v-model="spjAlasan"
                    class="form-input pg-notes"
                    :class="{ 'is-invalid': spjErr('spjAlasan') }"
                    rows="2"
                    maxlength="1000"
                    placeholder="Contoh: Harga tiket pesawat pulang naik karena jadwal rapat diperpanjang satu hari"
                    @blur="touchKey('spjAlasan')"
                  />
                  <small v-if="spjErr('spjAlasan')" class="field-error">{{ spjErr('spjAlasan') }}</small>
                </div>
              </div>
              <div v-else-if="settlementRingkas" class="pd-settle-bar">
                <div class="pd-settle-left">
                  <span class="pd-settle-label">{{ settlementRingkas.label }}</span>
                  <small>{{ settlementRingkas.formula }}</small>
                </div>
                <strong class="pd-settle-val">{{ settlementRingkas.amount }}</strong>
              </div>
              <div v-if="revisiOn" class="pd-flush-body">
                <div class="compare-bar" :class="revisiSum > (detail.totalAmount ?? 0) ? 'warn' : 'ok'">
                  <div><span class="box-label">Total sebelum</span><strong>{{ formatRupiah(detail.totalAmount ?? 0) }}</strong></div>
                  <div><span class="box-label">Total sesudah</span><strong>{{ formatRupiah(revisiSum) }}</strong></div>
                  <div><span class="box-label">Selisih</span><strong>{{ formatRupiah(revisiSum - (detail.totalAmount ?? 0)) }}</strong></div>
                </div>
                <div class="field">
                  <label class="form-label" for="pj-rev-alasan">Alasan perubahan <span class="req">*</span></label>
                  <textarea id="pj-rev-alasan" v-model="revisiAlasan" class="form-input pg-notes" :class="{ 'is-invalid': revErr('revAlasan') }" rows="2" maxlength="1000" placeholder="Contoh: Cukup satu malam, transport memakai mobil kantor" @blur="touchKey('revAlasan')" />
                  <small v-if="revErr('revAlasan')" class="field-error">{{ revErr('revAlasan') }}</small>
                </div>
              </div>
            </section>

            <!-- FASE SPJ (pelaksana mengisi SPJ): Checklist Dokumen SPJ tepat di bawah isian realisasi -->
            <DokumenSpj
              v-if="detail.actions.canSpj"
              :key="`spj-isi-${detail.id}-${detail.status}`"
              ref="dokSpj"
              :perjadin-id="detail.id"
              :cara-bayar="detail.caraBayar"
              :bisa-cetak="tampilSurat"
              :sisa-pengembalian="detail.caraBayar === 'UANG_MUKA' ? Math.max(0, detail.advanceAmount - spjSum) : 0"
              :bank-pengembalian="detail.advanceBankAccount"
              bisa-ubah
              :disabled="busy"
              @cetak="bukaDokumen(detail, $event)"
            />

            <!-- Bendahara -->
                    <section v-if="detail.bendahara && (detail.actions.canCair || detail.actions.canSettle)" class="pd-card pd-kerja">
                      <div class="section-header-custom">
                        <div class="section-title-wrap">
                          <span class="pf-ikon"><i class="pi pi-wallet"></i></span>
                          <div>
                            <h3>{{ detail.actions.canCair ? (detail.caraBayar === 'UANG_MUKA' ? 'Catat Uang Muka' : 'Catat Talangan') : 'Selesaikan SPJ' }}</h3>
                          </div>
                        </div>
                      </div>
                      <div v-if="detail.bendahara.problems.length" class="note-box bad"><ul><li v-for="p in detail.bendahara.problems" :key="p">{{ p }}</li></ul></div>
                      <div v-if="perluBankCair || perluBankSelesai" class="pd-selisih">
                        <span>{{ perluBankCair ? 'Transfer uang muka ke pelaksana' : detail.bendahara.selisih > 0 ? 'Sisa uang muka dikembalikan pelaksana' : detail.bendahara.advance > 0 ? 'Kekurangan dibayar ke pelaksana' : 'Ganti talangan ke pelaksana' }}</span>
                        <strong>{{ formatRupiah(perluBankCair ? detail.bendahara.uangMuka : Math.abs(detail.bendahara.selisih)) }}</strong>
                      </div>
                      <div class="form-grid three">
                        <div v-if="perluBankCair || perluBankSelesai" class="field">
                          <label class="form-label" for="pj-bank">{{ detail.actions.canSettle && detail.bendahara.selisih > 0 ? 'Rekening penerima' : 'Rekening sumber' }} <span class="req">*</span></label>
                          <SearchSelect id="pj-bank" v-model="bayar.bankAccountId" :options="bankPilihan" placeholder="Pilih rekening" :invalid="Boolean(bayarErr('bank'))" @blur="touchKey('bank')" />
                          <small v-if="bayarErr('bank')" class="field-error">{{ bayarErr('bank') }}</small>
                        </div>
                        <div class="field">
                          <label class="form-label" for="pj-tgl">Tanggal <span class="req">*</span></label>
                          <input id="pj-tgl" v-model="bayar.tanggal" type="date" class="form-input" :class="{ 'is-invalid': bayarErr('tgl') }" :max="detail.bendahara.today" @blur="touchKey('tgl')" />
                          <small v-if="bayarErr('tgl')" class="field-error">{{ bayarErr('tgl') }}</small>
                        </div>
                        <div v-if="perluBankCair || perluBankSelesai" class="field">
                          <label class="form-label" for="pj-ref">Nomor bukti transfer <span class="req">*</span></label>
                          <input id="pj-ref" v-model="bayar.ref" class="form-input" :class="{ 'is-invalid': bayarErr('ref') }" maxlength="60" placeholder="Contoh: TRF-0123" @blur="touchKey('ref')" />
                          <small v-if="bayarErr('ref')" class="field-error">{{ bayarErr('ref') }}</small>
                        </div>
                      </div>
                      <div v-if="perluBankCair || perluBankSelesai" class="field">
                        <span class="form-label">Berkas bukti transfer</span>
                        <LampiranPanel :key="`bukti-${detail.id}-${detail.status}`" module="PERJADIN" :entity-id="detail.id" :document-types="LAMPIRAN_BUKTI" only-listed-types compact can-upload />
                      </div>
                    </section>
          </div>

          <!-- Kolom samping: Ringkasan Keuangan & Info + Riwayat -->
          <aside class="pd-samping">
            <section class="pd-card pd-card-flush">
              <div class="pd-card-kepala pd-flush-head">
                <h3 class="pd-card-judul">Ringkasan</h3>
              </div>

              <!-- Rekap angka akuntansi (baris rapi kiri-kanan) -->
              <dl v-if="!detail.biayaTersembunyi" class="pd-ledger">
                <div>
                  <dt>{{ canSusun ? 'Total rincian' : 'Total disetujui' }}</dt>
                  <dd>{{ canSusun ? formatRupiah(susunTotal) : detail.totalAmount ? formatRupiah(detail.totalAmount) : 'Belum disusun' }}</dd>
                </div>
                <div v-if="detail.caraBayar === 'UANG_MUKA'">
                  <dt>Uang muka</dt>
                  <dd :class="{ redup: !detail.advancePaidAt }">{{ detail.advancePaidAt ? formatRupiah(detail.advanceAmount) : 'Belum cair' }}</dd>
                </div>
                <div v-else>
                  <dt>Cara bayar</dt>
                  <dd>Talangan</dd>
                </div>
                <div>
                  <dt>Realisasi SPJ</dt>
                  <dd v-if="detail.status === 'DIBATALKAN'" class="redup">Dibatalkan</dd>
                  <dd v-else :class="{ redup: totalRealisasiTampil === null, strong: totalRealisasiTampil !== null }">{{ totalRealisasiTampil !== null ? formatRupiah(totalRealisasiTampil) : 'Belum SPJ' }}</dd>
                </div>
              </dl>

              <dl class="pd-ket pd-side-body">
                <div>
                  <dt>Pos DRAUK</dt>
                  <dd>{{ detail.budgetLine.description }}<span class="pd-sub-line">{{ detail.budget.docNumber }}</span></dd>
                </div>
                <div><dt>Keperluan</dt><dd>{{ detail.keperluan }}</dd></div>
                <div v-if="detail.output"><dt>Hasil yang diharapkan</dt><dd>{{ detail.output }}</dd></div>
                <div v-if="detail.biayaTersembunyi"><dt>Cara bayar</dt><dd>{{ detail.caraBayar === 'UANG_MUKA' ? 'Uang muka sebelum berangkat' : 'Talangan, diganti setelah SPJ' }}</dd></div>
                <div v-if="tampilSurat">
                  <dt>Nomor surat tugas</dt>
                  <dd v-if="detail.nomorSurat || !detail.actions.canNomorSurat" :class="{ 'pd-redup': !detail.nomorSurat }">{{ detail.nomorSurat || 'Belum diisi' }}</dd>
                  <div v-if="detail.actions.canNomorSurat" class="pd-nomor-form">
                    <div class="field">
                      <label class="sr-only" for="pj-nomor">{{ detail.nomorSurat ? 'Ganti nomor surat' : 'Isi nomor surat' }}</label>
                      <input id="pj-nomor" v-model="nomorSurat" class="form-input" :class="{ 'is-invalid': nomorErr }" maxlength="50" placeholder="Nomor dari persuratan" @blur="touchKey('nomor')" />
                      <small v-if="nomorErr" class="field-error">{{ nomorErr }}</small>
                    </div>
                    <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="simpanNomor">Simpan</button>
                  </div>
                </div>
                <div v-if="detail.alasanLebihPlafon && !canSusun"><dt>Alasan lebih plafon</dt><dd>{{ detail.alasanLebihPlafon }}</dd></div>
                <div v-if="detail.advanceRef"><dt>Bukti uang muka</dt><dd class="pd-mono">{{ detail.advanceRef }}</dd></div>
                <div v-if="detail.settleRef"><dt>{{ detail.status === 'DIBATALKAN' ? 'Bukti pengembalian batal' : 'Bukti pelunasan' }}</dt><dd class="pd-mono">{{ detail.settleRef }}</dd></div>
                <div v-show="jumlahDok.pendukung > 0">
                  <dt>Dokumen pendukung</dt>
                  <dd><LampiranPanel :key="`pendukung-${detail.id}-${detail.status}`" module="PERJADIN" :entity-id="detail.id" :document-types="LAMPIRAN_PENDUKUNG" only-listed-types compact @change="jumlahDok.pendukung = $event" /></dd>
                </div>
                <div v-if="diSpj(detail.status, detail.advancePaidAt) && !perluBankSelesai" v-show="jumlahDok.bukti > 0">
                  <dt>Bukti transfer</dt>
                  <dd><LampiranPanel :key="`lihat-bukti-${detail.id}-${detail.status}`" module="PERJADIN" :entity-id="detail.id" :document-types="LAMPIRAN_BUKTI" only-listed-types compact @change="jumlahDok.bukti = $event" /></dd>
                </div>
              </dl>
            </section>

            <section v-if="detail.logs?.length" class="pd-card pd-card-flush">
              <div class="pd-card-kepala pd-flush-head">
                <h3 class="pd-card-judul">Riwayat</h3>
                <button v-if="detail.logs.length > 2" type="button" class="pd-tautan" @click="riwayatSemua = !riwayatSemua">{{ riwayatSemua ? 'Ringkas' : `Semua (${detail.logs.length})` }}</button>
              </div>
              <ol class="pd-riwayat-list pd-side-body">
                <li v-for="h in riwayatTampil" :key="h.id">
                  <span
                    class="pd-riwayat-dot"
                    :class="
                      h.aksi.startsWith('DITOLAK') || h.aksi === 'DIBATALKAN'
                        ? 'bad'
                        : h.aksi.startsWith('REVISI') || h.aksi === 'SPJ_DIKEMBALIKAN'
                          ? 'warn'
                          : h.aksi === 'SELESAI'
                            ? 'ok'
                            : ''
                    "
                  ></span>
                  <div class="pd-riwayat-body">
                    <div class="pd-riwayat-text"><template v-if="h.aksi.startsWith('REVISI') && h.perubahan">Mengubah rincian: </template>{{ h.catatan }}</div>
                    <ul v-if="h.perubahan?.rincian?.length" class="change-list">
                      <li v-for="(c, idx) in h.perubahan.rincian" :key="idx">
                        {{ c.peserta }} · {{ c.uraian }}:
                        <template v-if="c.sesudah">{{ angka(c.sebelum.volume) }} × {{ formatRupiah(c.sebelum.hargaSatuan) }} jadi {{ angka(c.sesudah.volume) }} × {{ formatRupiah(c.sesudah.hargaSatuan) }}</template>
                        <template v-else>dihapus ({{ formatRupiah(c.sebelum.total) }})</template>
                      </li>
                      <li v-if="h.perubahan.totalSebelum !== undefined">Total {{ formatRupiah(h.perubahan.totalSebelum) }} jadi {{ formatRupiah(h.perubahan.totalSesudah ?? 0) }}</li>
                    </ul>
                    <div class="pd-riwayat-meta">{{ formatDateTime(h.createdAt) }} · {{ h.actorName }}</div>
                  </div>
                </li>
              </ol>
            </section>
          </aside>
        </div>

        <!-- Tindakan: hanya muncul kalau ada yang bisa dilakukan, menempel di bawah layar -->
        <div v-if="hasAction" class="drawer-foot pd-aksi">
                  <AlertBanner v-if="detailError" variant="danger" title="Gagal" :message="detailError" @dismiss="detailError = ''" />
                  <div v-if="detail.actions.canGmDecide" class="field">
                    <label class="form-label" for="pj-nomor-sah">Nomor surat tugas (boleh menyusul)</label>
                    <input id="pj-nomor-sah" v-model="nomorSurat" class="form-input" :class="{ 'is-invalid': nomorErr }" maxlength="50" placeholder="Nomor dari persuratan" @blur="touchKey('nomor')" />
                    <small v-if="nomorErr" class="field-error">{{ nomorErr }}</small>
                  </div>
                  <div v-if="canDecide || canSpjDecide || detail.actions.canSettle" class="field">
                    <label class="sr-only" for="pj-note">Catatan</label>
                    <textarea id="pj-note" v-model="note" class="form-input pg-notes" :class="{ 'is-invalid': noteErr }" rows="1" maxlength="1000" :placeholder="canDecide ? 'Catatan, wajib kalau menolak' : 'Catatan, wajib kalau SPJ dikembalikan'" />
                    <small v-if="noteErr" class="field-error">{{ noteErr }}</small>
                  </div>
                  <div class="drawer-actions-bar">
                    <template v-if="detail.actions.canEdit || detail.actions.canSubmit">
                      <button v-if="detail.actions.canDelete" type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="hapus"><i class="pi pi-trash"></i> Hapus</button>
                      <span class="spacer"></span>
                      <button v-if="detail.actions.canEdit" type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="ubah"><i class="pi pi-pencil"></i> Ubah</button>
                      <button v-if="detail.actions.canSubmit" type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy" @click="jalankan('submit', {}, `${detail.docNumber} sudah diajukan ke Manajer Unit.`)">
                        <i class="pi pi-send"></i> {{ detail.status === 'DITOLAK' ? 'Ajukan Ulang' : 'Ajukan' }}
                      </button>
                    </template>
                    <template v-else-if="canDecide">
                      <button type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="putuskan('TOLAK')"><i class="pi pi-times"></i> Tolak</button>
                      <span class="spacer"></span>
                      <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy || (!canSusun && !revisiOn && (detail.fundProblems?.length ?? 0) > 0)" @click="putuskan('SETUJU')">
                        <i class="pi pi-check"></i> {{ revisiOn && revisiBerubah ? 'Simpan Perubahan dan ' : '' }}{{ detail.actions.canGmDecide ? 'Sahkan' : 'Setujui' }}
                      </button>
                    </template>
                    <template v-else-if="detail.actions.canCair">
                      <button v-if="detail.actions.canCancel" type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="bukaBatal"><i class="pi pi-ban"></i> Batalkan Perjadin</button>
                      <span class="spacer"></span>
                      <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy" @click="cairkan"><i class="pi pi-check"></i> {{ detail.caraBayar === 'UANG_MUKA' ? 'Simpan Uang Muka' : 'Tandai Talangan' }}</button>
                    </template>
                    <template v-else-if="detail.actions.canSpj">
                      <span class="spacer"></span>
                      <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy" @click="kirimSpj">
                        <i class="pi pi-send"></i> {{ adaLebihRealisasi ? 'Ajukan Kelebihan SPJ' : 'Kirim SPJ' }}
                      </button>
                    </template>
                    <template v-else-if="canSpjDecide">
                      <button type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="putuskanSpjLebih('TOLAK')"><i class="pi pi-replay"></i> Kembalikan SPJ</button>
                      <span class="spacer"></span>
                      <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy || (detail.fundProblems?.length ?? 0) > 0" @click="putuskanSpjLebih('SETUJU')">
                        <i class="pi pi-check"></i> {{ detail.actions.canSpjGmDecide ? 'Sahkan Kelebihan' : 'Setujui Kelebihan' }}
                      </button>
                    </template>
                    <template v-else-if="detail.actions.canSettle">
                      <button v-if="detail.actions.canCancel" type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="bukaBatal"><i class="pi pi-ban"></i> Batalkan</button>
                      <button type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="kembalikanSpj"><i class="pi pi-replay"></i> Kembalikan SPJ</button>
                      <span class="spacer"></span>
                      <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy" @click="selesaikan"><i class="pi pi-check"></i> Selesaikan</button>
                    </template>
                    <template v-else-if="detail.actions.canCancel">
                      <span class="spacer"></span>
                      <button type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="bukaBatal"><i class="pi pi-ban"></i> Batalkan Perjadin</button>
                    </template>
                    <template v-if="detail.actions.canWithdraw">
                      <span class="spacer"></span>
                      <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="jalankan('withdraw', {}, `${detail.docNumber} ditarik kembali jadi draft.`)"><i class="pi pi-undo"></i> Tarik Kembali</button>
                    </template>
                  </div>
                </div>
      </div>
    </template>

    <!-- ============================== Modal Pembatalan Perjalanan Dinas ============================== -->
    <ModalDialog :open="batalOpen" title="Batalkan Perjalanan Dinas" maxWidth="540px" @close="!busy && (batalOpen = false)">
      <div v-if="detail" class="batal-modal">
        <p class="batal-desc">
          <template v-if="perluBankBatal">
            Komitmen DRAUK sebesar <strong>{{ formatRupiah(detail.totalAmount ?? 0) }}</strong> akan dilepas, dan jurnal pembalik pengembalian uang muka sebesar <strong>{{ formatRupiah(detail.advanceAmount) }}</strong> ke rekening bank akan dicatat otomatis.
          </template>
          <template v-else>
            Komitmen DRAUK sebesar <strong>{{ formatRupiah(detail.totalAmount ?? 0) }}</strong> akan dilepas kembali ke pos <strong>{{ detail.budgetLine.description }}</strong>.
          </template>
        </p>

        <AlertBanner v-if="batalError" variant="danger" title="Gagal" :message="batalError" @dismiss="batalError = ''" />
        <div v-if="perluBankBatal && detail.bendahara?.problems.length" class="note-box bad">
          <ul><li v-for="p in detail.bendahara.problems" :key="p">{{ p }}</li></ul>
        </div>

        <div class="field">
          <label class="form-label" for="pj-batal-alasan">Alasan pembatalan <span class="req">*</span></label>
          <textarea
            id="pj-batal-alasan"
            v-model="batalForm.alasan"
            class="form-input pg-notes"
            :class="{ 'is-invalid': bErr('bAlasan') }"
            rows="3"
            maxlength="1000"
            placeholder="Contoh: Agenda kegiatan mitra ditunda / peserta berhalangan hadir"
            @blur="touchKey('bAlasan')"
          />
          <small v-if="bErr('bAlasan')" class="field-error">{{ bErr('bAlasan') }}</small>
        </div>

        <template v-if="perluBankBatal">
          <div class="pd-selisih">
            <span>Pengembalian uang muka (100%)</span>
            <strong>{{ formatRupiah(detail.advanceAmount) }}</strong>
          </div>

          <div class="field">
            <label class="form-label" for="pj-batal-bank">Rekening penerima <span class="req">*</span></label>
            <SearchSelect
              id="pj-batal-bank"
              v-model="batalForm.bankAccountId"
              :options="bankPilihan"
              placeholder="Pilih rekening penerima"
              :invalid="Boolean(bErr('bBank'))"
              @blur="touchKey('bBank')"
            />
            <small v-if="bErr('bBank')" class="field-error">{{ bErr('bBank') }}</small>
          </div>

          <div class="form-grid">
            <div class="field">
              <label class="form-label" for="pj-batal-tgl">Tanggal pengembalian <span class="req">*</span></label>
              <input
                id="pj-batal-tgl"
                v-model="batalForm.tanggal"
                type="date"
                class="form-input"
                :class="{ 'is-invalid': bErr('bTgl') }"
                :max="detail.bendahara?.today"
                @blur="touchKey('bTgl')"
              />
              <small v-if="bErr('bTgl')" class="field-error">{{ bErr('bTgl') }}</small>
            </div>
            <div class="field">
              <label class="form-label" for="pj-batal-ref">Nomor bukti transfer <span class="req">*</span></label>
              <input
                id="pj-batal-ref"
                v-model="batalForm.ref"
                class="form-input"
                :class="{ 'is-invalid': bErr('bRef') }"
                maxlength="60"
                placeholder="Contoh: TRF-RETUR-001"
                @blur="touchKey('bRef')"
              />
              <small v-if="bErr('bRef')" class="field-error">{{ bErr('bRef') }}</small>
            </div>
          </div>

          <div class="field">
            <span class="form-label">Berkas bukti pengembalian (opsional)</span>
            <LampiranPanel :key="`batal-bukti-${detail.id}-${detail.status}`" module="PERJADIN" :entity-id="detail.id" :document-types="LAMPIRAN_BUKTI" only-listed-types compact can-upload />
          </div>
        </template>

        <div class="drawer-actions-bar">
          <span class="spacer"></span>
          <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="batalOpen = false">Tutup</button>
          <button
            type="button"
            class="btn-drawer-action btn-drawer-danger-solid"
            :disabled="busy || (perluBankBatal && (detail.bendahara?.problems.length ?? 0) > 0)"
            @click="jalankanBatal"
          >
            <i class="pi" :class="busy ? 'pi-spin pi-spinner' : 'pi-ban'"></i> {{ busy ? 'Membatalkan...' : 'Ya, Batalkan Perjadin' }}
          </button>
        </div>
      </div>
    </ModalDialog>

    <!-- ============================== Dokumen: surat tugas, SPP & SPTB, rincian biaya (popup) ============================== -->
    <DokumenPerjadinModal :open="dokumen !== null" :data="dokumen" :initial-tab="dokumenTab" @close="dokumen = null" />
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>

<style scoped>
/* Gaya sama dengan halaman Honorarium (HonorariumPage.vue) supaya tampilan Pengeluaran seragam. */
.pgd-page { width: 100%; max-width: 1440px; margin: 0 auto; padding-bottom: 24px; display: flex; flex-direction: column; gap: 18px; }
.overview-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.page-title { font-size: 20px; line-height: 28px; font-weight: 600; letter-spacing: -0.025em; color: #111827; margin: 0; }
.page-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; max-width: 820px; }
.header-actions { display: flex; gap: 10px; align-items: center; }
.ghost-btn { display: inline-flex; align-items: center; gap: 8px; height: 36px; padding: 0 14px; background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; font-size: 13.5px; font-weight: 500; color: #111827; cursor: pointer; box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05); }
.ghost-btn:hover:not(:disabled) { background: #f9fafb; }
.primary-btn { display: inline-flex; align-items: center; gap: 8px; padding: 9px 16px; border-radius: 10px; border: none; background: #1e3a8a; color: #fff; font-weight: 600; font-size: 13px; cursor: pointer; }
.primary-btn:hover { background: #093b74; }
.header-actions .primary-btn { background: var(--finance-action); }
.header-actions .primary-btn:hover { background: #093b74; }
.header-actions .ghost-btn:disabled { opacity: .6; cursor: default; }

.dropx-kpi-card { min-width: 0; }
.kpi-value { overflow-wrap: anywhere; }

.poital-card :deep(.state-empty) {
  justify-content: center;
  background: #f8fafc;
  border: 0;
  box-shadow: none;
  border-radius: 10px;
  padding: 26px 16px;
  margin: 0;
}
.poital-card :deep(.state-empty .state-content) { flex: 0 1 auto; }
.poital-card :deep(.state-empty .state-icon-wrap) { color: #496884; }
.poital-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 20px; box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05); min-width: 0; display: flex; flex-direction: column; gap: 14px; }
.card-header-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.card-title-wrap { display: flex; align-items: center; gap: 10px; }
.card-title { margin: 0; font-size: 14.5px; font-weight: 600; letter-spacing: -0.015em; color: #111827; }
.count-chip { font-size: 12px; font-weight: 500; padding: 2px 8px; border-radius: 9999px; background: #f3f4f6; color: #6b7280; }
.search-wrap { position: relative; display: flex; align-items: center; flex: 0 1 300px; }
.search-ico { position: absolute; left: 11px; font-size: 13px; color: #9ca3af; pointer-events: none; }
.search-input { width: 100%; height: 36px; padding: 0 12px 0 32px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; font-size: 13.5px; color: #111827; outline: none; }
.search-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.15); }
.range-pills { display: inline-flex; flex-wrap: wrap; gap: 2px; align-self: flex-start; padding: 3px; border-radius: 8px; background: #f3f4f6; border: 1px solid #e5e7eb; }
.range-btn { display: inline-flex; align-items: center; gap: 6px; border: none; background: transparent; color: #6b7280; font-size: 12.5px; font-weight: 500; padding: 5px 10px; border-radius: 6px; cursor: pointer; transition: background 140ms ease, color 140ms ease; }
.range-btn:hover { color: #111827; }
.range-btn.active { background: #0b2144; color: #fff; }
.range-count { font-size: 11px; font-weight: 600; padding: 0 6px; border-radius: 9999px; background: rgba(0, 0, 0, 0.06); }
.range-btn.active .range-count { background: rgba(255, 255, 255, 0.2); }

.table-wrap { width: 100%; overflow-x: auto; }
.clean-products-table { width: 100%; border-collapse: collapse; }
.clean-products-table th { text-align: left; font-size: 12px; font-weight: 500; color: #6b7280; padding: 10px 14px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.clean-products-table td { padding: 12px 14px; font-size: 13.5px; color: #111827; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
.clean-products-table td strong { font-weight: 500; }
.clean-products-table tbody tr:last-child td { border-bottom: none; }
.clean-products-table th.col-price, .col-price { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.doc-no { white-space: nowrap; font-variant-numeric: tabular-nums; color: #034693; font-weight: 500; }
.unit-row { cursor: pointer; transition: background 120ms ease; }
.unit-row:hover { background: #f9fafb; }
.cell-main { font-weight: 600; color: #0f172a; }
.cell-sub { font-size: 0.74rem; color: #64748b; margin-top: 2px; }
.clamp { display: -webkit-box; -webkit-line-clamp: 1; line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden; max-width: 360px; }
.text-primary { color: #034693; }
.text-warn { color: #b45309; font-weight: 600; }
.struck { text-decoration: line-through; }

.tag { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.tone-neutral { background: #f3f4f6; color: #374151; }
.tone-warn { background: #fef3c7; color: #92400e; }
.tone-info { background: #eff6ff; color: #1d4ed8; }
.tone-ok { background: #d1fae5; color: #065f46; }
.tone-bad { background: #fee2e2; color: #991b1b; }

/* Drawer detail */
.drawer-header-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-right: 12px; }
.doc-code-pill { font-family: monospace; font-size: 0.82rem; font-weight: 700; padding: 2px 7px; border-radius: 6px; background: #f1f5f9; color: #1e293b; border: 1px solid #e2e8f0; }
.drawer-inner-content { display: flex; flex-direction: column; gap: 20px; padding: 4px 4px 12px; }
.drawer-meta-list { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; font-size: 0.82rem; color: #64748b; }
.drawer-meta-list strong { color: #334155; }
.meta-item { display: inline-flex; align-items: center; gap: 5px; }
.drawer-flow-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 20px; padding: 16px 20px; }
.stage-track { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); position: relative; }
.stage-track li { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 4px; position: relative; min-width: 0; padding: 0 2px; }
.stage-track li:not(:first-child)::before { content: ''; position: absolute; top: 13px; right: 50%; width: 100%; height: 2px; background: #e2e8f0; z-index: 0; }
.stage-track li.st-done::before, .stage-track li.st-current::before { background: #10b981; }
.st-dot { position: relative; z-index: 1; width: 28px; height: 28px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; font-size: 0.75rem; font-weight: 700; background: #f1f5f9; color: #64748b; border: 2px solid #fff; box-shadow: 0 0 0 1px #e2e8f0; }
.st-dot .pi { font-size: 0.72rem; }
.st-label { font-size: 0.72rem; font-weight: 700; color: #0f172a; line-height: 1.25; margin-top: 2px; }
.st-actor { font-size: 0.68rem; color: #94a3b8; line-height: 1.2; }
.st-done .st-dot { background: #10b981; color: #fff; box-shadow: 0 0 0 1px #10b981; }
.st-current .st-dot { background: #034693; color: #fff; box-shadow: 0 0 0 4px rgba(3, 70, 147, 0.2); }
.st-current .st-label { color: #1d4ed8; }
.drawer-kpi-grid { display: grid; gap: 12px; }
.drawer-kpi-grid.four { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.dropx-kpi-card.mini { padding: 16px 18px; }
.dropx-kpi-card.mini .kpi-value { font-size: 1.2rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; overflow-wrap: normal; }
.dropx-kpi-card.mini .kpi-value-text { font-size: 1rem; }
.box-label { font-size: 12px; font-weight: 500; opacity: 0.85; }

.note-box { margin: 0; padding: 12px 14px; border-radius: 14px; font-size: 0.84rem; line-height: 1.5; }
.note-box ul { margin: 4px 0 0; padding-left: 18px; }
.note-box.bad { background: #fff1f2; color: #9f1239; border: 1px solid #ffe4e6; }
.note-box.warn { background: #fffbeb; color: #92400e; border: 1px solid #fde68a; }
.text-late { color: #dc2626; font-weight: 600; }

.drawer-section { display: flex; flex-direction: column; gap: 12px; }
.section-header-custom { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.section-title-wrap { display: flex; align-items: center; gap: 10px; }
.section-title-wrap h3 { font-size: 0.98rem; font-weight: 700; color: #0f172a; margin: 0; }
.section-hint { margin: 2px 0 0; font-size: 0.78rem; color: #64748b; }
.step-no { flex-shrink: 0; width: 26px; height: 26px; border-radius: 8px; background: #eff6ff; color: #034693; font-size: 0.8rem; font-weight: 800; display: inline-flex; align-items: center; justify-content: center; }

.drawer-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.drawer-table th { text-align: left; font-size: 12px; font-weight: 500; color: #6b7280; padding: 10px 14px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.drawer-table td { padding: 10px 14px; border-bottom: 1px solid #f3f4f6; color: #111827; vertical-align: top; }
.drawer-table tbody tr:last-child td { border-bottom: none; }
.drawer-table .money-col { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.drawer-table .strong { font-weight: 600; }
.row-hapus td { opacity: 0.45; text-decoration: line-through; }

.compare-bar { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; padding: 12px 16px; border-radius: 14px; border: 1px solid; }
.compare-bar > div { display: flex; flex-direction: column; gap: 3px; }
.compare-bar strong { font-size: 1rem; font-weight: 800; font-variant-numeric: tabular-nums; }
.compare-bar.ok { background: #ecfdf5; border-color: #d1fae5; color: #047857; }
.compare-bar.warn { background: #fffbeb; border-color: #fef3c7; color: #b45309; }

.history-list { list-style: none; margin: 0; padding: 0 0 0 4px; display: flex; flex-direction: column; gap: 12px; }
.history-list li { display: flex; gap: 12px; align-items: flex-start; }
.history-dot { flex-shrink: 0; width: 10px; height: 10px; border-radius: 50%; margin-top: 5px; background: #034693; box-shadow: 0 0 0 3px #eff6ff; }
.history-dot.warn { background: #f59e0b; box-shadow: 0 0 0 3px #fffbeb; }
.history-summary { font-size: 0.85rem; color: #0f172a; font-weight: 500; }
.change-list { margin: 4px 0 0; padding-left: 18px; font-size: 0.78rem; color: #475569; }

.drawer-foot { display: flex; flex-direction: column; gap: 10px; width: 100%; }
.drawer-actions-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.spacer { flex: 1; }
.btn-drawer-action { display: inline-flex; align-items: center; gap: 6px; padding: 9px 16px; border-radius: 10px; font-size: 0.82rem; font-weight: 700; border: 1px solid transparent; cursor: pointer; transition: all 140ms ease; white-space: nowrap; }
.btn-drawer-action .pi { font-size: 0.78rem; }
.btn-drawer-primary { background: #034693; color: #fff; }
.btn-drawer-primary:hover:not(:disabled) { background: #023470; }
.btn-drawer-success { background: #10b981; color: #fff; }
.btn-drawer-success:hover:not(:disabled) { background: #059669; }
.btn-drawer-ghost { background: #f8fafc; color: #1e293b; border-color: #e2e8f0; }
.btn-drawer-ghost:hover:not(:disabled) { background: #fff; border-color: #cbd5e1; }
.btn-drawer-danger { background: #fff; color: #e11d48; border-color: #fecdd3; }
.btn-drawer-danger:hover:not(:disabled) { background: #fff1f2; }
.btn-drawer-danger-solid { background: #dc2626; color: #fff; border-color: #dc2626; }
.btn-drawer-danger-solid:hover:not(:disabled) { background: #b91c1c; border-color: #b91c1c; }
.batal-modal { display: flex; flex-direction: column; gap: 14px; }
.batal-desc { margin: 0; font-size: 13px; line-height: 1.5; color: #4b5563; }
.batal-desc strong { color: #111827; font-weight: 600; }
.btn-drawer-action:disabled { opacity: 0.5; cursor: not-allowed; }

.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.form-label { font-size: 0.8rem; font-weight: 600; color: #334155; }
.req { color: #dc2626; }
.form-input { height: 36px; padding: 0 10px; border: 1px solid #e2e8f0; border-radius: 10px; font-size: 0.82rem; color: #0f172a; background: #fff; outline: none; width: 100%; min-width: 0; transition: all 140ms ease; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.15); }
.form-input:disabled { background: #f8fafc; color: #64748b; }
.form-input.is-invalid { border-color: #ef4444; }
.form-input.is-invalid:focus { border-color: #dc2626; box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.15); }
.pg-notes { height: auto; padding: 8px 10px; resize: vertical; font-family: inherit; }
.field-error { font-size: 0.74rem; line-height: 1.35; color: #dc2626; }
.field-warn { display: block; font-size: 0.72rem; line-height: 1.35; color: #b45309; white-space: normal; text-align: right; }
.field-hint { font-size: 12px; color: #6b7280; }
.surat-nomor { margin: 2px 0 0; font-size: 13px; color: #334155; }
/* Ikon PDF di daftar dan drawer. */
.clean-products-table th.col-dok, .col-dok { width: 1%; text-align: center; white-space: nowrap; cursor: default; }
.dok-icons { display: inline-flex; gap: 6px; }
.dok-btn { width: 32px; height: 32px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; cursor: pointer; transition: all 140ms ease; }
.dok-btn .pi { font-size: 0.95rem; }
.dok-btn.pdf { color: #dc2626; }
.dok-btn.pdf:hover:not(:disabled) { background: #fef2f2; border-color: #fecaca; }
.dok-btn:disabled { color: #cbd5e1; background: #f8fafc; cursor: not-allowed; }
.dok-drawer-actions { display: flex; gap: 8px; flex-shrink: 0; }
.dok-pdf { color: #dc2626; }
.surat-nomor-form { display: grid; grid-template-columns: minmax(0, 420px) auto; gap: 10px; align-items: start; margin-top: 10px; }
.surat-nomor-form .btn-drawer-action { margin-top: 23px; }
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 14px; }
.form-grid.three { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.span-2 { grid-column: span 2; }
.locked-amount { display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 12px; border-radius: 10px; background: #f8fafc; border: 1px solid #e2e8f0; font-size: 0.82rem; font-weight: 600; color: #0f172a; }
.locked-amount .pi { font-size: 0.72rem; color: #94a3b8; }
.info-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 18px; margin: 0; padding: 14px 16px; border: 1px solid #e5e7eb; border-radius: 12px; }
.info-grid dt { font-size: 12px; color: #6b7280; }
.info-grid dd { margin: 2px 0 0; font-size: 13.5px; font-weight: 600; color: #111827; white-space: pre-line; }

/* Popup pengajuan */
.pjd-modal { display: flex; flex-direction: column; gap: 22px; }
.seg { display: inline-flex; align-self: flex-start; gap: 2px; padding: 3px; border-radius: 10px; background: #f3f4f6; border: 1px solid #e5e7eb; }
.seg-btn { border: none; background: transparent; color: #475569; font-size: 0.8rem; font-weight: 600; padding: 7px 12px; border-radius: 8px; cursor: pointer; }
.seg-btn.active { background: #0b2144; color: #fff; }
.peserta-row { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1fr) minmax(120px, 0.6fr) 32px; gap: 10px; align-items: start; }
.peserta-row .icon-btn { margin-top: 26px; }
.usulan-field { grid-column: 1 / -1; max-width: 320px; }
.usulan-hint { display: block; margin-bottom: 6px; }
.peserta-block { display: flex; flex-direction: column; gap: 6px; border: 1px solid #e2e8f0; border-radius: 12px; padding: 10px 12px; }
.peserta-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.add-wrap { display: flex; gap: 8px; flex-wrap: wrap; }
.add-row { align-self: flex-start; display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 12px; border: 1px dashed #bfdbfe; border-radius: 10px; background: #fff; color: #034693; font-size: 0.78rem; font-weight: 700; cursor: pointer; }
.add-row .pi { font-size: 0.7rem; }
.add-row:hover { background: #eff6ff; }
.icon-btn { width: 30px; height: 30px; border: none; background: none; color: #94a3b8; cursor: pointer; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center; }
.icon-btn .pi { font-size: 0.75rem; }
.icon-btn:hover:not(:disabled) { background: #fff1f2; color: #e11d48; }
.icon-btn:disabled { opacity: 0.35; cursor: not-allowed; }
.vol-cell { display: inline-flex; align-items: center; gap: 6px; }
.vol-input { width: 74px; text-align: right; }
.bukti-input { min-width: 150px; }
.money-cell { display: flex; align-items: center; min-width: 0; }
.money-cell.end { justify-content: flex-end; margin-left: auto; min-width: 150px; max-width: 170px; }
.usulan-badge { align-self: flex-start; margin-top: 4px; padding: 2px 8px; border-radius: 999px; background: #ecfdf5; color: #047857; font-size: 0.75rem; font-weight: 600; }
.money-cell.invalid :deep(.currency-input-wrap) { border-color: #ef4444; }
.money-cell :deep(.currency-input-wrap) { min-height: 34px; border-radius: 10px; }
.money-cell :deep(.currency-prefix) { padding: 0 8px; font-size: 12px; font-weight: 600; }
.money-cell :deep(.currency-field) { min-height: 32px; padding: 4px 10px; font-size: 13px; font-weight: 600; text-align: right; font-variant-numeric: tabular-nums; }
.revisi-toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 0.8rem; font-weight: 600; color: #034693; cursor: pointer; white-space: nowrap; }
.total-box { display: flex; flex-direction: column; }
.total-box strong { font-size: 1.1rem; font-weight: 800; color: #0f172a; font-variant-numeric: tabular-nums; }
/* Isi popup punya padding bawah 24px: footer ditarik ke tepi bawah supaya isian tidak kelihatan di bawahnya. */

/* Form ringkas staff, upload peserta luar, dan susun rincian Manajer Unit */
.form-grid.four { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.peserta-group { display: flex; flex-direction: column; gap: 8px; }
.group-label { font-size: 0.72rem; font-weight: 700; color: #64748b; text-transform: uppercase; letter-spacing: 0.04em; }
.peserta-row.pmo { grid-template-columns: minmax(0, 2.4fr) minmax(0, 1fr) minmax(120px, 0.6fr) 32px; }
.kelas-nanti { color: #94a3b8; font-size: 13px; }
.excel-modal { display: flex; flex-direction: column; gap: 14px; }
.excel-pick { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px; align-items: end; }
.excel-pick .btn-drawer-action { margin-bottom: 22px; }
.row-muted td { color: #9ca3af; }
.jabatan-static { display: flex; align-items: center; min-height: 42px; color: #4b5563; font-size: 14px; }
#pj-peserta-head:focus { outline: none; }
.add-sep { width: 1px; height: 22px; background: #e2e8f0; align-self: center; margin: 0 4px; }
.add-row.solid { border-style: solid; }
.add-row:disabled { opacity: 0.6; cursor: progress; }
.field-hint.ok { color: #047857; }
.jenis-hint { margin-top: -6px; }
.err-list { margin: 4px 0 0; padding-left: 18px; }
.foot-note { display: inline-flex; align-items: center; gap: 6px; max-width: 440px; font-size: 0.76rem; color: #64748b; }
.note-box.info { display: flex; align-items: flex-start; gap: 8px; background: #eff6ff; color: #1e3a8a; border: 1px solid #dbeafe; }
.note-box.info .pi { margin-top: 3px; font-size: 0.8rem; }
.kelas-list { display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border: 1px solid #e2e8f0; border-radius: 12px; background: #f8fafc; }
.kelas-row { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 12px; align-items: center; }
.kelas-nama { display: flex; flex-direction: column; min-width: 0; }
.peserta-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; border: 1px solid #e2e8f0; border-radius: 12px; }
.peserta-list li { display: flex; flex-direction: column; gap: 2px; padding: 10px 14px; border-bottom: 1px solid #f1f5f9; font-size: 0.85rem; }
.peserta-list li:last-child { border-bottom: none; }

@media (max-width: 1200px) {
  .kpi-metric-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 768px) {
  .kpi-metric-row { grid-template-columns: 1fr; gap: 12px; }
  .search-wrap { flex-basis: 100%; min-width: 0; }
  .poital-card { padding: 14px; }
  .range-pills { max-width: 100%; overflow-x: auto; flex-wrap: nowrap; }
  .range-btn { flex: none; height: 36px; }
  .pgd-page :deep(.state-box) { margin: 0; padding: 16px; gap: 10px; overflow-wrap: anywhere; }
  .header-actions button { justify-content: center; }
  .header-actions .primary-btn:nth-child(3) { grid-column: 1/-1; }
  .form-grid, .form-grid.three, .form-grid.four, .info-grid, .compare-bar { grid-template-columns: 1fr; }
  .peserta-row.pmo, .kelas-row { grid-template-columns: 1fr; }
  .span-2 { grid-column: auto; }
  .drawer-kpi-grid.four { grid-template-columns: 1fr 1fr; }
  .peserta-row { grid-template-columns: 1fr; }
  .stage-track { grid-template-columns: repeat(3, minmax(0, 1fr)); row-gap: 12px; }
  .stage-track li::before { display: none; }
}

/* ---------------- Halaman pengajuan dan detail ---------------- */
.crumb-back { align-self: flex-start; display: inline-flex; align-items: center; gap: 6px; margin: 0 0 2px -10px; padding: 6px 10px; border: none; border-radius: 8px; background: transparent; color: #034693; font-size: 0.84rem; font-weight: 600; cursor: pointer; transition: background 140ms ease; }
.crumb-back:hover:not(:disabled) { background: #eff6ff; }
.crumb-back:disabled { opacity: 0.5; cursor: not-allowed; }
.pjd-memuat { display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 240px; color: #64748b; font-size: 0.9rem; }
.pjd-kosong { align-items: center; padding: 48px 24px; text-align: center; color: #475569; }
.pjd-kosong .pi { font-size: 1.6rem; color: #94a3b8; }
.pjd-kosong p { margin: 0; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }

/* Kartu dasar halaman form dan detail. */
.pf-card, .pd-card { display: flex; flex-direction: column; gap: 16px; padding: 22px 24px; border: 1px solid #e6ebf2; border-radius: 18px; background: #fff; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04); }

/* ---------- Form pengajuan: kartu per bagian, ringkasan dan tombol menempel di kanan ---------- */
.pf-head { display: flex; flex-direction: column; gap: 2px; margin-bottom: 4px; }
.pf-head .page-title { margin: 0; }
.pf-layout { display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: 20px; align-items: start; }
.pf-main { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.pf-card-head { display: flex; align-items: center; gap: 12px; }
.pf-card-head h2 { margin: 0; font-size: 1rem; font-weight: 700; color: #0f172a; }
.pf-ikon { flex-shrink: 0; width: 36px; height: 36px; border-radius: 11px; display: inline-flex; align-items: center; justify-content: center; background: #eef4ff; color: #034693; }
.pf-ikon .pi { font-size: 0.95rem; }
.pf-ujung { margin-left: auto; }
.pf-jumlah { min-width: 24px; height: 22px; padding: 0 8px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; background: #eef4ff; color: #034693; font-size: 0.75rem; font-weight: 700; }
.pf-opsi-label { margin-left: auto; padding: 3px 10px; border-radius: 999px; background: #f1f5f9; color: #64748b; font-size: 0.72rem; font-weight: 600; }
.pf-opsi { font-size: 0.75rem; font-weight: 500; color: #94a3b8; }
.pf-catatan { margin: -6px 0 0; display: flex; align-items: flex-start; gap: 6px; font-size: 0.8rem; color: #64748b; }
.pf-catatan .pi { margin-top: 2px; font-size: 0.8rem; color: #034693; }
.pf-card .form-input { height: 40px; }
.pf-card .pg-notes { height: auto; min-height: 64px; }
/* Peserta: judul kolom sekali per kelompok, baris seperti tabel. */
.pf-grup { display: flex; flex-direction: column; gap: 2px; }
.pf-grup-kepala, .pf-baris { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1.3fr) minmax(0, 1fr) 140px 32px; gap: 10px; align-items: start; }
.pf-grup-kepala.pmo, .pf-baris.pmo { grid-template-columns: minmax(0, 2fr) minmax(0, 1.2fr) 110px 32px; }
.pf-grup-kepala { padding: 0 8px 4px; font-size: 0.7rem; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: #94a3b8; }
.pf-baris { padding: 8px; border-radius: 12px; transition: background 140ms ease; }
.pf-baris:hover { background: #f8fafc; }
.pf-baris .icon-btn { margin-top: 5px; }
.pf-statis { display: flex; align-items: center; min-height: 40px; font-size: 0.85rem; color: #475569; }
.pf-tambah { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-top: 4px; border-top: 1px dashed #e6ebf2; padding-top: 14px; }
.pf-side { position: sticky; top: 16px; }
.pf-ringkasan { gap: 14px; }
.ringkas-judul { margin: 0; font-size: 0.95rem; font-weight: 700; color: #0f172a; }
.ringkas-list { margin: 0; display: flex; flex-direction: column; gap: 12px; }
.ringkas-list > div { display: flex; flex-direction: column; gap: 3px; padding-bottom: 12px; border-bottom: 1px dashed #e6ebf2; }
.ringkas-list > div:last-child { padding-bottom: 0; border-bottom: none; }
.ringkas-list dt { font-size: 0.7rem; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: #94a3b8; }
.ringkas-list dd { margin: 0; display: flex; flex-direction: column; gap: 2px; font-size: 0.86rem; font-weight: 600; color: #0f172a; }
.ringkas-list dd.kosong { font-weight: 500; color: #94a3b8; }
.ringkas-sub { font-size: 0.76rem; font-weight: 500; color: #64748b; }
.pf-tombol { display: flex; flex-direction: column; gap: 8px; }
.pf-tombol .btn-drawer-action { justify-content: center; width: 100%; padding: 11px 16px; }
.pf-kecil { margin: 0; text-align: center; font-size: 0.74rem; color: #94a3b8; }

/* ---------- Detail: bersih sesuai DropX Admin (DESIGN.md), tipografi Geist, tanpa ornamen AI slop ---------- */
.pd { display: flex; flex-direction: column; gap: 18px; }
.pd-head-bar { display: flex; align-items: flex-end; justify-content: space-between; gap: 20px; flex-wrap: wrap; padding-bottom: 16px; border-bottom: 1px solid #e5e7eb; }
.pd-head-left { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.pd-header-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.pd-nomor { font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12.5px; font-weight: 500; color: #034693; }
.pd-surat-tag { font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; color: #6b7280; }
.pd-judul { margin: 2px 0 0; font-size: 22px; font-weight: 600; line-height: 1.25; letter-spacing: -0.025em; color: #111827; }
.pd-judul span { font-weight: 400; color: #6b7280; }
.pd-meta-line { margin: 2px 0 0; font-size: 13.5px; color: #6b7280; line-height: 1.45; }

.pd-head-total { display: flex; flex-direction: column; align-items: flex-end; gap: 1px; flex-shrink: 0; }
.pd-head-total-label { font-size: 12px; font-weight: 500; color: #6b7280; }
.pd-head-total-val { font-size: 24px; font-weight: 700; line-height: 1.15; letter-spacing: -0.025em; font-variant-numeric: tabular-nums; color: #111827; }
.pd-head-total-sub { font-size: 12px; color: #6b7280; }
.pd-lock-note { margin: 0; padding: 11px 16px; border: 1px solid #e5e7eb; border-radius: 10px; background: #fff; font-size: 13px; color: #6b7280; }

.pd-grid { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 18px; align-items: start; }
.pd-utama, .pd-samping { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.pd-samping { position: sticky; top: 16px; }
.pd-card { display: flex; flex-direction: column; gap: 12px; padding: 18px 20px; border: 1px solid #e5e7eb; border-radius: 12px; background: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.pd-card-flush { padding: 0; gap: 0; overflow: hidden; }
.pd-flush-head { padding: 15px 20px; border-bottom: 1px solid #f3f4f6; }
.pd-flush-pad { padding: 14px 20px; }
.pd-flush-body { display: flex; flex-direction: column; gap: 12px; padding: 14px 20px; border-top: 1px solid #f3f4f6; }
.pd-side-body { padding: 14px 20px 18px; }
.pd-card-flush .pd-selisih { margin: 0; border-radius: 0; border: none; border-top: 1px solid #e5e7eb; background: #fafafa; padding: 13px 20px; }
.pd-head-sub { margin: 2px 0 0; font-size: 12px; color: #6b7280; }
.pd-muted-meta { font-size: 12px; font-weight: 500; color: #6b7280; }

/* 3 Dokumen Pengusulan: hairline grid datar tanpa kotak ikon warna-warni */
.pd-usul-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
.pd-usul-item { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 20px; border: none; border-right: 1px solid #f3f4f6; background: #fff; text-align: left; cursor: pointer; transition: background 120ms ease; min-width: 0; }
.pd-usul-item:last-child { border-right: none; }
.pd-usul-item:hover { background: #f9fafb; }
.pd-usul-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.pd-usul-text strong { font-size: 13.5px; font-weight: 500; color: #111827; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pd-usul-item:hover .pd-usul-text strong { color: #034693; }
.pd-usul-text small { font-size: 12px; color: #6b7280; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pd-pdf-tag { flex-shrink: 0; padding: 2px 7px; border: 1px solid #e5e7eb; border-radius: 6px; background: #fafafa; font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10.5px; font-weight: 600; color: #6b7280; transition: border-color 120ms ease, color 120ms ease; }
.pd-usul-item:hover .pd-pdf-tag { border-color: #034693; color: #034693; background: #fff; }

.pd-wait-bar { margin: 0; padding: 13px 18px; border: 1px solid #e5e7eb; border-radius: 12px; background: #fff; font-size: 13px; color: #4b5563; }

/* Ringkasan penyelesaian finansial datar di kaki tabel */
.pd-settle-bar { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; padding: 13px 20px; border-top: 1px solid #e5e7eb; background: #fafafa; }
.pd-settle-left { display: flex; flex-direction: column; gap: 1px; }
.pd-settle-label { font-size: 13px; font-weight: 500; color: #111827; }
.pd-settle-left small { font-size: 12px; color: #6b7280; }
.pd-settle-val { font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; color: #111827; }

.pd-card-kepala { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.pd-card-judul { margin: 0; font-size: 14.5px; font-weight: 600; letter-spacing: -0.015em; color: #111827; }
.pd-kerja { border-color: #93c5fd; }
.pd-selisih { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 16px; border-radius: 9px; background: #fafafa; border: 1px solid #e5e7eb; font-size: 13px; font-weight: 500; color: #374151; }
.pd-selisih strong { font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; color: #034693; }
.pd-kosong-kecil { margin: 0; font-size: 13px; color: #9ca3af; }
.pd-tautan { padding: 0; border: none; background: none; color: #034693; font-size: 12.5px; font-weight: 500; cursor: pointer; }
.pd-tautan:hover { text-decoration: underline; }

/* Rekap angka akuntansi di atas sidebar kanan */
.pd-ledger { margin: 0; padding: 14px 20px; border-bottom: 1px solid #f3f4f6; background: #fafafa; display: flex; flex-direction: column; gap: 8px; }
.pd-ledger > div { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
.pd-ledger dt { font-size: 12.5px; color: #6b7280; }
.pd-ledger dd { margin: 0; font-size: 13.5px; font-weight: 500; font-variant-numeric: tabular-nums; color: #111827; text-align: right; }
.pd-ledger dd.strong { font-weight: 600; }
.pd-ledger dd.redup { font-weight: 400; color: #9ca3af; }

.pd-ket { margin: 0; display: flex; flex-direction: column; }
.pd-ket > div { display: flex; flex-direction: column; gap: 2px; padding: 10px 0; border-bottom: 1px solid #f3f4f6; }
.pd-ket > div:first-child { padding-top: 0; }
.pd-ket > div:last-child { padding-bottom: 0; border-bottom: none; }
.pd-ket dt { font-size: 12px; font-weight: 500; color: #6b7280; }
.pd-ket dd { margin: 0; font-size: 13px; font-weight: 400; line-height: 1.5; color: #111827; white-space: pre-line; }
.pd-ket dd.pd-redup { color: #9ca3af; }
.pd-ket dd.pd-mono { font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12.5px; font-weight: 500; }
.pd-sub-line { display: block; margin-top: 1px; font-size: 12px; color: #6b7280; font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); }
.pd-nomor-form { display: flex; align-items: flex-start; gap: 6px; margin-top: 4px; }
.pd-nomor-form .field { flex: 1; }
.pd-nomor-form .form-input { height: 34px; border-radius: 7px; font-size: 12.5px; }
.pd-nomor-form .btn-drawer-action { height: 34px; padding: 0 12px; border-radius: 7px; font-size: 12.5px; font-weight: 500; }

/* Tabel rincian biaya sesuai DESIGN.md */
.pd-tabel th { font-size: 12px; font-weight: 500; letter-spacing: 0; text-transform: none; color: #6b7280; background: #fafafa; padding: 10px 20px; border-bottom: 1px solid #e5e7eb; }
.pd-tabel td { padding: 11px 20px; font-size: 13.5px; color: #111827; border-bottom: 1px solid #f3f4f6; }
.pd-tabel .cell-main { font-weight: 400; color: #111827; }
.pd-tabel .strong { font-weight: 600; color: #111827; }
.pd-grup-baris td { padding: 9px 20px; border-bottom: 1px solid #e5e7eb; background: #f9fafb; }
.pd-grup-inner { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.pd-grup-inner strong { font-size: 13px; font-weight: 600; color: #111827; }
.pd-grup-inner .cell-sub { font-size: 12px; color: #6b7280; }
.pd-total-row td { padding: 12px 20px; border-top: 1px solid #e5e7eb; border-bottom: none; background: #fff; font-size: 13.5px; font-weight: 600; color: #111827; }
.pd-sifat { display: inline-block; margin-top: 2px; font-size: 11.5px; color: #6b7280; }

/* Daftar peserta (sebelum rincian dibuka) */
.pd-orang-list { list-style: none; margin: 0; padding: 0; }
.pd-orang-list li { display: flex; align-items: center; gap: 12px; padding: 12px 20px; border-bottom: 1px solid #f3f4f6; flex-wrap: wrap; }
.pd-orang-list li:last-child { border-bottom: none; }
.pd-orang-no { flex-shrink: 0; width: 20px; font-size: 12px; font-weight: 500; color: #9ca3af; font-variant-numeric: tabular-nums; }
.pd-orang-info { flex: 1; display: flex; flex-direction: column; min-width: 0; }
.pd-orang-info strong { font-size: 13.5px; font-weight: 500; color: #111827; }

/* Riwayat minimalis tanpa efek pendar */
.pd-riwayat-list { list-style: none; margin: 0; padding: 16px 20px 18px; display: flex; flex-direction: column; gap: 14px; }
.pd-riwayat-list li { position: relative; display: flex; gap: 10px; align-items: flex-start; }
.pd-riwayat-list li:not(:last-child)::before { content: ''; position: absolute; left: 3px; top: 16px; bottom: -18px; width: 1px; background: #e5e7eb; }
.pd-riwayat-dot { flex-shrink: 0; width: 7px; height: 7px; border-radius: 50%; margin-top: 6px; background: #9ca3af; }
.pd-riwayat-dot.ok { background: #10b981; }
.pd-riwayat-dot.warn { background: #f59e0b; }
.pd-riwayat-dot.bad { background: #ef4444; }
.pd-riwayat-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.pd-riwayat-text { font-size: 12.5px; line-height: 1.45; color: #111827; }
.pd-riwayat-meta { font-size: 11.5px; color: #6b7280; }

.pd-aksi { position: sticky; bottom: 0; z-index: 5; padding: 12px 20px; border: 1px solid #e5e7eb; border-bottom: none; border-radius: 12px 12px 0 0; background: rgba(255, 255, 255, 0.96); backdrop-filter: blur(8px); box-shadow: 0 -8px 20px -16px rgba(15, 23, 42, 0.16); }

@media (max-width: 1160px) {
  .pf-layout, .pd-grid { grid-template-columns: minmax(0, 1fr); }
  .pf-side, .pd-samping { position: static; }
}
@media (max-width: 820px) {
  .pd-usul-grid { grid-template-columns: 1fr; }
  .pd-usul-item { border-right: none; border-bottom: 1px solid #f3f4f6; }
  .pd-usul-item:last-child { border-bottom: none; }
  .pd-head-total { align-items: flex-start; }
}
@media (max-width: 768px) {
  .pf-card, .pd-card:not(.pd-card-flush) { padding: 14px; }
  .pf-grup-kepala { display: none; }
  .pf-baris, .pf-baris.pmo { grid-template-columns: minmax(0, 1fr) 32px; }
  .pf-baris > .field, .pf-baris > .pf-statis { grid-column: 1; }
}
</style>
