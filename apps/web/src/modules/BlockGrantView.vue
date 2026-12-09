<script setup lang="ts">
/**
 * FIN-22 Block Grant.
 * Bendahara mencatat dana block grant yang diterima PMO. GM PMO dan Manager Keuangan hanya melihat.
 * Tombol aksi hanya tampilan. Hak akses tetap dicek di server (docs/iterasi-1/security.md).
 */
import { ref, computed, onMounted } from 'vue';
import Drawer from 'primevue/drawer';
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
  byYear: Array<{ fiscalYear: number; totalAmount: number }>;
}

const STATUS_LABEL: Record<string, { label: string; tone: string }> = {
  DRAFT: { label: 'Draft', tone: 'neutral' },
  MENUNGGU_REKONSILIASI: { label: 'Menunggu Rekonsiliasi', tone: 'warning' },
};

const auth = useAuthStore();
const canManage = computed(() => auth.hasPermission('blockgrant:create'));

const rows = ref<BlockGrant[]>([]);
const summary = ref<Summary>({ totalAmount: 0, countDraft: 0, countMenungguRekonsiliasi: 0, byYear: [] });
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
  return STATUS_LABEL[status] ?? { label: status, tone: 'neutral' };
}

function bankLabel(b: BankAccountOption | null | undefined): string {
  if (!b) return '-';
  return `${b.bankName} ${b.accountNumberMasked}`;
}

function showError(err: unknown) {
  errorMsg.value = err instanceof ApiClientError ? err.message : 'Terjadi kesalahan. Coba lagi beberapa saat.';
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
  <div class="feature-page-container animate-fade-in">
    <header class="feature-header-card">
      <div class="header-left-col">
        <div class="breadcrumb-chip">
          <span class="chip-dot"></span>
          <span>Pengeluaran</span>
        </div>
        <h1 class="feature-main-heading">Block Grant</h1>
        <p class="feature-sub-heading">
          Catat dana block grant yang diterima PMO. Data ini menjadi dasar rekonsiliasi dan alokasi anggaran ke unit.
        </p>
      </div>
      <div class="header-right-actions">
        <button type="button" class="pill-btn pill-btn-ghost" :disabled="loading" @click="loadList">
          <i class="pi pi-refresh" :class="{ 'pi-spin': loading }"></i>
          <span>Muat Ulang</span>
        </button>
        <button v-if="canManage" type="button" class="pill-btn pill-btn-primary" @click="openCreate">
          <i class="pi pi-plus"></i>
          <span>Tambah Block Grant</span>
        </button>
      </div>
    </header>

    <AlertBanner v-if="successMsg" variant="success" title="Berhasil" :message="successMsg" @dismiss="successMsg = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <section class="pastel-kpi-grid" aria-label="Ringkasan block grant">
      <div class="pastel-stat-card">
        <div class="pastel-icon-box box-amber"><i class="pi pi-wallet"></i></div>
        <div class="stat-meta">
          <div class="stat-number">{{ formatRupiah(summary.totalAmount) }}</div>
          <div class="stat-title">Total dana sesuai filter</div>
        </div>
      </div>
      <div class="pastel-stat-card">
        <div class="pastel-icon-box box-cyan"><i class="pi pi-calendar"></i></div>
        <div class="stat-meta">
          <div class="stat-number">{{ latestYearTotal ? formatRupiah(latestYearTotal.totalAmount) : formatRupiah(0) }}</div>
          <div class="stat-title">Tahun anggaran {{ latestYearTotal?.fiscalYear ?? '-' }}</div>
        </div>
      </div>
      <div class="pastel-stat-card">
        <div class="pastel-icon-box box-lilac"><i class="pi pi-file-edit"></i></div>
        <div class="stat-meta">
          <div class="stat-number">{{ summary.countDraft }}</div>
          <div class="stat-title">Draft</div>
        </div>
      </div>
      <div class="pastel-stat-card">
        <div class="pastel-icon-box box-rose"><i class="pi pi-clock"></i></div>
        <div class="stat-meta">
          <div class="stat-number">{{ summary.countMenungguRekonsiliasi }}</div>
          <div class="stat-title">Menunggu rekonsiliasi</div>
        </div>
      </div>
    </section>

    <section class="list-card">
      <div class="filter-row">
        <label class="filter-field">
          <span>Tahun anggaran</span>
          <select v-model="filterYear" class="erp-select" @change="loadList">
            <option value="">Semua tahun</option>
            <option v-for="y in yearOptions" :key="y" :value="String(y)">{{ y }}</option>
          </select>
        </label>
        <label class="filter-field">
          <span>Status</span>
          <select v-model="filterStatus" class="erp-select" @change="loadList">
            <option value="">Semua status</option>
            <option value="DRAFT">Draft</option>
            <option value="MENUNGGU_REKONSILIASI">Menunggu Rekonsiliasi</option>
          </select>
        </label>
        <label class="filter-field grow">
          <span>Cari</span>
          <input
            v-model="search"
            class="erp-input"
            type="search"
            placeholder="Nomor, tahap, atau keterangan"
            maxlength="100"
            @keyup.enter="loadList"
          />
        </label>
      </div>

      <div class="table-wrap">
        <table class="erp-table bg-table">
          <thead>
            <tr>
              <th>Nomor</th>
              <th>Tahun</th>
              <th>Tahap</th>
              <th>Tanggal terima</th>
              <th class="num">Nominal</th>
              <th>Rekening penerima</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="loading && rows.length === 0">
              <td colspan="7" class="empty-cell">Memuat data...</td>
            </tr>
            <tr v-else-if="rows.length === 0">
              <td colspan="7" class="empty-cell">
                Belum ada block grant.
                <template v-if="canManage">Klik "Tambah Block Grant" untuk mencatat dana pertama.</template>
              </td>
            </tr>
            <tr v-for="bg in rows" :key="bg.id" class="clickable-row" tabindex="0" @click="openDetail(bg.id)" @keyup.enter="openDetail(bg.id)">
              <td class="font-mono">{{ bg.code }}</td>
              <td>{{ bg.fiscalYear }}</td>
              <td>{{ bg.stage }}</td>
              <td>{{ formatDate(bg.receivedDate) }}</td>
              <td class="num">{{ formatRupiah(bg.amount) }}</td>
              <td>{{ bankLabel(bg.bankAccount) }}</td>
              <td>
                <span class="bg-status" :class="`tone-${statusVisual(bg.status).tone}`">{{ statusVisual(bg.status).label }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- Detail -->
    <Drawer v-model:visible="detailOpen" position="right" :style="{ width: '560px', maxWidth: '96vw' }" header="Detail Block Grant">
      <div v-if="detailLoading && !selected" class="empty-cell">Memuat detail...</div>
      <div v-else-if="selected" class="detail-body">
        <div class="detail-head">
          <span class="font-mono code-pill">{{ selected.code }}</span>
          <span class="bg-status" :class="`tone-${statusVisual(selected.status).tone}`">{{ statusVisual(selected.status).label }}</span>
        </div>
        <div class="detail-amount">{{ formatRupiah(selected.amount) }}</div>

        <dl class="detail-grid">
          <dt>Tahun anggaran</dt><dd>{{ selected.fiscalYear }}</dd>
          <dt>Tahap atau termin</dt><dd>{{ selected.stage }}</dd>
          <dt>Tanggal terima</dt><dd>{{ formatDate(selected.receivedDate) }}</dd>
          <dt>Rekening penerima</dt>
          <dd>{{ bankLabel(selected.bankAccount) }}<br /><span class="muted">a.n. {{ selected.bankAccount.accountHolder }}</span></dd>
          <dt>Keterangan</dt><dd>{{ selected.description || '-' }}</dd>
          <dt>Dicatat oleh</dt><dd>{{ selected.createdByName }}, {{ formatDateTime(selected.createdAt) }}</dd>
          <template v-if="selected.updatedByName">
            <dt>Terakhir diubah</dt><dd>{{ selected.updatedByName }}, {{ formatDateTime(selected.updatedAt) }}</dd>
          </template>
          <template v-if="selected.submittedAt">
            <dt>Diajukan ke rekonsiliasi</dt><dd>{{ formatDateTime(selected.submittedAt) }}</dd>
          </template>
          <dt>Dokumen pendukung</dt><dd class="muted">Upload dokumen menyusul setelah fitur Upload Bukti (FIN-41) tersedia.</dd>
        </dl>

        <div v-if="canManage && (selected.canEdit || selected.canSubmit)" class="detail-actions">
          <button v-if="selected.canEdit" type="button" class="pill-btn pill-btn-ghost" @click="openEdit(selected)">
            <i class="pi pi-pencil"></i><span>Ubah</span>
          </button>
          <button v-if="selected.canSubmit" type="button" class="pill-btn pill-btn-primary" @click="confirmOpen = true">
            <i class="pi pi-send"></i><span>Ajukan ke Rekonsiliasi</span>
          </button>
        </div>

        <h3 class="history-title">Riwayat</h3>
        <ul class="history-list">
          <li v-for="h in history" :key="h.id">
            <div class="history-summary">{{ h.summary }}</div>
            <div class="muted">{{ h.actorName }}, {{ formatDateTime(h.createdAt) }}</div>
          </li>
          <li v-if="history.length === 0" class="muted">Belum ada riwayat.</li>
        </ul>
      </div>
    </Drawer>

    <!-- Form tambah / ubah -->
    <ModalDialog :open="formOpen" :title="formMode === 'create' ? 'Tambah Block Grant' : 'Ubah Block Grant'" max-width="560px" @close="formOpen = false">
      <form class="bg-form" @submit.prevent="saveForm">
        <AlertBanner v-if="formError" variant="danger" :message="formError" @dismiss="formError = ''" />
        <div class="form-grid-2">
          <label class="form-field">
            <span class="form-label">Tahun anggaran</span>
            <input
              v-model.number="form.fiscalYear"
              class="erp-input"
              type="number"
              min="2020"
              max="2100"
              required
              :disabled="formMode === 'edit'"
            />
            <span v-if="formMode === 'edit'" class="form-hint">Tahun tidak bisa diubah karena menjadi bagian nomor.</span>
          </label>
          <label class="form-field">
            <span class="form-label">Tahap atau termin</span>
            <input v-model="form.stage" class="erp-input" type="text" maxlength="100" placeholder="Contoh: Tahap 1" required />
          </label>
          <label class="form-field">
            <span class="form-label">Tanggal terima</span>
            <input v-model="form.receivedDate" class="erp-input" type="date" required />
          </label>
          <label class="form-field">
            <span class="form-label">Nominal (Rp)</span>
            <CurrencyInput v-model="form.amount" :min="0" required />
          </label>
        </div>
        <label class="form-field">
          <span class="form-label">Rekening penerima</span>
          <select v-model="form.bankAccountId" class="erp-select" required>
            <option value="" disabled>Pilih rekening</option>
            <option v-for="b in bankAccounts" :key="b.id" :value="b.id">
              {{ b.bankName }} {{ b.accountNumberMasked }} ({{ b.accountHolder }})
            </option>
          </select>
        </label>
        <label class="form-field">
          <span class="form-label">Keterangan (opsional)</span>
          <textarea v-model="form.description" class="erp-textarea" rows="3" maxlength="1000"></textarea>
        </label>
        <div class="form-actions">
          <button type="button" class="pill-btn pill-btn-ghost" :disabled="formSaving" @click="formOpen = false">Batal</button>
          <button type="submit" class="pill-btn pill-btn-primary" :disabled="formSaving">
            {{ formSaving ? 'Menyimpan...' : formMode === 'create' ? 'Simpan sebagai Draft' : 'Simpan Perubahan' }}
          </button>
        </div>
      </form>
    </ModalDialog>

    <!-- Konfirmasi ajukan -->
    <ModalDialog :open="confirmOpen" title="Ajukan ke Rekonsiliasi" max-width="460px" @close="confirmOpen = false">
      <p class="confirm-text">
        Block grant <strong>{{ selected?.code }}</strong> senilai <strong>{{ formatRupiah(selected?.amount ?? 0) }}</strong>
        akan diajukan ke rekonsiliasi. Data masih bisa diubah sampai rekonsiliasi dimulai.
      </p>
      <div class="form-actions">
        <button type="button" class="pill-btn pill-btn-ghost" :disabled="submitting" @click="confirmOpen = false">Batal</button>
        <button type="button" class="pill-btn pill-btn-primary" :disabled="submitting" @click="submitToReconciliation">
          {{ submitting ? 'Mengajukan...' : 'Ajukan' }}
        </button>
      </div>
    </ModalDialog>
  </div>
</template>

<style scoped>
.feature-page-container {
  display: flex;
  flex-direction: column;
  gap: 20px;
  background:
    radial-gradient(circle at 100% 0%, rgba(56, 189, 248, 0.16) 0%, transparent 40%),
    radial-gradient(circle at 0% 100%, rgba(244, 114, 182, 0.14) 0%, transparent 40%),
    radial-gradient(circle at 0% 0%, rgba(99, 102, 241, 0.08) 0%, transparent 35%),
    #edf2f7;
  padding: 16px 20px 36px;
  border-radius: 28px;
  min-height: 100vh;
}
.feature-header-card {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 16px;
  background: #ffffff;
  border-radius: 22px;
  padding: 22px 26px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.9);
}
.header-left-col {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-width: 680px;
}
.breadcrumb-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.72rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: #4f8eff;
  background: #eff6ff;
  padding: 3px 10px;
  border-radius: 999px;
  width: fit-content;
}
.chip-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #4f8eff;
}
.feature-main-heading {
  font-size: 1.45rem;
  font-weight: 800;
  color: #0f172a;
  letter-spacing: -0.02em;
  margin: 0;
  line-height: 1.25;
}
.feature-sub-heading {
  font-size: 0.86rem;
  color: #64748b;
  margin: 0;
  line-height: 1.4;
}
.header-right-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 10px 18px;
  border-radius: 16px;
  font-size: 0.85rem;
  font-weight: 700;
  cursor: pointer;
  transition: all 160ms cubic-bezier(0.16, 1, 0.3, 1);
  border: none;
}
.pill-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.pill-btn-primary {
  background: #4f8eff;
  color: #ffffff;
  box-shadow: 0 8px 22px rgba(79, 142, 255, 0.42);
}
.pill-btn-ghost {
  background: #f8fafc;
  color: #1e293b;
  border: 1px solid #e2e8f0;
  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.03);
}
.pastel-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 16px;
}
.pastel-stat-card {
  background: #ffffff;
  border-radius: 20px;
  padding: 18px 20px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.9);
  display: flex;
  align-items: center;
  gap: 16px;
}
.pastel-icon-box {
  width: 52px;
  height: 52px;
  border-radius: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 1.25rem;
  flex-shrink: 0;
}
.box-amber { background: #fef3c7; color: #d97706; }
.box-cyan { background: #e0f2fe; color: #0284c7; }
.box-rose { background: #ffe4e6; color: #e11d48; }
.box-lilac { background: #e0e7ff; color: #4f46e5; }
.stat-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.stat-number {
  font-size: 1.32rem;
  font-weight: 800;
  color: #0f172a;
  letter-spacing: -0.02em;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}
.stat-title {
  font-size: 0.76rem;
  color: #64748b;
  font-weight: 500;
  margin-top: 3px;
}

.list-card {
  background: #ffffff;
  border-radius: 22px;
  padding: 18px 20px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.03);
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.filter-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: flex-end;
}
.filter-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 0.76rem;
  font-weight: 600;
  color: #64748b;
  min-width: 170px;
}
.filter-field.grow {
  flex: 1;
  min-width: 220px;
}
.bg-table .num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.clickable-row {
  cursor: pointer;
}
.clickable-row:hover,
.clickable-row:focus-visible {
  background: #f8fafc;
  outline: none;
}
.empty-cell {
  text-align: center;
  padding: 28px 12px;
  color: #64748b;
}
.font-mono {
  font-family: 'Geist Mono', ui-monospace, monospace;
  font-size: 0.82rem;
}
.bg-status {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 600;
  white-space: nowrap;
}
.tone-neutral { background: var(--status-neutral-bg); color: var(--status-neutral-text); }
.tone-warning { background: var(--status-warning-bg); color: var(--status-warning-text); }
.tone-success { background: var(--status-success-bg); color: var(--status-success-text); }

.detail-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.detail-head {
  display: flex;
  align-items: center;
  gap: 10px;
}
.code-pill {
  background: #eff6ff;
  color: #1d4ed8;
  padding: 4px 10px;
  border-radius: 999px;
}
.detail-amount {
  font-size: 1.6rem;
  font-weight: 800;
  color: #0f172a;
  font-variant-numeric: tabular-nums;
}
.detail-grid {
  display: grid;
  grid-template-columns: 170px 1fr;
  gap: 8px 12px;
  margin: 0;
  font-size: 0.86rem;
}
.detail-grid dt {
  color: #64748b;
}
.detail-grid dd {
  margin: 0;
  color: #0f172a;
}
.detail-actions {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}
.history-title {
  font-size: 0.9rem;
  font-weight: 700;
  margin: 8px 0 0;
}
.history-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 0.84rem;
}
.history-summary {
  color: #0f172a;
}
.muted {
  color: #64748b;
  font-size: 0.8rem;
}

.bg-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.form-grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}
.form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 4px;
}
.confirm-text {
  margin: 0 0 16px;
  font-size: 0.9rem;
  line-height: 1.5;
  color: #334155;
}

@media (max-width: 1100px) {
  .pastel-kpi-grid {
    grid-template-columns: repeat(2, 1fr);
  }
}
@media (max-width: 640px) {
  .pastel-kpi-grid,
  .form-grid-2 {
    grid-template-columns: 1fr;
  }
  .detail-grid {
    grid-template-columns: 1fr;
  }
}
</style>
