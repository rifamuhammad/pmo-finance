<script setup lang="ts">
/**
 * FIN-22 Block Grant.
 * Bendahara mencatat dana block grant yang diterima PMO. GM PMO dan Manager Keuangan hanya melihat.
 * Rekonsiliasi dan approval GM PMO (FIN-23) dikerjakan di menu Rekonsiliasi Bank. Halaman ini menampilkan statusnya.
 * Tombol aksi hanya tampilan. Hak akses tetap dicek di server (docs/iterasi-1/security.md).
 */
import { ref, computed, onMounted } from 'vue';
import { useAuthStore } from '../stores/auth';
import { api, ApiClientError } from '../services/api';
import { formatRupiah, formatDate, formatDateTime } from '../utils/format';
import ModalDialog from '../components/ModalDialog.vue';
import AlertBanner from '../components/AlertBanner.vue';
import CurrencyInput from '../components/CurrencyInput.vue';

interface BankAccountOption {
  id: string;
  code: string;
  bankName: string;
  accountNumberMasked: string;
  accountHolder: string;
}

interface BlockGrant {
  id: string;
  code: string;
  fiscalYear: number;
  stage: string;
  receivedDate: string;
  amount: number;
  bankAccount: BankAccountOption;
  description: string | null;
  status: string;
  canEdit: boolean;
  canSubmit: boolean;
  createdByName: string;
  updatedByName: string | null;
  submittedAt: string | null;
  // FIN-23
  reconciledByName?: string | null;
  reconciledAt?: string | null;
  mismatchNote?: string | null;
  approvedByName?: string | null;
  approvedAt?: string | null;
  returnNote?: string | null;
  matchedLines?: Array<{ id: string; transactionDate: string; referenceNo: string; amount: number; importNumber: string }>;
  createdAt: string;
  updatedAt: string;
}

interface HistoryItem {
  id: string;
  action: string;
  actorName: string;
  summary: string;
  createdAt: string;
}

interface Summary {
  totalAmount: number;
  countDraft: number;
  countMenungguRekonsiliasi: number;
  countBelumSesuai: number;
  countMenungguApproval: number;
  countDisetujui: number;
  totalDisetujui: number;
  byYear: Array<{ fiscalYear: number; totalAmount: number }>;
}

const STATUS_LABEL: Record<string, { label: string; tone: string }> = {
  DRAFT: { label: 'Draft', tone: 'muted' },
  MENUNGGU_REKONSILIASI: { label: 'Menunggu Rekonsiliasi', tone: 'warn' },
  BELUM_SESUAI: { label: 'Belum Sesuai', tone: 'danger' },
  SESUAI: { label: 'Sesuai', tone: 'ok' },
  MENUNGGU_APPROVAL_GM: { label: 'Menunggu Approval GM PMO', tone: 'info' },
  DISETUJUI: { label: 'Disetujui', tone: 'ok' },
};

const STATUS_FILTERS = [
  { key: '', label: 'Semua' },
  { key: 'DRAFT', label: 'Draft' },
  { key: 'MENUNGGU_REKONSILIASI', label: 'Menunggu Rekonsiliasi' },
  { key: 'BELUM_SESUAI', label: 'Belum Sesuai' },
  { key: 'SESUAI', label: 'Sesuai' },
  { key: 'MENUNGGU_APPROVAL_GM', label: 'Menunggu GM PMO' },
  { key: 'DISETUJUI', label: 'Disetujui' },
];

const IN_RECONCILIATION = ['MENUNGGU_REKONSILIASI', 'BELUM_SESUAI', 'SESUAI', 'MENUNGGU_APPROVAL_GM'];

const auth = useAuthStore();
const canManage = computed(() => auth.hasPermission('blockgrant:create'));

const rows = ref<BlockGrant[]>([]);
const summary = ref<Summary>({
  totalAmount: 0,
  countDraft: 0,
  countMenungguRekonsiliasi: 0,
  countBelumSesuai: 0,
  countMenungguApproval: 0,
  countDisetujui: 0,
  totalDisetujui: 0,
  byYear: [],
});
const countInReconciliation = computed(
  () => summary.value.countMenungguRekonsiliasi + summary.value.countBelumSesuai + summary.value.countMenungguApproval
);
const bankAccounts = ref<BankAccountOption[]>([]);
const loading = ref(false);
const errorMsg = ref('');
const successMsg = ref('');

const filterYear = ref<string>('');
const filterStatus = ref<string>('');
const search = ref('');

const yearOptions = computed(() => {
  const years = new Set<number>(summary.value.byYear.map((y) => y.fiscalYear));
  years.add(new Date().getFullYear());
  years.add(new Date().getFullYear() + 1);
  return [...years].sort((a, b) => b - a);
});

const latestYearTotal = computed(() => summary.value.byYear[0] ?? null);

function statusVisual(status: string) {
  return STATUS_LABEL[status] ?? { label: status, tone: 'muted' };
}

function bankLabel(b: BankAccountOption | null | undefined): string {
  if (!b) return '-';
  return `${b.bankName} ${b.accountNumberMasked}`;
}

function showError(err: unknown) {
  errorMsg.value = err instanceof ApiClientError ? err.message : 'Terjadi kesalahan. Coba lagi beberapa saat.';
}

function setStatusFilter(status: string) {
  filterStatus.value = status;
  loadList();
}

async function loadList() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const params = new URLSearchParams();
    if (filterYear.value) params.set('fiscalYear', filterYear.value);
    if (filterStatus.value) params.set('status', filterStatus.value);
    if (search.value.trim()) params.set('search', search.value.trim());
    const qs = params.toString();
    const res = await api.get<BlockGrant[]>(`/block-grants${qs ? `?${qs}` : ''}`);
    rows.value = res.data;
    if (res.meta?.summary) summary.value = res.meta.summary as Summary;
  } catch (err) {
    showError(err);
  } finally {
    loading.value = false;
  }
}

async function loadOptions() {
  try {
    const res = await api.get<{ bankAccounts: BankAccountOption[] }>('/block-grants/options');
    bankAccounts.value = res.data.bankAccounts;
  } catch (err) {
    showError(err);
  }
}

// ---------------- Form tambah / ubah ----------------
const formOpen = ref(false);
const formMode = ref<'create' | 'edit'>('create');
const formSaving = ref(false);
const formError = ref('');
const editingId = ref<string | null>(null);
const form = ref({
  fiscalYear: new Date().getFullYear(),
  stage: '',
  receivedDate: new Date().toISOString().slice(0, 10),
  amount: 0,
  bankAccountId: '',
  description: '',
});

function openCreate() {
  formMode.value = 'create';
  editingId.value = null;
  formError.value = '';
  form.value = {
    fiscalYear: new Date().getFullYear(),
    stage: '',
    receivedDate: new Date().toISOString().slice(0, 10),
    amount: 0,
    bankAccountId: bankAccounts.value[0]?.id ?? '',
    description: '',
  };
  formOpen.value = true;
}

function openEdit(bg: BlockGrant) {
  detailOpen.value = false;
  formMode.value = 'edit';
  editingId.value = bg.id;
  formError.value = '';
  form.value = {
    fiscalYear: bg.fiscalYear,
    stage: bg.stage,
    receivedDate: bg.receivedDate,
    amount: bg.amount,
    bankAccountId: bg.bankAccount.id,
    description: bg.description ?? '',
  };
  formOpen.value = true;
}

function validateForm(): string {
  if (!form.value.stage.trim()) return 'Tahap atau termin wajib diisi.';
  if (!form.value.receivedDate) return 'Tanggal terima wajib diisi.';
  if (!form.value.amount || form.value.amount <= 0) return 'Nominal harus lebih dari 0.';
  if (!form.value.bankAccountId) return 'Pilih rekening penerima.';
  return '';
}

async function saveForm() {
  formError.value = validateForm();
  if (formError.value) return;
  formSaving.value = true;
  const payload = {
    stage: form.value.stage.trim(),
    receivedDate: form.value.receivedDate,
    amount: form.value.amount.toFixed(2),
    bankAccountId: form.value.bankAccountId,
    description: form.value.description.trim() || null,
  };
  try {
    if (formMode.value === 'create') {
      const res = await api.post<BlockGrant>('/block-grants', { ...payload, fiscalYear: Number(form.value.fiscalYear) });
      successMsg.value = `Block grant ${res.data.code} berhasil dicatat sebagai Draft.`;
    } else if (editingId.value) {
      const res = await api.patch<BlockGrant>(`/block-grants/${editingId.value}`, payload);
      successMsg.value = `Perubahan block grant ${res.data.code} tersimpan.`;
      if (selected.value?.id === res.data.id) await openDetail(res.data.id);
    }
    formOpen.value = false;
    await loadList();
  } catch (err) {
    formError.value = err instanceof ApiClientError ? err.message : 'Gagal menyimpan. Coba lagi.';
  } finally {
    formSaving.value = false;
  }
}

// ---------------- Detail ----------------
const detailOpen = ref(false);
const detailLoading = ref(false);
const selected = ref<BlockGrant | null>(null);
const history = ref<HistoryItem[]>([]);

async function openDetail(id: string) {
  detailOpen.value = true;
  detailLoading.value = true;
  try {
    const res = await api.get<BlockGrant & { history: HistoryItem[] }>(`/block-grants/${id}`);
    const { history: h, ...rest } = res.data;
    selected.value = rest;
    history.value = h;
  } catch (err) {
    detailOpen.value = false;
    showError(err);
  } finally {
    detailLoading.value = false;
  }
}

// ---------------- Ajukan ke rekonsiliasi ----------------
const confirmOpen = ref(false);
const submitting = ref(false);

async function submitToReconciliation() {
  if (!selected.value) return;
  submitting.value = true;
  try {
    const res = await api.post<BlockGrant>(`/block-grants/${selected.value.id}/submit`);
    successMsg.value = `Block grant ${res.data.code} diajukan ke rekonsiliasi.`;
    confirmOpen.value = false;
    await Promise.all([openDetail(res.data.id), loadList()]);
  } catch (err) {
    confirmOpen.value = false;
    showError(err);
  } finally {
    submitting.value = false;
  }
}

onMounted(async () => {
  await Promise.all([loadList(), loadOptions()]);
});
</script>

<template>
  <div class="bg-page">
    <!-- Top Header -->
    <div class="bg-top-bar">
      <div>
        <h1 class="bg-title">Block Grant</h1>
        <p class="bg-subtitle">
          Catat dana block grant yang diterima PMO. Data ini menjadi dasar rekonsiliasi bank dan alokasi anggaran ke unit.
        </p>
      </div>
      <div class="bg-top-actions">
        <button type="button" class="pill-btn-soft" :disabled="loading" @click="loadList">
          {{ loading ? 'Memuat...' : 'Muat Ulang' }}
        </button>
        <button v-if="canManage" type="button" class="pill-btn-navy" @click="openCreate">+ Tambah Block Grant</button>
      </div>
    </div>

    <AlertBanner v-if="successMsg" variant="success" title="Berhasil" :message="successMsg" @dismiss="successMsg = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <!-- KPI -->
    <section class="kpi-metric-row" aria-label="Ringkasan block grant">
      <div class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Total Dana Block Grant</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 21h18"/><path d="M3 10h18"/><path d="M5 6l7-3 7 3"/><path d="M6 10v11"/><path d="M18 10v11"/></svg>
          </span>
        </div>
        <div class="kpi-value money">{{ formatRupiah(summary.totalAmount) }}</div>
        <span class="kpi-foot">
          {{ latestYearTotal ? `Tahun anggaran ${latestYearTotal.fiscalYear}: ${formatRupiah(latestYearTotal.totalAmount)}` : 'Belum ada dana tercatat' }}
        </span>
      </div>
      <div class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Draft</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>
          </span>
        </div>
        <div class="kpi-value">{{ summary.countDraft }}</div>
        <span class="kpi-foot">Belum diajukan ke rekonsiliasi</span>
      </div>
      <div class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Dalam Rekonsiliasi</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
          </span>
        </div>
        <div class="kpi-value">{{ countInReconciliation }}</div>
        <span class="kpi-foot">
          {{ summary.countBelumSesuai }} belum sesuai &middot; {{ summary.countMenungguApproval }} menunggu GM PMO
        </span>
      </div>
      <div class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Disetujui GM PMO</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M20 6 9 17l-5-5"/></svg>
          </span>
        </div>
        <div class="kpi-value">{{ summary.countDisetujui }}</div>
        <span class="kpi-foot">{{ formatRupiah(summary.totalDisetujui) }} siap dialokasikan</span>
      </div>
    </section>

    <!-- Tabel -->
    <section class="bg-card table-card-flush">
      <div class="bg-card-head">
        <div class="card-head-row">
          <div>
            <h2 class="card-title">Daftar Block Grant</h2>
            <span class="card-sub">{{ rows.length }} data sesuai filter</span>
          </div>
          <div class="head-controls">
            <select v-model="filterYear" class="pill-select" aria-label="Filter tahun anggaran" @change="loadList">
              <option value="">Semua tahun</option>
              <option v-for="y in yearOptions" :key="y" :value="String(y)">{{ y }}</option>
            </select>
            <input
              v-model="search"
              class="pill-search-input"
              type="search"
              placeholder="Cari nomor, tahap, atau keterangan"
              maxlength="100"
              aria-label="Cari block grant"
              @keyup.enter="loadList"
            />
          </div>
        </div>
        <div class="filter-pills" role="tablist" aria-label="Filter status">
          <button
            v-for="f in STATUS_FILTERS"
            :key="f.key"
            type="button"
            class="filter-pill"
            :class="{ active: filterStatus === f.key }"
            @click="setStatusFilter(f.key)"
          >
            {{ f.label }}
          </button>
        </div>
      </div>

      <div class="table-wrap">
        <table class="clean-table">
          <thead>
            <tr>
              <th>Nomor</th>
              <th>Tahun &amp; Tahap</th>
              <th>Tanggal Terima</th>
              <th>Rekening Penerima</th>
              <th class="col-num">Nominal</th>
              <th>Status</th>
              <th class="col-num">Aksi</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="loading && rows.length === 0">
              <td colspan="7" class="empty-cell">Memuat data...</td>
            </tr>
            <tr v-else-if="rows.length === 0">
              <td colspan="7" class="empty-cell">
                Belum ada block grant.
                <template v-if="canManage">Klik "+ Tambah Block Grant" untuk mencatat dana pertama.</template>
              </td>
            </tr>
            <tr v-for="bg in rows" :key="bg.id">
              <td><span class="mono-code">{{ bg.code }}</span></td>
              <td>
                <div class="row-main-text">{{ bg.stage }}</div>
                <div class="cell-sub">Tahun anggaran {{ bg.fiscalYear }}</div>
              </td>
              <td>{{ formatDate(bg.receivedDate) }}</td>
              <td>
                <div class="row-main-text">{{ bg.bankAccount.bankName }}</div>
                <div class="cell-sub">{{ bg.bankAccount.accountNumberMasked }}</div>
              </td>
              <td class="col-num money amount">{{ formatRupiah(bg.amount) }}</td>
              <td><span class="tag-pill" :class="statusVisual(bg.status).tone">{{ statusVisual(bg.status).label }}</span></td>
              <td class="col-num">
                <button type="button" class="mini-action-btn" @click="openDetail(bg.id)">Detail</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- Detail -->
    <ModalDialog :open="detailOpen" title="Detail Block Grant" max-width="640px" @close="detailOpen = false">
      <div v-if="detailLoading && !selected" class="empty-cell">Memuat detail...</div>
      <div v-else-if="selected" class="clean-form">
        <div class="line-summary-banner">
          <div>
            <div class="mono-code">{{ selected.code }}</div>
            <strong>{{ selected.stage }} &middot; Tahun anggaran {{ selected.fiscalYear }}</strong>
          </div>
          <div class="banner-right">
            <span class="tag-pill" :class="statusVisual(selected.status).tone">{{ statusVisual(selected.status).label }}</span>
            <div class="banner-amount money">{{ formatRupiah(selected.amount) }}</div>
          </div>
        </div>

        <dl class="detail-grid">
          <dt>Tanggal terima</dt><dd>{{ formatDate(selected.receivedDate) }}</dd>
          <dt>Rekening penerima</dt>
          <dd>
            {{ selected.bankAccount.bankName }} {{ selected.bankAccount.accountNumberMasked }}
            <div class="cell-sub">a.n. {{ selected.bankAccount.accountHolder }}</div>
          </dd>
          <dt>Keterangan</dt><dd>{{ selected.description || '-' }}</dd>
          <dt>Dicatat oleh</dt><dd>{{ selected.createdByName }}, {{ formatDateTime(selected.createdAt) }}</dd>
          <template v-if="selected.updatedByName">
            <dt>Terakhir diubah</dt><dd>{{ selected.updatedByName }}, {{ formatDateTime(selected.updatedAt) }}</dd>
          </template>
          <template v-if="selected.submittedAt">
            <dt>Diajukan ke rekonsiliasi</dt><dd>{{ formatDateTime(selected.submittedAt) }}</dd>
          </template>
          <template v-if="selected.matchedLines && selected.matchedLines.length">
            <dt>Mutasi bank</dt>
            <dd>
              <div v-for="l in selected.matchedLines" :key="l.id">
                <span class="mono-code">{{ l.referenceNo }}</span> &middot; {{ formatDate(l.transactionDate) }} &middot; {{ formatRupiah(l.amount) }}
              </div>
            </dd>
          </template>
          <template v-if="selected.reconciledByName">
            <dt>Direkonsiliasi oleh</dt><dd>{{ selected.reconciledByName }}, {{ formatDateTime(selected.reconciledAt) }}</dd>
          </template>
          <template v-if="selected.status === 'BELUM_SESUAI' && selected.mismatchNote">
            <dt>Catatan belum sesuai</dt><dd>{{ selected.mismatchNote }}</dd>
          </template>
          <template v-if="selected.returnNote && selected.status === 'MENUNGGU_REKONSILIASI'">
            <dt>Dikembalikan GM PMO</dt><dd>{{ selected.returnNote }}</dd>
          </template>
          <template v-if="selected.approvedByName">
            <dt>Disetujui oleh</dt><dd>{{ selected.approvedByName }}, {{ formatDateTime(selected.approvedAt) }}</dd>
          </template>
          <dt>Dokumen pendukung</dt>
          <dd class="cell-sub">Upload dokumen menyusul setelah fitur Upload Bukti (FIN-41) tersedia.</dd>
        </dl>

        <div>
          <h3 class="section-label">Riwayat</h3>
          <ul class="history-list">
            <li v-for="h in history" :key="h.id">
              <div class="row-main-text">{{ h.summary }}</div>
              <div class="cell-sub">{{ h.actorName }}, {{ formatDateTime(h.createdAt) }}</div>
            </li>
            <li v-if="history.length === 0" class="cell-sub">Belum ada riwayat.</li>
          </ul>
        </div>

        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="detailOpen = false">Tutup</button>
          <RouterLink
            v-if="IN_RECONCILIATION.includes(selected.status) && auth.hasPermission('reconciliation:view')"
            to="/reconciliation"
            class="pill-btn-soft link-btn"
          >
            Buka Rekonsiliasi Bank
          </RouterLink>
          <template v-if="canManage">
            <button v-if="selected.canEdit" type="button" class="pill-btn-soft" @click="openEdit(selected)">Ubah</button>
            <button v-if="selected.canSubmit" type="button" class="pill-btn-navy" @click="detailOpen = false; confirmOpen = true">
              Ajukan ke Rekonsiliasi
            </button>
          </template>
        </div>
      </div>
    </ModalDialog>

    <!-- Form tambah / ubah -->
    <ModalDialog
      :open="formOpen"
      :title="formMode === 'create' ? 'Tambah Block Grant' : 'Ubah Block Grant'"
      max-width="600px"
      @close="formOpen = false"
    >
      <form class="clean-form" @submit.prevent="saveForm">
        <AlertBanner v-if="formError" variant="danger" title="Gagal Menyimpan" :message="formError" @dismiss="formError = ''" />
        <div class="form-row-2">
          <div class="field">
            <label for="bg-year">Tahun Anggaran</label>
            <input
              id="bg-year"
              v-model.number="form.fiscalYear"
              class="input"
              type="number"
              min="2020"
              max="2100"
              required
              :disabled="formMode === 'edit'"
            />
            <span v-if="formMode === 'edit'" class="cell-sub">Tahun tidak bisa diubah karena menjadi bagian nomor.</span>
          </div>
          <div class="field">
            <label for="bg-stage">Tahap atau Termin</label>
            <input id="bg-stage" v-model="form.stage" class="input" type="text" maxlength="100" placeholder="Contoh: Tahap 1" required />
          </div>
          <div class="field">
            <label for="bg-date">Tanggal Terima</label>
            <input id="bg-date" v-model="form.receivedDate" class="input" type="date" required />
          </div>
          <div class="field">
            <label for="bg-amount">Nominal (Rp)</label>
            <CurrencyInput id="bg-amount" v-model="form.amount" :min="0" required />
          </div>
        </div>
        <div class="field">
          <label for="bg-bank">Rekening Penerima</label>
          <select id="bg-bank" v-model="form.bankAccountId" class="input" required>
            <option value="" disabled>Pilih rekening</option>
            <option v-for="b in bankAccounts" :key="b.id" :value="b.id">
              {{ b.bankName }} {{ b.accountNumberMasked }}
            </option>
          </select>
        </div>
        <div class="field">
          <label for="bg-desc">Keterangan (opsional)</label>
          <textarea id="bg-desc" v-model="form.description" class="input" rows="3" maxlength="1000"></textarea>
        </div>
        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" :disabled="formSaving" @click="formOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="formSaving">
            {{ formSaving ? 'Menyimpan...' : formMode === 'create' ? 'Simpan sebagai Draft' : 'Simpan Perubahan' }}
          </button>
        </div>
      </form>
    </ModalDialog>

    <!-- Konfirmasi ajukan -->
    <ModalDialog :open="confirmOpen" title="Ajukan ke Rekonsiliasi" max-width="480px" @close="confirmOpen = false">
      <div class="clean-form">
        <p class="confirm-text">
          Block grant <strong>{{ selected?.code }}</strong> senilai <strong>{{ formatRupiah(selected?.amount ?? 0) }}</strong>
          akan diajukan ke rekonsiliasi. Setelah itu Bendahara mencocokkannya dengan mutasi rekening koran di menu Rekonsiliasi Bank.
          Data masih bisa diubah sampai rekonsiliasi dimulai.
        </p>
        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" :disabled="submitting" @click="confirmOpen = false">Batal</button>
          <button type="button" class="pill-btn-navy" :disabled="submitting" @click="submitToReconciliation">
            {{ submitting ? 'Mengajukan...' : 'Ajukan' }}
          </button>
        </div>
      </div>
    </ModalDialog>
  </div>
</template>

<style scoped>
/* Gaya DropX Admin (DESIGN.md), sama dengan halaman Rekonsiliasi Bank. */
.bg-page {
  width: 100%;
  max-width: 1440px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding-bottom: 28px;
}
.bg-top-bar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 16px;
}
.bg-top-bar > div:first-child {
  flex: 1;
  min-width: 240px;
}
.bg-title {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
  font-weight: 600;
  color: #111827;
  letter-spacing: -0.025em;
}
.bg-subtitle {
  margin: 2px 0 0;
  font-size: 14px;
  color: #6b7280;
  line-height: 1.45;
  max-width: 560px;
}
.bg-top-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.pill-btn-soft,
.pill-btn-navy {
  height: 36px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 150ms ease;
}
.pill-btn-soft {
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #111827;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
.pill-btn-soft:hover:not(:disabled) { background: #f3f4f6; }
.pill-btn-navy {
  padding: 0 16px;
  border: 1px solid #034693;
  background: #034693;
  color: #ffffff;
}
.pill-btn-navy:hover:not(:disabled) { background: #023470; }
.pill-btn-soft:disabled,
.pill-btn-navy:disabled { opacity: 0.55; cursor: not-allowed; }

/* KPI */
.kpi-metric-row {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 16px;
}
.dropx-kpi-card {
  position: relative;
  overflow: hidden;
  border-radius: 12px;
  padding: 20px;
  color: #ffffff;
  display: flex;
  flex-direction: column;
  gap: 4px;
  box-shadow: 0 4px 14px -4px rgba(17, 24, 39, 0.16);
}
.dropx-kpi-card::before,
.dropx-kpi-card::after {
  content: '';
  position: absolute;
  border-radius: 9999px;
  pointer-events: none;
}
.dropx-kpi-card::before {
  width: 126px;
  height: 126px;
  right: -28px;
  top: -28px;
  background: rgba(255, 255, 255, 0.12);
}
.dropx-kpi-card::after {
  width: 96px;
  height: 96px;
  right: 26px;
  bottom: -40px;
  background: rgba(255, 255, 255, 0.07);
}
.kpi-grad-navy { background: linear-gradient(135deg, #0b2144 0%, #034693 100%); }
.kpi-grad-ocean { background: linear-gradient(135deg, #38bdf8 0%, #0ea5e9 55%, #0284c7 100%); }
.kpi-grad-amber { background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%); }
.kpi-grad-emerald { background: linear-gradient(135deg, #10b981 0%, #059669 100%); }
.link-btn { display: inline-flex; align-items: center; text-decoration: none; }
.kpi-top-row { position: relative; z-index: 1; display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
.kpi-label { font-size: 13px; font-weight: 400; color: rgba(255, 255, 255, 0.9); }
.kpi-icon-box { width: 38px; height: 38px; border-radius: 8px; background: rgba(255, 255, 255, 0.18); color: #ffffff; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
.kpi-value { position: relative; z-index: 1; margin-top: 6px; font-size: clamp(1.25rem, 1.55vw, 1.5rem); line-height: 1.2; font-weight: 700; color: #ffffff; letter-spacing: -0.025em; font-variant-numeric: tabular-nums; }
.kpi-foot { position: relative; z-index: 1; margin-top: 4px; font-size: 12px; font-weight: 400; color: rgba(255, 255, 255, 0.84); line-height: 1.4; }

/* Kartu dan tabel */
.bg-card {
  background: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05);
}
.table-card-flush { padding: 0; overflow: hidden; }
.bg-card-head {
  padding: 18px 20px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.card-head-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}
.card-title { margin: 0; font-size: 15px; font-weight: 600; color: #111827; }
.card-sub { display: block; margin-top: 3px; font-size: 13px; color: #6b7280; }
.head-controls { display: flex; gap: 8px; flex-wrap: wrap; }
.pill-select,
.pill-search-input {
  height: 36px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #111827;
  font-size: 13.5px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
  outline: none;
}
.pill-search-input { min-width: 260px; }
.pill-select:focus,
.pill-search-input:focus {
  border-color: #034693;
  box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2);
}
.filter-pills { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.filter-pill {
  height: 32px;
  padding: 0 12px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: #6b7280;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}
.filter-pill:hover:not(.active) { background: #f3f4f6; color: #111827; }
.filter-pill.active { background: #034693; color: #ffffff; }

.table-wrap { width: 100%; overflow-x: auto; }
.clean-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.clean-table th {
  text-align: left;
  padding: 11px 12px;
  color: #6b7280;
  background: #fafafa;
  font-size: 12px;
  font-weight: 500;
  border-top: 1px solid #e5e7eb;
  border-bottom: 1px solid #e5e7eb;
  white-space: nowrap;
}
.clean-table th:first-child,
.clean-table td:first-child { padding-left: 20px; }
.clean-table th:last-child,
.clean-table td:last-child { padding-right: 20px; }
.clean-table td {
  padding: 12px;
  border-bottom: 1px solid #f3f4f6;
  vertical-align: middle;
  color: #111827;
}
.clean-table tbody tr:hover td { background: rgba(249, 250, 251, 0.85); }
.col-num { text-align: right !important; white-space: nowrap; }
.amount { font-weight: 600; }
.empty-cell { text-align: center; padding: 32px !important; color: #6b7280; }
.money { font-variant-numeric: tabular-nums; }
.mono-code {
  font-variant-numeric: tabular-nums;
  font-size: 13px;
  font-weight: 500;
  color: #034693;
}
.row-main-text { font-weight: 500; color: #111827; }
.cell-sub { font-size: 12px; color: #6b7280; margin-top: 2px; }
.tag-pill {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 2px 10px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}
.tag-pill.ok { background: rgba(16, 185, 129, 0.12); color: #059669; }
.tag-pill.warn { background: rgba(245, 158, 11, 0.14); color: #d97706; }
.tag-pill.info { background: rgba(59, 130, 246, 0.12); color: #2563eb; }
.tag-pill.muted { background: #f3f4f6; color: #4b5563; }
.tag-pill.danger { background: rgba(239, 68, 68, 0.12); color: #dc2626; }
.mini-action-btn {
  height: 28px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #111827;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}
.mini-action-btn:hover { background: #f3f4f6; }

/* Modal */
.clean-form { display: flex; flex-direction: column; gap: 14px; }
.clean-form .input { height: 46px; min-height: 46px; font-size: 0.9rem; box-sizing: border-box; }
.clean-form textarea.input { height: auto; min-height: 84px; padding: 10px 12px; }
.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.field label { font-size: 0.8rem; font-weight: 600; color: #334155; }
.form-row-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.line-summary-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 14px 16px;
  border-radius: 12px;
  background: #f8fafc;
  border: 1px solid #e5e7eb;
}
.banner-right { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
.banner-amount { font-size: 18px; font-weight: 700; color: #111827; letter-spacing: -0.02em; }
.detail-grid {
  display: grid;
  grid-template-columns: 170px 1fr;
  gap: 10px 14px;
  margin: 0;
  font-size: 13.5px;
}
.detail-grid dt { color: #6b7280; }
.detail-grid dd { margin: 0; color: #111827; }
.section-label { margin: 0 0 8px; font-size: 14.5px; font-weight: 600; color: #111827; letter-spacing: -0.015em; }
.history-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 13px;
}
.modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 12px;
  border-top: 1px solid #e5e7eb;
}
.confirm-text { margin: 0; font-size: 14px; line-height: 1.55; color: #374151; }

@media (max-width: 1279px) {
  .kpi-metric-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 1023px) {
  .kpi-metric-row { grid-template-columns: 1fr; }
}
@media (max-width: 680px) {
  .form-row-2,
  .detail-grid { grid-template-columns: 1fr; }
  .pill-search-input { min-width: 0; width: 100%; }
  .head-controls { width: 100%; }
}
</style>
