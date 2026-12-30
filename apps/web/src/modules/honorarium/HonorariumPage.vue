<script setup lang="ts">
/**
 * Honorarium bulanan karyawan PMO (alur rapat 22 Des 2026).
 * Sekretariat KSU menyiapkan rekap absen dan bukti izin/sakit tanpa melihat nominal gaji, Bendahara memilih pos dan mengusulkan
 * gaji, Manajer Keuangan memverifikasi dan mengesahkan, GM PMO memberi ACC atau meminta koreksi ke Bendahara,
 * Bendahara membayar, lalu Pajak mencatat bukti PPh 21. Semua aturan dan izin dicek lagi di server.
 */
import { ref, computed, onMounted } from 'vue';
import { useSorot } from '../../composables/useSorot';
import { api, ApiClientError, fetchApiBlob } from '../../services/api';
import { useAuthStore } from '../../stores/auth';
import { formatRupiah, formatRupiahCompact, formatDateTime, formatDate } from '../../utils/format';
import { unitName } from '../../utils/unitName';
import Drawer from 'primevue/drawer';
import ModalDialog from '../../components/ModalDialog.vue';
import AlertBanner from '../../components/AlertBanner.vue';
import StateBanner from '../../components/StateBanner.vue';

interface Totals { totalGaji: number; totalPotongan: number; totalBruto: number; totalPph21: number; totalBpjsKaryawan: number; totalBpjsPmo: number; totalBersih: number }
/** BPJS Kesehatan (Kes) dan Ketenagakerjaan (TK) dipisah, bagian karyawan dan bagian PMO. */
interface BpjsSplit { totalBpjsKesKaryawan: number; totalBpjsTkKaryawan: number; totalBpjsKesPmo: number; totalBpjsTkPmo: number }
/** Nominal hanya dikirim server untuk bagian keuangan dan pemeriksa. Sekretariat KSU dan staf unit tidak menerimanya. */
interface Row extends Partial<Totals> {
  id: string;
  docNumber: string;
  periodYear: number;
  periodMonth: number;
  periodLabel: string;
  status: string;
  createdByName: string;
  createdAt: string;
  paidAt: string | null;
  jumlahKaryawan: number;
}
interface AbsenLine {
  id?: string;
  employeeId: string;
  nama: string;
  unitLabel: string;
  jabatan: string;
  noKontrak: string | null;
  kelompok: string;
  aturan: string;
  hariAktif: number;
  hariKerja: number;
  hadir: number;
  izin: number;
  sakit: number;
  cuti: number;
  alpa: number;
  scanTidakLengkap: number;
  telatMenit: number;
  potonganHari: number;
  catatan: string | null;
}
interface Line extends AbsenLine {
  gaji: number;
  potongan: number;
  bruto: number;
  pph21: number;
  pph21Diubah?: boolean;
  bpjsKaryawan: number;
  bpjsPmo: number;
  bpjsKesKaryawan: number;
  bpjsTkKaryawan: number;
  bpjsKesPmo: number;
  bpjsTkPmo: number;
  bersih: number;
}
interface Pos { id: string; unitCode: string; description: string; subActivity: string | null; accountCode: string; isBpjs: boolean; pagu: number; tersedia: number }
interface Combo {
  key: string;
  unitId: string | null;
  unitLabel: string;
  kelompok: string;
  kelompokLabel: string;
  jumlahOrang: number;
  bruto: number;
  bpjsPmo: number;
  saran: { honorLineId: string | null; bpjsLineId: string | null };
  pilihan: { honorLineId: string; bpjsLineId: string | null } | null;
}
interface Preview {
  periodLabel: string;
  parameter: { minHadir: number; pembagiHari: number };
  files: { fileName: string; rowCount: number }[];
  lines: AbsenLine[];
  errors: string[];
  unmatched: { nama: string; saranEmployeeId: string | null }[];
  employeeOptions: { id: string; fullName: string; unitLabel: string; jabatan: string; tanpaAbsen: boolean }[];
  warnings: string[];
}
interface Bukti { id: string; employeeId: string; nama: string | null; jenis: 'IZIN' | 'SAKIT'; fileName: string; mimeType: string; sizeBytes: number; uploadedByName: string; createdAt: string }
interface BankOption { id: string; code: string; bankName: string; accountNumberMasked: string; accountHolder: string; glAccountCode: string }
type Actions = Record<'canEdit' | 'canDelete' | 'canAjukan' | 'canBukti' | 'canUsulan' | 'canVerifikasi' | 'canSahkan' | 'canBayar' | 'canPajak', boolean>;
interface Detail extends Row, Partial<BpjsSplit> {
  lihatNominal: boolean;
  createdById: string;
  businessUnitId: string;
  submittedAt: string | null;
  revisiNote: string | null;
  revisiByName: string | null;
  usulanByName: string | null;
  mkApprovedByName: string | null;
  gmApprovedByName: string | null;
  pengesahanNo: string | null;
  paymentRef?: string | null;
  paidByName: string | null;
  pajakTanggalSetor?: string | null;
  pajakNtpn?: string | null;
  pajakBuktiPotong?: string | null;
  pajakByName: string | null;
  /** Untuk Sekretariat KSU baris hanya berisi rekap absen (AbsenLine). */
  lines: (Line & { id: string })[];
  absenFiles: { id: string; fileName: string; rowCount: number; uploadedByName: string; uploadedAt: string }[];
  bukti: Bukti[];
  logs: { id: string; aksi: string; label: string; actorName: string; actorRole: string; catatan: string | null; detail: Record<string, unknown> | null; createdAt: string }[];
  posBeban: { lineId: string; description: string; accountCode: string; unitCode: string; amount: number; tersedia: number }[];
  jurnal: { accountCode: string; description: string; debit: number; credit: number }[];
  problems: string[];
  accounts: BankOption[];
  usulan: { pos: Pos[]; kurang: string[]; combos: Combo[] } | null;
  today: string;
  payment: { journal: { journalNumber: string; status: string } | null; bank: { bankName: string; accountNumberMasked: string } | null } | null;
  actions: Actions;
}

const STAGES = [
  { status: 'DRAFT', label: 'Sekretariat KSU', actor: 'Rekap absen' },
  { status: 'MENUNGGU_USULAN', label: 'Bendahara', actor: 'Usulkan gaji' },
  { status: 'DIAJUKAN', label: 'Manajer Keuangan', actor: 'Verifikasi & sahkan' },
  { status: 'MENUNGGU_GM', label: 'GM PMO', actor: 'ACC' },
  { status: 'MENUNGGU_PEMBAYARAN', label: 'Bendahara', actor: 'Bayar' },
  { status: 'MENUNGGU_PAJAK', label: 'Pajak', actor: 'Bukti PPh 21' },
  { status: 'SELESAI', label: 'Selesai', actor: '' },
];
const STATUS_LABEL: Record<string, string> = {
  DRAFT: 'Draf rekap absen',
  DIREVISI: 'Dikembalikan ke Sekretariat KSU',
  MENUNGGU_USULAN: 'Menunggu usulan Bendahara',
  PERLU_KOREKSI: 'Perlu koreksi Bendahara',
  DIAJUKAN: 'Verifikasi Manajer Keuangan',
  MENUNGGU_GM: 'Menunggu ACC GM PMO',
  MENUNGGU_PEMBAYARAN: 'Menunggu pembayaran',
  MENUNGGU_PAJAK: 'Menunggu bukti PPh 21',
  SELESAI: 'Selesai',
};
const DIKEMBALIKAN = ['DIREVISI', 'PERLU_KOREKSI'];
const statusTone = (s: string) => (s === 'SELESAI' ? 'tone-ok' : DIKEMBALIKAN.includes(s) ? 'tone-bad' : s === 'DRAFT' ? 'tone-neutral' : 'tone-warn');
const stageIndex = (s: string) => (s === 'DIREVISI' ? 0 : s === 'PERLU_KOREKSI' ? 1 : Math.max(STAGES.findIndex((x) => x.status === s), 0));
const KELOMPOK: Record<string, string> = { GM_MANAGER: 'GM dan Manager', KARYAWAN: 'Karyawan PMO', PEGAWAI_UT: 'Pegawai UT' };
/** Angka tanpa "Rp", untuk keterangan kecil di bawah nominal supaya kolom tidak melebar. */
const angka = (v: number | string) => new Intl.NumberFormat('id-ID', { maximumFractionDigits: 0 }).format(Number(v) || 0);
const rupiah = (v: number | undefined) => formatRupiah(v ?? 0);
/** Ketidakhadiran yang ada isinya saja, misalnya "izin 1, telat 30 menit". */
function absenRingkas(l: AbsenLine) {
  const parts = ([['izin', l.izin], ['sakit', l.sakit], ['alpa', l.alpa], ['cuti', l.cuti]] as const).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`);
  if (l.scanTidakLengkap) parts.push(`scan tidak lengkap ${l.scanTidakLengkap}`);
  if (l.telatMenit) parts.push(`telat ${l.telatMenit} menit`);
  return parts.join(', ');
}
const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const FILTERS = [
  { key: 'proses', label: 'Dalam proses', test: (r: Row) => r.status !== 'SELESAI' },
  { key: 'selesai', label: 'Selesai', test: (r: Row) => r.status === 'SELESAI' },
  { key: 'all', label: 'Semua', test: () => true },
];
const errMsg = (err: unknown, fallback: string) => (err instanceof ApiClientError || err instanceof Error ? err.message : fallback);
const auth = useAuthStore();

const loading = ref(true);
const errorMsg = ref('');
const notice = ref('');
const rows = ref<Row[]>([]);
const canCreate = ref(false);
const lihatNominal = ref(false);
const statusFilter = ref('proses');
const search = ref('');

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  const f = FILTERS.find((x) => x.key === statusFilter.value)!;
  return rows.value.filter((r) => f.test(r) && (!q || [r.docNumber, r.periodLabel, r.createdByName].some((v) => v.toLowerCase().includes(q))));
});
const countFor = (k: string) => rows.value.filter(FILTERS.find((f) => f.key === k)!.test).length;
const kpi = computed(() => {
  const year = String(new Date().getFullYear());
  const paid = rows.value.filter((r) => r.paidAt && r.paidAt.startsWith(year));
  const proses = rows.value.filter((r) => r.status !== 'SELESAI');
  const sum = (list: Row[], k: keyof Totals) => list.reduce((s, r) => s + (r[k] ?? 0), 0);
  return {
    terakhir: rows.value[0] ?? null,
    proses: { count: proses.length, amount: sum(proses, 'totalBersih') },
    dibayar: { count: paid.length, amount: sum(paid, 'totalBersih') },
    pajak: sum(rows.value.filter((r) => r.status === 'MENUNGGU_PAJAK'), 'totalPph21'),
    dikembalikan: rows.value.filter((r) => r.status === 'DIREVISI').length,
  };
});

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.get<Row[]>('/honorarium');
    rows.value = res.data ?? [];
    canCreate.value = Boolean(res.meta?.canCreate);
    lihatNominal.value = Boolean(res.meta?.lihatNominal);
  } catch (err) {
    errorMsg.value = errMsg(err, 'Gagal memuat daftar honorarium.');
  } finally {
    loading.value = false;
  }
}

// ---------------- Berkas absen ----------------
interface UploadFile { fileName: string; contentBase64: string; size: number }
function readFiles(list: FileList | null): Promise<UploadFile[]> {
  const files = Array.from(list ?? []);
  return Promise.all(
    files.map(
      (f) =>
        new Promise<UploadFile>((resolve, reject) => {
          if (f.size > 1024 * 1024) return reject(new Error(`${f.name} lebih dari 1 MB.`));
          const reader = new FileReader();
          reader.onload = () => resolve({ fileName: f.name, size: f.size, contentBase64: String(reader.result).split(',')[1] ?? '' });
          reader.onerror = () => reject(new Error(`${f.name} tidak bisa dibaca.`));
          reader.readAsDataURL(f);
        })
    )
  );
}
function readDataUrl(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`${f.name} tidak bisa dibaca.`));
    reader.readAsDataURL(f);
  });
}

// ---------------- Buat rekap absen (Sekretariat KSU) ----------------
const createOpen = ref(false);
const createBusy = ref(false);
const createError = ref('');
const now = new Date();
const createForm = ref({ periodYear: now.getFullYear(), periodMonth: now.getMonth() + 1 });
const uploads = ref<UploadFile[]>([]);
const preview = ref<Preview | null>(null);
const years = computed(() => Array.from({ length: 4 }, (_, i) => now.getFullYear() - 1 + i));

function openCreate() {
  createError.value = '';
  resetErrs();
  uploads.value = [];
  preview.value = null;
  createOpen.value = true;
}
async function onPickFiles(e: Event, target: 'create' | 'edit') {
  const input = e.target as HTMLInputElement;
  try {
    const files = await readFiles(input.files);
    if (target === 'create') {
      uploads.value = files;
      preview.value = null;
    } else editUploads.value = files;
  } catch (err) {
    (target === 'create' ? createError : detailError).value = err instanceof Error ? err.message : 'File tidak bisa dibaca.';
  }
}
async function runPreview() {
  if (!uploads.value.length) return;
  createBusy.value = true;
  createError.value = '';
  try {
    const res = await api.post<Preview>('/honorarium/pratinjau', { ...createForm.value, files: uploads.value.map(({ fileName, contentBase64 }) => ({ fileName, contentBase64 })) });
    preview.value = res.data;
  } catch (err) {
    createError.value = errMsg(err, 'Gagal membaca file absen.');
  } finally {
    createBusy.value = false;
  }
}
const otherErrors = computed(() => (preview.value?.errors ?? []).filter((e) => !e.includes('belum cocok dengan Master Karyawan')));
const createChecks = computed(() => {
  if (!preview.value) return ['Unggah file absen lalu klik Baca Absen.'];
  const list: string[] = [];
  if (preview.value.unmatched.length) list.push('Cocokkan nama di absen dengan Master Karyawan dulu.');
  if (otherErrors.value.length) list.push('Perbaiki masalah di file absen dulu.');
  return list;
});
function closeCreate() {
  // Escape menutup popup cocokkan nama dulu, popup rekap tetap terbuka.
  if (matchOpen.value) return;
  createOpen.value = false;
}

// ---------------- Cocokkan nama absen ----------------
const matchOpen = ref(false);
const matchBusy = ref(false);
const matchError = ref('');
const matchPicks = ref<Record<string, string>>({});
const matchOptions = computed(() => {
  const all = preview.value?.employeeOptions ?? [];
  return { free: all.filter((e) => e.tanpaAbsen), used: all.filter((e) => !e.tanpaAbsen) };
});
const matchCount = computed(() => Object.values(matchPicks.value).filter(Boolean).length);
function openMatch() {
  matchError.value = '';
  matchPicks.value = Object.fromEntries((preview.value?.unmatched ?? []).map((u) => [u.nama, u.saranEmployeeId ?? '']));
  matchOpen.value = true;
}
async function saveMatch() {
  const pairs = Object.entries(matchPicks.value)
    .filter(([, id]) => id)
    .map(([absenName, employeeId]) => ({ employeeId, absenName }));
  if (!pairs.length) return;
  matchBusy.value = true;
  matchError.value = '';
  try {
    await api.post('/honorarium/karyawan/nama-absen', { pairs });
    matchOpen.value = false;
    await runPreview();
  } catch (err) {
    matchError.value = errMsg(err, 'Gagal menyimpan pasangan nama.');
  } finally {
    matchBusy.value = false;
  }
}

async function saveDraft() {
  triedForms.value = new Set(triedForms.value).add('create');
  if (!preview.value) {
    document.getElementById('hnr-file')?.focus();
    return;
  }
  if (createChecks.value.length) {
    document.querySelector<HTMLElement>('.hnr-create .note-box.bad')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    return;
  }
  createBusy.value = true;
  createError.value = '';
  try {
    const res = await api.post<Detail>('/honorarium', { ...createForm.value, files: uploads.value.map(({ fileName, contentBase64 }) => ({ fileName, contentBase64 })) });
    notice.value = `Draf ${res.data.docNumber} tersimpan. Unggah bukti izin atau sakit kalau ada, lalu kirim ke Bendahara.`;
    createOpen.value = false;
    await load();
    openDetail(res.data.id);
  } catch (err) {
    createError.value = errMsg(err, 'Gagal menyimpan draf.');
  } finally {
    createBusy.value = false;
  }
}

// ---------------- Detail ----------------
const detailOpen = ref(false);
const detail = ref<Detail | null>(null);
const detailError = ref('');
const busy = ref(false);
const note = ref('');
const pphEdits = ref<Record<string, number>>({});
const editUploads = ref<UploadFile[]>([]);
const picks = ref<Record<string, { honorLineId: string; bpjsLineId: string }>>({});
const payForm = ref({ bankAccountId: '', paidAt: '', paymentRef: '' });
const pajakForm = ref({ tanggalSetor: '', ntpn: '', nomorBuktiPotong: '' });
const pengesahanNo = ref('');
const buktiForm = ref<{ employeeId: string; jenis: 'IZIN' | 'SAKIT' }>({ employeeId: '', jenis: 'IZIN' });
const buktiFile = ref<File | null>(null);
const buktiInputKey = ref(0);
const absenView = ref<{ fileName: string; rows: Record<string, string | number>[] } | null>(null);
const absenFilter = ref('');

async function openDetail(id: string) {
  tandai(id);
  detailError.value = '';
  try {
    const res = await api.get<Detail>(`/honorarium/${id}`);
    buktiForm.value = { employeeId: '', jenis: 'IZIN' };
    setDetail(res.data);
    detailOpen.value = true;
  } catch (err) {
    errorMsg.value = errMsg(err, 'Gagal membuka honorarium.');
  }
}
function setDetail(d: Detail) {
  detail.value = d;
  note.value = '';
  editUploads.value = [];
  absenView.value = null;
  pphEdits.value = Object.fromEntries(d.lines.map((l) => [l.id, l.pph21]));
  // Pos: pilihan yang sudah tersimpan, kalau belum ada pakai saran sistem.
  picks.value = Object.fromEntries(
    (d.usulan?.combos ?? []).map((c) => {
      const p = c.pilihan;
      return [c.key, { honorLineId: p ? p.honorLineId : c.saran.honorLineId ?? '', bpjsLineId: p ? p.bpjsLineId ?? '' : c.bpjsPmo > 0 ? c.saran.bpjsLineId ?? '' : '' }];
    })
  );
  payForm.value = { bankAccountId: d.accounts.length === 1 ? d.accounts[0].id : '', paidAt: d.today, paymentRef: '' };
  pajakForm.value = { tanggalSetor: d.today, ntpn: '', nomorBuktiPotong: '' };
  pengesahanNo.value = '';
  // Karyawan dan jenis bukti dibiarkan supaya bisa mengunggah beberapa file berturut-turut. File dikosongkan.
  if (!d.lines.some((l) => l.employeeId === buktiForm.value.employeeId)) buktiForm.value.employeeId = '';
  buktiFile.value = null;
  buktiInputKey.value++;
  resetErrs();
}
async function send(method: 'post' | 'put', path: string, body: object, done: string, fallback = 'Gagal menyimpan.') {
  if (!detail.value) return;
  busy.value = true;
  detailError.value = '';
  try {
    const res = await api[method]<Detail>(`/honorarium/${detail.value.id}${path}`, body);
    setDetail(res.data);
    notice.value = done;
    await load();
  } catch (err) {
    detailError.value = errMsg(err, fallback);
  } finally {
    busy.value = false;
  }
}
const act = (path: string, body: object, done: string) => send('post', `/${path}`, body, done);
const withNote = () => (note.value.trim() ? { catatan: note.value.trim() } : {});
const doc = () => detail.value?.docNumber ?? '';

/** Mengembalikan wajib dengan alasan: pesan muncul di bawah kotak catatan dan kotaknya difokuskan. */
function cekCatatan() {
  triedForms.value = new Set(triedForms.value).add('catatan');
  if (note.value.trim().length >= 5) return true;
  document.getElementById('hnr-note')?.focus();
  return false;
}
const noteErr = computed(() => (triedForms.value.has('catatan') && note.value.trim().length < 5 ? 'Tulis alasannya, minimal 5 karakter.' : ''));

// Sekretariat KSU
function ajukan() {
  act('ajukan', {}, `Rekap absen ${doc()} dikirim ke Bendahara.`);
}
function hitungUlang() {
  send('put', '', editUploads.value.length ? { files: editUploads.value.map(({ fileName, contentBase64 }) => ({ fileName, contentBase64 })) } : {}, `Rekap ${doc()} dihitung ulang dengan data Master Karyawan terbaru.`, 'Gagal menghitung ulang.');
}
async function hapus() {
  const d = detail.value!;
  if (!window.confirm(`Hapus draf ${d.docNumber}? Bukti izin dan sakit ikut terhapus.`)) return;
  busy.value = true;
  try {
    await api.delete(`/honorarium/${d.id}`);
    notice.value = `Draf ${d.docNumber} dihapus.`;
    detailOpen.value = false;
    await load();
  } catch (err) {
    detailError.value = errMsg(err, 'Gagal menghapus draf.');
  } finally {
    busy.value = false;
  }
}

// Bukti izin dan sakit
const BUKTI_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
/** 3,5 MB: file dikirim sebagai base64 (sekitar 4/3 kali lebih besar) dan batas kiriman server 5 MB. */
const BUKTI_MAX_BYTES = 3.5 * 1024 * 1024;
const jenisLabel = (j: string) => (j === 'SAKIT' ? 'sakit' : 'izin');
const ukuran = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
/** Karyawan yang izin atau sakit di rekap tapi belum punya bukti untuk jenis itu. */
const buktiKurang = computed(() => {
  const d = detail.value;
  if (!d) return [];
  const ada = (id: string, jenis: string) => d.bukti.some((b) => b.employeeId === id && b.jenis === jenis);
  return d.lines.flatMap((l) => [
    ...(l.izin > 0 && !ada(l.employeeId, 'IZIN') ? [`${l.nama}: izin ${l.izin} hari`] : []),
    ...(l.sakit > 0 && !ada(l.employeeId, 'SAKIT') ? [`${l.nama}: sakit ${l.sakit} hari`] : []),
  ]);
});
/** Karyawan di pilihan bukti: yang izin atau sakit lebih dulu. */
const buktiOptions = computed(() => [...(detail.value?.lines ?? [])].sort((a, b) => Number(b.izin + b.sakit > 0) - Number(a.izin + a.sakit > 0) || a.nama.localeCompare(b.nama)));
const bisaBukaBukti = computed(() => Boolean(detail.value && (detail.value.lihatNominal || detail.value.createdById === auth.user?.id)));
const buktiErrors = computed<Errs>(() => {
  const e: Errs = {};
  if (!buktiForm.value.employeeId) e.bkEmp = 'Pilih karyawan.';
  const f = buktiFile.value;
  if (!f) e.bkFile = 'Pilih file bukti.';
  else if (!BUKTI_TYPES.includes(f.type)) e.bkFile = 'Gunakan file JPG, PNG, WebP, atau PDF.';
  else if (f.size > BUKTI_MAX_BYTES) e.bkFile = 'Ukuran file maksimal 3,5 MB.';
  return e;
});
const buktiErr = (k: string) => errShown('bukti', buktiErrors.value, k);
function onPickBukti(e: Event) {
  buktiFile.value = (e.target as HTMLInputElement).files?.[0] ?? null;
  touchKey('bkFile');
}
async function unggahBukti() {
  if (!tryForm('bukti', buktiErrors.value, [['bkEmp', 'hnr-bk-emp'], ['bkFile', 'hnr-bk-file']])) return;
  const d = detail.value!;
  const f = buktiFile.value!;
  const nama = d.lines.find((l) => l.employeeId === buktiForm.value.employeeId)?.nama ?? '';
  busy.value = true;
  detailError.value = '';
  try {
    const dataUrl = await readDataUrl(f);
    const res = await api.post<Detail>(`/honorarium/${d.id}/bukti`, { ...buktiForm.value, fileName: f.name, dataUrl });
    setDetail(res.data);
    notice.value = `Bukti ${jenisLabel(buktiForm.value.jenis)} ${nama} tersimpan.`;
  } catch (err) {
    detailError.value = errMsg(err, 'Gagal mengunggah bukti.');
  } finally {
    busy.value = false;
  }
}
async function lihatBukti(b: Bukti) {
  detailError.value = '';
  try {
    const { blob } = await fetchApiBlob(`/honorarium/${detail.value!.id}/bukti/${b.id}`);
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (err) {
    detailError.value = errMsg(err, 'Gagal membuka bukti.');
  }
}
async function hapusBukti(b: Bukti) {
  const d = detail.value!;
  if (!window.confirm(`Hapus bukti ${jenisLabel(b.jenis)} ${b.nama ?? ''} (${b.fileName})?`)) return;
  busy.value = true;
  detailError.value = '';
  try {
    const res = await api.delete<Detail>(`/honorarium/${d.id}/bukti/${b.id}`);
    setDetail(res.data);
    notice.value = `Bukti ${b.fileName} dihapus.`;
  } catch (err) {
    detailError.value = errMsg(err, 'Gagal menghapus bukti.');
  } finally {
    busy.value = false;
  }
}

// Bendahara: pos dan usulan
const honorPos = computed(() => detail.value?.usulan?.pos.filter((p) => !p.isBpjs) ?? []);
const bpjsPos = computed(() => detail.value?.usulan?.pos.filter((p) => p.isBpjs) ?? []);
const posLabel = (p: Pos) => `${unitName(p.unitCode)} · ${p.description} · sisa ${formatRupiah(p.tersedia)}`;
/** Kebutuhan per pos dari semua kombinasi, supaya pos yang dipakai bersama ikut dijumlah. */
const needPerPos = computed(() => {
  const m = new Map<string, number>();
  for (const c of detail.value?.usulan?.combos ?? []) {
    const p = picks.value[c.key];
    if (p?.honorLineId) m.set(p.honorLineId, (m.get(p.honorLineId) ?? 0) + c.bruto);
    if (p?.bpjsLineId && c.bpjsPmo > 0) m.set(p.bpjsLineId, (m.get(p.bpjsLineId) ?? 0) + c.bpjsPmo);
  }
  return m;
});
function sisaKurang(lineId: string | undefined, amount: number) {
  if (!lineId || !amount) return false;
  const p = detail.value?.usulan?.pos.find((x) => x.id === lineId);
  return Boolean(p && (needPerPos.value.get(lineId) ?? 0) > p.tersedia);
}
const posErrors = computed<Errs>(() => {
  const e: Errs = {};
  for (const c of detail.value?.usulan?.combos ?? []) {
    const p = picks.value[c.key];
    if (!p?.honorLineId) e[`honor-${c.key}`] = 'Pilih pos honorarium.';
    else if (sisaKurang(p.honorLineId, c.bruto)) e[`honor-${c.key}`] = 'Sisa pos tidak cukup. Pilih pos lain.';
    if (c.bpjsPmo > 0 && !p?.bpjsLineId) e[`bpjs-${c.key}`] = 'Pilih pos BPJS.';
    else if (c.bpjsPmo > 0 && sisaKurang(p?.bpjsLineId, c.bpjsPmo)) e[`bpjs-${c.key}`] = 'Sisa pos tidak cukup. Pilih pos lain.';
  }
  return e;
});
/** Sisa pos yang kurang langsung tampil. Pos yang belum dipilih tampil sesudah Usulkan diklik. */
const posErr = (k: string) => {
  const m = posErrors.value[k] ?? '';
  return m && (triedForms.value.has('usulkan') || m.startsWith('Sisa')) ? m : '';
};
const pembebananDipilih = () =>
  (detail.value?.usulan?.combos ?? [])
    .filter((c) => picks.value[c.key]?.honorLineId)
    .map((c) => ({ unitId: c.unitId, kelompok: c.kelompok, honorLineId: picks.value[c.key].honorLineId, bpjsLineId: picks.value[c.key].bpjsLineId || null }));
function simpanUsulan() {
  send('put', '/usulan', { pembebanan: pembebananDipilih() }, `Pos ${doc()} disimpan dan gaji dihitung ulang dengan Master Karyawan terbaru.`);
}
function usulkan() {
  const order = (detail.value?.usulan?.combos ?? []).flatMap((c): [string, string][] => [[`honor-${c.key}`, `hp-${c.key}`], [`bpjs-${c.key}`, `bp-${c.key}`]]);
  if (!tryForm('usulkan', posErrors.value, order)) return;
  act('usulkan', { pembebanan: pembebananDipilih(), ...withNote() }, `Usulan gaji ${doc()} dikirim ke Manajer Keuangan.`);
}
function kembalikanKeHrd() {
  if (!cekCatatan()) return;
  act('kembalikan', { catatan: note.value.trim() }, `${doc()} dikembalikan ke Sekretariat KSU.`);
}

// Manajer Keuangan, GM PMO, Bendahara bayar, Pajak
const pngErr = computed(() => {
  const v = pengesahanNo.value.trim();
  return triedForms.value.has('sahkan') && v && v.length < 3 ? 'Nomor pengesahan minimal 3 karakter.' : '';
});
function verifikasi(keputusan: 'REVISI' | 'SETUJUI') {
  const d = detail.value!;
  if (keputusan === 'REVISI') {
    if (!cekCatatan()) return;
    act('verifikasi', { keputusan, ...withNote() }, `${doc()} dikembalikan ke Bendahara untuk dikoreksi.`);
    return;
  }
  triedForms.value = new Set(triedForms.value).add('sahkan');
  const nomor = pengesahanNo.value.trim();
  if (nomor && nomor.length < 3) {
    document.getElementById('hnr-png')?.focus();
    return;
  }
  const pph21 = d.lines.filter((l) => pphEdits.value[l.id] !== l.pph21).map((l) => ({ lineId: l.id, pph21: String(pphEdits.value[l.id] ?? 0) }));
  act('verifikasi', { keputusan, ...withNote(), ...(nomor ? { nomor } : {}), ...(pph21.length ? { pph21 } : {}) }, `${doc()} disahkan. Dana dipesan, menunggu ACC GM PMO.`);
}
function sahkan(keputusan: 'SAHKAN' | 'KOREKSI') {
  if (keputusan === 'KOREKSI') {
    if (!cekCatatan()) return;
    act('sahkan', { keputusan, ...withNote() }, `${doc()} dikembalikan ke Bendahara untuk dikoreksi. Pesanan dana dilepas.`);
    return;
  }
  act('sahkan', { keputusan, ...withNote() }, `${doc()} di-ACC. Dana jadi komitmen, Bendahara bisa membayar.`);
}
function bayar() {
  if (!tryForm('bayar', payErrors.value, [['payBank', 'hnr-bank'], ['payTgl', 'hnr-paid'], ['payRef', 'hnr-ref']])) return;
  const d = detail.value!;
  act('bayar', { ...payForm.value, paymentRef: payForm.value.paymentRef.trim(), amount: (d.totalBersih ?? 0).toFixed(2), ...withNote() }, `Pembayaran ${doc()} dicatat. Realisasi DRAUK bertambah, jurnal diposting, dan tim Pajak diberi tahu.`);
}
function pajak() {
  if (!tryForm('pajak', pajakErrors.value, [['pjTgl', 'hnr-pj-tgl'], ['pjNtpn', 'hnr-pj-ntpn'], ['pjBp', 'hnr-pj-bp']])) return;
  act('pajak', { ...pajakForm.value, ntpn: pajakForm.value.ntpn.trim(), nomorBuktiPotong: pajakForm.value.nomorBuktiPotong.trim(), ...withNote() }, `${doc()} selesai. Bukti PPh 21 tercatat.`);
}
async function lihatAbsen(fileId: string) {
  const d = detail.value!;
  try {
    const res = await api.get<{ fileName: string; rows: Record<string, string | number>[] }>(`/honorarium/${d.id}/absen/${fileId}`);
    absenView.value = res.data;
    absenFilter.value = '';
  } catch (err) {
    detailError.value = errMsg(err, 'Gagal membuka file absen.');
  }
}
const absenRows = computed(() => {
  const q = absenFilter.value.trim().toLowerCase();
  return (absenView.value?.rows ?? []).filter((r) => !q || String(r.nama).toLowerCase().includes(q));
});

const pphTotalBaru = computed(() => (detail.value ? detail.value.lines.reduce((s, l) => s + Number(pphEdits.value[l.id] ?? l.pph21), 0) : 0));
// Pesan per isian: tampil di bawah isian sesudah isian ditinggalkan, atau sesudah tombolnya diklik.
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
  if (bad) document.getElementById(bad[1])?.focus();
  return !bad;
}
const payErrors = computed<Errs>(() => {
  const e: Errs = {};
  if (!payForm.value.bankAccountId) e.payBank = 'Pilih rekening sumber.';
  if (!payForm.value.paidAt) e.payTgl = 'Tanggal bayar wajib diisi.';
  if (payForm.value.paymentRef.trim().length < 3) e.payRef = 'Nomor bukti bayar minimal 3 karakter.';
  return e;
});
const pajakErrors = computed<Errs>(() => {
  const e: Errs = {};
  if (!pajakForm.value.tanggalSetor) e.pjTgl = 'Tanggal setor wajib diisi.';
  if (!/^[A-Za-z0-9]{16}$/.test(pajakForm.value.ntpn.trim())) e.pjNtpn = 'NTPN harus 16 karakter huruf atau angka.';
  if (pajakForm.value.nomorBuktiPotong.trim().length < 3) e.pjBp = 'Nomor bukti potong minimal 3 karakter.';
  return e;
});
const payErr = (k: string) => errShown('bayar', payErrors.value, k);
const pajakErr = (k: string) => errShown('pajak', pajakErrors.value, k);
const fileErr = computed(() => (triedForms.value.has('create') && !preview.value ? (uploads.value.length ? 'Klik Baca Absen dulu.' : 'Unggah file absen lalu klik Baca Absen.') : ''));
/** Kotak catatan di footer: untuk tahap Bendahara, Manajer Keuangan, GM PMO, bayar, dan pajak. */
const butuhCatatan = computed(() => {
  const a = detail.value?.actions;
  return Boolean(a && (a.canUsulan || a.canVerifikasi || a.canSahkan || a.canBayar || a.canPajak));
});
const catatanLabel = computed(() => {
  const a = detail.value?.actions;
  if (a?.canUsulan) return 'Catatan (wajib kalau mengembalikan ke Sekretariat KSU)';
  if (a?.canVerifikasi || a?.canSahkan) return 'Catatan (wajib kalau mengembalikan ke Bendahara)';
  return 'Catatan (opsional)';
});

const { sorotId, tandai, tampilkan } = useSorot();
onMounted(async () => {
  await load();
  await tampilkan({ terlihat: () => filtered.value.some((r) => r.id === sorotId.value), tampilkanSemua: () => { statusFilter.value = 'all'; search.value = ''; } });
  if (sorotId.value) openDetail(sorotId.value);
});
</script>

<template>
  <div class="pgd-page">
    <section class="overview-header">
      <div>
        <h1 class="page-title">Honorarium KSU</h1>
        <p class="page-subtitle">
          Honorarium seluruh karyawan PMO dibebankan ke DRAUK KSU. Sekretariat KSU menyiapkan rekap absen, Bendahara mengusulkan gaji, Manajer Keuangan mengesahkan, GM PMO memberi ACC, lalu Bendahara membayar dan Pajak mencatat PPh 21.
        </p>
      </div>
      <div class="header-actions">
        <button type="button" class="ghost-btn" :disabled="loading" @click="load">
          <i class="pi pi-refresh" :class="{ 'pi-spin': loading }"></i>
          Muat Ulang
        </button>
        <button v-if="canCreate" type="button" class="primary-btn" @click="openCreate">
          <i class="pi pi-plus"></i>
          Buat Rekap Absen
        </button>
      </div>
    </section>

    <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <section v-if="lihatNominal" class="kpi-metric-row" aria-label="Ringkasan honorarium">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Pengajuan Terakhir</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-calendar"></i></span>
        </div>
        <div class="kpi-value" :title="kpi.terakhir ? formatRupiah(kpi.terakhir.totalBersih) : undefined">{{ kpi.terakhir ? formatRupiahCompact(kpi.terakhir.totalBersih) : '-' }}</div>
        <span class="kpi-foot">{{ kpi.terakhir ? `${kpi.terakhir.periodLabel}, ${kpi.terakhir.jumlahKaryawan} karyawan` : 'Belum ada pengajuan' }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Dalam Proses</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-clock"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.proses.amount)">{{ formatRupiahCompact(kpi.proses.amount) }}</div>
        <span class="kpi-foot">{{ kpi.proses.count }} pengajuan belum selesai</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Dibayar Tahun Ini</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-wallet"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.dibayar.amount)">{{ formatRupiahCompact(kpi.dibayar.amount) }}</div>
        <span class="kpi-foot">{{ kpi.dibayar.count }} bulan dibayar</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">PPh 21 Belum Disetor</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-percentage"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.pajak)">{{ formatRupiahCompact(kpi.pajak) }}</div>
        <span class="kpi-foot">Menunggu bukti dari tim Pajak</span>
      </article>
    </section>
    <section v-else class="kpi-metric-row" aria-label="Ringkasan rekap absen">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Rekap Terakhir</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-calendar"></i></span>
        </div>
        <div class="kpi-value">{{ kpi.terakhir ? kpi.terakhir.periodLabel : '-' }}</div>
        <span class="kpi-foot">{{ kpi.terakhir ? `${kpi.terakhir.jumlahKaryawan} karyawan · ${STATUS_LABEL[kpi.terakhir.status] ?? kpi.terakhir.status}` : 'Belum ada rekap' }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Dalam Proses</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-clock"></i></span>
        </div>
        <div class="kpi-value">{{ kpi.proses.count }}</div>
        <span class="kpi-foot">rekap belum selesai</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Perlu Diperbaiki</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-replay"></i></span>
        </div>
        <div class="kpi-value">{{ kpi.dikembalikan }}</div>
        <span class="kpi-foot">dikembalikan Bendahara ke Sekretariat KSU</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Dibayar Tahun Ini</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-wallet"></i></span>
        </div>
        <div class="kpi-value">{{ kpi.dibayar.count }}</div>
        <span class="kpi-foot">bulan sudah dibayar</span>
      </article>
    </section>

    <article class="poital-card">
      <div class="card-header-bar">
        <div class="card-title-wrap">
          <h2 class="card-title">Daftar Honorarium</h2>
          <span class="count-chip">{{ filtered.length }} dari {{ rows.length }}</span>
        </div>
        <div class="search-wrap">
          <i class="pi pi-search search-ico"></i>
          <input v-model="search" type="search" class="search-input" maxlength="100" placeholder="Cari nomor, periode, atau pembuat" aria-label="Cari honorarium" />
        </div>
      </div>

      <div class="range-pills" role="group" aria-label="Filter status">
        <button v-for="f in FILTERS" :key="f.key" type="button" class="range-btn" :class="{ active: statusFilter === f.key }" @click="statusFilter = f.key">
          {{ f.label }}
          <span class="range-count">{{ countFor(f.key) }}</span>
        </button>
      </div>

      <StateBanner v-if="loading" state="loading" title="Memuat Honorarium" message="Mengambil daftar honorarium..." />
      <StateBanner
        v-else-if="filtered.length === 0"
        state="empty"
        :title="rows.length === 0 ? 'Belum Ada Honorarium' : 'Tidak Ada yang Cocok'"
        :message="rows.length === 0 ? 'Sekretariat KSU membuat rekap absen tiap bulan dari file mesin absen.' : 'Coba pilih filter lain atau ubah kata kunci.'"
      />
      <div v-else class="table-wrap">
        <table class="clean-products-table">
          <thead>
            <tr>
              <th>Nomor</th>
              <th>Periode</th>
              <th>Karyawan</th>
              <template v-if="lihatNominal">
                <th class="col-price">Bruto</th>
                <th class="col-price">PPh 21</th>
                <th class="col-price">BPJS</th>
                <th class="col-price">Dibayar (bersih)</th>
              </template>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in filtered" :key="r.id" class="unit-row" :class="{ 'is-sorot': r.id === sorotId }" @click="openDetail(r.id)">
              <td class="doc-no">{{ r.docNumber }}</td>
              <td>
                <strong>{{ r.periodLabel }}</strong>
                <div class="cell-sub">{{ r.createdByName }} · {{ formatDateTime(r.createdAt) }}</div>
              </td>
              <td>{{ r.jumlahKaryawan }} orang</td>
              <template v-if="lihatNominal">
                <td class="col-price">{{ rupiah(r.totalBruto) }}</td>
                <td class="col-price">{{ rupiah(r.totalPph21) }}</td>
                <td class="col-price">{{ rupiah((r.totalBpjsKaryawan ?? 0) + (r.totalBpjsPmo ?? 0)) }}</td>
                <td class="col-price"><strong>{{ rupiah(r.totalBersih) }}</strong></td>
              </template>
              <td><span class="tag" :class="statusTone(r.status)">{{ STATUS_LABEL[r.status] ?? r.status }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
    </article>

    <!-- Buat rekap absen (popup Sekretariat KSU) -->
    <ModalDialog :open="createOpen" title="Rekap Absen Baru" maxWidth="980px" @close="closeCreate">
      <div class="hnr-modal hnr-create">
        <div class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <span class="step-no">1</span>
              <div>
                <h3>Periode dan File Absen</h3>
                <p class="section-hint">Tarikan mesin absen (.xlsx), satu baris per orang per hari. Boleh lebih dari satu file, misalnya per unit.</p>
              </div>
            </div>
          </div>
          <div class="form-grid three">
            <div class="field">
              <label class="form-label" for="hnr-bulan">Bulan</label>
              <select id="hnr-bulan" v-model.number="createForm.periodMonth" class="form-input" @change="preview = null">
                <option v-for="(b, i) in BULAN" :key="b" :value="i + 1">{{ b }}</option>
              </select>
            </div>
            <div class="field">
              <label class="form-label" for="hnr-tahun">Tahun</label>
              <select id="hnr-tahun" v-model.number="createForm.periodYear" class="form-input" @change="preview = null">
                <option v-for="y in years" :key="y" :value="y">{{ y }}</option>
              </select>
            </div>
            <div class="field">
              <label class="form-label" for="hnr-file">File absen</label>
              <input id="hnr-file" type="file" class="form-input" :class="{ 'is-invalid': fileErr }" accept=".xlsx" multiple @change="onPickFiles($event, 'create')" />
              <small v-if="fileErr" class="field-error">{{ fileErr }}</small>
            </div>
          </div>
          <div class="drawer-actions-bar inline">
            <span v-if="uploads.length" class="field-hint">{{ uploads.map((u) => u.fileName).join(', ') }}</span>
            <span class="spacer"></span>
            <button type="button" class="btn-drawer-action btn-drawer-primary" :disabled="createBusy || !uploads.length" @click="runPreview">
              <i class="pi pi-table"></i> {{ createBusy ? 'Membaca...' : 'Baca Absen' }}
            </button>
          </div>
        </div>

        <template v-if="preview">
          <div v-if="preview.unmatched.length" class="note-box bad match-note">
            <span><strong>{{ preview.unmatched.length }} nama di absen belum cocok dengan Master Karyawan.</strong> Pasangkan dulu ke karyawannya.</span>
            <button type="button" class="btn-drawer-action btn-drawer-primary" @click="openMatch"><i class="pi pi-link"></i> Cocokkan Nama</button>
          </div>
          <div v-if="otherErrors.length" class="note-box bad">
            <strong>Masalah di file absen:</strong>
            <ul><li v-for="e in otherErrors" :key="e">{{ e }}</li></ul>
          </div>
          <div v-if="preview.warnings.length" class="note-box info">
            <strong>Perlu dicek:</strong>
            <ul><li v-for="w in preview.warnings" :key="w">{{ w }}</li></ul>
          </div>

          <div class="drawer-section">
            <div class="section-header-custom">
              <div class="section-title-wrap">
                <span class="step-no">2</span>
                <div>
                  <h3>Rekap Absen</h3>
                  <p class="section-hint">Minimal hadir {{ preview.parameter.minHadir }} hari, kurang dari itu dipotong per hari. Bukti izin dan sakit diunggah setelah draf tersimpan.</p>
                </div>
              </div>
              <span class="count-badge ok">{{ preview.lines.length }} karyawan</span>
            </div>
            <div class="table-wrap">
              <table class="drawer-table rincian-table">
                <thead>
                  <tr><th>Karyawan</th><th>Hadir</th><th>Tidak hadir</th><th>Dipotong</th></tr>
                </thead>
                <tbody>
                  <tr v-for="l in preview.lines" :key="l.employeeId">
                    <td class="col-nama">
                      <div class="cell-main">{{ l.nama }}</div>
                      <div class="cell-sub">{{ l.jabatan }} · {{ l.unitLabel }}</div>
                      <div class="cell-sub">{{ KELOMPOK[l.kelompok] ?? l.kelompok }} · <span :class="{ 'text-warn': !l.noKontrak }">{{ l.noKontrak || 'kontrak belum ada' }}</span></div>
                      <div v-if="l.catatan" class="cell-sub text-blue">{{ l.catatan }}</div>
                    </td>
                    <td class="col-hadir">{{ l.hadir }}/{{ l.hariKerja }} hari</td>
                    <td>{{ absenRingkas(l) || '-' }}</td>
                    <td :class="{ 'text-warn': l.potonganHari }">{{ l.potonganHari ? `${l.potonganHari} hari` : '-' }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </template>

        <div class="drawer-foot modal-foot">
          <AlertBanner v-if="createError" variant="danger" title="Gagal" :message="createError" @dismiss="createError = ''" />
          <div class="drawer-actions-bar">
            <span class="spacer"></span>
            <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="createBusy" @click="closeCreate">Batal</button>
            <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="createBusy" @click="saveDraft">
              <i class="pi pi-save"></i> Simpan Draf
            </button>
          </div>
        </div>
      </div>
    </ModalDialog>

    <!-- Cocokkan nama absen (popup di atas popup rekap) -->
    <ModalDialog :open="matchOpen" title="Cocokkan Nama di Absen" maxWidth="680px" @close="matchOpen = false">
      <div v-if="preview" class="hnr-modal">
        <p class="hint-text">
          Nama di file absen ini belum ada di Master Karyawan. Pilih karyawannya. Pasangan disimpan, jadi bulan depan tidak ditanya lagi.
          Kalau orangnya memang belum ada di Master, pilih "Belum ada di Master" dan minta Manajer Keuangan menambahkannya.
        </p>
        <div v-for="u in preview.unmatched" :key="u.nama" class="match-row">
          <div class="match-name"><i class="pi pi-file-excel"></i> {{ u.nama }}</div>
          <i class="pi pi-arrow-right match-arrow"></i>
          <select v-model="matchPicks[u.nama]" class="form-input" :aria-label="`Karyawan untuk ${u.nama}`">
            <option value="">Belum ada di Master</option>
            <optgroup label="Tidak ada di absen bulan ini">
              <option v-for="e in matchOptions.free" :key="e.id" :value="e.id">{{ e.fullName }} · {{ e.jabatan }} · {{ e.unitLabel }}</option>
            </optgroup>
            <optgroup v-if="matchOptions.used.length" label="Karyawan lain">
              <option v-for="e in matchOptions.used" :key="e.id" :value="e.id">{{ e.fullName }} · {{ e.jabatan }} · {{ e.unitLabel }}</option>
            </optgroup>
          </select>
        </div>
        <AlertBanner v-if="matchError" variant="danger" title="Gagal" :message="matchError" @dismiss="matchError = ''" />
        <div class="drawer-actions-bar">
          <span class="spacer"></span>
          <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="matchBusy" @click="matchOpen = false">Batal</button>
          <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="matchBusy || !matchCount" @click="saveMatch">
            <i class="pi pi-check"></i> Simpan {{ matchCount }} Pasangan dan Baca Ulang
          </button>
        </div>
      </div>
    </ModalDialog>

    <!-- Detail -->
    <Drawer v-model:visible="detailOpen" position="right" :style="{ width: '1000px', maxWidth: '98vw' }" class="hnr-drawer">
      <template #header>
        <div v-if="detail" class="drawer-header-meta">
          <span class="doc-code-pill">{{ detail.docNumber }}</span>
          <span class="stage-badge" :class="statusTone(detail.status)"><span class="stage-dot"></span>{{ STATUS_LABEL[detail.status] ?? detail.status }}</span>
        </div>
      </template>

      <div v-if="detail" class="drawer-inner-content">
        <div class="drawer-hero-card">
          <h2 class="drawer-title">Honorarium {{ detail.periodLabel }}</h2>
          <div class="drawer-meta-list">
            <span class="meta-item"><i class="pi pi-user"></i> Rekap absen: <strong>{{ detail.createdByName }}</strong></span>
            <span class="meta-item"><i class="pi pi-users"></i> <strong>{{ detail.lines.length }}</strong> karyawan</span>
            <span v-if="detail.usulanByName" class="meta-item"><i class="pi pi-send"></i> Diusulkan: <strong>{{ detail.usulanByName }}</strong></span>
            <span v-if="detail.pengesahanNo" class="meta-item"><i class="pi pi-verified"></i> Pengesahan: <strong>{{ detail.pengesahanNo }}</strong></span>
          </div>
        </div>

        <div class="drawer-section drawer-flow-card">
          <ol class="stage-track">
            <li v-for="(s, i) in STAGES" :key="s.status" :class="i < stageIndex(detail.status) || detail.status === 'SELESAI' ? 'st-done' : i === stageIndex(detail.status) ? 'st-current' : ''">
              <span class="st-dot"><i v-if="i < stageIndex(detail.status) || detail.status === 'SELESAI'" class="pi pi-check"></i></span>
              <span class="st-label">{{ s.label }}</span>
              <span class="st-actor">{{ s.actor }}</span>
            </li>
          </ol>
        </div>

        <div v-if="detail.lihatNominal" class="drawer-kpi-grid four">
          <div class="dropx-kpi-card mini kpi-grad-navy"><span class="kpi-label">Bruto</span><div class="kpi-value">{{ rupiah(detail.totalBruto) }}</div><span class="kpi-foot">Potongan absen {{ rupiah(detail.totalPotongan) }}</span></div>
          <div class="dropx-kpi-card mini kpi-grad-amber"><span class="kpi-label">PPh 21</span><div class="kpi-value">{{ rupiah(detail.totalPph21) }}</div><span class="kpi-foot">{{ detail.pajakNtpn ? `Disetor, NTPN ${detail.pajakNtpn}` : 'Belum disetor' }}</span></div>
          <div class="dropx-kpi-card mini kpi-grad-ocean"><span class="kpi-label">BPJS</span><div class="kpi-value">{{ rupiah((detail.totalBpjsKaryawan ?? 0) + (detail.totalBpjsPmo ?? 0)) }}</div><span class="kpi-foot">Kes {{ rupiah((detail.totalBpjsKesKaryawan ?? 0) + (detail.totalBpjsKesPmo ?? 0)) }}, TK {{ rupiah((detail.totalBpjsTkKaryawan ?? 0) + (detail.totalBpjsTkPmo ?? 0)) }}</span></div>
          <div class="dropx-kpi-card mini kpi-grad-emerald"><span class="kpi-label">Dibayar (bersih)</span><div class="kpi-value">{{ rupiah(detail.totalBersih) }}</div><span class="kpi-foot">{{ detail.paidAt ? `Dibayar ${formatDate(detail.paidAt)}` : 'Belum dibayar' }}</span></div>
        </div>

        <p v-if="DIKEMBALIKAN.includes(detail.status) && detail.revisiNote" class="note-box bad"><strong>Dikembalikan {{ detail.revisiByName }}:</strong> {{ detail.revisiNote }}</p>
        <div v-if="detail.problems.length" class="note-box bad">
          <strong>Perlu dibereskan:</strong>
          <ul><li v-for="p in detail.problems" :key="p">{{ p }}</li></ul>
        </div>

        <!-- Rincian per karyawan: nominal untuk bagian keuangan, rekap absen saja untuk Sekretariat KSU -->
        <div class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <i class="pi pi-users text-primary"></i>
              <div>
                <h3>{{ detail.lihatNominal ? 'Rincian per Karyawan' : 'Rekap Absen' }}</h3>
                <p v-if="detail.actions.canVerifikasi" class="section-hint">PPh 21 bisa disesuaikan per penerima sebelum disahkan. Total PPh 21 baru {{ formatRupiah(pphTotalBaru) }}.</p>
                <p v-else-if="!detail.lihatNominal" class="section-hint">Nominal gaji diurus Bendahara dan Manajer Keuangan.</p>
              </div>
            </div>
          </div>
          <div class="table-wrap">
            <table v-if="detail.lihatNominal" class="drawer-table rincian-table">
              <thead>
                <tr><th>Karyawan</th><th>Hadir</th><th class="money-col">Gaji</th><th class="money-col">Bruto</th><th class="money-col">PPh 21</th><th class="money-col">BPJS</th><th class="money-col col-bersih">Bersih</th></tr>
              </thead>
              <tbody>
                <tr v-for="l in detail.lines" :key="l.id">
                  <td class="col-nama">
                    <div class="cell-main">{{ l.nama }}</div>
                    <div class="cell-sub">{{ l.jabatan }} · {{ l.unitLabel }}</div>
                    <div class="cell-sub">{{ KELOMPOK[l.kelompok] ?? l.kelompok }} · <span :class="{ 'text-warn': !l.noKontrak }">{{ l.noKontrak || 'kontrak belum ada' }}</span></div>
                    <div v-if="l.catatan" class="cell-sub text-blue">{{ l.catatan }}</div>
                  </td>
                  <td class="col-hadir">
                    {{ l.hadir }}/{{ l.hariKerja }} hari
                    <div v-if="absenRingkas(l)" class="cell-sub">{{ absenRingkas(l) }}</div>
                  </td>
                  <td class="money-col">{{ formatRupiah(l.gaji) }}</td>
                  <td class="money-col">{{ formatRupiah(l.bruto) }}<div v-if="l.potongan" class="cell-sub text-warn">potong {{ angka(l.potongan) }}<template v-if="l.potonganHari"> ({{ l.potonganHari }} hari)</template></div></td>
                  <td class="money-col">
                    <input v-if="detail.actions.canVerifikasi" v-model.number="pphEdits[l.id]" type="number" min="0" step="1" class="form-input pph-input" :aria-label="`PPh 21 ${l.nama}`" />
                    <template v-else>{{ formatRupiah(l.pph21) }}<div v-if="l.pph21Diubah" class="cell-sub">diubah Manajer Keuangan</div></template>
                  </td>
                  <td class="money-col">{{ formatRupiah(l.bpjsKaryawan) }}<div class="cell-sub">Kes {{ angka(l.bpjsKesKaryawan) }} · TK {{ angka(l.bpjsTkKaryawan) }}</div><div v-if="l.bpjsPmo" class="cell-sub">PMO {{ angka(l.bpjsPmo) }}</div></td>
                  <td class="money-col strong col-bersih">{{ formatRupiah(l.bersih) }}</td>
                </tr>
              </tbody>
            </table>
            <table v-else class="drawer-table rincian-table">
              <thead>
                <tr><th>Karyawan</th><th>Hadir</th><th>Tidak hadir</th><th>Dipotong</th></tr>
              </thead>
              <tbody>
                <tr v-for="l in detail.lines" :key="l.id">
                  <td class="col-nama">
                    <div class="cell-main">{{ l.nama }}</div>
                    <div class="cell-sub">{{ l.jabatan }} · {{ l.unitLabel }}</div>
                    <div class="cell-sub">{{ KELOMPOK[l.kelompok] ?? l.kelompok }} · <span :class="{ 'text-warn': !l.noKontrak }">{{ l.noKontrak || 'kontrak belum ada' }}</span></div>
                    <div v-if="l.catatan" class="cell-sub text-blue">{{ l.catatan }}</div>
                  </td>
                  <td class="col-hadir">{{ l.hadir }}/{{ l.hariKerja }} hari</td>
                  <td>{{ absenRingkas(l) || '-' }}</td>
                  <td :class="{ 'text-warn': l.potonganHari }">{{ l.potonganHari ? `${l.potonganHari} hari` : '-' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- Bukti izin dan sakit -->
        <div class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <i class="pi pi-paperclip text-primary"></i>
              <div>
                <h3>Bukti Izin dan Sakit ({{ detail.bukti.length }})</h3>
                <p class="section-hint">Surat izin atau surat sakit disimpan untuk audit. JPG, PNG, WebP, atau PDF, maksimal 3,5 MB.</p>
              </div>
            </div>
          </div>
          <div v-if="buktiKurang.length" class="note-box info">
            <strong>Belum ada bukti:</strong>
            <ul><li v-for="k in buktiKurang" :key="k">{{ k }}</li></ul>
          </div>
          <ul v-if="detail.bukti.length" class="file-list">
            <li v-for="b in detail.bukti" :key="b.id">
              <div class="bukti-info">
                <strong>{{ b.nama ?? 'Karyawan tidak ada di rekap' }}</strong>
                <span class="tag small" :class="b.jenis === 'SAKIT' ? 'tone-bad' : 'tone-info'">{{ b.jenis === 'SAKIT' ? 'Sakit' : 'Izin' }}</span>
                <div class="cell-sub">{{ b.fileName }} · {{ ukuran(b.sizeBytes) }} · {{ b.uploadedByName }} · {{ formatDateTime(b.createdAt) }}</div>
              </div>
              <span class="file-actions">
                <button v-if="bisaBukaBukti" type="button" class="ghost-btn small" @click="lihatBukti(b)"><i class="pi pi-eye"></i> Lihat</button>
                <button v-if="detail.actions.canBukti" type="button" class="ghost-btn small danger" :disabled="busy" @click="hapusBukti(b)"><i class="pi pi-trash"></i> Hapus</button>
              </span>
            </li>
          </ul>
          <p v-else-if="!detail.actions.canBukti" class="hint-text">Belum ada bukti yang diunggah.</p>
          <div v-if="detail.actions.canBukti" class="bukti-form">
            <div class="field">
              <label class="form-label" for="hnr-bk-emp">Karyawan</label>
              <select id="hnr-bk-emp" v-model="buktiForm.employeeId" class="form-input" :class="{ 'is-invalid': buktiErr('bkEmp') }" @blur="touchKey('bkEmp')">
                <option value="">Pilih karyawan</option>
                <option v-for="l in buktiOptions" :key="l.employeeId" :value="l.employeeId">{{ l.nama }}{{ absenRingkas(l) ? ` (${absenRingkas(l)})` : '' }}</option>
              </select>
              <small v-if="buktiErr('bkEmp')" class="field-error">{{ buktiErr('bkEmp') }}</small>
            </div>
            <div class="field">
              <span class="form-label">Jenis</span>
              <div class="seg" role="radiogroup" aria-label="Jenis bukti">
                <label :class="{ on: buktiForm.jenis === 'IZIN' }"><input v-model="buktiForm.jenis" type="radio" value="IZIN" /> Izin</label>
                <label :class="{ on: buktiForm.jenis === 'SAKIT' }"><input v-model="buktiForm.jenis" type="radio" value="SAKIT" /> Sakit</label>
              </div>
            </div>
            <div class="field">
              <label class="form-label" for="hnr-bk-file">File bukti</label>
              <input id="hnr-bk-file" :key="buktiInputKey" type="file" class="form-input" :class="{ 'is-invalid': buktiErr('bkFile') }" accept=".jpg,.jpeg,.png,.webp,.pdf" @change="onPickBukti" />
              <small v-if="buktiErr('bkFile')" class="field-error">{{ buktiErr('bkFile') }}</small>
            </div>
            <div class="field">
              <span class="form-label" aria-hidden="true">&nbsp;</span>
              <button type="button" class="btn-drawer-action btn-drawer-primary" :disabled="busy" @click="unggahBukti"><i class="pi pi-upload"></i> Unggah</button>
            </div>
          </div>
        </div>

        <!-- File absen -->
        <div class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <i class="pi pi-file-excel text-primary"></i>
              <h3>File Absen</h3>
            </div>
          </div>
          <ul class="file-list">
            <li v-for="f in detail.absenFiles" :key="f.id">
              <span><strong>{{ f.fileName }}</strong> <span class="cell-sub">{{ f.rowCount }} baris · {{ f.uploadedByName }} · {{ formatDateTime(f.uploadedAt) }}</span></span>
              <button type="button" class="ghost-btn small" @click="lihatAbsen(f.id)"><i class="pi pi-eye"></i> Lihat</button>
            </li>
          </ul>
          <div v-if="absenView" class="absen-view">
            <div class="absen-head">
              <strong>{{ absenView.fileName }}</strong>
              <input v-model="absenFilter" type="search" class="form-input absen-search" placeholder="Saring nama" aria-label="Saring nama di absen" />
              <button type="button" class="ghost-btn small" @click="absenView = null">Tutup</button>
            </div>
            <div class="table-wrap absen-scroll">
              <table class="drawer-table">
                <thead><tr><th>Nama</th><th>Tanggal</th><th>Hari</th><th>Jadwal</th><th>Masuk</th><th>Keluar</th><th>Telat</th><th>Keterangan</th></tr></thead>
                <tbody>
                  <tr v-for="(r, i) in absenRows" :key="i" :class="{ 'row-off': r.jenisHari === 'OFF' }">
                    <td>{{ r.nama }}</td>
                    <td>{{ formatDate(String(r.tanggal)) }}</td>
                    <td>{{ r.hari }}</td>
                    <td>{{ r.jadwal }}</td>
                    <td>{{ r.scanMasuk || '-' }}</td>
                    <td>{{ r.scanKeluar || '-' }}</td>
                    <td>{{ r.telat || '' }}</td>
                    <td>{{ r.keterangan }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div v-if="detail.actions.canEdit" class="field">
            <label class="form-label" for="hnr-ganti">Ganti file absen (opsional), lalu klik Hitung Ulang</label>
            <input id="hnr-ganti" type="file" class="form-input" accept=".xlsx" multiple @change="onPickFiles($event, 'edit')" />
          </div>
        </div>

        <!-- Bendahara: pilih pos lalu usulkan -->
        <div v-if="detail.actions.canUsulan && detail.usulan" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <span class="step-no">!</span>
              <div>
                <h3>Usulan Gaji: Pos DRAUK yang Dibebani</h3>
                <p class="section-hint">Pos honorarium dibebani bruto, pos BPJS dibebani iuran bagian PMO. Simpan Pos menghitung ulang gaji dengan Master Karyawan terbaru.</p>
              </div>
            </div>
          </div>
          <StateBanner v-if="!detail.usulan.pos.length" state="empty" title="Belum Ada Pos" :message="`Belum ada DRAUK ${detail.periodYear} yang disetujui dengan pos honorarium atau BPJS.`" />
          <div v-for="c in detail.usulan.combos" v-else :key="c.key" class="combo-card">
            <div class="combo-head">
              <strong>{{ c.unitLabel }} · {{ c.kelompokLabel }}</strong>
              <span class="cell-sub">{{ c.jumlahOrang }} orang · bruto {{ formatRupiah(c.bruto) }} · BPJS PMO {{ formatRupiah(c.bpjsPmo) }}</span>
            </div>
            <div class="form-grid">
              <div class="field">
                <label class="form-label" :for="`hp-${c.key}`">Pos honorarium</label>
                <select :id="`hp-${c.key}`" v-model="picks[c.key].honorLineId" class="form-input" :class="{ 'is-invalid': posErr(`honor-${c.key}`) }">
                  <option value="">Pilih pos</option>
                  <option v-for="p in honorPos" :key="p.id" :value="p.id">{{ posLabel(p) }}</option>
                </select>
                <small v-if="posErr(`honor-${c.key}`)" class="field-error">{{ posErr(`honor-${c.key}`) }}</small>
              </div>
              <div class="field">
                <label class="form-label" :for="`bp-${c.key}`">Pos BPJS</label>
                <select :id="`bp-${c.key}`" v-model="picks[c.key].bpjsLineId" class="form-input" :class="{ 'is-invalid': posErr(`bpjs-${c.key}`) }" :disabled="c.bpjsPmo === 0">
                  <option value="">{{ c.bpjsPmo === 0 ? 'Tidak ada BPJS' : 'Pilih pos' }}</option>
                  <option v-for="p in bpjsPos" :key="p.id" :value="p.id">{{ posLabel(p) }}</option>
                </select>
                <small v-if="posErr(`bpjs-${c.key}`)" class="field-error">{{ posErr(`bpjs-${c.key}`) }}</small>
              </div>
            </div>
          </div>
        </div>

        <!-- Pos dan jurnal -->
        <div v-if="detail.lihatNominal" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <i class="pi pi-database text-primary"></i>
              <div>
                <h3>Pos DRAUK dan Jurnal Pembayaran</h3>
                <p class="section-hint">Saat Bendahara mencatat pembayaran: debit beban honor dan BPJS PMO, kredit utang PPh 21, utang BPJS, dan bank.</p>
              </div>
            </div>
          </div>
          <p v-if="!detail.posBeban.length" class="hint-text">Pos dipilih Bendahara saat menyusun usulan.</p>
          <div v-else class="table-wrap">
            <table class="drawer-table">
              <thead><tr><th>Unit</th><th>Pos DRAUK</th><th class="money-col">Dibebankan</th><th class="money-col">Sisa pos</th></tr></thead>
              <tbody>
                <tr v-for="p in detail.posBeban" :key="p.lineId">
                  <td>{{ $unit(p.unitCode) }}</td>
                  <td>{{ p.description }}<div class="cell-sub">{{ p.accountCode || 'COA belum diisi' }}</div></td>
                  <td class="money-col">{{ formatRupiah(p.amount) }}</td>
                  <td class="money-col">{{ formatRupiah(p.tersedia) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-if="detail.posBeban.length" class="table-wrap">
            <table class="drawer-table">
              <thead><tr><th>Akun</th><th>Keterangan</th><th class="money-col">Debit</th><th class="money-col">Kredit</th></tr></thead>
              <tbody>
                <tr v-for="(j, i) in detail.jurnal" :key="i">
                  <td class="doc-no">{{ j.accountCode || '...' }}</td>
                  <td>{{ j.description }}</td>
                  <td class="money-col">{{ j.debit ? formatRupiah(j.debit) : '-' }}</td>
                  <td class="money-col">{{ j.credit ? formatRupiah(j.credit) : '-' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <dl v-if="detail.payment || detail.pajakNtpn" class="info-grid">
            <div v-if="detail.payment?.bank"><dt>Rekening sumber</dt><dd>{{ detail.payment.bank.bankName }} {{ detail.payment.bank.accountNumberMasked }}</dd></div>
            <div v-if="detail.paymentRef"><dt>Bukti bayar</dt><dd>{{ detail.paymentRef }} ({{ detail.paidByName }})</dd></div>
            <div v-if="detail.payment?.journal"><dt>Jurnal</dt><dd>{{ detail.payment.journal.journalNumber }}</dd></div>
            <div v-if="detail.pajakNtpn"><dt>Setor PPh 21</dt><dd>NTPN {{ detail.pajakNtpn }}, {{ formatDate(detail.pajakTanggalSetor) }}</dd></div>
            <div v-if="detail.pajakBuktiPotong"><dt>Bukti potong</dt><dd>{{ detail.pajakBuktiPotong }}</dd></div>
          </dl>
        </div>

        <!-- Form tahap -->
        <div v-if="detail.actions.canVerifikasi" class="drawer-section">
          <div class="form-grid">
            <div class="field span-2">
              <label class="form-label" for="hnr-png">Nomor pengesahan (kosongkan untuk nomor otomatis)</label>
              <input id="hnr-png" v-model="pengesahanNo" class="form-input" :class="{ 'is-invalid': pngErr }" maxlength="60" :placeholder="`PNG-${detail.docNumber}`" />
              <small v-if="pngErr" class="field-error">{{ pngErr }}</small>
            </div>
          </div>
        </div>
        <div v-if="detail.actions.canBayar" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap"><span class="step-no">!</span><div><h3>Catat Pembayaran</h3><p class="section-hint">Transfer dilakukan di luar aplikasi. Nominal sama dengan total bersih.</p></div></div>
          </div>
          <div class="form-grid">
            <div class="field span-2">
              <label class="form-label" for="hnr-bank">Rekening sumber</label>
              <select id="hnr-bank" v-model="payForm.bankAccountId" class="form-input" :class="{ 'is-invalid': payErr('payBank') }" @blur="touchKey('payBank')">
                <option value="">Pilih rekening</option>
                <option v-for="a in detail.accounts" :key="a.id" :value="a.id">{{ a.bankName }} {{ a.accountNumberMasked }} · {{ a.accountHolder }}</option>
              </select>
              <small v-if="payErr('payBank')" class="field-error">{{ payErr('payBank') }}</small>
            </div>
            <div class="field"><label class="form-label" for="hnr-paid">Tanggal bayar</label><input id="hnr-paid" :class="{ 'is-invalid': payErr('payTgl') }" @blur="touchKey('payTgl')" v-model="payForm.paidAt" type="date" class="form-input" :max="detail.today" /><small v-if="payErr('payTgl')" class="field-error">{{ payErr('payTgl') }}</small></div>
            <div class="field"><label class="form-label" for="hnr-ref">Nomor bukti bayar</label><input id="hnr-ref" :class="{ 'is-invalid': payErr('payRef') }" @blur="touchKey('payRef')" v-model="payForm.paymentRef" class="form-input" maxlength="60" /><small v-if="payErr('payRef')" class="field-error">{{ payErr('payRef') }}</small></div>
            <div class="field"><span class="form-label">Nominal</span><div class="locked-amount"><i class="pi pi-lock"></i> {{ rupiah(detail.totalBersih) }}</div></div>
          </div>
        </div>
        <div v-if="detail.actions.canPajak" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap"><span class="step-no">!</span><div><h3>Bukti PPh 21</h3><p class="section-hint">Setor PPh 21 {{ rupiah(detail.totalPph21) }}. Unggah file bukti setor menyusul.</p></div></div>
          </div>
          <div class="form-grid">
            <div class="field"><label class="form-label" for="hnr-pj-tgl">Tanggal setor</label><input id="hnr-pj-tgl" :class="{ 'is-invalid': pajakErr('pjTgl') }" @blur="touchKey('pjTgl')" v-model="pajakForm.tanggalSetor" type="date" class="form-input" :max="detail.today" /><small v-if="pajakErr('pjTgl')" class="field-error">{{ pajakErr('pjTgl') }}</small></div>
            <div class="field"><label class="form-label" for="hnr-pj-ntpn">NTPN</label><input id="hnr-pj-ntpn" :class="{ 'is-invalid': pajakErr('pjNtpn') }" @blur="touchKey('pjNtpn')" v-model="pajakForm.ntpn" class="form-input" maxlength="16" /><small v-if="pajakErr('pjNtpn')" class="field-error">{{ pajakErr('pjNtpn') }}</small></div>
            <div class="field span-2"><label class="form-label" for="hnr-pj-bp">Nomor bukti potong</label><input id="hnr-pj-bp" :class="{ 'is-invalid': pajakErr('pjBp') }" @blur="touchKey('pjBp')" v-model="pajakForm.nomorBuktiPotong" class="form-input" maxlength="60" /><small v-if="pajakErr('pjBp')" class="field-error">{{ pajakErr('pjBp') }}</small></div>
          </div>
        </div>

        <div class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap"><i class="pi pi-history text-primary"></i><h3>Riwayat ({{ detail.logs.length }})</h3></div>
          </div>
          <ol class="history-list">
            <li v-for="h in detail.logs" :key="h.id">
              <span class="history-dot"></span>
              <div>
                <div class="history-summary">{{ h.label }}</div>
                <div v-if="h.catatan" class="cell-sub">"{{ h.catatan }}"</div>
                <div class="cell-sub">{{ formatDateTime(h.createdAt) }} · {{ h.actorName }}</div>
              </div>
            </li>
          </ol>
        </div>
      </div>

      <template v-if="detail" #footer>
        <div class="drawer-foot">
          <AlertBanner v-if="detailError" variant="danger" title="Gagal" :message="detailError" @dismiss="detailError = ''" />
          <div v-if="butuhCatatan" class="field">
            <label class="form-label" for="hnr-note">{{ catatanLabel }}</label>
            <textarea id="hnr-note" v-model="note" class="form-input pg-notes" :class="{ 'is-invalid': noteErr }" rows="2" maxlength="1000" />
            <small v-if="noteErr" class="field-error">{{ noteErr }}</small>
          </div>
          <div class="drawer-actions-bar">
            <template v-if="detail.actions.canEdit || detail.actions.canAjukan">
              <button v-if="detail.actions.canDelete" type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="hapus"><i class="pi pi-trash"></i> Hapus Draf</button>
              <span class="spacer"></span>
              <button v-if="detail.actions.canEdit" type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="hitungUlang"><i class="pi pi-refresh"></i> Hitung Ulang</button>
              <button v-if="detail.actions.canAjukan" type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy" @click="ajukan"><i class="pi pi-send"></i> Kirim ke Bendahara</button>
            </template>
            <template v-else-if="detail.actions.canUsulan">
              <button type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="kembalikanKeHrd"><i class="pi pi-replay"></i> Kembalikan ke Sekretariat KSU</button>
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="simpanUsulan"><i class="pi pi-save"></i> Simpan Pos</button>
              <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy" @click="usulkan"><i class="pi pi-send"></i> Usulkan ke Manajer Keuangan</button>
            </template>
            <template v-else-if="detail.actions.canVerifikasi">
              <button type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="verifikasi('REVISI')"><i class="pi pi-replay"></i> Kembalikan ke Bendahara</button>
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy || detail.problems.length > 0" @click="verifikasi('SETUJUI')"><i class="pi pi-verified"></i> Verifikasi dan Sahkan</button>
            </template>
            <template v-else-if="detail.actions.canSahkan">
              <button type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="sahkan('KOREKSI')"><i class="pi pi-replay"></i> Minta Koreksi</button>
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy || detail.problems.length > 0" @click="sahkan('SAHKAN')"><i class="pi pi-check"></i> ACC</button>
            </template>
            <template v-else-if="detail.actions.canBayar">
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy || detail.problems.length > 0" @click="bayar"><i class="pi pi-check"></i> Catat Pembayaran</button>
            </template>
            <template v-else-if="detail.actions.canPajak">
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy" @click="pajak"><i class="pi pi-check"></i> Simpan Bukti PPh 21</button>
            </template>
            <template v-else>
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
/* Gaya dasar disalin dari PencatatanPage.vue supaya tampilan Belanja seragam. */
/* ---------- Gaya sama dengan halaman Pengadaan (PengadaanPage.vue), yang mengikuti Dashboard ---------- */
.pgd-page { width: 100%; max-width: 1440px; margin: 0 auto; padding-bottom: 24px; display: flex; flex-direction: column; gap: 18px; }
.overview-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.page-title { font-size: 20px; line-height: 28px; font-weight: 600; letter-spacing: -0.025em; color: #111827; margin: 0; }
.page-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; max-width: 820px; }
.ghost-btn { display: inline-flex; align-items: center; gap: 8px; height: 36px; padding: 0 14px; background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; font-size: 13.5px; font-weight: 500; color: #111827; cursor: pointer; box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05); }
.ghost-btn:hover:not(:disabled) { background: #f9fafb; }

/* Kartu gradasi dari dropx-kit.css. Di sini hanya penyesuaian khusus halaman ini. */
.dropx-kpi-card { min-width: 0; }
.kpi-value { overflow-wrap: anywhere; }

/* Kartu putih + tabel polos */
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
/* FIN-51 umur utang */
.aging-strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.aging-box { display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border-radius: 10px; border: 1px solid #e5e7eb; background: #fff; min-width: 0; }
.aging-box strong { font-size: 15px; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.aging-label { font-size: 12px; color: #6b7280; }
.aging-count { font-size: 11.5px; color: #6b7280; }
.aging-box.aging-ok { border-left: 3px solid #10b981; }
.aging-box.aging-warn { border-left: 3px solid #f59e0b; }
.aging-box.aging-bad { border-left: 3px solid #ef4444; }
.aging-box.empty { border-left-color: #e5e7eb; }
.aging-box.empty strong { color: #9ca3af; }
.due-soon { color: #b45309; font-weight: 500; }
.due-warn { color: #d97706; font-weight: 600; }
.due-bad { color: #dc2626; font-weight: 600; }
@media (max-width: 900px) { .aging-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.clean-products-table { width: 100%; border-collapse: collapse; }
.clean-products-table th { text-align: left; font-size: 12px; font-weight: 500; color: #6b7280; background: transparent; padding: 10px 14px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.clean-products-table td { padding: 12px 14px; font-size: 13.5px; color: #111827; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
.clean-products-table td strong { font-weight: 500; }
.clean-products-table tbody tr:last-child td { border-bottom: none; }
.clean-products-table th.col-price, .col-price { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.doc-no { white-space: nowrap; font-variant-numeric: tabular-nums; color: #034693; font-weight: 500; }
.unit-row { cursor: pointer; transition: background 120ms ease; }
.unit-row:hover { background: #f9fafb; }
.unit-row.active { background: #eff6ff; }
.unit-row.active:hover { background: #e5effd; }
.cell-sub { font-size: 12px; color: #6b7280; margin-top: 2px; }
.text-rose { color: #be123c; }
.text-emerald { color: #047857; }
.text-blue { color: #034693; }
.text-mine { color: #034693; font-weight: 600; }

/* Pill di header drawer */
.doc-code-pill { font-family: monospace; font-size: 0.82rem; font-weight: 700; padding: 2px 7px; border-radius: 6px; background: #f1f5f9; color: #1e293b; border: 1px solid #e2e8f0; }
.unit-badge-pill { font-size: 0.68rem; font-weight: 700; padding: 1px 6px; border-radius: 5px; text-transform: uppercase; }
.unit-its { background: #eff6ff; color: #1d4ed8; }
.unit-mice { background: #fdf4ff; color: #a21caf; }
.unit-tci { background: #f0fdf4; color: #15803d; }
.unit-klinik { background: #fff1f2; color: #be123c; }
.unit-default { background: #f1f5f9; color: #64748b; }
.stage-badge { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; font-size: 12px; font-weight: 600; border-radius: 999px; white-space: nowrap; }
.stage-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }

@media (max-width: 1200px) {
  .kpi-metric-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 768px) {
  .kpi-metric-row { grid-template-columns: 1fr; gap: 12px; }
  .search-wrap { flex-basis: 100%; }
}

.tag { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.tag.small { height: 20px; font-size: 11px; margin-left: 6px; }
.tone-neutral { background: #f3f4f6; color: #374151; }
.tone-warn { background: #fef3c7; color: #92400e; }
.tone-info { background: #eff6ff; color: #1d4ed8; }
.tone-ok { background: #d1fae5; color: #065f46; }
.tone-bad { background: #fee2e2; color: #991b1b; }

/* ---------- Drawer detail: gaya sama dengan drawer Anggaran (BudgetsView.vue) ---------- */
.drawer-header-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-right: 12px; }
.drawer-inner-content { display: flex; flex-direction: column; gap: 20px; padding: 4px 4px 12px; }
.drawer-hero-card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 20px; padding: 18px 20px; display: flex; flex-direction: column; gap: 8px; }
.drawer-title { font-size: 1.35rem; font-weight: 800; color: #0f172a; margin: 0; line-height: 1.3; }
.drawer-meta-list { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; font-size: 0.82rem; color: #64748b; }
.drawer-meta-list strong { color: #334155; }
.meta-item { display: inline-flex; align-items: center; gap: 5px; }
.text-primary { color: #034693; }

.drawer-flow-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 20px; padding: 16px 20px; display: flex; flex-direction: column; gap: 14px; }
.drawer-flow-card .section-title-wrap { font-size: 0.9rem; color: #0f172a; }
/* satu baris, kolom ikut jumlah tahap; kalau drawer sempit bisa digeser ke samping */
.stage-track { list-style: none; margin: 0; padding: 4px 0; display: grid; grid-auto-flow: column; grid-auto-columns: minmax(78px, 1fr); position: relative; overflow-x: auto; scrollbar-width: thin; }
.stage-track li { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 4px; position: relative; min-width: 0; padding: 0 2px; }
/* garis penghubung antar tahap */
.stage-track li:not(:first-child)::before { content: ''; position: absolute; top: 13px; right: 50%; width: 100%; height: 2px; background: #e2e8f0; z-index: 0; }
.stage-track li.st-done::before, .stage-track li.st-current::before { background: #10b981; }
.st-dot { position: relative; z-index: 1; width: 28px; height: 28px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; font-size: 0.75rem; font-weight: 700; background: #f1f5f9; color: #64748b; border: 2px solid #fff; box-shadow: 0 0 0 1px #e2e8f0; }
.st-dot .pi { font-size: 0.72rem; }
.st-label { font-size: 0.72rem; font-weight: 700; color: #0f172a; line-height: 1.25; margin-top: 2px; }
.st-actor { font-size: 0.68rem; color: #94a3b8; line-height: 1.2; }
.st-done .st-dot { background: #10b981; color: #fff; box-shadow: 0 0 0 1px #10b981; }
.st-current .st-dot { background: #034693; color: #fff; box-shadow: 0 0 0 4px rgba(3, 70, 147, 0.2); }
.st-current .st-label { color: #1d4ed8; }
.st-muted { opacity: 0.6; }

.drawer-kpi-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
.dropx-kpi-card.mini { padding: 16px 18px; }
.dropx-kpi-card.mini .kpi-value { font-size: 1.2rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; overflow-wrap: normal; }
.dropx-kpi-card.mini .kpi-value-text { font-size: 1.05rem; }
.box-label { font-size: 12px; font-weight: 500; color: inherit; opacity: 0.85; }

.note-box { margin: 0; padding: 12px 14px; border-radius: 14px; font-size: 0.84rem; line-height: 1.5; }
.note-box ul { margin: 4px 0 0; padding-left: 18px; }
.note-box.info { background: #eff6ff; color: #1e3a8a; border: 1px solid #dbeafe; }
.note-box.bad { background: #fff1f2; color: #9f1239; border: 1px solid #ffe4e6; }

.drawer-section { display: flex; flex-direction: column; gap: 12px; }
.section-header-custom { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.section-title-wrap { display: flex; align-items: center; gap: 10px; }
.section-title-wrap h3 { font-size: 0.98rem; font-weight: 700; color: #0f172a; margin: 0; }
.section-hint { margin: 2px 0 0; font-size: 0.78rem; color: #64748b; }
.step-no { flex-shrink: 0; width: 26px; height: 26px; border-radius: 8px; background: #eff6ff; color: #034693; font-size: 0.8rem; font-weight: 800; display: inline-flex; align-items: center; justify-content: center; }
.count-badge { flex-shrink: 0; padding: 3px 10px; border-radius: 999px; font-size: 0.74rem; font-weight: 700; }
.count-badge.ok { background: #ecfdf5; color: #047857; }
.count-badge.warn { background: #fffbeb; color: #b45309; }

/* Tabel di drawer: sama dengan tabel Rincian Pos Anggaran */
.drawer-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.drawer-table th { text-align: left; font-size: 12px; font-weight: 500; color: #6b7280; background: transparent; padding: 10px 14px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.drawer-table td { padding: 12px 14px; border-bottom: 1px solid #f3f4f6; color: #111827; vertical-align: middle; }
.drawer-table tbody tr:last-child td { border-bottom: none; }
.drawer-table .money-col { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.drawer-table .strong { font-weight: 600; }
/* rincian per karyawan: 7 kolom muat di drawer; kalau layar sempit, kolom Bersih tetap kelihatan di kanan */
.rincian-table th, .rincian-table td { padding-left: 10px; padding-right: 10px; }
.rincian-table .col-nama { min-width: 210px; }
.rincian-table .col-hadir { white-space: nowrap; }
.rincian-table .col-hadir .cell-sub { white-space: normal; max-width: 120px; }
.rincian-table .col-bersih { position: sticky; right: 0; background: #fff; box-shadow: inset 1px 0 0 #f1f5f9; }
.text-warn { color: #b45309; }
.drawer-table tr.picked td { background: #eff6ff; }
.cell-main { font-weight: 600; color: #0f172a; }
.cell-sub { font-size: 0.74rem; color: #64748b; margin-top: 2px; }


/* Baris penawaran vendor */
.quote-list { display: flex; flex-direction: column; gap: 6px; }
.quote-row { display: grid; grid-template-columns: 32px minmax(0, 1fr) 168px 112px 74px 30px; gap: 8px; align-items: center; padding: 6px 8px; border: 1px solid transparent; border-radius: 12px; }
.quote-row.picked { background: #f5f9ff; border-color: #bfdbfe; }
.quote-head { padding-top: 0; padding-bottom: 0; font-size: 12px; font-weight: 500; color: #6b7280; }
.pick { display: flex; justify-content: center; }
.pick input { width: 17px; height: 17px; accent-color: #034693; cursor: pointer; }
.pick input:disabled { cursor: not-allowed; }
.vendor-cell { display: flex; align-items: center; min-width: 0; }
.vendor-cell .form-input { flex: 1; }
.add-row { align-self: flex-start; display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 14px; margin: 4px 0 0 8px; border: 1px dashed #bfdbfe; border-radius: 10px; background: #fff; color: #034693; font-size: 0.8rem; font-weight: 700; cursor: pointer; }
.add-row .pi { font-size: 0.72rem; }
.add-row:hover:not(:disabled) { background: #eff6ff; }
.add-row:disabled { color: #94a3b8; border-color: #e2e8f0; cursor: not-allowed; }
.icon-btn { width: 30px; height: 30px; border: none; background: none; color: #94a3b8; cursor: pointer; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center; }
.icon-btn .pi { font-size: 0.75rem; }
.icon-btn:hover { background: #fff1f2; color: #e11d48; }

/* Input rupiah dibuat seukuran input lain */
.money-cell { display: flex; align-items: center; min-width: 0; }
.money-cell.end { justify-content: flex-end; margin-left: auto; max-width: 180px; }
.money-cell :deep(.currency-input-wrap) { min-height: 36px; border-radius: 10px; }
.money-cell :deep(.currency-prefix) { padding: 0 8px; font-size: 12px; font-weight: 600; }
.money-cell :deep(.currency-field) { min-height: 34px; padding: 4px 10px; font-size: 13px; font-weight: 600; text-align: right; font-variant-numeric: tabular-nums; }

.compare-bar { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; padding: 12px 16px; border-radius: 14px; border: 1px solid; }
.compare-bar > div { display: flex; flex-direction: column; gap: 3px; }
.compare-bar strong { font-size: 1rem; font-weight: 800; font-variant-numeric: tabular-nums; }
.compare-bar.ok { background: #ecfdf5; border-color: #d1fae5; color: #047857; }
.compare-bar.warn { background: #fffbeb; border-color: #fef3c7; color: #b45309; }
.total-line { display: flex; justify-content: flex-end; align-items: baseline; gap: 16px; padding: 4px 14px 0; font-size: 0.85rem; color: #64748b; }
.total-line strong { font-size: 1.05rem; font-weight: 800; color: #0f172a; }

.history-list { list-style: none; margin: 0; padding: 0 0 0 4px; display: flex; flex-direction: column; gap: 12px; }
.history-list li { display: flex; gap: 12px; align-items: flex-start; }
.history-dot { flex-shrink: 0; width: 10px; height: 10px; border-radius: 50%; margin-top: 5px; background: #034693; box-shadow: 0 0 0 3px #eff6ff; }
.history-summary { font-size: 0.85rem; color: #0f172a; font-weight: 500; }
.hint-text { margin: 0; font-size: 0.84rem; color: #475569; }

/* Footer drawer: cek, catatan, tombol */
.drawer-foot { display: flex; flex-direction: column; gap: 10px; width: 100%; }
.field-error { font-size: 0.74rem; line-height: 1.35; color: #dc2626; }
.form-input.is-invalid { border-color: #ef4444; }
.form-input.is-invalid:focus { border-color: #dc2626; box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.15); }
.checks { font-size: 0.8rem; line-height: 1.5; color: #b45309; background: #fffbeb; border: 1px solid #fef3c7; border-radius: 12px; padding: 8px 12px; }
.checks ul { margin: 2px 0 0; padding-left: 18px; }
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
.form-input { height: 36px; padding: 0 10px; border: 1px solid #e2e8f0; border-radius: 10px; font-size: 0.82rem; color: #0f172a; background: #fff; outline: none; width: 100%; min-width: 0; transition: all 140ms ease; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.15); }
.pg-notes { height: auto; padding: 8px 10px; resize: vertical; font-family: inherit; }

@media (max-width: 720px) {
  .drawer-kpi-grid { grid-template-columns: 1fr; }
  .quote-row { grid-template-columns: 32px 1fr 1fr; }
  .quote-head { display: none; }
  .compare-bar { grid-template-columns: 1fr; }
}

/* Khusus pencatatan pembayaran */
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 14px; }
.span-2 { grid-column: span 2; }
.field-hint { font-size: 12px; color: #6b7280; }
.locked-amount { display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 12px; border-radius: 10px; background: #f8fafc; border: 1px solid #e2e8f0; font-size: 0.9rem; font-weight: 700; color: #0f172a; font-variant-numeric: tabular-nums; }
.locked-amount .pi { font-size: 0.75rem; color: #94a3b8; }
.info-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 18px; margin: 0; padding: 14px 16px; border: 1px solid #e5e7eb; border-radius: 12px; }
.info-grid dt { font-size: 12px; color: #6b7280; }
.info-grid dd { margin: 2px 0 0; font-size: 13.5px; font-weight: 600; color: #111827; }
.hint-text .pi { font-size: 0.8rem; margin-right: 4px; color: #94a3b8; }
@media (max-width: 720px) {
  .form-grid, .info-grid { grid-template-columns: 1fr; }
  .span-2 { grid-column: auto; }
}

/* Honorarium */
.header-actions { display: flex; gap: 10px; align-items: center; }
.primary-btn { display: inline-flex; align-items: center; gap: 8px; padding: 9px 16px; border-radius: 10px; border: none; background: #1e3a8a; color: #fff; font-weight: 600; font-size: 13px; cursor: pointer; }
.primary-btn:hover { background: #1e40af; }
.ghost-btn.small { padding: 5px 10px; font-size: 12px; }
.drawer-kpi-grid.four { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.drawer-actions-bar.inline { margin-top: 12px; }
.combo-card { border: 1px solid #e2e8f0; border-radius: 12px; padding: 12px 14px; margin-bottom: 10px; background: #f8fafc; }
.combo-head { display: flex; flex-direction: column; gap: 2px; margin-bottom: 8px; }
.pph-input { width: 104px; text-align: right; padding: 4px 8px; }
.file-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.file-list li { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 12px; border: 1px solid #e2e8f0; border-radius: 10px; }
.absen-view { margin-top: 12px; border: 1px solid #e2e8f0; border-radius: 12px; padding: 10px; }
.absen-head { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.absen-search { max-width: 220px; }
.absen-scroll { max-height: 360px; overflow: auto; }
.row-off td { color: #94a3b8; }
.hnr-modal { display: flex; flex-direction: column; gap: 14px; }
.hnr-modal .drawer-section { margin: 0; }
.form-grid.three { grid-template-columns: repeat(3, minmax(0, 1fr)); }
/* Isi popup punya padding bawah 24px: footer ditarik ke tepi bawah supaya isian tidak kelihatan di bawahnya. */
.modal-foot { position: sticky; bottom: -24px; z-index: 2; margin-bottom: -24px; padding-bottom: 24px; background: #fff; border-top: 1px solid #e2e8f0; padding-top: 12px; display: flex; flex-direction: column; gap: 10px; }
.match-note { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.match-row { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1.4fr); align-items: center; gap: 10px; padding: 10px 12px; border: 1px solid #e2e8f0; border-radius: 12px; }
.match-name { font-weight: 600; display: flex; align-items: center; gap: 8px; }
.match-arrow { color: #94a3b8; }
@media (max-width: 720px) {
  .drawer-kpi-grid.four { grid-template-columns: 1fr 1fr; }
}
/* Bukti izin dan sakit */
.bukti-info { min-width: 0; }
.bukti-info .cell-sub { overflow-wrap: anywhere; }
.file-actions { display: inline-flex; gap: 6px; flex-shrink: 0; }
.ghost-btn.danger { color: #e11d48; border-color: #fecdd3; }
.ghost-btn.danger:hover:not(:disabled) { background: #fff1f2; }
.ghost-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.bukti-form { display: grid; grid-template-columns: minmax(0, 1.5fr) auto minmax(0, 1.3fr) auto; gap: 12px; align-items: start; padding: 12px 14px; border: 1px dashed #cbd5e1; border-radius: 12px; background: #f8fafc; }
.seg { display: inline-flex; align-items: center; gap: 2px; height: 36px; padding: 3px; border-radius: 10px; background: #f1f5f9; border: 1px solid #e2e8f0; }
.seg label { position: relative; display: inline-flex; align-items: center; height: 28px; padding: 0 14px; border-radius: 8px; font-size: 0.8rem; font-weight: 600; color: #475569; cursor: pointer; }
.seg label.on { background: #fff; color: #0f172a; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.12); }
.seg label:focus-within { box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.35); }
.seg input { position: absolute; opacity: 0; width: 1px; height: 1px; pointer-events: none; }
@media (max-width: 720px) {
  .bukti-form { grid-template-columns: 1fr; }
}
</style>

<style>
/* Footer drawer Honorarium (drawer di-teleport ke body, jadi tidak bisa pakai scoped) */
.hnr-drawer .p-drawer-footer { padding: 14px 24px 18px; border-top: 1px solid #e2e8f0; background: #fff; box-shadow: 0 -8px 20px -16px rgba(15, 23, 42, 0.3); }
</style>
