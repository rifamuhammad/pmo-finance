<script setup lang="ts">
/**
 * FIN-23 Rekonsiliasi Block Grant, tampil di menu Rekonsiliasi Bank (workspace Pengeluaran).
 * Bendahara mencocokkan block grant dengan mutasi uang masuk, lalu mengajukan ke GM PMO.
 * GM PMO menyetujui atau mengembalikan dengan catatan.
 * Tombol hanya tampilan. Hak akses dan status tetap dicek di server (docs/iterasi-1/security.md).
 */
import { ref, computed, watch, onMounted } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah, formatDate } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';
import AlertBanner from '../../components/AlertBanner.vue';

interface MatchedLine {
  id: string;
  transactionDate: string;
  description: string;
  referenceNo: string;
  amount: number;
  importNumber: string;
}

interface Candidate extends MatchedLine {
  daysFromReceived: number;
  suggested: boolean;
}

interface QueueItem {
  id: string;
  code: string;
  fiscalYear: number;
  stage: string;
  receivedDate: string;
  amount: number;
  status: string;
  mismatchNote: string | null;
  returnNote: string | null;
  reconciledByName: string | null;
  approvalRequestedAt: string | null;
  matchedLines: MatchedLine[];
}

const props = defineProps<{ bankAccountId: string; accountLabel: string }>();
const emit = defineEmits<{ (e: 'changed'): void }>();

const STATUS_LABEL: Record<string, { label: string; tone: string }> = {
  MENUNGGU_REKONSILIASI: { label: 'Menunggu Rekonsiliasi', tone: 'warn' },
  BELUM_SESUAI: { label: 'Belum Sesuai', tone: 'danger' },
  SESUAI: { label: 'Sesuai', tone: 'ok' },
  MENUNGGU_APPROVAL_GM: { label: 'Menunggu Approval GM PMO', tone: 'info' },
};

const FILTERS = [
  { key: 'ALL', label: 'Semua' },
  { key: 'MENUNGGU_REKONSILIASI', label: 'Menunggu Rekonsiliasi' },
  { key: 'BELUM_SESUAI', label: 'Belum Sesuai' },
  { key: 'SESUAI', label: 'Sesuai' },
  { key: 'MENUNGGU_APPROVAL_GM', label: 'Menunggu GM PMO' },
] as const;

const auth = useAuthStore();
const canReconcile = computed(() => auth.hasPermission('blockgrant:reconcile'));
const canApprove = computed(() => auth.hasPermission('blockgrant:approve'));

const rows = ref<QueueItem[]>([]);
const loading = ref(false);
const errorMsg = ref('');
const successMsg = ref('');
const statusFilter = ref<string>('ALL');

const filteredRows = computed(() =>
  statusFilter.value === 'ALL' ? rows.value : rows.value.filter((r) => r.status === statusFilter.value)
);

function countFor(key: string): number {
  return key === 'ALL' ? rows.value.length : rows.value.filter((r) => r.status === key).length;
}

function statusVisual(status: string) {
  return STATUS_LABEL[status] ?? { label: status, tone: 'muted' };
}

const cents = (n: number) => Math.round(n * 100);

function showError(err: unknown, target = errorMsg) {
  target.value = err instanceof ApiClientError ? err.message : 'Terjadi kesalahan. Coba lagi beberapa saat.';
}

async function loadQueue() {
  if (!props.bankAccountId) return;
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.get<QueueItem[]>(`/block-grants/reconciliation/queue?bankAccountId=${encodeURIComponent(props.bankAccountId)}`);
    rows.value = res.data;
  } catch (err) {
    showError(err);
  } finally {
    loading.value = false;
  }
}

// ---------- Cocokkan dengan mutasi ----------
const matchOpen = ref(false);
const matchTarget = ref<QueueItem | null>(null);
const candidates = ref<Candidate[]>([]);
const selectedLineIds = ref<string[]>([]);
const candidatesLoading = ref(false);
const matchError = ref('');
const saving = ref(false);

const selectedTotal = computed(() =>
  candidates.value.filter((c) => selectedLineIds.value.includes(c.id)).reduce((sum, c) => sum + cents(c.amount), 0) / 100
);
const selisih = computed(() => (matchTarget.value ? (cents(selectedTotal.value) - cents(matchTarget.value.amount)) / 100 : 0));
const canSaveSesuai = computed(() => selectedLineIds.value.length > 0 && selisih.value === 0);

async function openMatch(row: QueueItem) {
  matchTarget.value = row;
  matchError.value = '';
  candidates.value = [];
  selectedLineIds.value = [];
  matchOpen.value = true;
  candidatesLoading.value = true;
  try {
    const res = await api.get<{ candidates: Candidate[] }>(`/block-grants/${row.id}/reconciliation/candidates`);
    candidates.value = res.data.candidates;
    // Pilih otomatis satu saran terbaik bila ada.
    const best = candidates.value.find((c) => c.suggested);
    if (best) selectedLineIds.value = [best.id];
  } catch (err) {
    showError(err, matchError);
  } finally {
    candidatesLoading.value = false;
  }
}

function toggleLine(id: string) {
  selectedLineIds.value = selectedLineIds.value.includes(id)
    ? selectedLineIds.value.filter((x) => x !== id)
    : [...selectedLineIds.value, id];
}

async function saveSesuai() {
  if (!matchTarget.value || !canSaveSesuai.value) return;
  saving.value = true;
  matchError.value = '';
  try {
    await api.post(`/block-grants/${matchTarget.value.id}/reconcile`, { lineIds: selectedLineIds.value });
    successMsg.value = `${matchTarget.value.code} cocok dengan mutasi bank. Status Sesuai, siap diajukan ke GM PMO.`;
    matchOpen.value = false;
    await afterChange();
  } catch (err) {
    showError(err, matchError);
  } finally {
    saving.value = false;
  }
}

// ---------- Catatan: Belum Sesuai / Kembalikan ----------
const noteOpen = ref(false);
const noteMode = ref<'mismatch' | 'return'>('mismatch');
const noteTarget = ref<QueueItem | null>(null);
const noteText = ref('');
const noteError = ref('');

function openNote(row: QueueItem, mode: 'mismatch' | 'return') {
  noteTarget.value = row;
  noteMode.value = mode;
  noteText.value = mode === 'mismatch' ? row.mismatchNote ?? '' : '';
  noteError.value = '';
  matchOpen.value = false;
  noteOpen.value = true;
}

async function saveNote() {
  if (!noteTarget.value) return;
  if (noteText.value.trim().length < 5) {
    noteError.value = 'Catatan minimal 5 karakter.';
    return;
  }
  saving.value = true;
  noteError.value = '';
  const path = noteMode.value === 'mismatch' ? 'mismatch' : 'return';
  try {
    await api.post(`/block-grants/${noteTarget.value.id}/${path}`, { note: noteText.value.trim() });
    successMsg.value =
      noteMode.value === 'mismatch'
        ? `${noteTarget.value.code} ditandai Belum Sesuai. Cocokkan lagi setelah ada konfirmasi PUSLAKEU.`
        : `${noteTarget.value.code} dikembalikan ke Bendahara untuk dicocokkan ulang.`;
    noteOpen.value = false;
    await afterChange();
  } catch (err) {
    showError(err, noteError);
  } finally {
    saving.value = false;
  }
}

// ---------- Konfirmasi: ajukan, setujui, batalkan ----------
type ConfirmAction = 'request-approval' | 'approve' | 'unreconcile';
const confirmOpen = ref(false);
const confirmTarget = ref<QueueItem | null>(null);
const confirmAction = ref<ConfirmAction>('request-approval');
const confirmError = ref('');

const CONFIRM_TEXT: Record<ConfirmAction, { title: string; body: string; button: string; done: string }> = {
  'request-approval': {
    title: 'Ajukan ke GM PMO',
    body: 'Hasil rekonsiliasi dikirim ke GM PMO untuk disetujui. Selama menunggu, pencocokan tidak bisa diubah.',
    button: 'Ajukan',
    done: 'diajukan ke GM PMO.',
  },
  approve: {
    title: 'Setujui Rekonsiliasi',
    body: 'Dana block grant dinyatakan sudah diterima sesuai mutasi bank dan siap dialokasikan ke unit. Data terkunci setelah disetujui.',
    button: 'Setujui',
    done: 'disetujui. Dana siap dialokasikan ke unit.',
  },
  unreconcile: {
    title: 'Batalkan Pencocokan',
    body: 'Mutasi yang dipasangkan dilepas lagi dan status kembali ke Menunggu Rekonsiliasi.',
    button: 'Batalkan Pencocokan',
    done: 'kembali ke Menunggu Rekonsiliasi.',
  },
};

function openConfirm(row: QueueItem, action: ConfirmAction) {
  confirmTarget.value = row;
  confirmAction.value = action;
  confirmError.value = '';
  confirmOpen.value = true;
}

async function runConfirm() {
  if (!confirmTarget.value) return;
  saving.value = true;
  confirmError.value = '';
  try {
    await api.post(`/block-grants/${confirmTarget.value.id}/${confirmAction.value}`);
    successMsg.value = `${confirmTarget.value.code} ${CONFIRM_TEXT[confirmAction.value].done}`;
    confirmOpen.value = false;
    await afterChange();
  } catch (err) {
    showError(err, confirmError);
  } finally {
    saving.value = false;
  }
}

async function afterChange() {
  await loadQueue();
  emit('changed');
}

watch(() => props.bankAccountId, () => {
  statusFilter.value = 'ALL';
  loadQueue();
});
onMounted(loadQueue);

defineExpose({ reload: loadQueue });
</script>

<template>
  <section class="poital-card" aria-label="Rekonsiliasi block grant">
    <div class="card-head-row">
      <div>
        <h2 class="card-title">Block Grant Menunggu Rekonsiliasi</h2>
        <span class="card-sub">
          Cocokkan dana block grant dengan mutasi uang masuk di {{ accountLabel }}. Hasil Sesuai diajukan ke GM PMO untuk disetujui.
        </span>
      </div>
      <div class="batch-actions">
        <button type="button" class="pill-btn-soft" :disabled="loading" @click="loadQueue">
          {{ loading ? 'Memuat...' : 'Muat Ulang' }}
        </button>
      </div>
    </div>

    <AlertBanner v-if="successMsg" variant="success" title="Berhasil" :message="successMsg" @dismiss="successMsg = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <div class="filter-pills bg-filter-row">
      <button
        v-for="f in FILTERS"
        :key="f.key"
        type="button"
        class="filter-pill"
        :class="{ active: statusFilter === f.key }"
        @click="statusFilter = f.key"
      >
        {{ f.label }} <span class="pill-count">{{ countFor(f.key) }}</span>
      </button>
    </div>

    <div class="table-wrap">
      <table class="clean-table">
        <thead>
          <tr>
            <th>Kode &amp; Tahap</th>
            <th>Tanggal Terima</th>
            <th class="col-num">Nominal</th>
            <th>Mutasi Bank</th>
            <th>Status</th>
            <th class="col-num">Aksi</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!loading && filteredRows.length === 0">
            <td colspan="6" class="empty-cell">
              {{
                rows.length === 0
                  ? 'Tidak ada block grant yang perlu direkonsiliasi pada rekening ini.'
                  : 'Tidak ada block grant dengan status ini.'
              }}
            </td>
          </tr>
          <tr v-for="row in filteredRows" :key="row.id">
            <td>
              <div class="mono-code">{{ row.code }}</div>
              <div class="cell-sub">{{ row.stage }} &middot; TA {{ row.fiscalYear }}</div>
            </td>
            <td>{{ formatDate(row.receivedDate) }}</td>
            <td class="col-num"><strong>{{ formatRupiah(row.amount) }}</strong></td>
            <td>
              <template v-if="row.matchedLines.length">
                <div v-for="l in row.matchedLines" :key="l.id" class="cell-sub">
                  <span class="mono-code">{{ l.referenceNo }}</span> &middot; {{ formatRupiah(l.amount) }}
                </div>
              </template>
              <span v-else class="cell-sub">Belum dicocokkan</span>
              <div v-if="row.status === 'BELUM_SESUAI' && row.mismatchNote" class="note-line warn">
                {{ row.mismatchNote }}
              </div>
              <div v-if="row.status === 'MENUNGGU_REKONSILIASI' && row.returnNote" class="note-line danger">
                Dikembalikan GM PMO: {{ row.returnNote }}
              </div>
            </td>
            <td>
              <span class="tag-pill" :class="statusVisual(row.status).tone">{{ statusVisual(row.status).label }}</span>
            </td>
            <td class="col-num">
              <div class="row-actions">
                <template v-if="canReconcile && (row.status === 'MENUNGGU_REKONSILIASI' || row.status === 'BELUM_SESUAI')">
                  <button type="button" class="mini-action-btn navy" @click="openMatch(row)">Cocokkan</button>
                </template>
                <template v-else-if="canReconcile && row.status === 'SESUAI'">
                  <button type="button" class="mini-action-btn soft" @click="openConfirm(row, 'unreconcile')">Batalkan</button>
                  <button type="button" class="mini-action-btn navy" @click="openConfirm(row, 'request-approval')">Ajukan ke GM</button>
                </template>
                <template v-else-if="canApprove && row.status === 'MENUNGGU_APPROVAL_GM'">
                  <button type="button" class="mini-action-btn danger" @click="openNote(row, 'return')">Kembalikan</button>
                  <button type="button" class="mini-action-btn navy" @click="openConfirm(row, 'approve')">Setujui</button>
                </template>
                <span v-else class="cell-sub">
                  {{ row.status === 'MENUNGGU_APPROVAL_GM' ? 'Menunggu GM PMO' : 'Menunggu Bendahara' }}
                </span>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Modal: cocokkan dengan mutasi bank -->
    <ModalDialog :open="matchOpen" title="Cocokkan Block Grant dengan Mutasi Bank" maxWidth="820px" @close="matchOpen = false">
      <div v-if="matchTarget" class="modal-body">
        <div class="summary-banner">
          <div>
            <div class="mono-code">{{ matchTarget.code }}</div>
            <div class="cell-sub">{{ matchTarget.stage }} &middot; diterima {{ formatDate(matchTarget.receivedDate) }}</div>
          </div>
          <div class="summary-amount">
            <span class="cell-sub">Nominal block grant</span>
            <strong>{{ formatRupiah(matchTarget.amount) }}</strong>
          </div>
        </div>

        <AlertBanner v-if="matchError" variant="danger" title="Gagal" :message="matchError" @dismiss="matchError = ''" />

        <p class="hint-text">
          Pilih mutasi uang masuk yang merupakan dana block grant ini. Bisa lebih dari satu bila dana masuk bertahap.
          Mutasi dengan nominal sama dan tanggal terdekat ditandai <strong>Disarankan</strong>.
        </p>

        <div class="table-wrap candidate-wrap">
          <table class="clean-table compact">
            <thead>
              <tr>
                <th></th>
                <th>Tanggal</th>
                <th>Keterangan &amp; Ref</th>
                <th>Batch</th>
                <th class="col-num">Nominal Masuk</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="candidatesLoading">
                <td colspan="5" class="empty-cell">Memuat mutasi...</td>
              </tr>
              <tr v-else-if="candidates.length === 0">
                <td colspan="5" class="empty-cell">
                  Belum ada mutasi uang masuk yang belum dicocokkan di rekening ini. Upload mutasi rekening koran dulu,
                  atau tandai Belum Sesuai bila dana belum masuk.
                </td>
              </tr>
              <tr
                v-for="c in candidates"
                :key="c.id"
                class="candidate-row"
                :class="{ picked: selectedLineIds.includes(c.id) }"
                @click="toggleLine(c.id)"
              >
                <td>
                  <input type="checkbox" :checked="selectedLineIds.includes(c.id)" :aria-label="`Pilih mutasi ${c.referenceNo}`" @click.stop="toggleLine(c.id)" />
                </td>
                <td>{{ formatDate(c.transactionDate) }}</td>
                <td>
                  <div class="row-main-text">
                    {{ c.description }}
                    <span v-if="c.suggested" class="tag-pill ok">Disarankan</span>
                  </div>
                  <div class="cell-sub mono-code">{{ c.referenceNo }}</div>
                </td>
                <td class="cell-sub">{{ c.importNumber }}</td>
                <td class="col-num"><strong class="text-pos">+{{ formatRupiah(c.amount) }}</strong></td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="total-row">
          <div>
            <span class="cell-sub">Total mutasi dipilih</span>
            <strong>{{ formatRupiah(selectedTotal) }}</strong>
          </div>
          <div class="selisih-box" :class="selisih === 0 && selectedLineIds.length ? 'ok' : 'warn'">
            <span>Selisih</span>
            <strong>{{ selisih === 0 ? formatRupiah(0) : (selisih > 0 ? '+' : '-') + formatRupiah(Math.abs(selisih)) }}</strong>
          </div>
        </div>

        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" @click="openNote(matchTarget, 'mismatch')">Tandai Belum Sesuai</button>
          <button type="button" class="pill-btn-navy" :disabled="!canSaveSesuai || saving" @click="saveSesuai">
            {{ saving ? 'Menyimpan...' : 'Simpan, Sesuai' }}
          </button>
        </div>
      </div>
    </ModalDialog>

    <!-- Modal: catatan Belum Sesuai / Kembalikan -->
    <ModalDialog
      :open="noteOpen"
      :title="noteMode === 'mismatch' ? 'Tandai Belum Sesuai' : 'Kembalikan ke Bendahara'"
      maxWidth="520px"
      @close="noteOpen = false"
    >
      <div v-if="noteTarget" class="modal-body">
        <p class="hint-text">
          <template v-if="noteMode === 'mismatch'">
            Dana {{ noteTarget.code }} belum cocok dengan mutasi bank. Tulis apa yang berbeda dan apa yang sedang ditunggu dari PUSLAKEU.
          </template>
          <template v-else>
            Tulis alasan pengembalian {{ noteTarget.code }}. Mutasi yang sudah dipasangkan akan dilepas dan Bendahara mencocokkan ulang.
          </template>
        </p>
        <AlertBanner v-if="noteError" variant="danger" title="Gagal" :message="noteError" @dismiss="noteError = ''" />
        <label class="form-label" for="bg-note">Catatan</label>
        <textarea
          id="bg-note"
          v-model="noteText"
          class="form-textarea"
          rows="4"
          maxlength="1000"
          :placeholder="noteMode === 'mismatch' ? 'Contoh: baru masuk Rp 500 juta dari Rp 1 miliar, menunggu konfirmasi PUSLAKEU' : 'Contoh: mutasi yang dipilih bukan transfer dari UT'"
        />
        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" @click="noteOpen = false">Batal</button>
          <button type="button" class="pill-btn-navy" :disabled="saving" @click="saveNote">
            {{ saving ? 'Menyimpan...' : noteMode === 'mismatch' ? 'Simpan Belum Sesuai' : 'Kembalikan' }}
          </button>
        </div>
      </div>
    </ModalDialog>

    <!-- Modal: konfirmasi -->
    <ModalDialog :open="confirmOpen" :title="CONFIRM_TEXT[confirmAction].title" maxWidth="480px" @close="confirmOpen = false">
      <div v-if="confirmTarget" class="modal-body">
        <div class="summary-banner">
          <div>
            <div class="mono-code">{{ confirmTarget.code }}</div>
            <div class="cell-sub">{{ confirmTarget.stage }} &middot; TA {{ confirmTarget.fiscalYear }}</div>
          </div>
          <strong>{{ formatRupiah(confirmTarget.amount) }}</strong>
        </div>
        <p class="hint-text">{{ CONFIRM_TEXT[confirmAction].body }}</p>
        <AlertBanner v-if="confirmError" variant="danger" title="Gagal" :message="confirmError" @dismiss="confirmError = ''" />
        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" @click="confirmOpen = false">Batal</button>
          <button type="button" class="pill-btn-navy" :disabled="saving" @click="runConfirm">
            {{ saving ? 'Memproses...' : CONFIRM_TEXT[confirmAction].button }}
          </button>
        </div>
      </div>
    </ModalDialog>
  </section>
</template>

<style scoped>
/* Kelas DropX disalin dari ReconciliationView supaya tampilan sama (CSS scoped). */
.poital-card {
  background: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 20px;
  box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05);
}
.card-head-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 14px;
}
.card-title { margin: 0; font-size: 15px; font-weight: 600; color: #111827; }
.card-sub { display: block; margin-top: 3px; font-size: 13px; color: #6b7280; }
.batch-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.pill-btn-navy,
.pill-btn-soft {
  height: 36px;
  border-radius: 8px;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 150ms ease;
}
.pill-btn-navy { padding: 0 16px; border: 1px solid #034693; background: #034693; color: #ffffff; }
.pill-btn-navy:hover:not(:disabled) { background: #023470; }
.pill-btn-soft {
  padding: 0 14px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #111827;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
.pill-btn-soft:hover:not(:disabled) { background: #f3f4f6; }
.pill-btn-navy:disabled,
.pill-btn-soft:disabled { opacity: 0.55; cursor: not-allowed; }

.filter-pills { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.bg-filter-row { margin: 4px 0 12px; }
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
.pill-count { margin-left: 4px; font-variant-numeric: tabular-nums; opacity: 0.75; }

.table-wrap { width: 100%; overflow-x: auto; }
.clean-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.clean-table.compact { font-size: 13px; }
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
.clean-table td {
  padding: 12px;
  border-bottom: 1px solid #f3f4f6;
  vertical-align: middle;
  color: #111827;
}
.clean-table tbody tr:hover td { background: rgba(249, 250, 251, 0.85); }
.col-num { text-align: right !important; white-space: nowrap; }
.empty-cell { text-align: center; padding: 32px !important; color: #6b7280; }
.mono-code {
  font-variant-numeric: tabular-nums;
  font-size: 13px;
  font-weight: 500;
  color: #034693;
}
.row-main-text { font-weight: 500; color: #111827; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.cell-sub { font-size: 12px; color: #6b7280; margin-top: 2px; }
.text-pos { color: #059669; }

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

.row-actions { display: inline-flex; gap: 6px; justify-content: flex-end; }
.mini-action-btn {
  height: 28px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #374151;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.mini-action-btn:hover { background: #f3f4f6; color: #111827; }
.mini-action-btn.navy { background: #034693; border-color: #034693; color: #ffffff; }
.mini-action-btn.navy:hover { background: #023470; }
.mini-action-btn.danger { background: rgba(239, 68, 68, 0.1); border-color: transparent; color: #dc2626; }

.note-line { margin-top: 6px; font-size: 12px; padding: 4px 8px; border-radius: 6px; max-width: 320px; }
.note-line.warn { background: rgba(245, 158, 11, 0.1); color: #b45309; }
.note-line.danger { background: rgba(239, 68, 68, 0.08); color: #b91c1c; }

.modal-body { display: flex; flex-direction: column; gap: 14px; }
.summary-banner {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border-radius: 10px;
  background: #f9fafb;
  border: 1px solid #e5e7eb;
}
.summary-amount { display: flex; flex-direction: column; align-items: flex-end; }
.summary-amount strong { font-size: 18px; font-weight: 600; color: #111827; }
.hint-text { margin: 0; font-size: 13px; color: #4b5563; line-height: 1.5; }
.candidate-wrap { max-height: 320px; overflow-y: auto; border: 1px solid #e5e7eb; border-radius: 10px; }
.candidate-wrap .clean-table th { position: sticky; top: 0; border-top: none; }
.candidate-row { cursor: pointer; }
.candidate-row.picked td { background: rgba(3, 70, 147, 0.05); }
.total-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
.total-row > div:first-child { display: flex; flex-direction: column; }
.selisih-box { display: flex; flex-direction: column; align-items: flex-end; padding: 8px 14px; border-radius: 10px; font-size: 12px; }
.selisih-box strong { font-size: 16px; }
.selisih-box.ok { background: rgba(16, 185, 129, 0.12); color: #059669; }
.selisih-box.warn { background: rgba(245, 158, 11, 0.14); color: #b45309; }
.form-label { font-size: 13px; font-weight: 500; color: #374151; }
.form-textarea {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  font: inherit;
  font-size: 13.5px;
  resize: vertical;
  outline: none;
}
.form-textarea:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.modal-footer { display: flex; justify-content: flex-end; gap: 8px; padding-top: 4px; }

@media (max-width: 640px) {
  .pill-btn-navy,
  .pill-btn-soft { min-height: 44px; height: auto; }
  .filter-pill,
  .mini-action-btn { min-height: 40px; }
  .row-actions { flex-wrap: wrap; }
}
</style>
