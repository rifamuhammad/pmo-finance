<script setup lang="ts">
/**
 * FIN-30 Input Pendapatan Harian oleh Staf Unit.
 * Isian: jenis pendapatan, tanggal, nama pembayar, rincian, uraian kegiatan, sumber pembayaran (dropdown per baris
 * dengan nominal dan bukti bayar), dokumen pendukung (bisa lebih dari satu, nama diisi manual), dan catatan.
 * Bukti bayar wajib untuk setiap sumber, termasuk Tunai. Status Draft lalu Kirim.
 * Invoice tidak dipilih di sini: dilengkapi lewat tombol Lengkapi Invoice di tabel Buku Harian
 * (tautkan ke invoice yang sudah ada untuk DP/termin/pelunasan, atau buat invoice baru).
 * Unit tidak dipilih di sini: server mengisinya dari akun Staf Unit.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import ModalDialog from './ModalDialog.vue';
import CurrencyInput from './CurrencyInput.vue';
import Select from 'primevue/select';
import { apiFetch, fetchApiBlob } from '../services/api';
import { useAuthStore } from '../stores/auth';
import { customerKindPayload, type CustomerKind } from '../utils/customerKind';
import CustomerKindSelect from './CustomerKindSelect.vue';

type Source = 'TRANSFER' | 'QRIS' | 'DEBIT' | 'KREDIT' | 'TUNAI';
type RevenueType = 'EKSTERNAL' | 'INTERNAL_UT';

interface ProofMeta {
  id: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
}
interface SupportingDoc {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
}
interface DailyRevenue {
  id: string;
  receiptNumber: string;
  status: string;
  revenueType: RevenueType;
  businessUnitName: string | null;
  paymentDate: string;
  payerName: string;
  customerId: string | null;
  activityTitle: string;
  rincianLabel: string;
  businessUnitId: string | null;
  productServiceId: string | null;
  isAdhoc?: boolean;
  serviceSku: string | null;
  customerInvoiceId: string | null;
  invoiceDocNumber: string | null;
  paymentStage?: PaymentStage;
  installmentLabel?: string | null;
  installmentAmount?: string | null;
  revenueAccountCode: string | null;
  notes: string | null;
  grossAmount: string;
  lines: Array<{ id: string; source: Source; amount: string; proof: ProofMeta | null }>;
  documents: SupportingDoc[];
  // FIN-34
  unitVerifiedByName: string | null;
  unitVerifiedAt: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  returnReason: string | null;
  returnedByName: string | null;
}

interface SourceRow {
  key: number;
  source: Source | '';
  amount: number;
}
interface FilePick {
  dataUrl: string;
  fileName: string;
}
interface NewDoc {
  key: number;
  name: string;
  file: FilePick | null;
}

const props = defineProps<{
  open: boolean;
  /** Id catatan yang dibuka. Kosong berarti catatan baru. */
  entryId?: string | null;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'saved', payload: { receiptNumber: string; submitted: boolean }): void;
}>();

const auth = useAuthStore();

const SOURCES: Array<{ value: Source; label: string }> = [
  { value: 'TRANSFER', label: 'Transfer' },
  { value: 'QRIS', label: 'QRIS' },
  { value: 'DEBIT', label: 'Kartu Debit' },
  { value: 'KREDIT', label: 'Kartu Kredit' },
  { value: 'TUNAI', label: 'Tunai' },
];
const MAX_PROOF_BYTES = 4 * 1024 * 1024;
const MAX_DOCS = 10;
const ACCEPT = 'image/jpeg,image/png,image/webp,application/pdf';

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

let keySeq = 0;
const nextKey = () => ++keySeq;

type PaymentStage = 'PELUNASAN' | 'UANG_MUKA' | 'TERMIN';
// Jenis pembayaran dipilih saat input; saat Lengkapi Invoice catatan membayar item jadwal invoice dengan jenis ini.
const PAYMENT_STAGE_OPTIONS: Array<{ value: PaymentStage; label: string }> = [
  { value: 'PELUNASAN', label: 'Pelunasan' },
  { value: 'UANG_MUKA', label: 'DP' },
  { value: 'TERMIN', label: 'Termin' },
];

function emptyForm() {
  return {
    revenueType: 'EKSTERNAL' as RevenueType,
    // Sengaja kosong: Staf Unit wajib memilih DP / Termin / Pelunasan supaya tidak terlewat jadi Pelunasan.
    paymentStage: '' as PaymentStage | '',
    paymentDate: todayIso(),
    payerName: '',
    // Nama pembayar mengikuti Master Pelanggan: pilih dari master atau ketik manual (tersimpan ke master).
    payerMode: 'MASTER' as 'MASTER' | 'MANUAL',
    customerId: '',
    payerKind: '' as CustomerKind | '',
    activityTitle: '',
    rincianLabel: '',
    productServiceId: '',
    // Adhoc: layanan di luar DRAUK/RAB. Rincian diketik, Akun COA dipilih dari master (hanya Eksternal).
    isAdhoc: false,
    adhocAccountCode: '',
    notes: '',
  };
}

interface CustomerOption {
  id: string;
  name: string;
  organizationType: string;
  category?: string;
}
const customers = ref<CustomerOption[]>([]);
const customerSelectOptions = computed(() =>
  customers.value.map((c) => ({ id: c.id, optionLabel: `${c.name} · ${c.category === 'PERORANGAN' ? 'Perorangan' : 'Bisnis'}` }))
);
async function loadCustomers() {
  try {
    customers.value = (await apiFetch<CustomerOption[]>('/revenue/customers')).data;
  } catch {
    customers.value = [];
  }
}
/** Catatan lama tanpa pelanggan: nama yang sama persis dengan master langsung terpilih, selain itu jadi ketik manual. */
function matchPayerToMaster() {
  if (form.value.customerId || !form.value.payerName) return;
  const norm = (v: string) => v.trim().toLowerCase().replace(/\s+/g, ' ');
  const hit = customers.value.find((c) => norm(c.name) === norm(form.value.payerName));
  if (hit) {
    form.value.customerId = hit.id;
    form.value.payerMode = 'MASTER';
  } else {
    form.value.payerMode = 'MANUAL';
  }
}
function togglePayerMode() {
  form.value.payerMode = form.value.payerMode === 'MANUAL' ? 'MASTER' : 'MANUAL';
  if (form.value.payerMode === 'MANUAL') form.value.customerId = '';
}

/** Rincian dipilih dari master Tarif Layanan unit. Akun COA mengikuti layanan. */
interface ServiceOption {
  id: string;
  sku: string;
  name: string;
  category: string;
  unit: string;
  unitPrice: string;
  revenueAccountCode: string;
  revenueAccountName: string | null;
}
const serviceOptions = ref<ServiceOption[]>([]);
const serviceLoadError = ref('');
/** Pilihan layanan untuk dropdown yang bisa dicari: tanpa pengelompokan kategori. */
const serviceSelectOptions = computed(() =>
  serviceOptions.value.map((o) => ({ ...o, optionLabel: o.name }))
);
const selectedService = computed(() => serviceOptions.value.find((o) => o.id === form.value.productServiceId) ?? null);
/** Catatan lama yang rinciannya masih teks bebas dan belum terpetakan ke layanan. */
const legacyRincian = computed(() => (entry.value && !entry.value.productServiceId && !form.value.productServiceId ? entry.value.rincianLabel : ''));

async function loadServiceOptions(unitId: string | null | undefined) {
  serviceLoadError.value = '';
  try {
    const qs = unitId ? `?businessUnitId=${encodeURIComponent(unitId)}` : '';
    serviceOptions.value = (await apiFetch<ServiceOption[]>(`/revenue/daily-revenues/service-options${qs}`)).data;
  } catch (err: any) {
    serviceOptions.value = [];
    serviceLoadError.value = err.message || 'Gagal memuat daftar layanan.';
  }
}

/** Akun COA pendapatan untuk layanan adhoc. Dimuat saat mode adhoc pertama kali dibuka. */
interface CoaOption {
  code: string;
  name: string;
}
const adhocCoaOptions = ref<CoaOption[]>([]);
const adhocCoaSelectOptions = computed(() => adhocCoaOptions.value.map((c) => ({ code: c.code, optionLabel: `${c.code} · ${c.name}` })));
async function loadAdhocCoaOptions() {
  if (adhocCoaOptions.value.length) return;
  try {
    adhocCoaOptions.value = (await apiFetch<CoaOption[]>('/revenue/daily-revenues/adhoc-coa-options')).data;
  } catch (err: any) {
    serviceLoadError.value = err.message || 'Gagal memuat daftar Akun COA.';
  }
}
function toggleAdhoc() {
  form.value.isAdhoc = !form.value.isAdhoc;
  if (form.value.isAdhoc) {
    form.value.productServiceId = '';
    void loadAdhocCoaOptions();
  } else {
    form.value.adhocAccountCode = '';
  }
}

const form = ref(emptyForm());
// Adhoc hanya untuk Eksternal: pindah ke Internal UT kembali ke Tarif Layanan.
watch(
  () => form.value.revenueType,
  (t) => {
    if (t !== 'EKSTERNAL' && form.value.isAdhoc) toggleAdhoc();
  }
);
const rows = ref<SourceRow[]>([{ key: nextKey(), source: '', amount: 0 }]);
const pendingProofs = ref<Record<number, FilePick>>({});
const newDocs = ref<NewDoc[]>([]);
const entry = ref<DailyRevenue | null>(null);
const loading = ref(false);
const busy = ref(false);
const errorMsg = ref('');

const isDraft = computed(() => !entry.value || entry.value.status === 'DRAFT');
const canEdit = computed(() => isDraft.value && auth.hasPermission('revenue:create'));
const canSubmit = computed(() => isDraft.value && auth.hasPermission('revenue:submit'));
const unitName = computed(() => entry.value?.businessUnitName || auth.user?.businessUnitName || 'Unit Anda');

const filledRows = computed(() => rows.value.filter((r) => r.source && Number(r.amount || 0) > 0));
const total = computed(() => filledRows.value.reduce((sum, r) => sum + Number(r.amount || 0), 0));
const savedDocs = computed(() => entry.value?.documents ?? []);
const docCount = computed(() => savedDocs.value.length + newDocs.value.length);

// Ikon per sumber bayar (garis tipis, senada dengan ikon sidebar).
const SOURCE_ICON: Record<Source, string> = {
  TRANSFER: '<path d="M8 3 4 7l4 4"/><path d="M4 7h16"/><path d="m16 21 4-4-4-4"/><path d="M20 17H4"/>',
  QRIS: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3z"/><path d="M21 14v7h-7"/>',
  DEBIT: '<rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/>',
  KREDIT: '<rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/><line x1="6" y1="15" x2="10" y2="15"/>',
  TUNAI: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/>',
};
const proofState = (r: SourceRow): 'new' | 'saved' | 'missing' => (pendingProofs.value[r.key] ? 'new' : savedProof(r) ? 'saved' : 'missing');

function sourceLabel(source: Source | ''): string {
  return SOURCES.find((s) => s.value === source)?.label ?? '';
}

/** Sumber yang masih bisa dipilih di baris ini (tidak boleh sama dengan baris lain). */
function optionsFor(row: SourceRow) {
  const used = new Set(rows.value.filter((r) => r.key !== row.key && r.source).map((r) => r.source));
  return SOURCES.filter((s) => !used.has(s.value));
}

function savedProof(row: SourceRow): ProofMeta | null {
  if (!row.source) return null;
  return entry.value?.lines.find((l) => l.source === row.source)?.proof ?? null;
}

const missingProofs = computed(() =>
  filledRows.value.filter((r) => !savedProof(r) && !pendingProofs.value[r.key]).map((r) => sourceLabel(r.source))
);

function addRow() {
  if (rows.value.length >= SOURCES.length) return;
  rows.value.push({ key: nextKey(), source: '', amount: 0 });
}

function removeRow(key: number) {
  if (rows.value.length <= 1) return;
  rows.value = rows.value.filter((r) => r.key !== key);
  const next = { ...pendingProofs.value };
  delete next[key];
  pendingProofs.value = next;
}

function addDoc() {
  if (docCount.value >= MAX_DOCS) return;
  newDocs.value.push({ key: nextKey(), name: '', file: null });
}

function removeNewDoc(key: number) {
  newDocs.value = newDocs.value.filter((d) => d.key !== key);
}

function formatIdr(n: number | string): string {
  return new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 2 }).format(Number(n || 0));
}

function formatTrailTime(iso: string | null): string {
  if (!iso) return '-';
  return new Date(iso).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
}

function statusLabel(status: string): string {
  if (status === 'DRAFT') return 'Draft';
  if (status === 'PENDING_APPROVAL') return entry.value?.customerInvoiceId ? 'Menunggu finalisasi Bendahara' : 'Terkirim, lengkapi invoice';
  if (status === 'UNIT_VERIFIED') return 'Terverifikasi Manajer Unit, menunggu finalisasi Bendahara';
  if (status === 'APPROVED') return 'Final';
  if (status === 'REJECTED') return 'Ditolak';
  return status;
}

function fillFrom(data: DailyRevenue) {
  entry.value = data;
  form.value = {
    revenueType: data.revenueType,
    paymentStage: (data.paymentStage || 'PELUNASAN') as PaymentStage | '',
    paymentDate: data.paymentDate,
    payerName: data.payerName || '',
    payerMode: 'MASTER',
    customerId: data.customerId || '',
    payerKind: '',
    activityTitle: data.activityTitle || '',
    rincianLabel: data.rincianLabel || '',
    productServiceId: data.productServiceId || '',
    isAdhoc: Boolean(data.isAdhoc),
    adhocAccountCode: data.isAdhoc ? data.revenueAccountCode || '' : '',
    notes: data.notes || '',
  };
  rows.value = data.lines.length
    ? data.lines.map((l) => ({ key: nextKey(), source: l.source, amount: Number(l.amount) }))
    : [{ key: nextKey(), source: '', amount: 0 }];
  pendingProofs.value = {};
}

watch(
  () => [props.open, props.entryId] as const,
  async ([open, id]) => {
    if (!open) return;
    errorMsg.value = '';
    pendingProofs.value = {};
    newDocs.value = [];
    entry.value = null;
    form.value = emptyForm();
    rows.value = [{ key: nextKey(), source: '', amount: 0 }];
    if (!id) {
      if (auth.hasPermission('revenue:create')) await Promise.all([loadServiceOptions(auth.user?.businessUnitId), loadCustomers()]);
      return;
    }
    loading.value = true;
    try {
      const res = await apiFetch<DailyRevenue>(`/revenue/daily-revenues/${encodeURIComponent(id)}`);
      fillFrom(res.data);
      if (res.data.status === 'DRAFT' && auth.hasPermission('revenue:create')) {
        await Promise.all([loadServiceOptions(res.data.businessUnitId), loadCustomers()]);
        matchPayerToMaster();
        if (form.value.isAdhoc) await loadAdhocCoaOptions();
        // Rincian lama yang namanya sama persis dengan layanan langsung terpilih.
        if (!form.value.isAdhoc && !form.value.productServiceId && res.data.rincianLabel) {
          const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');
          const hit = serviceOptions.value.find((o) => norm(o.name) === norm(res.data.rincianLabel) || norm(o.sku) === norm(res.data.rincianLabel));
          if (hit) form.value.productServiceId = hit.id;
        }
      }
    } catch (err: any) {
      errorMsg.value = err.message || 'Gagal memuat catatan pendapatan harian.';
    } finally {
      loading.value = false;
    }
  },
  { immediate: true }
);

function readFile(e: Event, done: (pick: FilePick) => void) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (!ACCEPT.split(',').includes(file.type)) {
    errorMsg.value = 'Jenis file tidak didukung. Gunakan JPG, PNG, WebP, atau PDF.';
    return;
  }
  if (file.size > MAX_PROOF_BYTES) {
    errorMsg.value = 'Ukuran file maksimal 4 MB.';
    return;
  }
  const reader = new FileReader();
  reader.onload = () => done({ dataUrl: String(reader.result), fileName: file.name });
  reader.readAsDataURL(file);
}

function onProofChange(row: SourceRow, e: Event) {
  readFile(e, (pick) => {
    pendingProofs.value = { ...pendingProofs.value, [row.key]: pick };
  });
}

function onDocFileChange(doc: NewDoc, e: Event) {
  readFile(e, (pick) => {
    doc.file = pick;
    if (!doc.name.trim()) doc.name = pick.fileName.replace(/\.[A-Za-z0-9]{2,5}$/, '');
  });
}

async function openFile(path: string) {
  try {
    const { blob } = await fetchApiBlob(path);
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal membuka file.';
  }
}

function viewProof(row: SourceRow) {
  if (entry.value && row.source) openFile(`/revenue/daily-revenues/${entry.value.id}/lines/${row.source}/proof`);
}

function viewDoc(doc: SupportingDoc) {
  if (entry.value) openFile(`/revenue/daily-revenues/${entry.value.id}/documents/${doc.id}`);
}

async function deleteSavedDoc(doc: SupportingDoc) {
  if (!entry.value || !window.confirm(`Hapus dokumen "${doc.name}"?`)) return;
  errorMsg.value = '';
  try {
    await apiFetch(`/revenue/daily-revenues/${entry.value.id}/documents/${doc.id}`, { method: 'DELETE' });
    entry.value = { ...entry.value, documents: entry.value.documents.filter((d) => d.id !== doc.id) };
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal menghapus dokumen.';
  }
}

function toMoneyString(n: number): string {
  return (Math.round(Number(n) * 100) / 100).toFixed(2);
}

/** Cek isian sebelum disimpan. Mengembalikan pesan kesalahan atau string kosong. */
function validate(): string {
  if (!form.value.paymentStage) return STAGE_REQUIRED_MSG;
  if (rows.value.some((r) => (r.source && !(Number(r.amount) > 0)) || (!r.source && Number(r.amount) > 0))) {
    return 'Setiap baris sumber pembayaran wajib memilih sumber dan mengisi nominal.';
  }
  if (form.value.payerMode === 'MASTER' && !form.value.customerId) {
    return 'Pilih nama pembayar dari Master Pelanggan, atau klik Ketik manual untuk pembayar yang belum tercatat.';
  }
  if (form.value.payerMode === 'MANUAL' && form.value.payerName.trim().length < 3) return 'Isi nama pembayar minimal 3 huruf.';
  if (form.value.payerMode === 'MANUAL' && !form.value.payerKind) return 'Pilih kategori pembayar: Perorangan atau Bisnis.';
  if (form.value.isAdhoc) {
    if (form.value.rincianLabel.trim().length < 2) return 'Isi nama layanan adhoc minimal 2 huruf.';
    if (!form.value.adhocAccountCode) return 'Pilih Akun COA pendapatan untuk layanan adhoc.';
  } else if (!form.value.productServiceId) {
    return 'Pilih rincian layanan dari Tarif Layanan, atau klik Di luar DRAUK untuk layanan adhoc.';
  }
  if (filledRows.value.length === 0) return 'Pilih sumber pembayaran dan isi nominalnya.';
  const bad = newDocs.value.find((d) => (d.name.trim() || d.file) && (d.name.trim().length < 2 || !d.file));
  if (bad) return 'Setiap dokumen pendukung wajib punya nama (minimal 2 huruf) dan file.';
  return '';
}

function buildPayload() {
  return {
    revenueType: form.value.revenueType,
    paymentStage: form.value.paymentStage as PaymentStage,
    paymentDate: form.value.paymentDate,
    ...(form.value.payerMode === 'MASTER'
      ? {
          customerId: form.value.customerId,
          payerName: customers.value.find((c) => c.id === form.value.customerId)?.name ?? form.value.payerName.trim(),
        }
      : {
          payerName: form.value.payerName.trim(),
          newCustomer: { name: form.value.payerName.trim(), ...customerKindPayload(form.value.payerKind as CustomerKind) },
        }),
    activityTitle: form.value.activityTitle.trim(),
    ...(form.value.isAdhoc
      ? { isAdhoc: true, productServiceId: null, adhocAccountCode: form.value.adhocAccountCode, rincianLabel: form.value.rincianLabel.trim() }
      : { productServiceId: form.value.productServiceId, rincianLabel: selectedService.value?.name ?? form.value.rincianLabel.trim() }),
    ...(form.value.notes.trim() ? { notes: form.value.notes.trim() } : {}),
    lines: filledRows.value.map((r) => ({ source: r.source, amount: toMoneyString(r.amount) })),
  };
}

/** Simpan Draft lalu unggah bukti bayar dan dokumen pendukung yang baru dipilih. Mengembalikan catatan terbaru. */
async function saveDraft(): Promise<DailyRevenue> {
  const invalid = validate();
  if (invalid) throw new Error(invalid);
  const payload = buildPayload();
  const saved = entry.value
    ? await apiFetch<DailyRevenue>(`/revenue/daily-revenues/${entry.value.id}`, { method: 'PUT', body: JSON.stringify(payload) })
    : await apiFetch<DailyRevenue>('/revenue/daily-revenues', { method: 'POST', body: JSON.stringify(payload) });
  entry.value = saved.data;
  const id = saved.data.id;
  // Pembayar manual sudah tersimpan ke Master Pelanggan: form beralih ke pelanggan master itu.
  if (form.value.payerMode === 'MANUAL' && saved.data.customerId) {
    await loadCustomers();
    form.value.payerMode = 'MASTER';
    form.value.customerId = saved.data.customerId;
    form.value.payerKind = '';
  }

  for (const r of filledRows.value) {
    const file = pendingProofs.value[r.key];
    if (!file) continue;
    await apiFetch(`/revenue/daily-revenues/${id}/lines/${r.source}/proof`, {
      method: 'POST',
      body: JSON.stringify({ dataUrl: file.dataUrl, fileName: file.fileName }),
    });
    const next = { ...pendingProofs.value };
    delete next[r.key];
    pendingProofs.value = next;
  }

  for (const d of [...newDocs.value]) {
    if (!d.file) continue;
    await apiFetch(`/revenue/daily-revenues/${id}/documents`, {
      method: 'POST',
      body: JSON.stringify({ name: d.name.trim(), dataUrl: d.file.dataUrl, fileName: d.file.fileName }),
    });
    removeNewDoc(d.key);
  }
  newDocs.value = [];

  const fresh = await apiFetch<DailyRevenue>(`/revenue/daily-revenues/${id}`);
  fillFrom(fresh.data);
  return fresh.data;
}

const STAGE_REQUIRED_MSG = 'Pilih jenis pembayaran dulu: DP, Termin, atau Pelunasan.';
// Alert mengambang di kanan bila jenis pembayaran belum dipilih saat Simpan / Kirim.
const stageToast = ref(false);
const stageMissing = ref(false);
let stageToastTimer: ReturnType<typeof setTimeout> | null = null;
const stageGroupEl = ref<HTMLElement | null>(null);

/** true kalau jenis pembayaran sudah dipilih; kalau belum, tampilkan alert dan sorot pilihannya. */
function ensureStageChosen(): boolean {
  if (form.value.paymentStage) return true;
  stageMissing.value = true;
  stageToast.value = true;
  if (stageToastTimer) clearTimeout(stageToastTimer);
  stageToastTimer = setTimeout(() => (stageToast.value = false), 5000);
  stageGroupEl.value?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  return false;
}

function chooseStage(v: PaymentStage) {
  form.value.paymentStage = v;
  stageMissing.value = false;
  stageToast.value = false;
}

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) {
      stageToast.value = false;
      stageMissing.value = false;
    }
  }
);

onBeforeUnmount(() => {
  if (stageToastTimer) clearTimeout(stageToastTimer);
});

async function onSaveDraft() {
  if (busy.value) return;
  errorMsg.value = '';
  if (!ensureStageChosen()) return;
  busy.value = true;
  try {
    const saved = await saveDraft();
    emit('saved', { receiptNumber: saved.receiptNumber, submitted: false });
    emit('close');
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal menyimpan Draft.';
  } finally {
    busy.value = false;
  }
}

async function onSubmit() {
  if (busy.value) return;
  errorMsg.value = '';
  if (!ensureStageChosen()) return;
  const invalid = validate();
  if (invalid) {
    errorMsg.value = invalid;
    return;
  }
  if (missingProofs.value.length > 0) {
    errorMsg.value = `Bukti bayar wajib untuk semua sumber. Belum ada bukti: ${missingProofs.value.join(', ')}.`;
    return;
  }
  busy.value = true;
  try {
    const saved = await saveDraft();
    await apiFetch(`/revenue/daily-revenues/${saved.id}/submit`, { method: 'POST', body: '{}' });
    emit('saved', { receiptNumber: saved.receiptNumber, submitted: true });
    emit('close');
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengirim catatan.';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <ModalDialog
    :open="open"
    :title="entry ? `Pendapatan Harian ${entry.receiptNumber}` : 'Input Pendapatan Harian'"
    maxWidth="860px"
    @close="emit('close')"
  >
    <div v-if="loading" class="ph-muted">Memuat catatan...</div>
    <form v-else class="ph-form" @submit.prevent="onSubmit">
      <div v-if="errorMsg" class="ph-alert" role="alert">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        <span>{{ errorMsg }}</span>
      </div>

      <!-- Ringkasan atas: unit, status, invoice -->
      <div class="ph-top">
        <span class="ph-unit">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 21h18"/><path d="M5 21V7l7-4 7 4v14"/><path d="M9 9h1M14 9h1M9 13h1M14 13h1M10 21v-4h4v4"/></svg>
          {{ unitName }}
        </span>
        <span v-if="entry" class="ph-status" :data-status="entry.status">{{ statusLabel(entry.status) }}</span>
      </div>
      <div v-if="entry?.returnReason" class="ph-alert" role="status">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>
        <span>Dikembalikan {{ entry.returnedByName || '' }}: {{ entry.returnReason }}</span>
      </div>
      <ul v-if="entry?.unitVerifiedByName || entry?.approvedByName" class="ph-trail">
        <li v-if="entry.unitVerifiedByName">Diverifikasi {{ entry.unitVerifiedByName }} · {{ formatTrailTime(entry.unitVerifiedAt) }}</li>
        <li v-if="entry.approvedByName">Difinalisasi {{ entry.approvedByName }} · {{ formatTrailTime(entry.approvedAt) }}</li>
      </ul>
      <div v-if="entry" class="ph-invoice" :class="{ missing: !entry.customerInvoiceId }">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
        <template v-if="entry.customerInvoiceId">Invoice <strong>{{ entry.invoiceDocNumber }}</strong><template v-if="entry.installmentLabel"> · {{ entry.installmentLabel }} {{ Number(entry.installmentAmount || 0).toLocaleString('id-ID') }}</template> · COA {{ entry.revenueAccountCode }}</template>
        <template v-else>Belum ada invoice. Setelah dikirim, klik <strong>Lengkapi Invoice</strong> di tabel.</template>
      </div>

      <!-- 1. Data pembayaran -->
      <section class="ph-card">
        <h4 class="ph-card-title"><span class="ph-step">1</span>Data Pembayaran</h4>
        <fieldset class="ph-fieldset" :disabled="!canEdit">
          <div class="ph-type-row">
          <div class="ph-type" role="radiogroup" aria-label="Jenis pendapatan">
            <button type="button" class="ph-type-btn" :class="{ active: form.revenueType === 'EKSTERNAL' }" @click="form.revenueType = 'EKSTERNAL'">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
              Eksternal
            </button>
            <button type="button" class="ph-type-btn" :class="{ active: form.revenueType === 'INTERNAL_UT' }" @click="form.revenueType = 'INTERNAL_UT'">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 10 12 5 2 10l10 5 10-5z"/><path d="M6 12v5c3 2 9 2 12 0v-5"/></svg>
              Internal UT
            </button>
          </div>
          <div ref="stageGroupEl" class="ph-stage" :class="{ missing: stageMissing }">
            <span class="ph-stage-label">Jenis pembayaran <span class="ph-req">*</span></span>
            <div class="ph-type" role="radiogroup" aria-label="Jenis pembayaran" aria-required="true">
              <button
                v-for="o in PAYMENT_STAGE_OPTIONS"
                :key="o.value"
                type="button"
                class="ph-type-btn"
                :class="{ active: form.paymentStage === o.value }"
                role="radio"
                :aria-checked="form.paymentStage === o.value"
                @click="chooseStage(o.value)"
              >
                {{ o.label }}
              </button>
            </div>
          </div>
          </div>
          <div class="ph-grid">
            <label class="ph-field">
              <span>Tanggal <span class="ph-req">*</span></span>
              <input v-model="form.paymentDate" type="date" class="input" :max="todayIso()" required />
            </label>
            <div class="ph-field ph-span-2">
              <span class="ph-label-row">
                <span>Nama pembayar <span class="ph-req">*</span></span>
                <button v-if="canEdit" type="button" class="ph-link-btn" @click="togglePayerMode">
                  {{ form.payerMode === 'MANUAL' ? 'Pilih dari master' : 'Ketik manual' }}
                </button>
              </span>
              <input v-if="!canEdit" type="text" class="input" :value="form.payerName" disabled />
              <div v-else-if="form.payerMode === 'MANUAL'" class="ph-manual-payer">
                <input v-model="form.payerName" type="text" class="input" maxlength="200" placeholder="Nama pembayar yang belum tercatat" />
                <CustomerKindSelect v-model="form.payerKind" placeholder="Kategori" class="ph-pv-select" />
              </div>
              <Select
                v-else
                v-model="form.customerId"
                :options="customerSelectOptions"
                optionLabel="optionLabel"
                optionValue="id"
                filter
                filterPlaceholder="Cari nama pelanggan / instansi..."
                emptyFilterMessage="Pelanggan tidak ditemukan"
                placeholder="Pilih dari Master Pelanggan"
                class="ph-pv-select"
                aria-label="Nama pembayar"
              />
            </div>
            <div class="ph-span-full ph-pair">
              <div class="ph-field">
                <span class="ph-label-row">
                  <span>
                    Rincian layanan <span class="ph-req">*</span>
                    <span v-if="form.isAdhoc" class="ph-adhoc-tag" title="Layanan di luar DRAUK/RAB">Adhoc</span>
                  </span>
                  <button v-if="canEdit && form.revenueType === 'EKSTERNAL'" type="button" class="ph-link-btn" @click="toggleAdhoc">
                    {{ form.isAdhoc ? 'Pilih dari Tarif Layanan' : 'Di luar DRAUK (adhoc)' }}
                  </button>
                </span>
                <template v-if="canEdit && form.isAdhoc">
                  <input v-model="form.rincianLabel" type="text" class="input" maxlength="120" placeholder="Nama layanan adhoc, mis. Sewa Aula Tambahan" />
                  <Select
                    v-model="form.adhocAccountCode"
                    :options="adhocCoaSelectOptions"
                    optionLabel="optionLabel"
                    optionValue="code"
                    filter
                    filterPlaceholder="Cari kode / nama akun..."
                    emptyFilterMessage="Akun tidak ditemukan"
                    placeholder="Pilih Akun COA pendapatan"
                    class="ph-pv-select ph-adhoc-coa"
                    aria-label="Akun COA layanan adhoc"
                  />
                  <small class="ph-svc-hint">Layanan di luar DRAUK/RAB. Realisasi masuk Eksternal unit; skema pajak mengikuti COA dan dicek Bendahara.</small>
                </template>
                <Select
                  v-else-if="canEdit"
                  v-model="form.productServiceId"
                  :options="serviceSelectOptions"
                  optionLabel="optionLabel"
                  optionValue="id"
                  
                  filter
                  filterPlaceholder="Cari nama layanan..."
                  emptyFilterMessage="Layanan tidak ditemukan"
                  emptyMessage="Tarif Layanan unit belum ada"
                  :placeholder="serviceOptions.length ? 'Pilih dari Tarif Layanan' : 'Tarif Layanan unit belum ada'"
                  class="ph-pv-select"
                  aria-label="Rincian layanan"
                />
                <input v-else type="text" class="input" :value="form.rincianLabel" disabled />
                <small v-if="!canEdit && form.isAdhoc" class="ph-svc-hint">Akun COA {{ form.adhocAccountCode || entry?.revenueAccountCode || '-' }}</small>
                <small v-if="selectedService && !form.isAdhoc" class="ph-svc-hint">
                  Akun COA {{ selectedService.revenueAccountCode }}<template v-if="selectedService.revenueAccountName"> · {{ selectedService.revenueAccountName }}</template>
                  · tarif {{ Number(selectedService.unitPrice).toLocaleString('id-ID') }} / {{ selectedService.unit }}
                </small>
                <small v-else-if="canEdit && legacyRincian && !form.isAdhoc" class="ph-svc-warn">Rincian lama "{{ legacyRincian }}" belum terhubung ke layanan. Pilih layanan yang sesuai.</small>
                <small v-if="serviceLoadError" class="ph-svc-warn">{{ serviceLoadError }}</small>
              </div>
              <label class="ph-field">
                <span>Uraian kegiatan <span class="ph-req">*</span></span>
                <input v-model="form.activityTitle" type="text" class="input" maxlength="300" placeholder="Contoh: Pelatihan Pengadaan Barang dan Jasa" required />
              </label>
            </div>
          </div>
        </fieldset>
      </section>

      <!-- 2. Sumber pembayaran dan bukti -->
      <section class="ph-card">
        <h4 class="ph-card-title">
          <span class="ph-step">2</span>Sumber Pembayaran
          <span class="ph-card-hint">Bukti wajib tiap sumber · JPG, PNG, PDF maks 4 MB</span>
          <button v-if="canEdit && rows.length < SOURCES.length" type="button" class="ph-add ph-add-right" @click="addRow">+ Tambah sumber</button>
        </h4>
        <div v-for="r in rows" :key="r.key" class="ph-src" :data-proof="r.source ? proofState(r) : ''">
          <span class="ph-src-ico" aria-hidden="true">
            <svg v-if="r.source" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" v-html="SOURCE_ICON[r.source]"></svg>
            <svg v-else width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>
          </span>
          <select v-model="r.source" class="input" :disabled="!canEdit" aria-label="Sumber pembayaran">
            <option value="" disabled>Pilih sumber</option>
            <option v-for="o in optionsFor(r)" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
          <div class="ph-amount"><CurrencyInput v-model="r.amount" :disabled="!canEdit || !r.source" placeholder="0" /></div>
          <div class="ph-proof">
            <template v-if="r.source">
              <button
                v-if="proofState(r) === 'saved'"
                type="button"
                class="ph-chip ok"
                :title="`Lihat ${savedProof(r)!.displayName}`"
                @click="viewProof(r)"
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
                Bukti
              </button>
              <span v-else-if="proofState(r) === 'new'" class="ph-chip new" :title="pendingProofs[r.key].fileName">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
                <span class="ph-chip-name">{{ pendingProofs[r.key].fileName }}</span>
              </span>
              <span v-else class="ph-chip missing">Belum ada bukti</span>
              <label v-if="canEdit" class="ph-icon-btn ph-upload" :title="proofState(r) === 'missing' ? 'Unggah bukti bayar' : 'Ganti bukti bayar'">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                <input type="file" :accept="ACCEPT" @change="onProofChange(r, $event)" />
              </label>
            </template>
            <button
              v-if="canEdit && rows.length > 1"
              type="button"
              class="ph-icon-btn danger"
              title="Hapus sumber"
              aria-label="Hapus baris sumber"
              @click="removeRow(r.key)"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
            </button>
          </div>
        </div>
        <div class="ph-total">
          <span></span>
          <span class="ph-total-value"><span>Total diterima</span><strong>{{ formatIdr(total) }}</strong></span>
        </div>
      </section>

      <!-- 3. Dokumen pendukung dan catatan (opsional) -->
      <section class="ph-card">
        <h4 class="ph-card-title">
          <span class="ph-step">3</span>Dokumen Pendukung
          <span class="ph-card-hint">Opsional</span>
          <button v-if="canEdit && docCount < MAX_DOCS" type="button" class="ph-add ph-add-right" @click="addDoc">+ Tambah dokumen</button>
        </h4>
        <div v-for="d in savedDocs" :key="d.id" class="ph-doc">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
          <button type="button" class="ph-doc-link" @click="viewDoc(d)">{{ d.name }}</button>
          <button v-if="canEdit" type="button" class="ph-icon-btn danger" title="Hapus dokumen" @click="deleteSavedDoc(d)">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
          </button>
        </div>
        <div v-for="d in newDocs" :key="d.key" class="ph-doc">
          <input v-model="d.name" type="text" class="input" maxlength="100" placeholder="Nama dokumen, contoh: Surat Tugas" />
          <span v-if="d.file" class="ph-chip new" :title="d.file.fileName"><span class="ph-chip-name">{{ d.file.fileName }}</span></span>
          <label class="ph-icon-btn ph-upload" :title="d.file ? 'Ganti file' : 'Pilih file'">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            <input type="file" :accept="ACCEPT" @change="onDocFileChange(d, $event)" />
          </label>
          <button type="button" class="ph-icon-btn danger" title="Hapus" @click="removeNewDoc(d.key)">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
        <textarea v-model="form.notes" class="input ph-notes" rows="2" maxlength="1000" :disabled="!canEdit" placeholder="Catatan (opsional)"></textarea>
      </section>

      <div class="ph-actions">
        <button type="button" class="ph-btn soft" :disabled="busy" @click="emit('close')">Tutup</button>
        <button v-if="canEdit" type="button" class="ph-btn soft" :disabled="busy" @click="onSaveDraft">Simpan Draft</button>
        <button v-if="canSubmit" type="submit" class="ph-btn navy" :disabled="busy">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
          Simpan dan Kirim
        </button>
      </div>
    </form>
  </ModalDialog>
  <Teleport to="body">
    <Transition name="ph-toast">
      <div v-if="open && stageToast" class="ph-stage-toast" role="alert">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
        <div>
          <strong>Jenis pembayaran belum dipilih</strong>
          <span>Pilih DP, Termin, atau Pelunasan sebelum menyimpan.</span>
        </div>
        <button type="button" class="ph-toast-x" aria-label="Tutup pesan" @click="stageToast = false">&times;</button>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.ph-form { display: flex; flex-direction: column; gap: 14px; }
.ph-muted { color: #6b7280; font-size: 0.82rem; margin: 0; }
.ph-alert { display: flex; gap: 8px; align-items: flex-start; background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; border-radius: 10px; padding: 10px 12px; font-size: 0.86rem; }
.ph-alert svg { flex-shrink: 0; margin-top: 1px; }

.ph-top { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
.ph-unit { display: inline-flex; align-items: center; gap: 6px; padding: 4px 12px; border-radius: 9999px; background: #eff6ff; color: #034693; font-size: 0.82rem; font-weight: 600; }
.ph-status { padding: 3px 12px; border-radius: 9999px; font-size: 0.78rem; font-weight: 600; background: #f3f4f6; color: #374151; }
.ph-status[data-status='DRAFT'] { background: rgba(245, 158, 11, 0.14); color: #b45309; }
.ph-status[data-status='PENDING_APPROVAL'] { background: rgba(59, 130, 246, 0.12); color: #2563eb; }
.ph-status[data-status='UNIT_VERIFIED'] { background: #ede9fe; color: #5b21b6; }
.ph-status[data-status='APPROVED'] { background: rgba(16, 185, 129, 0.12); color: #059669; }
.ph-status[data-status='REJECTED'] { background: rgba(239, 68, 68, 0.12); color: #dc2626; }
.ph-trail { margin: 0; padding-left: 1.1rem; font-size: 0.82rem; color: #475569; }
.ph-invoice { display: flex; align-items: center; gap: 8px; border-radius: 10px; padding: 9px 12px; font-size: 0.84rem; background: #eff6ff; color: #1e3a8a; border: 1px solid #bfdbfe; }
.ph-invoice.missing { background: #fff7ed; color: #9a3412; border-color: #fed7aa; }

.ph-card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; background: #fff; }
.ph-card-title { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 0.92rem; font-weight: 600; color: #0b2144; }
.ph-step { width: 22px; height: 22px; border-radius: 9999px; background: #034693; color: #fff; font-size: 0.74rem; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; }
.ph-card-hint { font-size: 0.76rem; font-weight: 400; color: #6b7280; }
.ph-fieldset { border: 0; padding: 0; margin: 0; min-width: 0; display: flex; flex-direction: column; gap: 12px; }

.ph-type-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
.ph-stage { display: inline-flex; align-items: center; gap: 8px; }
.ph-stage-label { font-size: 0.8rem; color: #6b7280; }
.ph-stage.missing .ph-type { box-shadow: 0 0 0 2px #dc2626; border-radius: 9px; }
.ph-stage.missing .ph-stage-label { color: #b91c1c; font-weight: 600; }
.ph-stage-toast { position: fixed; top: 24px; right: 24px; z-index: 100000; display: flex; align-items: flex-start; gap: 10px; max-width: 360px; padding: 12px 14px; border-radius: 10px; background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; box-shadow: 0 12px 30px rgba(0, 0, 0, 0.18); }
.ph-stage-toast div { display: flex; flex-direction: column; gap: 2px; font-size: 0.84rem; }
.ph-stage-toast strong { font-size: 0.88rem; }
.ph-toast-x { border: none; background: transparent; color: #b91c1c; font-size: 18px; line-height: 1; cursor: pointer; }
.ph-toast-enter-active, .ph-toast-leave-active { transition: opacity 0.2s ease, transform 0.2s ease; }
.ph-toast-enter-from, .ph-toast-leave-to { opacity: 0; transform: translateX(16px); }
.ph-type { display: inline-flex; gap: 6px; padding: 4px; background: #f3f4f6; border-radius: 10px; align-self: flex-start; }
.ph-type-btn { display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 14px; border: none; border-radius: 7px; background: transparent; color: #6b7280; font-size: 0.84rem; font-weight: 500; cursor: pointer; }
.ph-type-btn.active { background: #034693; color: #fff; box-shadow: 0 1px 3px rgba(3, 70, 147, 0.3); }
.ph-type-btn:disabled { cursor: not-allowed; }

.ph-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.ph-span-2 { grid-column: span 2; }
.ph-label-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ph-link-btn { border: none; background: transparent; padding: 0; color: #034693; font-size: 0.76rem; font-weight: 600; cursor: pointer; }
.ph-link-btn:hover { text-decoration: underline; }
.ph-manual-payer { display: grid; grid-template-columns: minmax(0, 1fr) 210px; gap: 8px; }
.ph-span-full { grid-column: 1 / -1; }
.ph-field { display: flex; flex-direction: column; gap: 4px; font-size: 0.8rem; font-weight: 500; color: #374151; }
.ph-req { color: #dc2626; }

.ph-src { display: grid; grid-template-columns: 38px 170px minmax(150px, 220px) 1fr; gap: 10px; align-items: center; padding: 8px 10px; border-radius: 10px; background: #f9fafb; border: 1px solid #f3f4f6; }
.ph-src[data-proof='missing'] { border-color: #fed7aa; background: #fffbf5; }
.ph-src[data-proof='saved'], .ph-src[data-proof='new'] { border-color: #bbf7d0; background: #f6fef9; }
.ph-src-ico { width: 36px; height: 36px; border-radius: 9px; background: #fff; border: 1px solid #e5e7eb; color: #034693; display: inline-flex; align-items: center; justify-content: center; }
.ph-amount { display: flex; align-items: center; }
.ph-amount :deep(input) { font-variant-numeric: tabular-nums; font-weight: 600; }
.ph-proof { display: flex; align-items: center; justify-content: flex-end; gap: 6px; min-width: 0; }
.ph-chip { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 10px; border-radius: 9999px; font-size: 0.76rem; font-weight: 500; border: none; max-width: 180px; }
.ph-chip.ok { background: rgba(16, 185, 129, 0.12); color: #059669; cursor: pointer; }
.ph-chip.new { background: rgba(59, 130, 246, 0.12); color: #2563eb; }
.ph-chip.missing { background: rgba(245, 158, 11, 0.14); color: #b45309; }
.ph-chip-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ph-icon-btn { width: 32px; height: 32px; border-radius: 8px; border: 1px solid #e5e7eb; background: #fff; color: #374151; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex-shrink: 0; }
.ph-icon-btn:hover { background: #f3f4f6; color: #034693; }
.ph-icon-btn.danger { color: #9ca3af; }
.ph-icon-btn.danger:hover { color: #dc2626; background: #fef2f2; }
.ph-upload { position: relative; overflow: hidden; }
.ph-upload input { position: absolute; inset: 0; opacity: 0; cursor: pointer; }

.ph-total { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 10px 14px; border-radius: 10px; background: linear-gradient(135deg, #0b2144 0%, #034693 100%); color: #fff; }
.ph-total-value { display: inline-flex; align-items: baseline; gap: 10px; }
.ph-total-value > span { font-size: 0.8rem; color: rgba(255, 255, 255, 0.85); }
.ph-total-value strong { font-size: 1.15rem; font-variant-numeric: tabular-nums; letter-spacing: -0.01em; }
.ph-add { border: none; background: transparent; color: #034693; font-size: 0.82rem; font-weight: 600; cursor: pointer; padding: 4px 0; }
.ph-add-right { margin-left: auto; }

.ph-doc { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: 10px; background: #f9fafb; color: #034693; }
.ph-doc .input { flex: 1; }
.ph-doc-link { flex: 1; border: none; background: transparent; text-align: left; color: #111827; font-size: 0.86rem; font-weight: 500; cursor: pointer; padding: 0; }
.ph-doc-link:hover { color: #034693; text-decoration: underline; }
.ph-notes { resize: vertical; }

.ph-actions { display: flex; justify-content: flex-end; gap: 8px; padding-top: 4px; }
.ph-btn { display: inline-flex; align-items: center; gap: 6px; height: 38px; padding: 0 16px; border-radius: 9999px; font-size: 0.86rem; font-weight: 500; cursor: pointer; }
.ph-btn.soft { border: 1px solid #e5e7eb; background: #fff; color: #111827; }
.ph-btn.soft:hover:not(:disabled) { background: #f9fafb; }
.ph-btn.navy { border: none; background: #034693; color: #fff; box-shadow: 0 2px 6px rgba(3, 70, 147, 0.25); }
.ph-btn.navy:hover:not(:disabled) { background: #023470; }
.ph-btn:disabled { opacity: 0.6; cursor: not-allowed; }

.ph-pair { display: grid; grid-template-columns: minmax(0, 7fr) minmax(0, 3fr); gap: 12px; align-items: start; }
@media (max-width: 720px) {
  .ph-grid,.ph-manual-payer { grid-template-columns:minmax(0,1fr) }
  .ph-field,.ph-card { min-width:0 }
  .ph-card-title,.ph-label-row { flex-wrap:wrap }
  .ph-card-hint { flex-basis:100% }
  .ph-type,.ph-stage { width:100%; gap:4px; flex-wrap:wrap }
  .ph-type-btn { flex:1; justify-content:center; height:38px; padding:0 6px; white-space:nowrap }
  .ph-add-right { margin:0; min-height:36px }
  .ph-stage-toast { inset:12px 12px auto }

  .ph-span-2 { grid-column: auto; }
  .ph-pair { grid-template-columns: minmax(0,1fr); }
  .ph-src { grid-template-columns: 38px 1fr; }
  .ph-src > .ph-amount, .ph-src > .ph-proof { grid-column: 1 / -1; }
}
.ph-svc-hint { font-size: 0.74rem; color: #64748b; margin-top: 2px; }
.ph-svc-warn { font-size: 0.74rem; color: #b45309; margin-top: 2px; }
.ph-adhoc-tag { display: inline-block; margin-left: 6px; padding: 1px 7px; border-radius: 999px; background: #fef3c7; color: #92400e; font-size: 0.68rem; font-weight: 700; vertical-align: middle; }
.ph-adhoc-coa { margin-top: 6px; }
.ph-pv-select { width: 100%; min-width: 0; min-height: 44px; display: flex; align-items: center; border-radius: var(--radius-md) !important; border: 1px solid var(--border-subtle) !important; background: var(--bg-surface) !important; font-size: 0.9rem; box-shadow: none !important; }
.ph-pv-select.p-focus { border-color: var(--focus-ring) !important; box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.14) !important; }
:deep(.ph-pv-select .p-select-label) { padding: 0 4px 0 14px; font-size: 0.9rem; color: var(--text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
:deep(.ph-pv-select .p-select-label.p-placeholder) { color: #94a3b8; }
:deep(.ph-pv-select .p-select-dropdown) { width: 36px; color: #6b7280; }
</style>
