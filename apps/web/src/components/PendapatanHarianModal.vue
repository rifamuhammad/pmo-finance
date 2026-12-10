<script setup lang="ts">
/**
 * FIN-30 Input Pendapatan Harian oleh Staff Unit.
 * Rincian nominal per sumber bayar, jenis pendapatan Eksternal atau Internal UT,
 * bukti bayar wajib untuk setiap sumber (termasuk Tunai). Status Draft lalu Kirim.
 * Unit tidak dipilih di sini: server mengisinya dari akun Staff Unit.
 */
import { computed, ref, watch } from 'vue';
import ModalDialog from './ModalDialog.vue';
import CurrencyInput from './CurrencyInput.vue';
import { apiFetch, fetchApiBlob } from '../services/api';
import { useAuthStore } from '../stores/auth';

type Source = 'TRANSFER' | 'QRIS' | 'DEBIT' | 'KREDIT' | 'TUNAI';
type RevenueType = 'EKSTERNAL' | 'INTERNAL_UT';

interface ProofMeta {
  id: string;
  displayName: string;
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
  activityTitle: string;
  rincianLabel: string;
  externalInvoiceNo: string | null;
  // FIN-32: invoice di sistem yang dibayar lewat pendapatan ini
  customerInvoiceId: string | null;
  invoiceDocNumber: string | null;
  referenceNo: string;
  notes: string | null;
  grossAmount: string;
  lines: Array<{ id: string; source: Source; amount: string; proof: ProofMeta | null }>;
  // FIN-34
  unitVerifiedByName: string | null;
  unitVerifiedAt: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  returnReason: string | null;
  returnedByName: string | null;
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
const ACCEPT = 'image/jpeg,image/png,image/webp,application/pdf';

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function emptyForm() {
  return {
    revenueType: 'EKSTERNAL' as RevenueType,
    paymentDate: todayIso(),
    payerName: '',
    activityTitle: '',
    rincianLabel: '',
    externalInvoiceNo: '',
    customerInvoiceId: '',
    referenceNo: '',
    notes: '',
    amounts: { TRANSFER: 0, QRIS: 0, DEBIT: 0, KREDIT: 0, TUNAI: 0 } as Record<Source, number>,
  };
}

const form = ref(emptyForm());

// FIN-32: pilihan invoice unit untuk rekonsiliasi tiga sumber.
interface InvoiceOption {
  id: string;
  docNumber: string;
  customerName: string | null;
  totalAmount: string;
  balanceDue: string;
}
const invoiceOptions = ref<InvoiceOption[]>([]);
async function loadInvoiceOptions() {
  if (!auth.hasPermission('revenue:create')) return;
  try {
    invoiceOptions.value = (await apiFetch<InvoiceOption[]>('/revenue/daily-revenues/invoice-options')).data;
  } catch {
    invoiceOptions.value = [];
  }
}
const selectedInvoice = computed(() => invoiceOptions.value.find((i) => i.id === form.value.customerInvoiceId) ?? null);
const entry = ref<DailyRevenue | null>(null);
const pendingFiles = ref<Partial<Record<Source, { dataUrl: string; fileName: string }>>>({});
const loading = ref(false);
const busy = ref(false);
const errorMsg = ref('');

const isDraft = computed(() => !entry.value || entry.value.status === 'DRAFT');
const canEdit = computed(() => isDraft.value && auth.hasPermission('revenue:create'));
const canSubmit = computed(() => isDraft.value && auth.hasPermission('revenue:submit'));
const unitName = computed(() => entry.value?.businessUnitName || auth.user?.businessUnitName || 'Unit Anda');

const activeSources = computed(() => SOURCES.filter((s) => Number(form.value.amounts[s.value] || 0) > 0));
const total = computed(() => activeSources.value.reduce((sum, s) => sum + Number(form.value.amounts[s.value] || 0), 0));

const missingProofs = computed(() =>
  activeSources.value.filter((s) => !savedProof(s.value) && !pendingFiles.value[s.value]).map((s) => s.label)
);

function savedProof(source: Source): ProofMeta | null {
  return entry.value?.lines.find((l) => l.source === source)?.proof ?? null;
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
  if (status === 'PENDING_APPROVAL') return 'Dikirim, menunggu verifikasi Manajer Unit';
  if (status === 'UNIT_VERIFIED') return 'Terverifikasi Manajer Unit, menunggu finalisasi Bendahara';
  if (status === 'APPROVED') return 'Final';
  if (status === 'REJECTED') return 'Ditolak';
  return status;
}

function fillFrom(data: DailyRevenue) {
  entry.value = data;
  const amounts = { TRANSFER: 0, QRIS: 0, DEBIT: 0, KREDIT: 0, TUNAI: 0 } as Record<Source, number>;
  for (const l of data.lines) amounts[l.source] = Number(l.amount);
  form.value = {
    revenueType: data.revenueType,
    paymentDate: data.paymentDate,
    payerName: data.payerName || '',
    activityTitle: data.activityTitle || '',
    rincianLabel: data.rincianLabel || '',
    externalInvoiceNo: data.externalInvoiceNo || '',
    customerInvoiceId: data.customerInvoiceId || '',
    referenceNo: data.referenceNo && data.referenceNo !== data.receiptNumber ? data.referenceNo : '',
    notes: data.notes || '',
    amounts,
  };
}

watch(
  () => [props.open, props.entryId] as const,
  async ([open, id]) => {
    if (!open) return;
    errorMsg.value = '';
    pendingFiles.value = {};
    entry.value = null;
    form.value = emptyForm();
    loadInvoiceOptions();
    if (!id) return;
    loading.value = true;
    try {
      const res = await apiFetch<DailyRevenue>(`/revenue/daily-revenues/${encodeURIComponent(id)}`);
      fillFrom(res.data);
    } catch (err: any) {
      errorMsg.value = err.message || 'Gagal memuat catatan pendapatan harian.';
    } finally {
      loading.value = false;
    }
  },
  { immediate: true }
);

function onFileChange(source: Source, e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (!ACCEPT.split(',').includes(file.type)) {
    errorMsg.value = 'Jenis file tidak didukung. Gunakan JPG, PNG, WebP, atau PDF.';
    return;
  }
  if (file.size > MAX_PROOF_BYTES) {
    errorMsg.value = 'Ukuran file bukti maksimal 4 MB.';
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    pendingFiles.value = { ...pendingFiles.value, [source]: { dataUrl: String(reader.result), fileName: file.name } };
  };
  reader.readAsDataURL(file);
}

async function viewProof(source: Source) {
  if (!entry.value) return;
  try {
    const { blob } = await fetchApiBlob(`/revenue/daily-revenues/${entry.value.id}/lines/${source}/proof`);
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal membuka bukti.';
  }
}

function toMoneyString(n: number): string {
  return (Math.round(Number(n) * 100) / 100).toFixed(2);
}

function buildPayload() {
  return {
    revenueType: form.value.revenueType,
    paymentDate: form.value.paymentDate,
    payerName: form.value.payerName.trim(),
    activityTitle: form.value.activityTitle.trim(),
    rincianLabel: form.value.rincianLabel.trim(),
    ...(form.value.externalInvoiceNo.trim() ? { externalInvoiceNo: form.value.externalInvoiceNo.trim() } : {}),
    customerInvoiceId: form.value.customerInvoiceId || null,
    ...(form.value.referenceNo.trim() ? { referenceNo: form.value.referenceNo.trim() } : {}),
    ...(form.value.notes.trim() ? { notes: form.value.notes.trim() } : {}),
    lines: activeSources.value.map((s) => ({ source: s.value, amount: toMoneyString(form.value.amounts[s.value]) })),
  };
}

/** Simpan Draft lalu unggah bukti yang baru dipilih. Mengembalikan catatan terbaru. */
async function saveDraft(): Promise<DailyRevenue> {
  if (activeSources.value.length === 0) throw new Error('Isi nominal minimal satu sumber pembayaran.');
  const payload = buildPayload();
  const saved = entry.value
    ? await apiFetch<DailyRevenue>(`/revenue/daily-revenues/${entry.value.id}`, { method: 'PUT', body: JSON.stringify(payload) })
    : await apiFetch<DailyRevenue>('/revenue/daily-revenues', { method: 'POST', body: JSON.stringify(payload) });
  entry.value = saved.data;

  for (const s of activeSources.value) {
    const file = pendingFiles.value[s.value];
    if (!file) continue;
    await apiFetch(`/revenue/daily-revenues/${saved.data.id}/lines/${s.value}/proof`, {
      method: 'POST',
      body: JSON.stringify({ dataUrl: file.dataUrl, fileName: file.fileName }),
    });
    const next = { ...pendingFiles.value };
    delete next[s.value];
    pendingFiles.value = next;
  }

  const fresh = await apiFetch<DailyRevenue>(`/revenue/daily-revenues/${saved.data.id}`);
  fillFrom(fresh.data);
  return fresh.data;
}

async function onSaveDraft() {
  errorMsg.value = '';
  busy.value = true;
  try {
    const saved = await saveDraft();
    emit('saved', { receiptNumber: saved.receiptNumber, submitted: false });
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal menyimpan Draft.';
  } finally {
    busy.value = false;
  }
}

async function onSubmit() {
  errorMsg.value = '';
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
      <div v-if="errorMsg" class="ph-alert" role="alert">{{ errorMsg }}</div>

      <div class="ph-meta">
        <span>Unit: <strong>{{ unitName }}</strong></span>
        <span v-if="entry" class="ph-status" :data-status="entry.status">{{ statusLabel(entry.status) }}</span>
      </div>
      <div v-if="entry?.returnReason" class="ph-alert" role="status">
        Dikembalikan {{ entry.returnedByName || '' }}: {{ entry.returnReason }}
      </div>
      <ul v-if="entry?.unitVerifiedByName || entry?.approvedByName" class="ph-trail">
        <li v-if="entry.unitVerifiedByName">Diverifikasi {{ entry.unitVerifiedByName }} · {{ formatTrailTime(entry.unitVerifiedAt) }}</li>
        <li v-if="entry.approvedByName">Difinalisasi {{ entry.approvedByName }} · {{ formatTrailTime(entry.approvedAt) }}. Data terkunci.</li>
      </ul>

      <fieldset class="ph-fieldset" :disabled="!canEdit">
        <legend>Jenis pendapatan <span class="ph-req">*</span></legend>
        <div class="ph-radio-row">
          <label class="ph-radio">
            <input v-model="form.revenueType" type="radio" value="EKSTERNAL" />
            <span>Eksternal</span>
          </label>
          <label class="ph-radio">
            <input v-model="form.revenueType" type="radio" value="INTERNAL_UT" />
            <span>Internal UT</span>
          </label>
        </div>
      </fieldset>

      <fieldset class="ph-fieldset" :disabled="!canEdit">
        <div class="ph-grid">
          <label class="ph-field">
            <span>Tanggal <span class="ph-req">*</span></span>
            <input v-model="form.paymentDate" type="date" class="input" :max="todayIso()" required />
          </label>
          <label class="ph-field">
            <span>Nama pembayar <span class="ph-req">*</span></span>
            <input v-model="form.payerName" type="text" class="input" maxlength="200" required />
          </label>
          <label class="ph-field">
            <span>Rincian <span class="ph-req">*</span></span>
            <input v-model="form.rincianLabel" type="text" class="input" maxlength="120" placeholder="Contoh: Kamar Wisma" required />
          </label>
          <label class="ph-field ph-span-2">
            <span>Uraian kegiatan <span class="ph-req">*</span></span>
            <input v-model="form.activityTitle" type="text" class="input" maxlength="300" required />
          </label>
          <label class="ph-field">
            <span>No. referensi</span>
            <input v-model="form.referenceNo" type="text" class="input" maxlength="100" />
          </label>
          <label class="ph-field ph-span-2">
            <span>Invoice</span>
            <select v-if="canEdit" v-model="form.customerInvoiceId" class="input">
              <option value="">Tanpa invoice</option>
              <option v-if="entry?.customerInvoiceId && !invoiceOptions.some((i) => i.id === entry!.customerInvoiceId)" :value="entry.customerInvoiceId">
                {{ entry.invoiceDocNumber || 'Invoice tertaut' }}
              </option>
              <option v-for="inv in invoiceOptions" :key="inv.id" :value="inv.id">
                {{ inv.docNumber }} · {{ inv.customerName || '-' }} · sisa {{ formatIdr(inv.balanceDue) }}
              </option>
            </select>
            <input v-else type="text" class="input" :value="entry?.invoiceDocNumber || 'Tanpa invoice'" readonly />
            <small v-if="selectedInvoice && Math.round(Number(selectedInvoice.totalAmount) * 100) !== Math.round(total * 100)" class="ph-hint">
              Total invoice {{ formatIdr(selectedInvoice.totalAmount) }} berbeda dengan total pendapatan; akan tercatat Selisih saat rekonsiliasi.
            </small>
          </label>
        </div>
      </fieldset>

      <div class="ph-sources">
        <div class="ph-sources-head">
          <span>Sumber pembayaran</span>
          <span>Nominal</span>
          <span>Bukti bayar</span>
        </div>
        <div v-for="s in SOURCES" :key="s.value" class="ph-source-row">
          <span class="ph-source-label">{{ s.label }}</span>
          <CurrencyInput v-model="form.amounts[s.value]" :disabled="!canEdit" placeholder="0" />
          <div class="ph-proof">
            <template v-if="Number(form.amounts[s.value] || 0) > 0">
              <span v-if="pendingFiles[s.value]" class="ph-proof-new">{{ pendingFiles[s.value]!.fileName }} (belum diunggah)</span>
              <button v-else-if="savedProof(s.value)" type="button" class="btn btn-ghost btn-sm" @click="viewProof(s.value)">
                Lihat {{ savedProof(s.value)!.displayName }}
              </button>
              <span v-else class="ph-proof-missing">Belum ada bukti</span>
              <label v-if="canEdit" class="btn btn-ghost btn-sm ph-upload">
                {{ savedProof(s.value) || pendingFiles[s.value] ? 'Ganti' : 'Pilih file' }}
                <input type="file" :accept="ACCEPT" @change="onFileChange(s.value, $event)" />
              </label>
            </template>
            <span v-else class="ph-muted">-</span>
          </div>
        </div>
        <div class="ph-total">
          <span>Total</span>
          <strong>{{ formatIdr(total) }}</strong>
        </div>
      </div>

      <label class="ph-field">
        <span>Catatan</span>
        <textarea v-model="form.notes" class="input" rows="2" maxlength="1000" :disabled="!canEdit"></textarea>
      </label>

      <p class="ph-muted">Bukti bayar wajib untuk setiap sumber, termasuk Tunai. Format JPG, PNG, WebP, atau PDF, maksimal 4 MB.</p>

      <div class="btn-row ph-actions">
        <button type="button" class="btn btn-ghost" :disabled="busy" @click="emit('close')">Tutup</button>
        <button v-if="canEdit" type="button" class="btn btn-ghost" :disabled="busy" @click="onSaveDraft">Simpan Draft</button>
        <button v-if="canSubmit" type="submit" class="btn btn-primary" :disabled="busy">Simpan dan Kirim</button>
      </div>
    </form>
  </ModalDialog>
</template>

<style scoped>
.ph-form { display: flex; flex-direction: column; gap: 14px; }
.ph-alert { background: #fdecec; color: #9b1c1c; border-radius: 8px; padding: 10px 12px; font-size: 0.86rem; }
.ph-meta { display: flex; justify-content: space-between; align-items: center; font-size: 0.86rem; color: var(--text-secondary); }
.ph-status { padding: 2px 10px; border-radius: 999px; font-size: 0.78rem; font-weight: 600; background: #eef2f7; color: #334155; }
.ph-status[data-status='DRAFT'] { background: #fff4e0; color: #8a5300; }
.ph-status[data-status='PENDING_APPROVAL'] { background: #e7f0ff; color: #1d4ed8; }
.ph-status[data-status='UNIT_VERIFIED'] { background: #ede9fe; color: #5b21b6; }
.ph-trail { margin: 0; padding-left: 1.1rem; font-size: 0.82rem; color: #475569; }
.ph-status[data-status='APPROVED'] { background: #e6f6ec; color: #1f7a3d; }
.ph-status[data-status='REJECTED'] { background: #fdecec; color: #9b1c1c; }
.ph-fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
.ph-fieldset legend { font-size: 0.84rem; font-weight: 600; margin-bottom: 6px; }
.ph-radio-row { display: flex; gap: 20px; }
.ph-radio { display: inline-flex; align-items: center; gap: 6px; font-size: 0.9rem; cursor: pointer; }
.ph-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.ph-span-2 { grid-column: span 2; }
.ph-field { display: flex; flex-direction: column; gap: 4px; font-size: 0.84rem; font-weight: 600; }
.ph-req { color: #c2410c; }
.ph-hint { color: #b45309; font-size: 0.78rem; }
.ph-sources { border: 1px solid var(--border, #e2e8f0); border-radius: 10px; overflow: hidden; }
.ph-sources-head,
.ph-source-row,
.ph-total { display: grid; grid-template-columns: 140px 220px 1fr; gap: 12px; align-items: center; padding: 8px 12px; }
.ph-sources-head { background: #f8fafc; font-size: 0.78rem; font-weight: 600; color: var(--text-secondary); }
.ph-source-row { border-top: 1px solid var(--border, #e2e8f0); }
.ph-source-label { font-weight: 600; font-size: 0.88rem; }
.ph-proof { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 0.82rem; }
.ph-proof-missing { color: #c2410c; }
.ph-proof-new { color: #1d4ed8; }
.ph-upload { position: relative; overflow: hidden; }
.ph-upload input { position: absolute; inset: 0; opacity: 0; cursor: pointer; }
.ph-total { border-top: 1px solid var(--border, #e2e8f0); background: #f8fafc; }
.ph-total strong { grid-column: 2; }
.ph-muted { color: var(--text-secondary); font-size: 0.82rem; margin: 0; }
.ph-actions { justify-content: flex-end; }
@media (max-width: 720px) {
  .ph-grid { grid-template-columns: 1fr; }
  .ph-span-2 { grid-column: auto; }
  .ph-sources-head, .ph-source-row, .ph-total { grid-template-columns: 1fr; }
}
</style>
