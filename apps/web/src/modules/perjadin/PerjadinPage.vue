<script setup lang="ts">
/**
 * Perjalanan Dinas (alur di docs/usulan/flow-honorarium-perjadin.drawio halaman 2).
 * Staff Unit mengajukan tujuan, tanggal, keperluan, peserta (pegawai PMO, pegawai UT di luar PMO, atau dari luar UT lewat
 * Excel di popup), pos DRAUK, dan cara bayar.
 * Manager Unit memilih moda dan menyusun rincian biaya dari SBM Peraturan Rektor UT No. 62 Tahun 2026 saat menyetujui.
 * Manager Keuangan lalu GM PMO menyetujui (boleh mengubah langsung, tercatat di riwayat) atau menolak (kembali ke staff).
 * Pengaju baru melihat moda, rincian, dan total setelah disahkan GM PMO. Bendahara mencairkan uang muka,
 * pelaksana mengirim SPJ, Bendahara mengecek dan menyelesaikan.
 */
import { ref, computed, watch, onMounted } from 'vue';
import Drawer from 'primevue/drawer';
import { useSorot } from '../../composables/useSorot';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError, downloadApiBlob } from '../../services/api';
import { formatRupiah, formatDate, formatDateTime } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';
import AlertBanner from '../../components/AlertBanner.vue';
import StateBanner from '../../components/StateBanner.vue';
import CurrencyInput from '../../components/CurrencyInput.vue';
import TablePagination from '../../components/TablePagination.vue';
import SearchSelect, { type SearchOption } from '../../components/SearchSelect.vue';
import { unitName } from '../../utils/unitName';
import LampiranPanel from '../../components/LampiranPanel.vue';

/** Kelas Peraturan Rektor 62/2026 (eselon/golongan). Pegawai PMO selalu IV. */
type Kelas = 'IA' | 'IB' | 'IC' | 'IIA' | 'IIB' | 'IIC' | 'III' | 'IV';
/** PMO: Master Karyawan. UT: pegawai UT di luar PMO (instansi = unit UT). LUAR: dari luar UT. */
type KategoriPeserta = 'PMO' | 'UT' | 'LUAR';
const KATEGORI_LABEL: Record<KategoriPeserta, string> = { PMO: 'pegawai PMO', UT: 'pegawai UT', LUAR: 'luar UT' };
interface Peserta { id: string; employeeId: string | null; nama: string; instansi: string | null; jabatan: string | null; kelas: Kelas; kelasLabel: string; kategori: KategoriPeserta; pihakLuar: boolean; usulanTransport: string | null }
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
  /** Kosong sampai Manager Unit menyusun rincian, atau disembunyikan dari pengaju sebelum disahkan. */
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
  rejectNote: string | null;
  rejectedByName: string | null;
  advanceRef: string | null;
  advancePaidAt: string | null;
  spjReport: string | null;
  spjReturnNote: string | null;
  settleRef: string | null;
  settledAt: string | null;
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
    canSettle: boolean;
  };
  logs?: Log[];
  fundProblems?: string[];
  /** Dana yang masih bisa dipakai perjadin ini, untuk penyetuju. */
  dana?: { unit: number; pos: number } | null;
  bendahara?: { today: string; accounts: Bank[]; problems: string[]; uangMuka: number; realisasi: number; advance: number; selisih: number } | null;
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
  DIAJUKAN: { label: 'Menunggu Manager Unit', tone: 'tone-warn' },
  MENUNGGU_KEUANGAN: { label: 'Menunggu Manager Keuangan', tone: 'tone-warn' },
  MENUNGGU_GM: { label: 'Menunggu GM PMO', tone: 'tone-warn' },
  MENUNGGU_PENCAIRAN: { label: 'Menunggu Pencairan', tone: 'tone-warn' },
  BERJALAN: { label: 'Berjalan', tone: 'tone-info' },
  SPJ_DIAJUKAN: { label: 'SPJ Diajukan', tone: 'tone-warn' },
  SPJ_DIKEMBALIKAN: { label: 'SPJ Dikembalikan', tone: 'tone-info' },
  SELESAI: { label: 'Selesai', tone: 'tone-ok' },
  DITOLAK: { label: 'Ditolak', tone: 'tone-bad' },
};
// Urutan tahap, sama dengan STAGES di API (perjadin/routes.ts).
const STAGES = [
  { label: 'Pengajuan', actor: 'Staff Unit' },
  { label: 'Susun Rincian', actor: 'Manager Unit' },
  { label: 'Pemeriksaan', actor: 'Manager Keuangan' },
  { label: 'Pengesahan', actor: 'GM PMO' },
  { label: 'Pencairan', actor: 'Bendahara' },
  { label: 'Berangkat dan SPJ', actor: 'Pelaksana' },
  { label: 'Cek SPJ', actor: 'Bendahara' },
];
const FILTERS: { key: string; label: string; statuses: string[] }[] = [
  { key: 'all', label: 'Semua', statuses: [] },
  { key: 'draft', label: 'Draft dan Ditolak', statuses: ['DRAFT', 'DITOLAK'] },
  { key: 'setuju', label: 'Persetujuan', statuses: ['DIAJUKAN', 'MENUNGGU_KEUANGAN', 'MENUNGGU_GM'] },
  { key: 'cair', label: 'Menunggu Pencairan', statuses: ['MENUNGGU_PENCAIRAN'] },
  { key: 'spj', label: 'Berjalan dan SPJ', statuses: ['BERJALAN', 'SPJ_DIAJUKAN', 'SPJ_DIKEMBALIKAN'] },
  { key: 'done', label: 'Selesai', statuses: ['SELESAI'] },
];
const MODA_LABEL: Record<string, string> = { PESAWAT: 'Pesawat', KERETA: 'Kereta api', DARAT: 'Transport darat', KENDARAAN_DINAS: 'Kendaraan dinas' };
/** Komponen tanpa tarif SBM yang boleh diajukan tanpa alasan, sama dengan tarif.ts di API. */
const TANPA_TARIF_BOLEH = ['TIKET_KERETA', 'TRANSPORT_DARAT'];
/** Provinsi yang dekat dengan UT Pusat: tujuan darat SBM ikut disarankan sebagai kota tujuan. */
const PROVINSI_DARAT = ['DKI JAKARTA', 'BANTEN', 'JAWA BARAT', 'JAWA TENGAH', 'DI YOGYAKARTA', 'LAMPUNG'];
const MAX_PESERTA = 30;

const auth = useAuthStore();
const canCreate = computed(() => auth.hasPermission('costrequest:create'));

// Lampiran (notulen 22 Des 2026): bukti transfer dari Bendahara ke pelaksana, dan dokumen SPJ dari pengaju.
const LAMPIRAN_BUKTI = [{ value: 'BUKTI_TRANSFER', label: 'Bukti transfer' }];
const LAMPIRAN_SPJ = [{ value: 'SPJ_DOC', label: 'Dokumen SPJ' }];
const STATUS_BUKTI = ['MENUNGGU_PENCAIRAN', 'BERJALAN', 'SPJ_DIAJUKAN', 'SPJ_DIKEMBALIKAN', 'SELESAI'];
const STATUS_SPJ = ['BERJALAN', 'SPJ_DIAJUKAN', 'SPJ_DIKEMBALIKAN', 'SELESAI'];
const bisaUnggahBukti = computed(
  () => auth.hasPermission('procurement:finalize') && ['MENUNGGU_PENCAIRAN', 'BERJALAN', 'SPJ_DIAJUKAN', 'SPJ_DIKEMBALIKAN'].includes(detail.value?.status ?? '')
);
/** Sebelum dicairkan, bagian bukti transfer hanya untuk Bendahara. */
const tampilBukti = computed(() => {
  const st = detail.value?.status ?? '';
  return STATUS_BUKTI.includes(st) && (st !== 'MENUNGGU_PENCAIRAN' || bisaUnggahBukti.value);
});

const loading = ref(true);
const errorMsg = ref('');
const notice = ref('');
const rows = ref<Perjadin[]>([]);
const statusFilter = ref('all');
const search = ref('');

const errMsg = (err: unknown, fallback: string) => (err instanceof ApiClientError ? err.message : fallback);
const inFilter = (r: Perjadin, key: string) => {
  const f = FILTERS.find((x) => x.key === key);
  return !f || f.statuses.length === 0 || f.statuses.includes(r.status);
};
const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  return rows.value.filter(
    (r) =>
      inFilter(r, statusFilter.value) &&
      (!q || [r.docNumber, r.kotaTujuan, r.provinsi, r.keperluan, r.createdByName, ...r.peserta.map((p) => p.nama)].some((v) => v.toLowerCase().includes(q)))
  );
});
const page = ref(1);
const pageSize = ref(15);
const paged = computed(() => filtered.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value));
watch([statusFilter, search], () => (page.value = 1));
const countFor = (k: string) => rows.value.filter((r) => inFilter(r, k)).length;
const giliranSaya = (r: Perjadin) => r.actions.canUnitDecide || r.actions.canFmDecide || r.actions.canGmDecide || r.actions.canCair || r.actions.canSettle || r.actions.canSpj;
const sumOf = (list: Perjadin[]) => list.reduce((t, r) => t + (r.totalAmount ?? 0), 0);
const kpi = computed(() => {
  const all = rows.value;
  const saya = all.filter(giliranSaya);
  const proses = all.filter((r) => !['DRAFT', 'DITOLAK', 'SELESAI'].includes(r.status));
  const done = all.filter((r) => r.status === 'SELESAI');
  const fix = all.filter((r) => r.status === 'DRAFT' || r.status === 'DITOLAK');
  return {
    saya: { count: saya.length, amount: sumOf(saya) },
    proses: { count: proses.length, amount: sumOf(proses), tersembunyi: proses.filter((r) => r.biayaTersembunyi).length },
    done: { count: done.length, amount: done.reduce((t, r) => t + r.realizedAmount, 0) },
    fix: { count: fix.length, ditolak: all.filter((r) => r.status === 'DITOLAK').length },
  };
});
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
  errorMsg.value = '';
  try {
    const res = await api.get<Perjadin[]>('/perjadin');
    rows.value = res.data ?? [];
  } catch (err) {
    errorMsg.value = errMsg(err, 'Gagal memuat perjalanan dinas.');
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
/** Tandai form sudah dicoba. Kalau masih ada pesan, fokus ke isian pertama yang salah dan kembalikan false. */
function tryForm(form: string, errs: Errs, order: [string, string][]) {
  triedForms.value = new Set(triedForms.value).add(form);
  const bad = order.find(([k]) => errs[k]);
  if (bad) {
    const el = document.getElementById(bad[1]);
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    (el?.querySelector('input') ?? el)?.focus();
  }
  return !bad;
}

// =====================================================================
// Data pendukung (dipakai form staff dan susun rincian Manager Unit)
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
  if (!batasTransport.value) return 'Kota ini belum punya batas atas transport di SBM. Nilainya ditentukan Manager Unit.';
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
  formError.value = '';
  uploadInfo.value = '';
  resetErrs();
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
    if (!existing) {
      const me = options.value?.pegawaiSaya ?? '';
      form.value.peserta = [{ key: kunci(), kategori: 'PMO', employeeId: me, nama: '', instansi: '', jabatan: '', usulanTransport: 0 }];
    }
    formOpen.value = true;
  } catch (err) {
    errorMsg.value = errMsg(err, 'Gagal memuat data pendukung.');
  }
}
function closeForm() {
  // Escape saat popup Excel terbuka hanya menutup popup itu, isian form tidak hilang.
  if (formBusy.value || excelOpen.value) return;
  formOpen.value = false;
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
  try {
    const res = editingId.value ? await api.put<Perjadin>(`/perjadin/${editingId.value}`, body) : await api.post<Perjadin>('/perjadin', body);
    saved = res.data!;
    editingId.value = saved.id;
    if (submit) await api.post<Perjadin>(`/perjadin/${saved.id}/submit`);
    notice.value = submit ? `${saved.docNumber} sudah diajukan. Manager Unit menyusun rincian biayanya.` : `${saved.docNumber} tersimpan sebagai draft.`;
    formOpen.value = false;
    await load();
  } catch (err) {
    // Kalau draf sudah tersimpan tapi Ajukan ditolak, popup tetap terbuka dan pesan dari server ditampilkan.
    formError.value = saved ? `Draf ${saved.docNumber} tersimpan, tapi belum bisa diajukan. ${errMsg(err, '')}` : errMsg(err, 'Gagal menyimpan pengajuan.');
    if (saved) await load();
  } finally {
    formBusy.value = false;
  }
}

// =====================================================================
// Detail (drawer)
// =====================================================================
const detailOpen = ref(false);
const detail = ref<Perjadin | null>(null);
const detailError = ref('');
const busy = ref(false);
const note = ref('');
// Ubah rincian oleh Manager Keuangan / GM PMO: volume, nilai, atau hapus.
const revisiOn = ref(false);
const revisi = ref<Record<string, { volume: number; hargaSatuan: number; hapus: boolean }>>({});
const revisiAlasan = ref('');
const spj = ref<{ laporan: string; items: Record<string, { realisasi: number; buktiRef: string }> }>({ laporan: '', items: {} });
const bayar = ref({ bankAccountId: '', tanggal: '', ref: '' });

const canDecide = computed(() => Boolean(detail.value && (detail.value.actions.canUnitDecide || detail.value.actions.canFmDecide || detail.value.actions.canGmDecide)));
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
const hasAction = computed(() => (detail.value ? Object.values(detail.value.actions).some(Boolean) : false));
const perluBankCair = computed(() => detail.value?.actions.canCair && detail.value.caraBayar === 'UANG_MUKA');
const perluBankSelesai = computed(() => Boolean(detail.value?.actions.canSettle && (detail.value.bendahara?.selisih ?? 0) !== 0));
const bankPilihan = computed<SearchOption[]>(() =>
  (detail.value?.bendahara?.accounts ?? []).map((a) => ({ value: a.id, label: `${a.bankName} ${a.accountNumberMasked}`, sub: a.accountHolder }))
);
const pesertaSub = (p: Peserta, kelasLuar = true) => [p.jabatan, p.instansi, !p.pihakLuar || kelasLuar ? p.kelasLabel : null, p.pihakLuar ? KATEGORI_LABEL[p.kategori] : null].filter(Boolean).join(' · ');

// ---------------- Susun rincian oleh Manager Unit ----------------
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
      // Usulan transport pengaju (dalam kota) jadi nilai awal transport darat. Manager Unit tetap bisa mengubahnya.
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
    laporan: p.spjReport ?? '',
    items: Object.fromEntries(p.items.map((i) => [i.id, { realisasi: i.realisasi ?? i.total, buktiRef: i.buktiRef ?? '' }])),
  };
  const b = p.bendahara;
  bayar.value = { bankAccountId: b?.accounts.length === 1 ? b.accounts[0].id : '', tanggal: b?.today ?? '', ref: '' };
  if (p.actions.canUnitDecide) resetSusun(p);
}

async function openDetail(id: string) {
  tandai(id);
  detailError.value = '';
  try {
    const res = await api.get<Perjadin>(`/perjadin/${id}`);
    const p = res.data ?? null;
    // Manager Unit butuh daftar bandara dan kelas untuk menyusun rincian.
    if (p?.actions.canUnitDecide && !options.value) await ambilOptions();
    detail.value = p;
    if (p) resetDetailState(p);
    detailOpen.value = true;
  } catch (err) {
    errorMsg.value = errMsg(err, 'Gagal membuka perjalanan dinas.');
  }
}

async function jalankan(path: string, body: object, pesan: string) {
  if (!detail.value) return;
  detailError.value = '';
  busy.value = true;
  try {
    await api.post(`/perjadin/${detail.value.id}/${path}`, body);
    notice.value = pesan;
    detailOpen.value = false;
    await load();
  } catch (err) {
    detailError.value = errMsg(err, 'Aksi gagal.');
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
    return jalankan(path, body, `${p.docNumber} disetujui dengan total ${formatRupiah(susunTotal.value)} dan diteruskan ke Manager Keuangan.`);
  }
  const order: [string, string][] = [['revItems', 'pj-rev-head'], ...p.items.map((i): [string, string] => [`rev-${i.id}`, `pj-rev-${i.id}`]), ['revAlasan', 'pj-rev-alasan']];
  if (!tryForm('setuju', revisiErrors.value, order)) return;
  if (revisiOn.value && revisiBerubah.value) {
    const items = p.items.filter((i) => !revisi.value[i.id]?.hapus).map((i) => ({ id: i.id, volume: Number(revisi.value[i.id].volume), hargaSatuan: uang(revisi.value[i.id].hargaSatuan) }));
    body.revisi = { items, alasan: revisiAlasan.value.trim() };
  }
  const lanjut = p.actions.canGmDecide ? 'disahkan, dana jadi komitmen, dan diteruskan ke Bendahara' : 'disetujui dan diteruskan ke GM PMO';
  return jalankan(path, body, `${p.docNumber} ${lanjut}${body.revisi ? ' dengan perubahan rincian' : ''}.`);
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
  if (spj.value.laporan.trim().length < 20) e.laporan = 'Tulis laporan hasil perjalanan, minimal 20 karakter.';
  for (const i of p.items) {
    const s = spj.value.items[i.id];
    if (!s) continue;
    if (Number(s.realisasi) > i.total) e[`spj-${i.id}`] = `Maksimal ${formatRupiah(i.total)} (yang disahkan).`;
    else if (i.sifat === 'AT_COST' && Number(s.realisasi) > 0 && s.buktiRef.trim().length < 3) e[`bukti-${i.id}`] = 'Isi nomor bukti (e-ticket, invoice, kuitansi).';
  }
  return e;
});
const spjErr = (k: string) => errShown('spj', spjErrors.value, k);

function kirimSpj() {
  const p = detail.value;
  if (!p) return;
  const order: [string, string][] = [...p.items.flatMap((i): [string, string][] => [[`spj-${i.id}`, `pj-spj-${i.id}`], [`bukti-${i.id}`, `pj-bukti-${i.id}`]]), ['laporan', 'pj-laporan']];
  if (!tryForm('spj', spjErrors.value, order)) return;
  const items = p.items.map((i) => ({ id: i.id, realisasi: uang(spj.value.items[i.id]?.realisasi ?? 0), buktiRef: spj.value.items[i.id]?.buktiRef.trim() || undefined }));
  return jalankan('spj', { laporan: spj.value.laporan.trim(), items }, `SPJ ${p.docNumber} dikirim ke Bendahara.`);
}

function kembalikanSpj() {
  const p = detail.value;
  if (!p) return;
  triedForms.value = new Set(triedForms.value).add('kembalikan');
  if (note.value.trim().length < 5) return document.getElementById('pj-note')?.focus();
  return jalankan('spj-kembalikan', { note: note.value.trim() }, `SPJ ${p.docNumber} dikembalikan ke ${p.createdByName}.`);
}

function selesaikan() {
  const p = detail.value;
  if (!p || !tryForm('bayar', bayarErrors.value, BAYAR_ORDER)) return;
  const body = { tanggal: bayar.value.tanggal, ...(perluBankSelesai.value ? { bankAccountId: bayar.value.bankAccountId, ref: bayar.value.ref.trim() } : {}) };
  return jalankan('selesaikan', body, `${p.docNumber} selesai. Realisasi dicatat ke pos DRAUK dan jurnal dibuat.`);
}

async function hapus() {
  const p = detail.value;
  if (!p || !window.confirm(`Hapus ${p.docNumber}?`)) return;
  busy.value = true;
  try {
    await api.delete(`/perjadin/${p.id}`);
    notice.value = `${p.docNumber} sudah dihapus.`;
    detailOpen.value = false;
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
  detailOpen.value = false;
  openForm(p);
}

const { sorotId, tandai, tampilkan } = useSorot();
onMounted(async () => {
  await load();
  await tampilkan({
    terlihat: () => filtered.value.some((r) => r.id === sorotId.value),
    tampilkanSemua: () => {
      statusFilter.value = 'all';
      search.value = '';
    },
  });
  if (sorotId.value) {
    // Baris yang disorot bisa ada di halaman lain: pindah ke halamannya.
    const idx = filtered.value.findIndex((r) => r.id === sorotId.value);
    if (idx >= 0) page.value = Math.floor(idx / pageSize.value) + 1;
    openDetail(sorotId.value);
  }
});
</script>

<template>
  <div class="pgd-page">
    <section class="overview-header">
      <div>
        <h1 class="page-title">Perjalanan Dinas</h1>
        <p class="page-subtitle">Pengajuan perjalanan dinas dan SPJ. Rincian biaya mengikuti SBM Rektor 62/2026.</p>
      </div>
      <div class="header-actions">
        <button type="button" class="ghost-btn" :disabled="loading" @click="load">
          <i class="pi pi-refresh" :class="{ 'pi-spin': loading }"></i>
          Muat Ulang
        </button>
        <button v-if="canCreate" type="button" class="primary-btn" @click="openForm()">
          <i class="pi pi-plus"></i>
          Buat Pengajuan
        </button>
      </div>
    </section>

    <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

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
          <span class="kpi-label">Dalam Proses</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-clock"></i></span>
        </div>
        <template v-if="kpi.proses.count && kpi.proses.tersembunyi === kpi.proses.count">
          <div class="kpi-value">{{ kpi.proses.count }} perjalanan</div>
          <span class="kpi-foot">Total tampil setelah disahkan GM PMO</span>
        </template>
        <template v-else>
          <div class="kpi-value">{{ formatRupiah(kpi.proses.amount) }}</div>
          <span class="kpi-foot">{{ kpi.proses.count }} perjalanan belum selesai</span>
        </template>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Selesai</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-check-circle"></i></span>
        </div>
        <div class="kpi-value">{{ formatRupiah(kpi.done.amount) }}</div>
        <span class="kpi-foot">Realisasi {{ kpi.done.count }} perjalanan</span>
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
          <h2 class="card-title">Daftar Perjalanan Dinas</h2>
          <span class="count-chip">{{ filtered.length }} dari {{ rows.length }}</span>
        </div>
        <div class="search-wrap">
          <i class="pi pi-search search-ico"></i>
          <input v-model="search" type="search" class="search-input" maxlength="100" placeholder="Cari nomor, tujuan, atau peserta" aria-label="Cari perjalanan dinas" />
        </div>
      </div>

      <div class="range-pills" role="group" aria-label="Filter status">
        <button v-for="f in FILTERS" :key="f.key" type="button" class="range-btn" :class="{ active: statusFilter === f.key }" @click="statusFilter = f.key">
          {{ f.label }}
          <span class="range-count">{{ countFor(f.key) }}</span>
        </button>
      </div>

      <StateBanner v-if="loading" state="loading" title="Memuat Perjalanan Dinas" message="Mengambil daftar perjalanan dinas..." />
      <StateBanner
        v-else-if="filtered.length === 0"
        state="empty"
        :title="rows.length === 0 ? 'Belum Ada Perjalanan Dinas' : 'Tidak Ada yang Cocok'"
        :message="rows.length === 0 ? 'Staff Unit membuat pengajuan lewat tombol Buat Pengajuan.' : 'Coba pilih filter lain atau ubah kata kunci.'"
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
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in paged" :key="r.id" class="unit-row" :class="{ 'is-sorot': r.id === sorotId }" @click="openDetail(r.id)">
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
                <span v-else-if="!r.totalAmount && r.status !== 'SELESAI'" class="cell-sub">Belum disusun</span>
                <template v-else>
                  <strong>{{ formatRupiah(r.status === 'SELESAI' ? r.realizedAmount : r.totalAmount) }}</strong>
                  <div class="cell-sub">{{ r.status === 'SELESAI' ? 'realisasi' : r.caraBayar === 'UANG_MUKA' ? 'uang muka' : 'talangan' }}</div>
                </template>
              </td>
              <td><span class="tag" :class="STATUS[r.status]?.tone">{{ STATUS[r.status]?.label ?? r.status }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
      <TablePagination v-if="filtered.length" v-model:page="page" v-model:page-size="pageSize" :total-items="filtered.length" item-label="pengajuan" />
    </article>

    <!-- ============================== Buat / ubah pengajuan (popup) ============================== -->
    <ModalDialog :open="formOpen" :title="editingId ? 'Ubah Pengajuan Perjalanan Dinas' : 'Pengajuan Perjalanan Dinas Baru'" maxWidth="1040px" @close="closeForm">
      <div v-if="options" class="pjd-modal">
        <!-- 1. Tujuan dan tanggal -->
        <div class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <span class="step-no">1</span>
              <div>
                <h3>Tujuan dan Tanggal</h3>
              </div>
            </div>
          </div>
          <div class="seg" role="radiogroup" aria-label="Jenis perjalanan">
            <button type="button" class="seg-btn" :class="{ active: form.jenis === 'LUAR_KOTA' }" role="radio" :aria-checked="form.jenis === 'LUAR_KOTA'" @click="form.jenis = 'LUAR_KOTA'">Luar kota</button>
            <button type="button" class="seg-btn" :class="{ active: form.jenis === 'DALAM_KOTA' }" role="radio" :aria-checked="form.jenis === 'DALAM_KOTA'" @click="form.jenis = 'DALAM_KOTA'">Dalam kota</button>
          </div>
          <small v-if="form.jenis === 'DALAM_KOTA'" class="field-hint jenis-hint">Hanya untuk tugas lebih dari 8 jam. Kurang dari itu, ajukan lewat Pengajuan Cost.</small>
          <div class="form-grid four">
            <div class="field">
              <label class="form-label" for="pj-prov">Provinsi tujuan <span class="req">*</span></label>
              <SearchSelect id="pj-prov" v-model="form.provinsi" :options="provinsiPilihan" placeholder="Pilih provinsi" :invalid="Boolean(fErr('provinsi'))" @blur="touchKey('provinsi')" />
              <small v-if="fErr('provinsi')" class="field-error">{{ fErr('provinsi') }}</small>
            </div>
            <div class="field">
              <label class="form-label" for="pj-kota">Kota tujuan <span class="req">*</span></label>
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
              <label class="form-label" for="pj-tglb">Tanggal berangkat <span class="req">*</span></label>
              <input id="pj-tglb" v-model="form.tanggalBerangkat" type="date" class="form-input" :class="{ 'is-invalid': fErr('tglB') }" @blur="touchKey('tglB')" />
              <small v-if="fErr('tglB')" class="field-error">{{ fErr('tglB') }}</small>
            </div>
            <div class="field">
              <label class="form-label" for="pj-tglk">Tanggal kembali <span class="req">*</span></label>
              <input id="pj-tglk" v-model="form.tanggalKembali" type="date" class="form-input" :class="{ 'is-invalid': fErr('tglK') }" :min="form.tanggalBerangkat || undefined" @blur="touchKey('tglK')" />
              <small v-if="fErr('tglK')" class="field-error">{{ fErr('tglK') }}</small>
              <small v-else-if="lama" class="field-hint">{{ lama.hari }} hari{{ lama.malam ? `, ${lama.malam} malam` : '' }}</small>
            </div>
          </div>
          <div class="form-grid">
            <div class="field">
              <label class="form-label" for="pj-keperluan">Keperluan <span class="req">*</span></label>
              <textarea id="pj-keperluan" v-model="form.keperluan" class="form-input pg-notes" :class="{ 'is-invalid': fErr('keperluan') }" rows="2" maxlength="1000" placeholder="Contoh: Monitoring pelaksanaan kegiatan di UT Surabaya" @blur="touchKey('keperluan')" />
              <small v-if="fErr('keperluan')" class="field-error">{{ fErr('keperluan') }}</small>
            </div>
            <div class="field">
              <label class="form-label" for="pj-output">Hasil yang diharapkan</label>
              <textarea id="pj-output" v-model="form.output" class="form-input pg-notes" rows="2" maxlength="1000" placeholder="Opsional" />
            </div>
          </div>
        </div>

        <!-- 2. Peserta -->
        <div class="drawer-section">
          <div id="pj-peserta-head" class="section-header-custom" tabindex="-1">
            <div class="section-title-wrap">
              <span class="step-no">2</span>
              <div>
                <h3>Peserta ({{ form.peserta.length }})</h3>
                <p class="section-hint">Pegawai PMO, pegawai UT di luar PMO, atau dari luar UT.</p>
              </div>
            </div>
          </div>
          <small v-if="fErr('peserta')" class="field-error">{{ fErr('peserta') }}</small>
          <small v-if="usulanAktif" class="field-hint usulan-hint"><i class="pi pi-info-circle"></i> Dalam kota: boleh mengusulkan transport tiap peserta. {{ batasHint }}</small>

          <div v-if="pesertaPmo.length" class="peserta-group">
            <span class="group-label">Pegawai PMO</span>
            <div v-for="p in pesertaPmo" :key="p.key" class="peserta-row pmo">
              <div class="field">
                <label class="form-label" :for="`pj-peserta-${p.key}`">Pegawai <span class="req">*</span></label>
                <SearchSelect :id="`pj-peserta-${p.key}`" v-model="p.employeeId" :options="pegawaiPilihan(p)" placeholder="Cari nama pegawai" :invalid="Boolean(fErr(`peserta-${p.key}`))" @blur="touchKey(`peserta-${p.key}`)" />
                <small v-if="fErr(`peserta-${p.key}`)" class="field-error">{{ fErr(`peserta-${p.key}`) }}</small>
              </div>
              <div class="field">
                <span class="form-label">Jabatan</span>
                <span class="jabatan-static">{{ jabatanPegawai(p.employeeId) || '-' }}</span>
              </div>
              <div class="field">
                <span class="form-label">Kelas</span>
                <span class="jabatan-static" :title="`Semua pegawai PMO ${kelasPmoLabel} (PUTPK, Peraturan Rektor 62 hal. 11)`">{{ p.employeeId ? kelasPmoLabel : '-' }}</span>
              </div>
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
            <div v-if="pesertaGrup(g.kategori).length" class="peserta-group">
              <span class="group-label">{{ g.label }}</span>
              <div v-for="p in pesertaGrup(g.kategori)" :key="p.key" class="peserta-row">
                <div class="field">
                  <label class="form-label" :for="`pj-peserta-${p.key}`">Nama <span class="req">*</span></label>
                  <input :id="`pj-peserta-${p.key}`" v-model="p.nama" class="form-input" :class="{ 'is-invalid': fErr(`peserta-${p.key}`) }" maxlength="120" @blur="touchKey(`peserta-${p.key}`)" />
                  <small v-if="fErr(`peserta-${p.key}`)" class="field-error">{{ fErr(`peserta-${p.key}`) }}</small>
                </div>
                <div class="field">
                  <label class="form-label" :for="`pj-instansi-${p.key}`">{{ g.instansi }} <span class="req">*</span></label>
                  <input :id="`pj-instansi-${p.key}`" v-model="p.instansi" class="form-input" :class="{ 'is-invalid': fErr(`instansi-${p.key}`) }" maxlength="120" :placeholder="g.contoh" @blur="touchKey(`instansi-${p.key}`)" />
                  <small v-if="fErr(`instansi-${p.key}`)" class="field-error">{{ fErr(`instansi-${p.key}`) }}</small>
                </div>
                <div class="field">
                  <label class="form-label" :for="`pj-jab-${p.key}`">Jabatan</label>
                  <input :id="`pj-jab-${p.key}`" v-model="p.jabatan" class="form-input" maxlength="120" placeholder="Opsional" />
                </div>
                <div class="field">
                  <span class="form-label">Kelas</span>
                  <span class="jabatan-static kelas-nanti" title="Manager Unit memilih kelasnya sesuai eselon/golongan orang ini saat menyusun rincian.">Dipilih Manager Unit</span>
                </div>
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

          <div class="add-wrap">
            <button type="button" class="add-row" @click="tambahPeserta('PMO')"><i class="pi pi-plus"></i> Pegawai PMO</button>
            <button type="button" class="add-row" @click="tambahPeserta('UT')"><i class="pi pi-plus"></i> Pegawai UT</button>
            <button type="button" class="add-row" @click="tambahPeserta('LUAR')"><i class="pi pi-plus"></i> Luar UT</button>
            <span class="add-sep" aria-hidden="true"></span>
            <button type="button" class="add-row solid" @click="bukaExcel"><i class="pi pi-file-excel"></i> Unggah Excel luar UT</button>
          </div>
          <small v-if="uploadInfo" class="field-hint ok">{{ uploadInfo }}</small>
        </div>

        <!-- 3. Pembebanan dan pembayaran -->
        <div class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <span class="step-no">3</span>
              <div>
                <h3>Pos DRAUK dan Pembayaran</h3>
                              </div>
            </div>
          </div>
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
          <div class="seg" role="radiogroup" aria-label="Cara bayar">
            <button type="button" class="seg-btn" :class="{ active: form.caraBayar === 'UANG_MUKA' }" role="radio" :aria-checked="form.caraBayar === 'UANG_MUKA'" @click="form.caraBayar = 'UANG_MUKA'">Uang muka sebelum berangkat</button>
            <button type="button" class="seg-btn" :class="{ active: form.caraBayar === 'TALANGAN' }" role="radio" :aria-checked="form.caraBayar === 'TALANGAN'" @click="form.caraBayar = 'TALANGAN'">Talangan, diganti setelah SPJ</button>
          </div>
        </div>

        <div class="drawer-foot modal-foot">
          <AlertBanner v-if="formError" variant="danger" title="Gagal" :message="formError" @dismiss="formError = ''" />
          <div class="drawer-actions-bar">
            <span class="foot-note"><i class="pi pi-info-circle"></i> Rincian biaya disusun Manager Unit.</span>
            <span class="spacer"></span>
            <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="formBusy" @click="closeForm">Batal</button>
            <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="formBusy" @click="saveForm(false)"><i class="pi pi-save"></i> Simpan Draf</button>
            <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="formBusy" @click="saveForm(true)"><i class="pi pi-send"></i> Simpan dan Ajukan</button>
          </div>
        </div>
      </div>
    </ModalDialog>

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

    <!-- ============================== Detail (drawer) ============================== -->
    <Drawer v-model:visible="detailOpen" position="right" :style="{ width: '1000px', maxWidth: '98vw' }" class="pjd-drawer">
      <template #header>
        <div v-if="detail" class="drawer-header-meta">
          <span class="doc-code-pill">{{ detail.docNumber }}</span>
          <span class="tag" :class="STATUS[detail.status]?.tone">{{ STATUS[detail.status]?.label ?? detail.status }}</span>
        </div>
      </template>

      <div v-if="detail" class="drawer-inner-content">
        <div class="drawer-hero-card">
          <h2 class="drawer-title">{{ detail.kotaTujuan }}, {{ judul(detail.provinsi) }}</h2>
          <div class="drawer-meta-list">
            <span class="meta-item"><i class="pi pi-calendar"></i> {{ tanggalRentang(detail) }} ({{ detail.hari }} hari{{ detail.malam ? `, ${detail.malam} malam` : '' }})</span>
            <span v-if="detail.moda" class="meta-item"><i class="pi pi-send"></i> {{ MODA_LABEL[detail.moda] }}{{ detail.bandaraTujuan ? ` ke ${judul(detail.bandaraTujuan)}` : '' }}</span>
            <span class="meta-item"><i class="pi pi-user"></i> Diajukan: <strong>{{ detail.createdByName }}</strong> · {{ $unit(detail.businessUnit) }}</span>
          </div>
        </div>

        <div class="drawer-section drawer-flow-card">
          <ol class="stage-track">
            <li v-for="(s, i) in STAGES" :key="s.label" :class="i < detail.stage ? 'st-done' : i === detail.stage ? 'st-current' : ''">
              <span class="st-dot"><i v-if="i < detail.stage" class="pi pi-check"></i><template v-else>{{ i + 1 }}</template></span>
              <span class="st-label">{{ s.label }}</span>
              <span class="st-actor">{{ s.actor }}</span>
            </li>
          </ol>
        </div>

        <p v-if="detail.biayaTersembunyi" class="note-box info">
          <i class="pi pi-lock"></i> Rincian biaya tampil setelah disahkan GM PMO.
        </p>
        <div v-else class="drawer-kpi-grid four">
          <div class="dropx-kpi-card mini kpi-grad-navy">
            <span class="kpi-label">{{ canSusun ? 'Total rincian' : 'Total disetujui' }}</span>
            <div class="kpi-value">{{ canSusun ? formatRupiah(susunTotal) : detail.totalAmount ? formatRupiah(detail.totalAmount) : 'Belum disusun' }}</div>
            <span class="kpi-foot">{{
              !canSusun && detail.submittedAmount && detail.submittedAmount !== detail.totalAmount ? `Disusun Manager Unit ${formatRupiah(detail.submittedAmount)}` : `${detail.peserta.length} peserta`
            }}</span>
          </div>
          <div class="dropx-kpi-card mini kpi-grad-amber">
            <span class="kpi-label">{{ detail.caraBayar === 'UANG_MUKA' ? 'Uang muka' : 'Talangan' }}</span>
            <div class="kpi-value">{{ formatRupiah(detail.advanceAmount) }}</div>
            <span class="kpi-foot">{{ detail.advancePaidAt ? `Dicatat ${formatDate(detail.advancePaidAt)}` : detail.caraBayar === 'UANG_MUKA' ? 'Belum dicairkan' : 'Ditalangi pelaksana' }}</span>
          </div>
          <div class="dropx-kpi-card mini kpi-grad-ocean">
            <span class="kpi-label">Realisasi SPJ</span>
            <div class="kpi-value">{{ formatRupiah(detail.status === 'SELESAI' ? detail.realizedAmount : detail.items.reduce((s, i) => s + (i.realisasi ?? 0), 0)) }}</div>
            <span class="kpi-foot">{{ detail.status === 'SELESAI' ? `Selesai ${formatDate(detail.settledAt)}` : detail.items.some((i) => i.realisasi !== null) ? 'Menunggu dicek' : 'Belum ada SPJ' }}</span>
          </div>
          <div class="dropx-kpi-card mini kpi-grad-emerald">
            <span class="kpi-label">Pos DRAUK</span>
            <div class="kpi-value kpi-value-text">{{ detail.budgetLine.description }}</div>
            <span class="kpi-foot">{{ detail.budget.docNumber }}</span>
          </div>
        </div>

        <p v-if="detail.status === 'DITOLAK' && detail.rejectNote" class="note-box bad"><strong>Ditolak {{ detail.rejectedByName }}:</strong> {{ detail.rejectNote }}</p>
        <p v-if="detail.status === 'SPJ_DIKEMBALIKAN' && detail.spjReturnNote" class="note-box bad"><strong>SPJ perlu dilengkapi:</strong> {{ detail.spjReturnNote }}</p>
        <div v-if="detail.fundProblems?.length" class="note-box bad">
          <strong>Dana belum cukup:</strong>
          <ul><li v-for="p in detail.fundProblems" :key="p">{{ p }}</li></ul>
        </div>

        <dl class="info-grid">
          <div class="span-2"><dt>Keperluan</dt><dd>{{ detail.keperluan }}</dd></div>
          <div v-if="detail.output" class="span-2"><dt>Hasil yang diharapkan</dt><dd>{{ detail.output }}</dd></div>
          <div v-if="detail.biayaTersembunyi" class="span-2"><dt>Pos DRAUK</dt><dd>{{ detail.budgetLine.description }} · {{ detail.budget.docNumber }}</dd></div>
          <div><dt>Cara bayar</dt><dd>{{ detail.caraBayar === 'UANG_MUKA' ? 'Uang muka sebelum berangkat' : 'Talangan, diganti setelah SPJ' }}</dd></div>
          <div><dt>Disetujui</dt><dd>{{ [detail.unitApprovedByName, detail.fmApprovedByName, detail.gmApprovedByName].filter(Boolean).join(', ') || '-' }}</dd></div>
          <div v-if="detail.alasanLebihPlafon && !canSusun" class="span-2"><dt>Alasan lebih plafon</dt><dd>{{ detail.alasanLebihPlafon }}</dd></div>
          <div v-if="detail.advanceRef"><dt>Bukti uang muka</dt><dd>{{ detail.advanceRef }}{{ detail.advanceBankAccount ? ` · ${detail.advanceBankAccount.bankName} ${detail.advanceBankAccount.accountNumberMasked}` : '' }}</dd></div>
          <div v-if="detail.settleRef"><dt>Bukti selisih</dt><dd>{{ detail.settleRef }}{{ detail.settleBankAccount ? ` · ${detail.settleBankAccount.bankName} ${detail.settleBankAccount.accountNumberMasked}` : '' }}</dd></div>
        </dl>

        <!-- Manager Unit: susun rincian biaya -->
        <div v-if="canSusun" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <span class="step-no">!</span>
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
        </div>

        <!-- Pengaju sebelum disahkan: hanya daftar peserta -->
        <div v-else-if="detail.biayaTersembunyi" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap"><i class="pi pi-users text-primary"></i><h3>Peserta ({{ detail.peserta.length }})</h3></div>
          </div>
          <ul class="peserta-list">
            <li v-for="p in detail.peserta" :key="p.id">
              <strong>{{ p.nama }}</strong>
              <span class="cell-sub">{{ pesertaSub(p, false) || 'Pegawai PMO' }}</span>
              <span v-if="p.usulanTransport" class="usulan-badge">Usulan transport {{ formatRupiah(Number(p.usulanTransport)) }} sekali jalan</span>
            </li>
          </ul>
        </div>

        <!-- Rincian per peserta -->
        <div v-else class="drawer-section">
          <div id="pj-rev-head" class="section-header-custom">
            <div class="section-title-wrap">
              <i class="pi pi-list text-primary"></i>
              <div>
                <h3>Rincian Biaya</h3>
                <p v-if="canDecide" class="section-hint">Ubah langsung tanpa balik ke staff. Tercatat di riwayat.</p>
                <p v-else-if="detail.actions.canSpj" class="section-hint">Isi realisasi, maksimal yang disahkan.</p>
                <p v-else-if="!detail.items.length" class="section-hint">Rincian biaya belum disusun Manager Unit.</p>
              </div>
            </div>
            <label v-if="canDecide && detail.items.length" class="revisi-toggle"><input v-model="revisiOn" type="checkbox" /> Ubah rincian</label>
          </div>
          <small v-if="revErr('revItems')" class="field-error">{{ revErr('revItems') }}</small>
          <div v-for="p in detail.peserta" :key="p.id" class="peserta-block">
            <div class="peserta-head">
              <strong>{{ p.nama }}</strong>
              <span class="cell-sub">{{ pesertaSub(p) }}</span>
            </div>
            <div v-if="pesertaItems(detail, p.id).length" class="table-wrap">
              <table class="drawer-table">
                <thead>
                  <tr>
                    <th>Komponen</th>
                    <th class="money-col">Volume</th>
                    <th class="money-col">Plafon SBM</th>
                    <th class="money-col">Nilai satuan</th>
                    <th class="money-col">Jumlah</th>
                    <th v-if="detail.actions.canSpj || detail.items.some((i) => i.realisasi !== null)" class="money-col">Realisasi</th>
                    <th v-if="detail.actions.canSpj || detail.items.some((i) => i.buktiRef)">Bukti</th>
                    <th v-if="revisiOn"></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="i in pesertaItems(detail, p.id)" :key="i.id" :class="{ 'row-hapus': revisiOn && revisi[i.id]?.hapus }">
                    <td>
                      <div class="cell-main">{{ i.uraian }}</div>
                      <div class="cell-sub">{{ i.sifat === 'AT_COST' ? 'At cost' : 'Lumsum' }}<template v-if="i.sumber"> · {{ i.sumber }}</template></div>
                    </td>
                    <td class="money-col">
                      <input v-if="revisiOn && !revisi[i.id].hapus" v-model.number="revisi[i.id].volume" type="number" min="0.5" step="0.5" class="form-input vol-input" :aria-label="`Volume ${i.uraian}`" />
                      <template v-else>{{ angka(i.volume) }} {{ i.satuan }}</template>
                    </td>
                    <td class="money-col cell-sub">{{ i.plafon !== null ? formatRupiah(i.plafon) : 'Tanpa tarif' }}</td>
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
                    <td v-else-if="detail.items.some((x) => x.realisasi !== null)" class="money-col">{{ i.realisasi !== null ? formatRupiah(i.realisasi) : '-' }}</td>
                    <td v-if="detail.actions.canSpj">
                      <input :id="`pj-bukti-${i.id}`" v-model="spj.items[i.id].buktiRef" class="form-input bukti-input" :class="{ 'is-invalid': spjErr(`bukti-${i.id}`) }" maxlength="120" :placeholder="i.sifat === 'AT_COST' ? 'No. tiket / invoice' : 'Opsional'" @blur="touchKey(`bukti-${i.id}`)" />
                      <small v-if="spjErr(`bukti-${i.id}`)" class="field-error">{{ spjErr(`bukti-${i.id}`) }}</small>
                    </td>
                    <td v-else-if="detail.items.some((x) => x.buktiRef)" class="cell-sub">{{ i.buktiRef ?? '-' }}</td>
                    <td v-if="revisiOn">
                      <button type="button" class="icon-btn" :aria-label="revisi[i.id].hapus ? `Batal hapus ${i.uraian}` : `Hapus ${i.uraian}`" @click="revisi[i.id].hapus = !revisi[i.id].hapus">
                        <i class="pi" :class="revisi[i.id].hapus ? 'pi-undo' : 'pi-trash'"></i>
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <template v-if="revisiOn">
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
          </template>
        </div>

        <!-- SPJ -->
        <div v-if="detail.actions.canSpj" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap"><span class="step-no">!</span><div><h3>Laporan SPJ</h3><p class="section-hint">Tiket dan hotel wajib nomor bukti. Simpan bukti asli untuk Bendahara.</p></div></div>
          </div>
          <div class="field">
            <label class="form-label" for="pj-laporan">Laporan hasil perjalanan <span class="req">*</span></label>
            <textarea id="pj-laporan" v-model="spj.laporan" class="form-input pg-notes" :class="{ 'is-invalid': spjErr('laporan') }" rows="3" maxlength="3000" @blur="touchKey('laporan')" />
            <small v-if="spjErr('laporan')" class="field-error">{{ spjErr('laporan') }}</small>
          </div>
          <div class="compare-bar ok">
            <div><span class="box-label">Disahkan</span><strong>{{ formatRupiah(detail.totalAmount ?? 0) }}</strong></div>
            <div><span class="box-label">Realisasi</span><strong>{{ formatRupiah(spjSum) }}</strong></div>
            <div v-if="detail.caraBayar === 'UANG_MUKA'"><span class="box-label">Sisa uang muka dikembalikan</span><strong>{{ formatRupiah(detail.advanceAmount - spjSum) }}</strong></div>
            <div v-else><span class="box-label">Diganti ke pelaksana</span><strong>{{ formatRupiah(spjSum) }}</strong></div>
          </div>
        </div>
        <dl v-else-if="detail.spjReport" class="info-grid">
          <div class="span-2"><dt>Laporan SPJ</dt><dd>{{ detail.spjReport }}</dd></div>
        </dl>

        <!-- Bendahara -->
        <div v-if="detail.bendahara && (detail.actions.canCair || detail.actions.canSettle)" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <span class="step-no">!</span>
              <div>
                <h3>{{ detail.actions.canCair ? (detail.caraBayar === 'UANG_MUKA' ? 'Catat Uang Muka' : 'Catat Talangan') : 'Selesaikan SPJ' }}</h3>
                <p class="section-hint">
                  <template v-if="detail.actions.canCair && detail.caraBayar === 'UANG_MUKA'">Transfer {{ formatRupiah(detail.bendahara.uangMuka) }} lewat bank di luar aplikasi, lalu catat di sini. Jurnal: Uang Muka Kegiatan (D), Bank (K).</template>
                  <template v-else-if="detail.actions.canCair">Pelaksana menalangi biaya. Cukup tandai, tanpa transfer. Biaya diganti setelah SPJ.</template>
                  <template v-else>Jurnal: beban perjadin (D) sebesar realisasi, Uang Muka (K), selisihnya lewat bank. Realisasi DRAUK bertambah.</template>
                </p>
              </div>
            </div>
          </div>
          <div v-if="detail.bendahara.problems.length" class="note-box bad"><ul><li v-for="p in detail.bendahara.problems" :key="p">{{ p }}</li></ul></div>
          <div v-if="detail.actions.canSettle" class="compare-bar" :class="detail.bendahara.selisih === 0 ? 'ok' : 'warn'">
            <div><span class="box-label">Uang muka</span><strong>{{ formatRupiah(detail.bendahara.advance) }}</strong></div>
            <div><span class="box-label">Realisasi SPJ</span><strong>{{ formatRupiah(detail.bendahara.realisasi) }}</strong></div>
            <div>
              <span class="box-label">{{ detail.bendahara.selisih > 0 ? 'Sisa dikembalikan pelaksana' : detail.bendahara.selisih < 0 ? (detail.bendahara.advance > 0 ? 'Kekurangan dibayar ke pelaksana' : 'Ganti talangan ke pelaksana') : 'Selisih' }}</span>
              <strong>{{ formatRupiah(Math.abs(detail.bendahara.selisih)) }}</strong>
            </div>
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
        </div>

        <!-- Riwayat -->
        <div v-if="tampilBukti" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <i class="pi pi-receipt text-primary"></i>
              <div>
                <h3>Bukti Transfer</h3>
                <p class="section-hint">{{ bisaUnggahBukti ? 'Unggah bukti transfer ke rekening pelaksana supaya staf bisa melihatnya. PDF atau gambar, paling besar 4 MB.' : 'Bukti transfer dari Bendahara ke rekening pelaksana.' }}</p>
              </div>
            </div>
          </div>
          <LampiranPanel :key="`bukti-${detail.id}-${detail.status}`" module="PERJADIN" :entity-id="detail.id" :document-types="LAMPIRAN_BUKTI" only-listed-types :can-upload="bisaUnggahBukti" />
        </div>

        <div v-if="STATUS_SPJ.includes(detail.status)" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <i class="pi pi-paperclip text-primary"></i>
              <div>
                <h3>Dokumen SPJ</h3>
                <p class="section-hint">{{ detail.actions.canSpj ? 'Unggah tiket, kuitansi hotel, daftar hadir, atau dokumen SPJ lain. PDF atau gambar, paling besar 4 MB.' : 'Dokumen SPJ yang diunggah pelaksana.' }}</p>
              </div>
            </div>
          </div>
          <LampiranPanel :key="`spj-${detail.id}-${detail.status}`" module="PERJADIN" :entity-id="detail.id" :document-types="LAMPIRAN_SPJ" only-listed-types :can-upload="detail.actions.canSpj" />
        </div>

        <div v-if="detail.logs?.length" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap"><i class="pi pi-history text-primary"></i><h3>Riwayat ({{ detail.logs.length }})</h3></div>
          </div>
          <ol class="history-list">
            <li v-for="h in detail.logs" :key="h.id">
              <span class="history-dot" :class="{ warn: h.aksi.startsWith('REVISI') || h.aksi.startsWith('DITOLAK') || h.aksi === 'SPJ_DIKEMBALIKAN' }"></span>
              <div>
                <div class="history-summary"><template v-if="h.aksi.startsWith('REVISI') && h.perubahan">Mengubah rincian: </template>{{ h.catatan }}</div>
                <ul v-if="h.perubahan?.rincian?.length" class="change-list">
                  <li v-for="(c, idx) in h.perubahan.rincian" :key="idx">
                    {{ c.peserta }} · {{ c.uraian }}:
                    <template v-if="c.sesudah">{{ angka(c.sebelum.volume) }} × {{ formatRupiah(c.sebelum.hargaSatuan) }} jadi {{ angka(c.sesudah.volume) }} × {{ formatRupiah(c.sesudah.hargaSatuan) }}</template>
                    <template v-else>dihapus ({{ formatRupiah(c.sebelum.total) }})</template>
                  </li>
                  <li v-if="h.perubahan.totalSebelum !== undefined">Total {{ formatRupiah(h.perubahan.totalSebelum) }} jadi {{ formatRupiah(h.perubahan.totalSesudah ?? 0) }}</li>
                </ul>
                <div class="cell-sub">{{ formatDateTime(h.createdAt) }} · {{ h.actorName }}</div>
              </div>
            </li>
          </ol>
        </div>
      </div>

      <template v-if="detail" #footer>
        <div class="drawer-foot">
          <AlertBanner v-if="detailError" variant="danger" title="Gagal" :message="detailError" @dismiss="detailError = ''" />
          <div v-if="canDecide || detail.actions.canSettle" class="field">
            <label class="form-label" for="pj-note">{{ canDecide ? 'Catatan (wajib kalau menolak, pengajuan kembali ke staff)' : 'Catatan untuk pelaksana (wajib kalau SPJ dikembalikan)' }}</label>
            <textarea id="pj-note" v-model="note" class="form-input pg-notes" :class="{ 'is-invalid': noteErr }" rows="2" maxlength="1000" />
            <small v-if="noteErr" class="field-error">{{ noteErr }}</small>
          </div>
          <div class="drawer-actions-bar">
            <template v-if="detail.actions.canEdit || detail.actions.canSubmit">
              <button v-if="detail.actions.canDelete" type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="hapus"><i class="pi pi-trash"></i> Hapus</button>
              <span class="spacer"></span>
              <button v-if="detail.actions.canEdit" type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="ubah"><i class="pi pi-pencil"></i> Ubah</button>
              <button v-if="detail.actions.canSubmit" type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy" @click="jalankan('submit', {}, `${detail.docNumber} sudah diajukan ke Manager Unit.`)">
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
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy" @click="cairkan"><i class="pi pi-check"></i> {{ detail.caraBayar === 'UANG_MUKA' ? 'Simpan Uang Muka' : 'Tandai Talangan' }}</button>
            </template>
            <template v-else-if="detail.actions.canSpj">
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy" @click="kirimSpj"><i class="pi pi-send"></i> Kirim SPJ</button>
            </template>
            <template v-else-if="detail.actions.canSettle">
              <button type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="kembalikanSpj"><i class="pi pi-replay"></i> Kembalikan SPJ</button>
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy" @click="selesaikan"><i class="pi pi-check"></i> Selesaikan</button>
            </template>
            <template v-if="detail.actions.canWithdraw">
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="jalankan('withdraw', {}, `${detail.docNumber} ditarik kembali jadi draft.`)"><i class="pi pi-undo"></i> Tarik Kembali</button>
            </template>
            <template v-if="!hasAction">
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-ghost" @click="detailOpen = false">Tutup</button>
            </template>
          </div>
        </div>
      </template>
    </Drawer>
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
.primary-btn:hover { background: #1e40af; }

.dropx-kpi-card { min-width: 0; }
.kpi-value { overflow-wrap: anywhere; }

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
.drawer-hero-card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 20px; padding: 18px 20px; display: flex; flex-direction: column; gap: 8px; }
.drawer-title { font-size: 1.35rem; font-weight: 800; color: #0f172a; margin: 0; line-height: 1.3; }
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
.modal-foot { position: sticky; bottom: -24px; z-index: 2; margin-bottom: -24px; padding-bottom: 24px; background: #fff; border-top: 1px solid #e2e8f0; padding-top: 12px; }

/* Form ringkas staff, upload peserta luar, dan susun rincian Manager Unit */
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
  .search-wrap { flex-basis: 100%; }
  .form-grid, .form-grid.three, .form-grid.four, .info-grid, .compare-bar { grid-template-columns: 1fr; }
  .peserta-row.pmo, .kelas-row { grid-template-columns: 1fr; }
  .span-2 { grid-column: auto; }
  .drawer-kpi-grid.four { grid-template-columns: 1fr 1fr; }
  .peserta-row { grid-template-columns: 1fr; }
  .stage-track { grid-template-columns: repeat(3, minmax(0, 1fr)); row-gap: 12px; }
  .stage-track li::before { display: none; }
}
</style>

<style>
/* Footer drawer Perjadin (drawer di-teleport ke body, jadi tidak bisa pakai scoped) */
.pjd-drawer .p-drawer-footer { padding: 14px 24px 18px; border-top: 1px solid #e2e8f0; background: #fff; box-shadow: 0 -8px 20px -16px rgba(15, 23, 42, 0.3); }
</style>
