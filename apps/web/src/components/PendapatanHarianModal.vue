<script setup lang="ts">
/**
 * FIN-30 Input Pendapatan Harian oleh Staff Unit.
 * Isian: jenis pendapatan, tanggal, nama pembayar, rincian, uraian kegiatan, sumber pembayaran (dropdown per baris
 * dengan nominal dan bukti bayar), dokumen pendukung (bisa lebih dari satu, nama diisi manual), dan catatan.
 * Bukti bayar wajib untuk setiap sumber, termasuk Tunai. Status Draft lalu Kirim.
 * Invoice tidak dipilih di sini: dilengkapi lewat tombol Lengkapi Invoice di tabel Buku Harian.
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
  activityTitle: string;
  rincianLabel: string;
  customerInvoiceId: string | null;
  invoiceDocNumber: string | null;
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
  /** Simpan dan Kirim sebelum invoice dilengkapi: induk membuka popup Lengkapi Invoice lalu mengirim catatan. */
  (e: 'needInvoice', entry: DailyRevenue): void;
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

function emptyForm() {
  return {
    revenueType: 'EKSTERNAL' as RevenueType,
    paymentDate: todayIso(),
    payerName: '',
    activityTitle: '',
    rincianLabel: '',
    notes: '',
  };
}

const form = ref(emptyForm());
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
  if (status === 'PENDING_APPROVAL') return 'Dikirim, menunggu verifikasi Manajer Unit';
  if (status === 'UNIT_VERIFIED') return 'Terverifikasi Manajer Unit, menunggu finalisasi Bendahara';
  if (status === 'APPROVED') return 'Final';
  if (status === 'REJECTED') return 'Ditolak';
  return status;
}

function fillFrom(data: DailyRevenue) {
  entry.value = data;
  form.value = {
    revenueType: data.revenueType,
    paymentDate: data.paymentDate,
    payerName: data.payerName || '',
    activityTitle: data.activityTitle || '',
    rincianLabel: data.rincianLabel || '',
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
  if (rows.value.some((r) => (r.source && !(Number(r.amount) > 0)) || (!r.source && Number(r.amount) > 0))) {
    return 'Setiap baris sumber pembayaran wajib memilih sumber dan mengisi nominal.';
  }
  if (filledRows.value.length === 0) return 'Pilih sumber pembayaran dan isi nominalnya.';
  const bad = newDocs.value.find((d) => (d.name.trim() || d.file) && (d.name.trim().length < 2 || !d.file));
  if (bad) return 'Setiap dokumen pendukung wajib punya nama (minimal 2 huruf) dan file.';
  return '';
}

function buildPayload() {
  return {
    revenueType: form.value.revenueType,
    paymentDate: form.value.paymentDate,
    payerName: form.value.payerName.trim(),
    activityTitle: form.value.activityTitle.trim(),
    rincianLabel: form.value.rincianLabel.trim(),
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

async function onSaveDraft() {
  errorMsg.value = '';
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
  errorMsg.value = '';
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
    if (!saved.customerInvoiceId) {
      emit('needInvoice', saved);
      return;
    }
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
      <div v-if="entry" class="ph-invoice" :class="{ missing: !entry.customerInvoiceId }">
        <template v-if="entry.customerInvoiceId">
          Invoice <strong>{{ entry.invoiceDocNumber }}</strong> · COA {{ entry.revenueAccountCode }}
        </template>
        <template v-else>Invoice belum dilengkapi. Klik Simpan dan Kirim, lalu lengkapi invoice supaya catatan terkirim.</template>
      </div>

      <fieldset class="ph-fieldset" :disabled="!canEdit">
        <div class="ph-grid">
          <label class="ph-field">
            <span>Jenis pendapatan <span class="ph-req">*</span></span>
            <select v-model="form.revenueType" class="input" required>
              <option value="EKSTERNAL">Eksternal</option>
              <option value="INTERNAL_UT">Internal UT</option>
            </select>
          </label>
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
        </div>
      </fieldset>

      <div class="ph-sources">
        <div class="ph-sources-head">
          <span>Sumber pembayaran</span>
          <span>Nominal</span>
          <span>Bukti bayar</span>
        </div>
        <div v-for="r in rows" :key="r.key" class="ph-source-row">
          <select v-model="r.source" class="input" :disabled="!canEdit" aria-label="Sumber pembayaran">
            <option value="" disabled>Pilih sumber</option>
            <option v-for="o in optionsFor(r)" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
          <CurrencyInput v-model="r.amount" :disabled="!canEdit || !r.source" placeholder="0" />
          <div class="ph-proof">
            <template v-if="r.source">
              <span v-if="pendingProofs[r.key]" class="ph-proof-new">{{ pendingProofs[r.key].fileName }} (belum diunggah)</span>
              <button v-else-if="savedProof(r)" type="button" class="btn btn-ghost btn-sm" @click="viewProof(r)">
                Lihat {{ savedProof(r)!.displayName }}
              </button>
              <span v-else class="ph-proof-missing">Belum ada bukti</span>
              <label v-if="canEdit" class="btn btn-ghost btn-sm ph-upload">
                {{ savedProof(r) || pendingProofs[r.key] ? 'Ganti' : 'Pilih file' }}
                <input type="file" :accept="ACCEPT" @change="onProofChange(r, $event)" />
              </label>
            </template>
            <span v-else class="ph-muted">Pilih sumber dulu</span>
            <button
              v-if="canEdit && rows.length > 1"
              type="button"
              class="btn btn-ghost btn-sm ph-remove"
              aria-label="Hapus baris sumber"
              @click="removeRow(r.key)"
            >
              Hapus
            </button>
          </div>
        </div>
        <div class="ph-total">
          <button v-if="canEdit && rows.length < SOURCES.length" type="button" class="btn btn-ghost btn-sm" @click="addRow">
            + Tambah sumber
          </button>
          <span v-else></span>
          <span class="ph-total-value">Total <strong>{{ formatIdr(total) }}</strong></span>
        </div>
      </div>

      <div class="ph-docs">
        <div class="ph-docs-head">
          <span>Dokumen pendukung</span>
          <button v-if="canEdit && docCount < MAX_DOCS" type="button" class="btn btn-ghost btn-sm" @click="addDoc">+ Tambah dokumen</button>
        </div>
        <div v-for="d in savedDocs" :key="d.id" class="ph-doc-row">
          <span class="ph-doc-name">{{ d.name }}</span>
          <div class="ph-proof">
            <button type="button" class="btn btn-ghost btn-sm" @click="viewDoc(d)">Lihat</button>
            <button v-if="canEdit" type="button" class="btn btn-ghost btn-sm ph-remove" @click="deleteSavedDoc(d)">Hapus</button>
          </div>
        </div>
        <div v-for="d in newDocs" :key="d.key" class="ph-doc-row">
          <input v-model="d.name" type="text" class="input" maxlength="100" placeholder="Nama dokumen, contoh: Surat Tugas" />
          <div class="ph-proof">
            <span v-if="d.file" class="ph-proof-new">{{ d.file.fileName }} (belum diunggah)</span>
            <label class="btn btn-ghost btn-sm ph-upload">
              {{ d.file ? 'Ganti' : 'Pilih file' }}
              <input type="file" :accept="ACCEPT" @change="onDocFileChange(d, $event)" />
            </label>
            <button type="button" class="btn btn-ghost btn-sm ph-remove" @click="removeNewDoc(d.key)">Hapus</button>
          </div>
        </div>
        <p v-if="savedDocs.length === 0 && newDocs.length === 0" class="ph-muted ph-docs-empty">Belum ada dokumen pendukung.</p>
      </div>

      <label class="ph-field">
        <span>Catatan</span>
        <textarea v-model="form.notes" class="input" rows="2" maxlength="1000" :disabled="!canEdit"></textarea>
      </label>

      <p class="ph-muted">Bukti bayar wajib untuk setiap sumber, termasuk Tunai. Format JPG, PNG, WebP, atau PDF, maksimal 4 MB per file.</p>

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
.ph-source-row { display: grid; grid-template-columns: 170px 220px 1fr; gap: 12px; align-items: center; padding: 8px 12px; }
.ph-sources-head { background: #f8fafc; font-size: 0.78rem; font-weight: 600; color: var(--text-secondary); }
.ph-source-row { border-top: 1px solid var(--border, #e2e8f0); }
.ph-source-label { font-weight: 600; font-size: 0.88rem; }
.ph-proof { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 0.82rem; }
.ph-proof-missing { color: #c2410c; }
.ph-proof-new { color: #1d4ed8; }
.ph-upload { position: relative; overflow: hidden; }
.ph-upload input { position: absolute; inset: 0; opacity: 0; cursor: pointer; }
.ph-total { border-top: 1px solid var(--border, #e2e8f0); background: #f8fafc; }
.ph-total { display: flex; justify-content: space-between; align-items: center; padding: 8px 12px; }
.ph-total-value { font-size: 0.88rem; }
.ph-remove { color: #b91c1c; }
.ph-invoice { border-radius: 8px; padding: 8px 12px; font-size: 0.84rem; background: #eef6ff; color: #1e3a8a; }
.ph-invoice.missing { background: #fdecec; color: #b91c1c; font-weight: 600; }
.ph-docs { border: 1px solid var(--border, #e2e8f0); border-radius: 10px; overflow: hidden; }
.ph-docs-head { display: flex; justify-content: space-between; align-items: center; padding: 8px 12px; background: #f8fafc; font-size: 0.78rem; font-weight: 600; color: var(--text-secondary); }
.ph-doc-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px; align-items: center; padding: 8px 12px; border-top: 1px solid var(--border, #e2e8f0); }
.ph-doc-name { font-weight: 600; font-size: 0.88rem; }
.ph-docs-empty { padding: 8px 12px; border-top: 1px solid var(--border, #e2e8f0); }
.ph-muted { color: var(--text-secondary); font-size: 0.82rem; margin: 0; }
.ph-actions { justify-content: flex-end; }
@media (max-width: 720px) {
  .ph-grid { grid-template-columns: 1fr; }
  .ph-span-2 { grid-column: auto; }
  .ph-sources-head, .ph-source-row, .ph-total { grid-template-columns: 1fr; }
}
</style>
