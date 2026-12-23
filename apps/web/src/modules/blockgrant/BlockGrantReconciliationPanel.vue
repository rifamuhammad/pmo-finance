<script setup lang="ts">
/**
 * Block Grant di menu Rekonsiliasi Bank (workspace Pengeluaran): satu tempat untuk seluruh alurnya.
 * FIN-22: Bendahara mencatat dana block grant yang masuk ke rekening ini.
 * FIN-23: Bendahara mencocokkan block grant dengan mutasi uang masuk, lalu meminta konfirmasi GM PMO.
 * Rekening koran diunggah dari baris block grant, dan hanya mutasi dari file itu yang jadi kandidat (23 Des 2026).
 * Kalau dana masuk tidak sama dengan nominal, block grant tetap belum cocok: ubah dana atau tambah mutasi.
 * GM PMO mengonfirmasi atau mengembalikan dengan catatan (FIN-46: istilah Konfirmasi, bukan Setujui).
 * Tombol hanya tampilan. Hak akses dan status tetap dicek di server (docs/iterasi-1/security.md).
 */
import { ref, computed, watch, onMounted } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { useSorot } from '../../composables/useSorot';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah, formatDate } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';
import AlertBanner from '../../components/AlertBanner.vue';
import CurrencyInput from '../../components/CurrencyInput.vue';

interface MatchedLine {
  id: string;
  transactionDate: string;
  description: string;
  referenceNo: string;
  amount: number;
  importNumber: string;
  periodLabel: string;
}

interface Candidate extends MatchedLine {
  daysFromReceived: number;
  suggested: boolean;
}

export interface QueueItem {
  id: string;
  code: string;
  fiscalYear: number;
  stage: string;
  receivedDate: string;
  amount: number;
  description: string | null;
  status: string;
  canEdit: boolean;
  approvedByName: string | null;
  approvedAt: string | null;
  mismatchNote: string | null;
  returnNote: string | null;
  createdById: string;
  reconciledById: string | null;
  reconciledByName: string | null;
  approvalRequestedAt: string | null;
  matchedLines: MatchedLine[];
  /** Rekening koran yang diunggah dari baris ini, dan uang masuk di dalamnya yang belum dipakai. */
  mutasi?: { imports: { importNumber: string; periodLabel: string; fileName: string }[]; uangMasukTersedia: number; jumlahMutasiMasuk: number };
}

const props = defineProps<{ bankAccountId: string; accountLabel: string; canUpload?: boolean }>();
const emit = defineEmits<{ (e: 'changed'): void; (e: 'upload', blockGrantId: string): void; (e: 'loaded', rows: QueueItem[]): void }>();
const SARAN = 'Ubah dana block grant atau tambah mutasi rekening untuk memenuhi transaksi ini.';
const UPLOAD_STATUSES = ['DRAFT', 'MENUNGGU_REKONSILIASI', 'BELUM_SESUAI'];

const STATUS_LABEL: Record<string, { label: string; tone: string }> = {
  DRAFT: { label: 'Draft', tone: 'muted' },
  DISETUJUI: { label: 'Dikonfirmasi', tone: 'ok' },
  MENUNGGU_REKONSILIASI: { label: 'Menunggu Rekonsiliasi', tone: 'warn' },
  BELUM_SESUAI: { label: 'Belum Sesuai', tone: 'danger' },
  SESUAI: { label: 'Sesuai', tone: 'ok' },
  MENUNGGU_APPROVAL_GM: { label: 'Menunggu Konfirmasi GM', tone: 'info' },
};

// Filter di modal Riwayat.
const FILTERS = [
  { key: 'ALL', label: 'Semua' },
  { key: 'MENUNGGU_REKONSILIASI', label: 'Menunggu Rekonsiliasi' },
  { key: 'BELUM_SESUAI', label: 'Belum Sesuai' },
  { key: 'SESUAI', label: 'Sesuai' },
  { key: 'MENUNGGU_APPROVAL_GM', label: 'Menunggu Konfirmasi GM' },
  { key: 'DISETUJUI', label: 'Dikonfirmasi' },
] as const;

const auth = useAuthStore();
const canCreate = computed(() => auth.hasPermission('blockgrant:create'));
const canReconcile = computed(() => auth.hasPermission('blockgrant:reconcile'));
const canApprove = computed(() => auth.hasPermission('blockgrant:approve'));

// Pemisahan tugas: yang mencatat atau mencocokkan tidak bisa mengonfirmasi sendiri. Server tetap memeriksa.
function isOwnBlockGrant(row: QueueItem): boolean {
  const me = auth.user?.id;
  if (auth.allowSelfApproval) return false;
  return Boolean(me && (row.createdById === me || row.reconciledById === me));
}

const rows = ref<QueueItem[]>([]);
const loading = ref(false);
const errorMsg = ref('');
const successMsg = ref('');
const statusFilter = ref<string>('ALL');
const historyOpen = ref(false);

function matchesFilter(r: QueueItem, key: string): boolean {
  return key === 'ALL' || r.status === key;
}
const filteredRows = computed(() => rows.value.filter((r) => matchesFilter(r, statusFilter.value)));
// Antrean Tugas membuka halaman ini dengan ?buka=<id block grant>: barisnya ditandai.
const { sorotId, tampilkan: tampilkanSorot } = useSorot();
function countFor(key: string): number {
  return rows.value.filter((r) => matchesFilter(r, key)).length;
}

// Panel utama hanya menampilkan yang masih perlu diproses. Yang sudah dikonfirmasi ada di Riwayat.
const activeRows = computed(() => rows.value.filter((r) => r.status !== 'DISETUJUI'));
const waitingGmCount = computed(() => rows.value.filter((r) => r.status === 'MENUNGGU_APPROVAL_GM').length);
const approvedRows = computed(() => rows.value.filter((r) => r.status === 'DISETUJUI'));
const approvedTotal = computed(() => approvedRows.value.reduce((sum, r) => sum + cents(r.amount), 0) / 100);
// Yang masih harus dikerjakan Bendahara, tanpa yang sedang menunggu GM.
const needsWorkCount = computed(() => activeRows.value.length - waitingGmCount.value);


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
    const res = await api.get<QueueItem[]>(
      `/block-grants/reconciliation/queue?scope=all&bankAccountId=${encodeURIComponent(props.bankAccountId)}`
    );
    rows.value = res.data;
    emit('loaded', res.data);
  } catch (err) {
    showError(err);
  } finally {
    loading.value = false;
  }
}

// ---------- Tambah / ubah block grant (FIN-22) ----------
// Rekening penerima mengikuti rekening yang sedang dibuka di halaman Rekonsiliasi Bank.
const formOpen = ref(false);
const formMode = ref<'create' | 'edit'>('create');
const formError = ref('');
const editingId = ref<string | null>(null);
const form = ref({ fiscalYear: new Date().getFullYear(), stage: '', receivedDate: '', amount: 0, description: '' });
// Tahap dibatasi triwulan supaya pembagian dana bisa membaca Prognosis TW di RKATU. Tambahan dibagi sesuai porsi pagu.
const STAGE_OPTIONS = ['Triwulan 1', 'Triwulan 2', 'Triwulan 3', 'Triwulan 4', 'Tambahan'];
/** Tahun yang DRAUK-nya sudah diimpor, terbaru dulu. Dana hanya bisa dibagi ke unit kalau DRAUK tahun itu ada. */
const draukYears = ref<number[]>([]);
async function loadDraukYears() {
  try {
    const res = await api.get<{ draukYears?: number[] }>('/block-grants/options');
    draukYears.value = res.data?.draukYears ?? [];
  } catch {
    draukYears.value = [];
  }
}
const tahunTanpaDrauk = computed(
  () => formMode.value === 'create' && draukYears.value.length > 0 && !draukYears.value.includes(Number(form.value.fiscalYear))
);

async function openCreate() {
  await loadDraukYears();
  formMode.value = 'create';
  editingId.value = null;
  formError.value = '';
  form.value = {
    fiscalYear: draukYears.value[0] ?? new Date().getFullYear(),
    stage: '',
    receivedDate: new Date().toISOString().slice(0, 10),
    amount: 0,
    description: '',
  };
  formOpen.value = true;
}

function openEdit(row: QueueItem) {
  formMode.value = 'edit';
  editingId.value = row.id;
  formError.value = '';
  form.value = {
    fiscalYear: row.fiscalYear,
    stage: row.stage,
    receivedDate: row.receivedDate,
    amount: row.amount,
    description: row.description ?? '',
  };
  formOpen.value = true;
}

function validateForm(): string {
  if (!form.value.stage.trim()) return 'Pilih triwulan block grant.';
  if (!form.value.receivedDate) return 'Tanggal terima wajib diisi.';
  if (!form.value.amount || form.value.amount <= 0) return 'Nominal harus lebih dari 0.';
  return '';
}

async function saveForm() {
  formError.value = validateForm();
  if (formError.value) return;
  saving.value = true;
  const payload = {
    stage: form.value.stage.trim(),
    receivedDate: form.value.receivedDate,
    amount: form.value.amount.toFixed(2),
    description: form.value.description.trim() || null,
  };
  try {
    if (formMode.value === 'create') {
      const created = await api.post<QueueItem>('/block-grants', {
        ...payload,
        fiscalYear: Number(form.value.fiscalYear),
        bankAccountId: props.bankAccountId,
      });
      // Langsung masuk antrean rekonsiliasi. Bila gagal, data tetap tersimpan sebagai Draft.
      let submitted = false;
      try {
        await api.post(`/block-grants/${created.data.id}/submit`);
        submitted = true;
        successMsg.value = `${created.data.code} tercatat. Lanjutkan dengan mencocokkannya ke mutasi bank.`;
      } catch {
        successMsg.value = `${created.data.code} tersimpan sebagai Draft. Klik Ajukan untuk mulai rekonsiliasi.`;
      }
      formOpen.value = false;
      await loadQueue();
      // Langkah berikutnya langsung dibuka supaya Bendahara tidak perlu mencari barisnya.
      const fresh = rows.value.find((r) => r.id === created.data.id);
      if (submitted && fresh && canReconcile.value) await openMatch(fresh);
      return;
    } else if (editingId.value) {
      const res = await api.patch<QueueItem>(`/block-grants/${editingId.value}`, payload);
      successMsg.value = `Perubahan ${res.data.code} tersimpan.`;
    }
    formOpen.value = false;
    await loadQueue();
  } catch (err) {
    showError(err, formError);
  } finally {
    saving.value = false;
  }
}

async function submitDraft(row: QueueItem) {
  errorMsg.value = '';
  try {
    await api.post(`/block-grants/${row.id}/submit`);
    successMsg.value = `${row.code} siap dicocokkan dengan mutasi bank.`;
    await loadQueue();
  } catch (err) {
    showError(err);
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
const hasSuggestion = computed(() => candidates.value.some((c) => c.suggested));
const canSaveSesuai = computed(() => selectedLineIds.value.length > 0 && selisih.value === 0);
/** Uang masuk di file terkait tidak cukup menutup nominal, meskipun semua dipilih. */
const totalKandidat = computed(() => candidates.value.reduce((sum, c) => sum + cents(c.amount), 0) / 100);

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

// Satu tombol: simpan sebagai Sesuai lalu langsung kirim ke GM PMO.
// Status tetap tercatat berurutan (Sesuai, lalu Menunggu Konfirmasi GM) di audit log.
async function saveAndSend() {
  if (!matchTarget.value || !canSaveSesuai.value) return;
  const target = matchTarget.value;
  saving.value = true;
  matchError.value = '';
  try {
    await api.post(`/block-grants/${target.id}/reconcile`, { lineIds: selectedLineIds.value });
  } catch (err) {
    showError(err, matchError);
    saving.value = false;
    return;
  }
  try {
    await api.post(`/block-grants/${target.id}/request-approval`);
    successMsg.value = `${target.code} cocok dan sudah dikirim ke GM PMO. GM PMO mendapat notifikasi untuk mengonfirmasi.`;
  } catch (err) {
    const reason = err instanceof ApiClientError ? ` (${err.message})` : '';
    successMsg.value = `${target.code} sudah cocok, tapi belum terkirim ke GM PMO${reason}. Klik Kirim ke GM PMO di barisnya.`;
  }
  matchOpen.value = false;
  saving.value = false;
  await afterChange();
}

/** Unggah rekening koran untuk block grant tertentu. File itu terkait ke block grant ini saja. */
function goUpload(row?: QueueItem | null) {
  const target = row ?? matchTarget.value;
  matchOpen.value = false;
  if (target) emit('upload', target.id);
}
/** Dari dialog cocokkan: ubah dana block grant supaya sama dengan yang masuk. */
function editFromMatch() {
  const target = matchTarget.value;
  matchOpen.value = false;
  if (target) openEdit(target);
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
        ? `${noteTarget.value.code} ditandai Belum Sesuai. GM PMO dan Manager Keuangan sudah diberi tahu.`
        : `${noteTarget.value.code} dikembalikan ke Bendahara untuk dicocokkan ulang.`;
    noteOpen.value = false;
    await afterChange();
  } catch (err) {
    showError(err, noteError);
  } finally {
    saving.value = false;
  }
}

// ---------- Dialog konfirmasi: minta konfirmasi GM, konfirmasi GM, batalkan ----------
type ConfirmAction = 'request-approval' | 'approve' | 'unreconcile';
const confirmOpen = ref(false);
const confirmTarget = ref<QueueItem | null>(null);
const confirmAction = ref<ConfirmAction>('request-approval');
const confirmError = ref('');

const CONFIRM_TEXT: Record<ConfirmAction, { title: string; body: string; button: string; done: string }> = {
  'request-approval': {
    title: 'Kirim ke GM PMO',
    body: 'Hasil rekonsiliasi dikirim ke GM PMO untuk dikonfirmasi. Selama menunggu, pencocokan tidak bisa diubah.',
    button: 'Kirim',
    done: 'dikirim ke GM PMO untuk dikonfirmasi.',
  },
  approve: {
    title: 'Konfirmasi Rekonsiliasi',
    body: 'Dengan mengonfirmasi, dana block grant dinyatakan sudah diterima sesuai mutasi bank dan siap dialokasikan ke unit. Data terkunci setelah dikonfirmasi.',
    button: 'Konfirmasi',
    done: 'dikonfirmasi. Dana siap dialokasikan ke unit.',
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
onMounted(async () => {
  await loadQueue();
  await tampilkanSorot({
    terlihat: () => filteredRows.value.some((r) => r.id === sorotId.value),
    tampilkanSemua: () => { statusFilter.value = 'ALL'; },
  });
});

defineExpose({ reload: loadQueue });
</script>

<template>
  <section class="poital-card bg-panel" aria-label="Dana block grant">
    <div class="bg-head">
      <div>
        <h2 class="card-title">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 11l3 3 8-8" /><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9" /></svg>
          Antrean kerja
        </h2>
        <span class="card-sub">Rekening penerima: {{ accountLabel }}</span>
      </div>
      <div class="batch-actions">
        <button type="button" class="pill-btn-soft" :disabled="rows.length === 0" @click="historyOpen = true">Riwayat</button>
        <button v-if="canCreate" type="button" class="pill-btn-navy" @click="openCreate">+ Tambah Block Grant</button>
      </div>
    </div>

    <ol class="bg-flow" aria-label="Alur block grant">
        <li class="bg-flow-step" :class="{ active: needsWorkCount > 0 }">
          <span class="bg-flow-num">{{ needsWorkCount }}</span>
          <span class="bg-flow-label">Perlu dicocokkan<small>Bendahara</small></span>
        </li>
        <li class="bg-flow-arrow" aria-hidden="true">&rsaquo;</li>
        <li class="bg-flow-step" :class="{ active: waitingGmCount > 0 }">
          <span class="bg-flow-num">{{ waitingGmCount }}</span>
          <span class="bg-flow-label">Menunggu konfirmasi<small>GM PMO</small></span>
        </li>
        <li class="bg-flow-arrow" aria-hidden="true">&rsaquo;</li>
        <li class="bg-flow-step done">
          <span class="bg-flow-num">{{ approvedRows.length }}</span>
          <span class="bg-flow-label">Dikonfirmasi<small>{{ formatRupiah(approvedTotal) }}</small></span>
        </li>
    </ol>

    <AlertBanner v-if="successMsg" variant="success" title="Berhasil" :message="successMsg" @dismiss="successMsg = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <div v-if="loading && rows.length === 0" class="bg-empty">Memuat block grant...</div>
    <div v-else-if="activeRows.length === 0" class="bg-empty">
      <span class="bg-empty-icon" aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10" /></svg>
      </span>
      <template v-if="rows.length === 0">
        <strong>Belum ada block grant</strong>
        <span>Catat block grant saat dana dari UT masuk ke rekening ini.</span>
        <button v-if="canCreate" type="button" class="pill-btn-navy" @click="openCreate">+ Tambah Block Grant</button>
      </template>
      <template v-else>
        <strong>Semua beres</strong>
        <span>Tidak ada yang perlu dicocokkan atau dikonfirmasi. Riwayat lengkap ada di tombol Riwayat.</span>
      </template>
    </div>

    <ul v-else class="bg-list">
      <li v-for="row in activeRows" :key="row.id" class="bg-row" :class="[`tone-${statusVisual(row.status).tone}`, { 'is-sorot': row.id === sorotId }]">
        <div class="bg-cell bg-cell-id">
          <span class="bg-row-icon" aria-hidden="true">
            <svg v-if="row.status === 'MENUNGGU_APPROVAL_GM'" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
            <svg v-else-if="row.status === 'BELUM_SESUAI'" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8v5M12 16h.01" /><circle cx="12" cy="12" r="9" /></svg>
            <svg v-else-if="row.status === 'SESUAI'" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13M22 2l-7 20-4-9-9-4z" /></svg>
            <svg v-else width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></svg>
          </span>
          <div>
          <div class="mono-code">{{ row.code }}</div>
          <div class="cell-sub">{{ row.stage }} &middot; TA {{ row.fiscalYear }}</div>
          </div>
        </div>
        <div class="bg-cell">
          <div class="bg-amount">{{ formatRupiah(row.amount) }}</div>
          <div class="cell-sub">Diterima {{ formatDate(row.receivedDate) }}</div>
        </div>
        <div class="bg-cell bg-cell-wide">
          <template v-if="row.matchedLines.length">
            <div v-for="l in row.matchedLines" :key="l.id" class="cell-sub">
              Mutasi <span class="mono-code">{{ l.referenceNo }}</span> &middot; {{ formatRupiah(l.amount) }}
            </div>
          </template>
          <template v-else>
            <div v-if="row.mutasi?.imports.length" class="cell-sub">
              Rekening koran: {{ row.mutasi.imports.map((i) => i.periodLabel || i.importNumber).join(', ') }} &middot;
              uang masuk {{ formatRupiah(row.mutasi.uangMasukTersedia) }}
            </div>
            <div v-else-if="UPLOAD_STATUSES.includes(row.status)" class="cell-sub">Belum ada rekening koran untuk block grant ini</div>
            <div v-else class="cell-sub">Belum dicocokkan</div>
          </template>
          <div v-if="row.status === 'BELUM_SESUAI' && row.mismatchNote" class="note-line warn">{{ row.mismatchNote }}</div>
          <div v-if="row.status === 'BELUM_SESUAI'" class="note-line warn">{{ SARAN }}</div>
          <div v-if="row.status === 'MENUNGGU_REKONSILIASI' && row.returnNote" class="note-line danger">
            Dikembalikan GM PMO: {{ row.returnNote }}
          </div>
        </div>
        <div class="bg-cell">
          <span class="tag-pill" :class="statusVisual(row.status).tone">{{ statusVisual(row.status).label }}</span>
        </div>
        <div class="bg-cell bg-cell-actions">
          <template v-if="canCreate && row.status === 'DRAFT'">
            <button type="button" class="mini-action-btn soft" @click="openEdit(row)">Ubah</button>
            <button v-if="canUpload && canReconcile" type="button" class="mini-action-btn soft" @click="goUpload(row)">Unggah Mutasi</button>
            <button type="button" class="mini-action-btn navy" @click="submitDraft(row)">Ajukan</button>
          </template>
          <template v-else-if="canReconcile && (row.status === 'MENUNGGU_REKONSILIASI' || row.status === 'BELUM_SESUAI')">
            <button v-if="canCreate && row.canEdit" type="button" class="mini-action-btn soft" @click="openEdit(row)">Ubah</button>
            <button v-if="canUpload" type="button" class="mini-action-btn soft" @click="goUpload(row)">Unggah Mutasi</button>
            <button type="button" class="mini-action-btn navy" @click="openMatch(row)">Cocokkan</button>
          </template>
          <template v-else-if="canReconcile && row.status === 'SESUAI'">
            <button type="button" class="mini-action-btn soft" @click="openConfirm(row, 'unreconcile')">Batalkan</button>
            <button type="button" class="mini-action-btn navy" @click="openConfirm(row, 'request-approval')">Kirim ke GM PMO</button>
          </template>
          <template v-else-if="canApprove && row.status === 'MENUNGGU_APPROVAL_GM' && !isOwnBlockGrant(row)">
            <button type="button" class="mini-action-btn danger" @click="openNote(row, 'return')">Kembalikan</button>
            <button type="button" class="mini-action-btn navy" @click="openConfirm(row, 'approve')">Konfirmasi</button>
          </template>
          <span v-else class="cell-sub">
            {{
              row.status === 'MENUNGGU_APPROVAL_GM'
                ? isOwnBlockGrant(row) && canApprove
                  ? 'Dikonfirmasi GM PMO lain'
                  : 'Menunggu konfirmasi GM'
                : 'Menunggu Bendahara'
            }}
          </span>
        </div>
      </li>
    </ul>

    <!-- Modal: riwayat seluruh block grant di rekening ini -->
    <ModalDialog :open="historyOpen" title="Riwayat Block Grant" maxWidth="980px" @close="historyOpen = false">
      <div class="modal-body">
        <p class="hint-text">Seluruh block grant di {{ accountLabel }}. Yang sudah dikonfirmasi ditampilkan maksimal 50 terakhir.</p>
        <div class="filter-pills">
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
        <div class="table-wrap history-wrap">
          <table class="clean-table compact">
            <thead>
              <tr>
                <th>Kode &amp; Tahap</th>
                <th>Tanggal Terima</th>
                <th class="col-num">Nominal</th>
                <th>Mutasi Bank</th>
                <th>Status</th>
                <th>Dikonfirmasi</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="filteredRows.length === 0">
                <td colspan="6" class="empty-cell">Tidak ada block grant dengan status ini.</td>
              </tr>
              <tr v-for="row in filteredRows" :key="row.id" :class="{ 'is-sorot': row.id === sorotId }">
                <td>
                  <div class="mono-code">{{ row.code }}</div>
                  <div class="cell-sub">{{ row.stage }} &middot; TA {{ row.fiscalYear }}</div>
                </td>
                <td>{{ formatDate(row.receivedDate) }}</td>
                <td class="col-num"><strong>{{ formatRupiah(row.amount) }}</strong></td>
                <td>
                  <div v-for="l in row.matchedLines" :key="l.id" class="cell-sub">
                    <span class="mono-code">{{ l.referenceNo }}</span> &middot; {{ formatRupiah(l.amount) }}
                  </div>
                  <span v-if="!row.matchedLines.length" class="cell-sub">-</span>
                </td>
                <td>
                  <span class="tag-pill" :class="statusVisual(row.status).tone">{{ statusVisual(row.status).label }}</span>
                </td>
                <td>
                  <template v-if="row.approvedByName">
                    <div>{{ row.approvedByName }}</div>
                    <div class="cell-sub">{{ formatDate(row.approvedAt) }}</div>
                  </template>
                  <span v-else class="cell-sub">-</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </ModalDialog>

    <!-- Modal: tambah / ubah block grant -->
    <ModalDialog
      :open="formOpen"
      :title="formMode === 'create' ? 'Tambah Block Grant' : 'Ubah Block Grant'"
      maxWidth="600px"
      @close="formOpen = false"
    >
      <form class="modal-body" @submit.prevent="saveForm">
        <AlertBanner v-if="formError" variant="danger" title="Gagal Menyimpan" :message="formError" @dismiss="formError = ''" />
        <div class="form-row-2">
          <div class="field">
            <label class="form-label" for="bg-year">Tahun Anggaran</label>
            <input
              id="bg-year"
              v-model.number="form.fiscalYear"
              class="form-input"
              type="number"
              min="2020"
              max="2100"
              required
              :disabled="formMode === 'edit'"
            />
            <small v-if="tahunTanpaDrauk" class="field-warn">DRAUK {{ form.fiscalYear }} belum diimpor, jadi dana ini belum bisa dibagi ke unit. DRAUK yang ada: {{ draukYears.join(', ') }}.</small>
          </div>
          <div class="field">
            <label class="form-label" for="bg-stage">Triwulan</label>
            <!-- Triwulan menentukan Prognosis TW yang dipakai saat dana dibagi ke unit. -->
            <select id="bg-stage" v-model="form.stage" class="form-input" required>
              <option value="" disabled>Pilih triwulan</option>
              <option v-for="t in STAGE_OPTIONS" :key="t" :value="t">{{ t }}</option>
              <option v-if="form.stage && !STAGE_OPTIONS.includes(form.stage)" :value="form.stage">{{ form.stage }}</option>
            </select>
          </div>
          <div class="field">
            <label class="form-label" for="bg-date">Tanggal Terima</label>
            <input id="bg-date" v-model="form.receivedDate" class="form-input" type="date" required />
          </div>
          <div class="field">
            <label class="form-label" for="bg-amount">Nominal (Rp)</label>
            <CurrencyInput id="bg-amount" v-model="form.amount" :min="0" required />
          </div>
        </div>
        <div class="field">
          <span class="form-label">Rekening Penerima</span>
          <div class="readonly-box">{{ accountLabel }}</div>
        </div>
        <div class="field">
          <label class="form-label" for="bg-desc">Keterangan (opsional)</label>
          <textarea id="bg-desc" v-model="form.description" class="form-textarea" rows="3" maxlength="1000" />
        </div>
        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" :disabled="saving" @click="formOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="saving">
            {{ saving ? 'Menyimpan...' : formMode === 'create' ? 'Simpan' : 'Simpan Perubahan' }}
          </button>
        </div>
      </form>
    </ModalDialog>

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

        <div v-if="!candidatesLoading && candidates.length > 0 && !hasSuggestion" class="next-box">
          <div>
            <strong>Belum ada mutasi masuk sebesar {{ formatRupiah(matchTarget.amount) }}.</strong>
            <span>Biasanya karena rekening koran yang memuat tanggal dana ini masuk belum diunggah untuk block grant ini.</span>
          </div>
          <button v-if="canUpload" type="button" class="pill-btn-navy" @click="goUpload()">Unggah Mutasi</button>
        </div>

        <p class="hint-text">
          Mutasi di bawah hanya dari rekening koran yang diunggah untuk block grant ini.
          Pilih mutasi uang masuknya. Bila dananya masuk bertahap, pilih semua mutasinya.
          Mutasi dengan nominal sama dan tanggal terdekat ditandai <strong>Disarankan</strong>.
        </p>

        <div class="table-wrap candidate-wrap">
          <table class="clean-table compact">
            <thead>
              <tr>
                <th></th>
                <th>Tanggal</th>
                <th>Keterangan &amp; Ref</th>
                <th>Periode</th>
                <th class="col-num">Nominal Masuk</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="candidatesLoading">
                <td colspan="5" class="empty-cell">Memuat mutasi...</td>
              </tr>
              <tr v-else-if="candidates.length === 0">
                <td colspan="5" class="empty-cell">
                  <div class="empty-next">
                    <strong>Belum ada mutasi uang masuk untuk block grant ini.</strong>
                    <span>Unggah rekening koran yang memuat tanggal dana ini masuk dari tombol di bawah, lalu cocokkan lagi.</span>
                    <button v-if="canUpload" type="button" class="pill-btn-navy" @click="goUpload()">Unggah Mutasi</button>
                  </div>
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
                <td class="cell-sub">{{ c.periodLabel }}</td>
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

        <div v-if="!candidatesLoading && candidates.length > 0 && !canSaveSesuai && (selectedLineIds.length > 0 || totalKandidat < matchTarget.amount)" class="next-box warn-box" role="alert">
          <div>
            <strong>
              <template v-if="selectedLineIds.length && selisih !== 0">Mutasi yang dipilih {{ selisih < 0 ? 'kurang' : 'lebih' }} {{ formatRupiah(Math.abs(selisih)) }} dari dana block grant.</template>
              <template v-else>Seluruh uang masuk di rekening koran ini baru {{ formatRupiah(totalKandidat) }} dari {{ formatRupiah(matchTarget.amount) }}.</template>
            </strong>
            <span>{{ SARAN }}</span>
          </div>
          <div class="warn-actions">
            <button v-if="canCreate && matchTarget.canEdit" type="button" class="pill-btn-soft" @click="editFromMatch">Ubah Dana</button>
            <button v-if="canUpload" type="button" class="pill-btn-navy" @click="goUpload()">Tambah Mutasi</button>
          </div>
        </div>

        <p class="hint-text">
          <template v-if="canSaveSesuai">Nominal sudah sama. Setelah dikirim, GM PMO mendapat notifikasi untuk mengonfirmasi.</template>
          <template v-else-if="candidates.length > 0">
            Kalau dananya memang belum lengkap, tandai Belum Sesuai dan tulis alasannya. Block grant tetap belum cocok sampai dana atau mutasinya dilengkapi.
          </template>
          <template v-else>Kalau dananya belum masuk ke rekening, tandai Belum Sesuai dan tulis alasannya.</template>
        </p>

        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" :disabled="saving" @click="matchOpen = false">Nanti Saja</button>
          <button type="button" class="pill-btn-soft" :disabled="saving" @click="openNote(matchTarget, 'mismatch')">Tandai Belum Sesuai</button>
          <button type="button" class="pill-btn-navy" :disabled="!canSaveSesuai || saving" @click="saveAndSend">
            {{ saving ? 'Mengirim...' : 'Cocok, Kirim ke GM PMO' }}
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
            Catatan ini dikirim ke GM PMO dan Manager Keuangan.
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
.field-warn { display: block; margin-top: 4px; font-size: 0.75rem; line-height: 1.35; color: #b45309; }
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
.card-title { margin: 0; display: flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 600; color: #111827; }
.card-title svg { color: #034693; }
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

.note-line { margin-top: 6px; font-size: 12px; padding: 4px 8px; border-radius: 6px; max-width: 420px; }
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
.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.form-row-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.form-input {
  height: 42px;
  padding: 0 12px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  font: inherit;
  font-size: 13.5px;
  outline: none;
  box-sizing: border-box;
}
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.form-input:disabled { background: #f9fafb; color: #6b7280; }
.readonly-box { padding: 10px 12px; border-radius: 8px; background: #f9fafb; border: 1px solid #e5e7eb; font-size: 13.5px; color: #374151; }
.bg-panel { display: flex; flex-direction: column; gap: 14px; }
.bg-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.next-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 10px;
  background: rgba(245, 158, 11, 0.08);
  border: 1px solid rgba(245, 158, 11, 0.3);
  font-size: 13px;
  color: #4b5563;
}
.next-box > div { display: flex; flex-direction: column; gap: 2px; }
.next-box strong { color: #92400e; font-weight: 600; }
.next-box .pill-btn-navy { flex: none; }
.warn-actions { display: flex; gap: 8px; flex: none; }
.empty-next { display: flex; flex-direction: column; align-items: center; gap: 6px; }
.empty-next strong { color: #111827; font-weight: 600; }
.empty-next .pill-btn-navy { margin-top: 6px; }
.bg-flow { list-style: none; margin: 0; padding: 6px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; border-radius: 12px; background: #f6f8fc; align-self: flex-start; }
.bg-flow-step { padding: 6px 12px 6px 6px; border-radius: 9px; transition: background 0.15s; }
.bg-flow-step.active { background: #fff; box-shadow: 0 1px 2px rgba(16, 24, 40, 0.06), 0 2px 8px -4px rgba(16, 24, 40, 0.12); }
.bg-flow-step { display: flex; align-items: center; gap: 10px; }
.bg-flow-num {
  min-width: 30px;
  height: 30px;
  padding: 0 8px;
  border-radius: 9999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: #f3f4f6;
  color: #6b7280;
  font-size: 13.5px;
  font-weight: 600;
}
.bg-flow-step.active .bg-flow-num { background: rgba(245, 158, 11, 0.16); color: #b45309; }
.bg-flow-step.done .bg-flow-num { background: rgba(16, 185, 129, 0.14); color: #059669; }
.bg-flow-label { display: flex; flex-direction: column; font-size: 13px; font-weight: 500; color: #111827; line-height: 1.25; }
.bg-flow-label small { font-size: 11.5px; font-weight: 400; color: #6b7280; }
.bg-flow-arrow { color: #9ca3af; font-size: 20px; line-height: 1; }
.bg-empty { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 26px 16px 22px; text-align: center; font-size: 13px; color: #6b7280; }
.bg-empty strong { font-size: 14px; font-weight: 600; color: #111827; }
.bg-empty .pill-btn-navy { margin-top: 10px; }
.bg-empty-icon { display: inline-grid; place-items: center; width: 48px; height: 48px; margin-bottom: 6px; border-radius: 50%; background: radial-gradient(circle at 30% 30%, #d1fae5, #a7f3d0); color: #047857; box-shadow: 0 0 0 6px #ecfdf5; }
.bg-list { list-style: none; margin: 0 -20px; padding: 0; display: flex; flex-direction: column; }
.bg-row {
  --tone: #6b7280; --tone-bg: #f3f4f6;
  position: relative;
  display: grid;
  /* Lebar kolom tetap supaya semua baris lurus. */
  grid-template-columns: 220px 170px minmax(0, 1fr) 170px 210px;
  align-items: center;
  gap: 16px;
  padding: 14px 20px;
  border-top: 1px solid #f1f3f6;
  transition: background 0.15s;
}
.bg-row:hover { background: #fafbfd; }
.bg-row.is-sorot { background: #fffbeb; box-shadow: inset 3px 0 0 var(--primary-accent, #034693); }
.bg-row.tone-ok { --tone: #059669; --tone-bg: #ecfdf5; }
.bg-row.tone-warn { --tone: #d97706; --tone-bg: #fffbeb; }
.bg-row.tone-danger { --tone: #dc2626; --tone-bg: #fef2f2; }
.bg-row.tone-info { --tone: #0284c7; --tone-bg: #f0f9ff; }
.bg-cell-id { display: flex; align-items: center; gap: 12px; }
.bg-row-icon { display: inline-grid; place-items: center; width: 34px; height: 34px; flex: none; border-radius: 10px; background: var(--tone-bg); color: var(--tone); }
.bg-cell { min-width: 0; }
.bg-amount { font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.bg-cell-actions { display: flex; justify-content: flex-end; gap: 6px; flex-wrap: wrap; }
.history-wrap { max-height: 460px; overflow-y: auto; border: 1px solid #e5e7eb; border-radius: 10px; }
.history-wrap .clean-table th { position: sticky; top: 0; border-top: none; }
@media (max-width: 1100px) {
  .bg-row { grid-template-columns: 1fr 1fr; }
  .bg-cell-wide { grid-column: 1 / -1; }
  .bg-cell-actions { grid-column: 1 / -1; justify-content: flex-start; }
}

@media (max-width: 640px) {
  .pill-btn-navy,
  .pill-btn-soft { min-height: 44px; height: auto; }
  .filter-pill,
  .mini-action-btn { min-height: 40px; }
  .form-row-2 { grid-template-columns: 1fr; }
  .bg-row { grid-template-columns: 1fr; }
}
</style>
