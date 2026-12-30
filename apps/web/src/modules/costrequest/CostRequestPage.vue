<script setup lang="ts">
/**
 * FIN-25 Pengajuan Biaya.
 * Staf Unit mengajukan kebutuhan biaya dari pos DRAUK unitnya. Manajer Unit menyetujui, mengembalikan, atau menolak.
 * Batas dana: dana block grant yang sudah diterima unit (FIN-24) dan sisa pagu tiap pos DRAUK.
 */
import { useRoute } from 'vue-router';
import { useSorot } from '../../composables/useSorot';
import { ref, computed, watch, onMounted } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah, formatDateTime } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';
import AlertBanner from '../../components/AlertBanner.vue';
import SimilarRequestsNote from './SimilarRequestsNote.vue';
import SpecialRequestNote, { type Shift } from './SpecialRequestNote.vue';
import CurrencyInput from '../../components/CurrencyInput.vue';

interface Funds { released: number; used: number; reserved: number; available: number }
interface Item {
  id?: string;
  budgetLineId: string;
  name: string;
  costType: 'FIXED' | 'VARIABLE';
  quantity: number;
  unit: string | null;
  unitPrice: number;
  totalAmount?: number;
  note: string | null;
  budgetLine?: { id: string; description: string; subActivity: string | null };
}
interface CostRequest {
  id: string;
  docNumber: string;
  title: string;
  status: string;
  totalAmount: number;
  neededDate: string | null;
  notes: string | null;
  returnNote: string | null;
  returnedTo: 'STAFF' | 'PURCHASING' | null;
  rejectReason: string | null;
  estimatedAmount: number;
  completedRef: string | null;
  stage: number;
  /** Semua item Fixed Cost: dari Manajer Unit langsung ke Bendahara. */
  isFixedCost: boolean;
  overBudgetAtSubmit: boolean;
  createdByName: string;
  createdAt: string;
  submittedAt: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  businessUnit: { id: string; code: string; name: string };
  budget: { id: string; docNumber: string };
  budgetId: string;
  items: Item[];
  isSpecial?: boolean;
  specialReason?: string | null;
  shifts?: (Shift & { fromLineId: string; toLineId: string })[];
  actions: { canEdit: boolean; canSubmit: boolean; canDecide: boolean; canDuplicate: boolean; canDelete?: boolean; canWithdraw?: boolean };
  history?: { id: string; action: string; summary: string; actorName: string; createdAt: string }[];
  funds?: Funds;
  fundProblems?: string[];
}
interface DraukOption {
  budgetId: string;
  docNumber: string;
  fiscalYear: number;
  pagu: number;
  funds: Funds;
  lines: { id: string; description: string; subActivity: string | null; pagu: number; available: number }[];
}

const STATUS: Record<string, { label: string; tone: string }> = {
  DRAFT: { label: 'Draft', tone: 'neutral' },
  DIAJUKAN: { label: 'Menunggu Manajer Unit', tone: 'warn' },
  DIKEMBALIKAN: { label: 'Dikembalikan', tone: 'info' },
  DISETUJUI_UNIT: { label: 'Di Purchasing', tone: 'info' },
  MENUNGGU_CC: { label: 'Menunggu Cost Control', tone: 'warn' },
  MENUNGGU_KEUANGAN: { label: 'Menunggu Manajer Keuangan', tone: 'warn' },
  MENUNGGU_GM: { label: 'Menunggu GM PMO', tone: 'warn' },
  MENUNGGU_BENDAHARA: { label: 'Menunggu Bendahara', tone: 'warn' },
  SELESAI: { label: 'Selesai', tone: 'ok' },
  DITOLAK: { label: 'Ditolak', tone: 'bad' },
};
// Urutan tahap, sama dengan STAGES di API (flow.ts).
const STAGES = [
  { label: 'Pengajuan', actor: 'Staf Unit' },
  { label: 'Persetujuan Unit', actor: 'Manajer Unit' },
  { label: 'Pengadaan', actor: 'Purchasing' },
  { label: 'Cost Control', actor: 'Cost Control' },
  { label: 'Persetujuan Keuangan', actor: 'Manajer Keuangan' },
  { label: 'Pengesahan', actor: 'GM PMO' },
  { label: 'Pembelian dan Pencatatan', actor: 'Bendahara' },
];
const IN_PROCESS = ['DISETUJUI_UNIT', 'MENUNGGU_CC', 'MENUNGGU_KEUANGAN', 'MENUNGGU_GM', 'MENUNGGU_BENDAHARA'];
const FILTERS: { key: string; label: string; statuses: string[] }[] = [
  { key: '', label: 'Semua', statuses: [] },
  { key: 'unit', label: 'Menunggu Manajer Unit', statuses: ['DIAJUKAN'] },
  { key: 'returned', label: 'Dikembalikan', statuses: ['DIKEMBALIKAN'] },
  { key: 'draft', label: 'Draft', statuses: ['DRAFT'] },
  { key: 'process', label: 'Dalam Proses', statuses: IN_PROCESS },
  { key: 'done', label: 'Selesai', statuses: ['SELESAI'] },
  { key: 'rejected', label: 'Ditolak', statuses: ['DITOLAK'] },
];
/** Fixed cost tiga tahap: Pengajuan, Persetujuan Unit, lalu Bendahara. */
const BENDAHARA_STAGE = STAGES.length - 1;
const trackOf = (cr: CostRequest) => (cr.isFixedCost ? [STAGES[0], STAGES[1], STAGES[BENDAHARA_STAGE]] : STAGES);
function stepState(cr: CostRequest, idx: number) {
  if (cr.status === 'SELESAI') return 'done';
  if (cr.status === 'DITOLAK') return 'muted';
  const stage = cr.isFixedCost && cr.stage === BENDAHARA_STAGE ? 2 : cr.stage;
  if (idx < stage) return 'done';
  return idx === stage ? 'current' : 'todo';
}
const COST_TYPES = [
  { value: 'FIXED', label: 'Fixed Cost' },
  { value: 'VARIABLE', label: 'Variable Cost' },
];

const auth = useAuthStore();
const route = useRoute();
const canCreate = computed(() => auth.hasPermission('costrequest:create'));
const isApprover = computed(() => auth.hasPermission('costrequest:approve'));

const loading = ref(true);
const errorMsg = ref('');
const notice = ref('');
const rows = ref<CostRequest[]>([]);
const statusFilter = ref(isApprover.value && !canCreate.value ? 'unit' : '');

const inFilter = (r: CostRequest, key: string) => {
  const f = FILTERS.find((x) => x.key === key);
  return !f || f.statuses.length === 0 || f.statuses.includes(r.status);
};
const filtered = computed(() => rows.value.filter((r) => inFilter(r, statusFilter.value)));
const countFor = (k: string) => rows.value.filter((r) => inFilter(r, k)).length;

// Ringkasan di atas tabel (pola kartu KPI DropX).
const sumOf = (list: CostRequest[]) => list.reduce((t, r) => t + r.totalAmount, 0);
const kpi = computed(() => {
  const all = rows.value;
  const waiting = all.filter((r) => r.actions.canDecide);
  const process = all.filter((r) => r.status === 'DIAJUKAN' || IN_PROCESS.includes(r.status));
  const done = all.filter((r) => r.status === 'SELESAI');
  const fix = all.filter((r) => r.status === 'DRAFT' || r.status === 'DIKEMBALIKAN');
  return {
    waiting: waiting.length,
    waitingAmount: sumOf(waiting),
    process: process.length,
    processAmount: sumOf(process),
    done: done.length,
    doneAmount: sumOf(done),
    fix: fix.length,
    returned: all.filter((r) => r.status === 'DIKEMBALIKAN').length,
  };
});
const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join('') || '?';
function historyTone(action: string) {
  if (action.endsWith('REJECTED')) return { tone: 'tone-bad', mark: '✕' };
  if (action.endsWith('RETURNED') || action.endsWith('WITHDRAWN')) return { tone: 'tone-warn', mark: '↩' };
  if (/(APPROVED|CC_ACCEPTED|RATIFIED|COMPLETED|PROCURED)$/.test(action)) return { tone: 'tone-ok', mark: '✓' };
  return { tone: '', mark: '•' };
}

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.get<CostRequest[]>('/cost-requests');
    rows.value = res.data ?? [];
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat pengajuan.';
  } finally {
    loading.value = false;
  }
}

// ---------------- Detail ----------------
const detailOpen = ref(false);
const detail = ref<CostRequest | null>(null);
const detailError = ref('');
const decisionNote = ref('');
const busy = ref(false);

async function openDetail(id: string) {
  tandai(id);
  detailError.value = '';
  decisionNote.value = '';
  try {
    const res = await api.get<CostRequest>(`/cost-requests/${id}`);
    detail.value = res.data ?? null;
    confirmDelete.value = false;
    detailOpen.value = true;
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal membuka pengajuan.';
  }
}

async function act(action: 'submit' | 'withdraw' | 'approve' | 'return' | 'reject' | 'duplicate') {
  if (!detail.value) return;
  detailError.value = '';
  if ((action === 'return' || action === 'reject') && decisionNote.value.trim().length < 5) {
    detailError.value = action === 'return' ? 'Tulis apa yang perlu diperbaiki, minimal 5 karakter.' : 'Tulis alasan penolakan, minimal 5 karakter.';
    return;
  }
  busy.value = true;
  try {
    const res = await api.post<CostRequest>(`/cost-requests/${detail.value.id}/${action}`, { note: decisionNote.value.trim() || undefined });
    const doc = detail.value.docNumber;
    const messages: Record<string, string> = {
      submit: `${doc} sudah diajukan ke Manajer Unit.`,
      withdraw: `${doc} ditarik kembali dan menjadi draft. Silakan ubah, ajukan lagi, atau hapus.`,
      approve: `${doc} disetujui dan diteruskan ke ${detail.value.isFixedCost ? 'Bendahara' : 'Purchasing'}.`,
      return: `${doc} dikembalikan ke pengaju untuk direvisi.`,
      reject: `${doc} ditolak.`,
      duplicate: `Salinan ${res.data?.docNumber ?? ''} dibuat sebagai draft.`,
    };
    notice.value = messages[action];
    detailOpen.value = false;
    await load();
    if (action === 'duplicate' && res.data) openForm(res.data);
  } catch (err) {
    detailError.value = err instanceof ApiClientError ? err.message : 'Aksi gagal.';
  } finally {
    busy.value = false;
  }
}

// FIN-53: hapus pengajuan Draft atau Dikembalikan. Klik pertama minta konfirmasi, klik kedua menghapus.
const confirmDelete = ref(false);
async function removeRequest() {
  if (!detail.value) return;
  if (!confirmDelete.value) {
    confirmDelete.value = true;
    return;
  }
  detailError.value = '';
  busy.value = true;
  try {
    const doc = detail.value.docNumber;
    await api.delete(`/cost-requests/${detail.value.id}`);
    notice.value = `${doc} sudah dihapus.`;
    detailOpen.value = false;
    await load();
  } catch (err) {
    detailError.value = err instanceof ApiClientError ? err.message : 'Gagal menghapus pengajuan.';
  } finally {
    busy.value = false;
    confirmDelete.value = false;
  }
}

// ---------------- Form ----------------
const formOpen = ref(false);
const formError = ref('');
const editingId = ref<string | null>(null);
const options = ref<{ units: { id: string; code: string; name: string }[]; businessUnitId: string | null; defaultYear?: number; drauks: DraukOption[] }>({
  units: [],
  businessUnitId: null,
  drauks: [],
});
const form = ref({ businessUnitId: '', budgetId: '', title: '', neededDate: '', notes: '', items: [] as Item[] });
// FIN-52: pengajuan khusus. sources memetakan pos yang kurang ke pos sumber geseran.
const special = ref({ enabled: false, reason: '', sources: {} as Record<string, string> });

const emptyItem = (): Item => ({ budgetLineId: '', name: '', costType: 'VARIABLE', quantity: 1, unit: '', unitPrice: 0, note: '' });
const drauk = computed(() => options.value.drauks.find((d) => d.budgetId === form.value.budgetId) ?? null);
// Sebelum tanggal diisi, tampilkan tahun yang dibuka di ringkasan atau tahun aktif unit.
const activeYears = computed(() => [...new Set(options.value.drauks.map((d) => d.fiscalYear))]);
const draukYear = computed(() => {
  if (form.value.neededDate) return Number(form.value.neededDate.slice(0, 4));
  const requested = Number(route.query.year);
  return activeYears.value.includes(requested) ? requested : options.value.defaultYear ?? new Date().getFullYear();
});
function pickDrauk() {
  const match = options.value.drauks.find((d) => d.fiscalYear === draukYear.value);
  const next = match?.budgetId ?? '';
  if (next === form.value.budgetId) return;
  form.value.budgetId = next;
  // Pos dari DRAUK tahun lain tidak berlaku lagi. Isi item lain tetap dipertahankan.
  const ids = new Set(match?.lines.map((l) => l.id) ?? []);
  for (const i of form.value.items) if (i.budgetLineId && !ids.has(i.budgetLineId)) i.budgetLineId = '';
  special.value.sources = {};
}
const lineById = (id: string) => drauk.value?.lines.find((l) => l.id === id);
const itemTotal = (i: Item) => Math.round((Number(i.quantity) || 0) * (Number(i.unitPrice) || 0));
const formTotal = computed(() => form.value.items.reduce((s, i) => s + itemTotal(i), 0));
const availableAfter = computed(() => (drauk.value?.funds.available ?? 0) - formTotal.value);
const overLines = computed(() => {
  const per = new Map<string, number>();
  for (const i of form.value.items) per.set(i.budgetLineId, (per.get(i.budgetLineId) ?? 0) + itemTotal(i));
  return [...per]
    .filter(([id, amt]) => id && amt > (lineById(id)?.available ?? 0))
    .map(([id, amt]) => ({ id, description: lineById(id)?.description ?? '', shortfall: amt - (lineById(id)?.available ?? 0) }));
});
/** Total pengajuan ini per pos DRAUK (kegiatan). */
const usedByLine = computed(() => {
  const per = new Map<string, number>();
  for (const i of form.value.items) if (i.budgetLineId) per.set(i.budgetLineId, (per.get(i.budgetLineId) ?? 0) + itemTotal(i));
  return per;
});
/** Sisa pagu kegiatan yang dipilih di pengajuan ini, sebelum dikurangi pengajuan ini. */
const chosenLinesAvailable = computed(() => [...usedByLine.value.keys()].reduce((s, id) => s + (lineById(id)?.available ?? 0), 0));
const lineAfter = (id: string) => (lineById(id)?.available ?? 0) - (usedByLine.value.get(id) ?? 0);
// Pos yang bisa jadi sumber geseran: tidak dipakai item di pengajuan ini.
const sourceLines = computed(() => (drauk.value?.lines ?? []).filter((l) => !form.value.items.some((i) => i.budgetLineId === l.id)));
const shiftsCovered = computed(() => {
  if (!special.value.enabled) return false;
  const need = new Map<string, number>();
  for (const o of overLines.value) {
    const src = special.value.sources[o.id];
    if (!src) return false;
    need.set(src, (need.get(src) ?? 0) + o.shortfall);
  }
  return [...need].every(([src, amt]) => amt <= (lineById(src)?.available ?? 0));
});
const lineOver = computed(() => (shiftsCovered.value ? [] : overLines.value.map((o) => o.description)));
const overBudget = computed(() => !!drauk.value && (availableAfter.value < 0 || lineOver.value.length > 0));
/** Semua item Fixed Cost: dari Manajer Unit langsung ke Bendahara, sama dengan isFixedCost di API (flow.ts). */
const formFixed = computed(() => form.value.items.length > 0 && form.value.items.every((i) => i.costType === 'FIXED'));

async function loadOptions(unitId = '') {
  const q = unitId ? `?businessUnitId=${encodeURIComponent(unitId)}` : '';
  const res = await api.get<typeof options.value>(`/cost-requests/options${q}`);
  options.value = res.data ?? { units: [], businessUnitId: null, drauks: [] };
  form.value.businessUnitId = options.value.businessUnitId ?? unitId;
  pickDrauk();
}

async function openForm(existing?: CostRequest) {
  formError.value = '';
  editingId.value = existing?.id ?? null;
  form.value = {
    businessUnitId: existing?.businessUnit.id ?? '',
    budgetId: existing?.budgetId ?? '',
    title: existing?.title ?? '',
    neededDate: existing?.neededDate ? existing.neededDate.slice(0, 10) : '',
    notes: existing?.notes ?? '',
    items: existing ? existing.items.map((i) => ({ ...i, unit: i.unit ?? '', note: i.note ?? '' })) : [emptyItem()],
  };
  special.value = {
    enabled: Boolean(existing?.isSpecial),
    reason: existing?.specialReason ?? '',
    sources: Object.fromEntries((existing?.shifts ?? []).map((s) => [s.toLineId, s.fromLineId])),
  };
  try {
    await loadOptions(form.value.businessUnitId);
    formOpen.value = true;
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat DRAUK unit.';
  }
}

watch(draukYear, () => {
  if (formOpen.value) pickDrauk();
});

// Termasuk pilihan unit pertama (prev kosong) untuk user yang memegang beberapa unit.
// Isi item dipertahankan; pos DRAUK yang bukan milik DRAUK unit baru dikosongkan oleh pickDrauk.
watch(
  () => form.value.businessUnitId,
  async (id, prev) => {
    if (formOpen.value && id && id !== prev && id !== options.value.businessUnitId) {
      await loadOptions(id);
    }
  }
);

async function saveForm(submit: boolean) {
  formError.value = '';
  const body = {
    budgetId: form.value.budgetId,
    title: form.value.title.trim(),
    neededDate: form.value.neededDate || undefined,
    notes: form.value.notes.trim() || undefined,
    items: form.value.items.map((i) => ({
      budgetLineId: i.budgetLineId,
      name: i.name.trim(),
      costType: i.costType,
      quantity: Number(i.quantity),
      unit: (i.unit ?? '').trim() || undefined,
      unitPrice: Number(i.unitPrice),
      note: (i.note ?? '').trim() || undefined,
    })),
    special:
      special.value.enabled && overLines.value.length
        ? {
            reason: special.value.reason.trim(),
            shifts: overLines.value.map((o) => ({ fromLineId: special.value.sources[o.id] ?? '', toLineId: o.id, amount: o.shortfall })),
          }
        : undefined,
  };
  busy.value = true;
  try {
    const res = editingId.value
      ? await api.put<CostRequest>(`/cost-requests/${editingId.value}`, body)
      : await api.post<CostRequest>('/cost-requests', body);
    const saved = res.data!;
    if (submit) {
      await api.post(`/cost-requests/${saved.id}/submit`);
      notice.value = `${saved.docNumber} sudah diajukan ke Manajer Unit.${formFixed.value ? ' Setelah disetujui, fixed cost langsung ke Bendahara.' : ''}${overBudget.value ? ' Pengajuan melebihi dana tersedia, jadi Manajer Unit baru bisa menyetujui setelah dana unit cukup.' : ''}`;
    } else {
      notice.value = `${saved.docNumber} tersimpan sebagai draft.`;
    }
    formOpen.value = false;
    await load();
  } catch (err) {
    formError.value = err instanceof ApiClientError ? err.message : 'Gagal menyimpan pengajuan.';
  } finally {
    busy.value = false;
  }
}

// FIN-55: tautan dari Antrean Tugas membuka detail pengajuan langsung (?buka=<id>).
// Antrean Tugas membuka halaman ini dengan ?buka=<id>: baris dokumennya ditandai di daftar.
const { sorotId, tandai, tampilkan } = useSorot();
const tampilkanSorot = () =>
  tampilkan({
    terlihat: () => filtered.value.some((r) => r.id === sorotId.value),
    tampilkanSemua: () => { statusFilter.value = ''; },
  });
onMounted(async () => {
  await load();
  await tampilkanSorot();
  if (sorotId.value) openDetail(sorotId.value);
});
</script>

<template>
  <div class="pg-page dx-fade-in">
    <div class="pg-top">
      <div>
        <h1 class="pg-title">Pengajuan Biaya</h1>
        <p class="pg-subtitle">Ajukan biaya dari pos DRAUK dan pantau prosesnya sampai dibayar.</p>
        <details class="approval-help">
          <summary>Alur persetujuan</summary>
          <p>Setelah Manajer Unit menyetujui, Purchasing memproses pengajuan dan Cost Control memeriksanya.
            Manajer Keuangan memberi persetujuan, GM PMO mengesahkan, lalu Bendahara mencatat pembayaran.</p>
          <p>Jika semua item berupa biaya tetap (Fixed Cost), pengajuan langsung ke Bendahara setelah Manajer Unit menyetujui.</p>
        </details>
      </div>
      <button v-if="canCreate" type="button" class="pill-btn-navy" @click="openForm()">+ Buat Pengajuan</button>
    </div>

    <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <div v-if="loading && rows.length === 0" class="kpi-metric-row" aria-hidden="true">
      <div v-for="i in 4" :key="i" class="dx-skel dx-skel-kpi"></div>
    </div>
    <section v-else class="kpi-metric-row dx-stagger" aria-label="Ringkasan pengajuan">
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Menunggu Keputusan Saya</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></span>
        </div>
        <strong class="kpi-value">{{ kpi.waiting }} pengajuan</strong>
        <span class="kpi-foot">{{ kpi.waiting ? `Senilai ${formatRupiah(kpi.waitingAmount)}` : 'Tidak ada yang perlu diputuskan' }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Dalam Proses</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M5 12h14"/><path d="M13 6l6 6-6 6"/></svg></span>
        </div>
        <strong class="kpi-value">{{ kpi.process }} pengajuan</strong>
        <span class="kpi-foot">Senilai {{ formatRupiah(kpi.processAmount) }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Selesai Dibeli</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M20 6L9 17l-5-5"/></svg></span>
        </div>
        <strong class="kpi-value">{{ kpi.done }} pengajuan</strong>
        <span class="kpi-foot">Senilai {{ formatRupiah(kpi.doneAmount) }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Draft dan Dikembalikan</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg></span>
        </div>
        <strong class="kpi-value">{{ kpi.fix }} pengajuan</strong>
        <span class="kpi-foot">{{ kpi.returned }} dikembalikan untuk diperbaiki</span>
      </article>
    </section>

    <section class="pg-card">
      <div class="dx-list-head">
        <h2 class="dx-card-title">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
          Daftar Pengajuan
        </h2>
        <span class="cell-sub">{{ filtered.length }} dari {{ rows.length }} pengajuan</span>
      </div>
      <div class="filter-pills">
        <button
          v-for="f in FILTERS"
          :key="f.key"
          type="button"
          class="filter-pill"
          :aria-pressed="statusFilter === f.key"
          :class="{ active: statusFilter === f.key }"
          @click="statusFilter = f.key"
        >
          {{ f.label }} <span class="pill-count">{{ countFor(f.key) }}</span>
        </button>
      </div>

      <div v-if="loading" class="dx-skel-table" aria-busy="true" aria-label="Memuat pengajuan">
        <div v-for="i in 5" :key="i" class="dx-skel-row"><span class="dx-skel"></span><span class="dx-skel"></span><span class="dx-skel"></span><span class="dx-skel"></span></div>
      </div>
      <div v-else-if="filtered.length === 0" class="pg-empty">
        {{ rows.length === 0 ? 'Belum ada pengajuan.' : 'Tidak ada pengajuan dengan status ini.' }}
      </div>
      <table v-else class="clean-table">
        <thead>
          <tr>
            <th>Pengajuan</th>
            <th>Unit</th>
            <th class="col-num">Total</th>
            <th>Diajukan oleh</th>
            <th>Status</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in filtered" :key="r.id" class="clickable" :class="{ 'is-sorot': r.id === sorotId }" @click="openDetail(r.id)">
            <td>
              <div class="mono-code">{{ r.docNumber }}</div>
              <div class="cell-main">{{ r.title }}</div>
            </td>
            <td>{{ r.businessUnit.name }}</td>
            <td class="col-num">{{ formatRupiah(r.totalAmount) }}</td>
            <td>
              <div class="dx-person">
                <span class="dx-avatar" aria-hidden="true">{{ initials(r.createdByName) }}</span>
                <div>
                  {{ r.createdByName }}
                  <div class="cell-sub">{{ formatDateTime(r.submittedAt ?? r.createdAt) }}</div>
                </div>
              </div>
            </td>
            <td>
              <span class="tag" :class="`tone-${STATUS[r.status]?.tone}`">{{ STATUS[r.status]?.label ?? r.status }}</span>
              <span v-if="r.status === 'DIAJUKAN' && r.overBudgetAtSubmit" class="tag tone-bad small">Melebihi dana</span>
            </td>
            <td class="col-act">
              <button type="button" class="pill-btn-soft small" @click.stop="openDetail(r.id)">
                {{ r.actions.canDecide ? 'Periksa' : r.actions.canEdit ? 'Lanjutkan' : 'Lihat' }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <!-- Detail -->
    <ModalDialog :open="detailOpen" :title="detail ? `${detail.docNumber} · ${detail.title}` : ''" maxWidth="900px" @close="detailOpen = false">
      <div v-if="detail" class="modal-body">
        <AlertBanner v-if="detailError" variant="danger" title="Gagal" :message="detailError" @dismiss="detailError = ''" />
        <div class="summary-row">
          <div><span class="cell-sub">Unit</span><strong>{{ detail.businessUnit.name }}</strong></div>
          <div><span class="cell-sub">DRAUK</span><strong>{{ detail.budget.docNumber }}</strong></div>
          <div><span class="cell-sub">Total</span><strong>{{ formatRupiah(detail.totalAmount) }}</strong></div>
          <div v-if="detail.estimatedAmount && detail.estimatedAmount !== detail.totalAmount">
            <span class="cell-sub">Estimasi Staff</span><strong>{{ formatRupiah(detail.estimatedAmount) }}</strong>
          </div>
          <div>
            <span class="cell-sub">Status</span>
            <span class="tag" :class="`tone-${STATUS[detail.status]?.tone}`">{{ STATUS[detail.status]?.label }}</span>
          </div>
        </div>

        <ol class="stage-track" aria-label="Tahap pengajuan" :class="{ 'three-step': detail.isFixedCost }">
          <li v-for="(st, idx) in trackOf(detail)" :key="st.label" :class="`st-${stepState(detail, idx)}`">
            <span class="st-dot">{{ stepState(detail, idx) === 'done' ? '✓' : idx + 1 }}</span>
            <span class="st-label">{{ st.label }}</span>
            <span class="st-actor">{{ st.actor }}</span>
          </li>
        </ol>

        <p v-if="detail.returnNote && detail.status === 'DIKEMBALIKAN'" class="note-box info">
          <strong>Perlu diperbaiki:</strong> {{ detail.returnNote }}
        </p>
        <p v-if="detail.returnNote && detail.returnedTo === 'PURCHASING' && detail.status === 'DISETUJUI_UNIT'" class="note-box info">
          <strong>Dikembalikan ke Purchasing:</strong> {{ detail.returnNote }}
        </p>
        <p v-if="detail.status === 'SELESAI'" class="note-box ok">
          Pembelian sudah disetujui Bendahara dan pengeluaran sudah dicatat<template v-if="detail.completedRef"> dengan nomor {{ detail.completedRef }}</template>.
        </p>
        <p v-if="detail.rejectReason" class="note-box bad"><strong>Alasan ditolak:</strong> {{ detail.rejectReason }}</p>

        <div v-if="detail.funds && !['SELESAI', 'DITOLAK', 'MENUNGGU_BENDAHARA'].includes(detail.status)" class="funds-row">
          <div><span class="cell-sub">Dana unit diterima</span><strong>{{ formatRupiah(detail.funds.released) }}</strong></div>
          <div><span class="cell-sub">Terpakai dan dipesan</span><strong>{{ formatRupiah(detail.funds.used + detail.funds.reserved) }}</strong></div>
          <div><span class="cell-sub">Tersedia</span><strong>{{ formatRupiah(detail.funds.available) }}</strong></div>
        </div>
        <SpecialRequestNote v-if="detail.isSpecial" :reason="detail.specialReason ?? null" :shifts="detail.shifts ?? []" />
        <SimilarRequestsNote :cost-request-id="detail.id" />
        <div v-if="detail.fundProblems?.length" class="note-box bad">
          <strong>Dana belum cukup untuk diteruskan:</strong>
          <ul>
            <li v-for="p in detail.fundProblems" :key="p">{{ p }}</li>
          </ul>
        </div>

        <table class="clean-table compact">
          <thead>
            <tr>
              <th>Item</th>
              <th>Pos DRAUK</th>
              <th>Kategori</th>
              <th class="col-num">Jumlah</th>
              <th class="col-num">Estimasi Harga</th>
              <th class="col-num">Total</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="i in detail.items" :key="i.id">
              <td>
                {{ i.name }}
                <div v-if="i.note" class="cell-sub">{{ i.note }}</div>
              </td>
              <td class="cell-sub">{{ i.budgetLine?.description }}</td>
              <td>{{ i.costType === 'FIXED' ? 'Fixed Cost' : 'Variable Cost' }}</td>
              <td class="col-num">{{ i.quantity.toLocaleString('id-ID') }} {{ i.unit }}</td>
              <td class="col-num">{{ formatRupiah(i.unitPrice) }}</td>
              <td class="col-num">{{ formatRupiah(i.totalAmount ?? 0) }}</td>
            </tr>
          </tbody>
        </table>
        <p v-if="detail.notes" class="hint-text"><strong>Keterangan:</strong> {{ detail.notes }}</p>

        <div v-if="detail.history?.length" class="history">
          <span class="form-label">Riwayat</span>
          <ol class="dx-timeline">
            <li v-for="h in detail.history" :key="h.id" class="dx-tl-item">
              <span class="dx-tl-icon" :class="historyTone(h.action).tone" aria-hidden="true">{{ historyTone(h.action).mark }}</span>
              <div>
                <p class="dx-tl-text">{{ h.summary }}</p>
                <p class="dx-tl-time">{{ h.actorName }} · {{ formatDateTime(h.createdAt) }}</p>
              </div>
            </li>
          </ol>
        </div>

        <div v-if="detail.actions.canDecide" class="field">
          <label class="form-label" for="pg-note">Catatan untuk pengaju (wajib kalau mengembalikan atau menolak)</label>
          <textarea id="pg-note" v-model="decisionNote" class="form-input pg-notes" rows="2" maxlength="1000" />
        </div>

        <div class="modal-footer">
          <button v-if="detail.actions.canDuplicate" type="button" class="pill-btn-soft" :disabled="busy" @click="act('duplicate')">Salin</button>
          <button v-if="detail.actions.canDelete" type="button" class="pill-btn-soft danger" :disabled="busy" @click="removeRequest()">
            {{ confirmDelete ? 'Yakin hapus? Klik lagi' : 'Hapus' }}
          </button>
          <span class="spacer"></span>
          <button v-if="detail.actions.canWithdraw" type="button" class="pill-btn-soft" :disabled="busy" @click="act('withdraw')">Tarik Kembali</button>
          <template v-if="detail.actions.canDecide">
            <button type="button" class="pill-btn-soft danger" :disabled="busy" @click="act('reject')">Tolak</button>
            <button type="button" class="pill-btn-soft" :disabled="busy" @click="act('return')">Kembalikan</button>
            <button type="button" class="pill-btn-navy" :disabled="busy || (detail.fundProblems?.length ?? 0) > 0" @click="act('approve')">Setujui</button>
          </template>
          <template v-else>
            <button v-if="detail.actions.canEdit" type="button" class="pill-btn-soft" :disabled="busy" @click="detailOpen = false; openForm(detail!)">Ubah</button>
            <button v-if="detail.actions.canSubmit" type="button" class="pill-btn-navy" :disabled="busy" @click="act('submit')">
              {{ detail.status === 'DIKEMBALIKAN' ? 'Ajukan Ulang' : 'Ajukan' }}
            </button>
          </template>
        </div>
      </div>
    </ModalDialog>

    <!-- Form -->
    <ModalDialog :open="formOpen" :title="editingId ? 'Ubah Pengajuan' : 'Buat Pengajuan'" maxWidth="980px" @close="formOpen = false">
      <form class="modal-body" @submit.prevent="saveForm(true)">
        <AlertBanner v-if="formError" variant="danger" title="Belum bisa disimpan" :message="formError" @dismiss="formError = ''" />
        <section class="pg-sec">
          <h4 class="pg-sec-title"><span class="pg-sec-no">1</span>Informasi pengajuan</h4>
          <div class="field">
            <label class="form-label" for="pg-title">Judul pengajuan</label>
            <input id="pg-title" v-model="form.title" class="form-input" maxlength="200" required placeholder="Contoh: Kebutuhan ATK bulan Desember" />
          </div>
          <div class="pg-grid" :class="options.units.length > 1 ? 'cols-3' : 'cols-2'">
            <div v-if="options.units.length > 1" class="field">
              <label class="form-label" for="pg-unit">Unit</label>
              <select id="pg-unit" v-model="form.businessUnitId" class="form-input" :disabled="Boolean(editingId)" required>
                <option value="" disabled>Pilih unit</option>
                <option v-for="u in options.units" :key="u.id" :value="u.id">{{ u.name }}</option>
              </select>
            </div>
            <div class="field">
              <label class="form-label" for="pg-date">Dibutuhkan tanggal</label>
              <input id="pg-date" v-model="form.neededDate" class="form-input" type="date" required />
            </div>
            <div class="field">
              <span class="form-label">DRAUK</span>
              <div class="drauk-auto" :class="{ empty: !drauk }" aria-live="polite">
                <strong v-if="drauk">{{ drauk.docNumber }}</strong>
                <span v-else-if="form.businessUnitId">Belum ada</span>
                <span v-else>Pilih unit dulu</span>
                <small>Tahun anggaran {{ draukYear }}</small>
              </div>
            </div>
          </div>
          <p v-if="form.businessUnitId && !drauk" class="note-box info" role="status">
            Belum ada DRAUK aktif untuk tahun {{ draukYear }}.
            <template v-if="activeYears.length">Tahun yang tersedia untuk unit ini adalah {{ activeYears.join(', ') }}. Periksa tanggal kebutuhan.</template>
            <template v-else>Hubungi Bendahara untuk memeriksa anggaran unit.</template>
          </p>
          <div v-else-if="drauk" class="funds-row" aria-live="polite">
            <div><span class="cell-sub">Pagu DRAUK {{ draukYear }}</span><strong>{{ formatRupiah(drauk.pagu) }}</strong></div>
            <div><span class="cell-sub">Dana diterima</span><strong>{{ formatRupiah(drauk.funds.released) }}</strong></div>
            <div><span class="cell-sub">Terpakai</span><strong>{{ formatRupiah(drauk.funds.used) }}</strong></div>
            <div><span class="cell-sub">Dipesan</span><strong>{{ formatRupiah(drauk.funds.reserved) }}</strong></div>
            <div><span class="cell-sub">Dana tersedia</span><strong>{{ formatRupiah(drauk.funds.available) }}</strong></div>
          </div>
          <p v-if="drauk && !drauk.funds.released" class="note-box info">
            Pagu sudah tercatat, tetapi belum ada alokasi yang diterima unit. Periksa alokasi bersama Manajer Unit dan Bendahara.
          </p>
        </section>

        <section class="pg-sec">
          <h4 class="pg-sec-title"><span class="pg-sec-no">2</span>Rincian item <span class="pg-sec-count">{{ form.items.length }} item</span></h4>
          <div v-for="(i, idx) in form.items" :key="idx" class="item-card">
            <div class="item-card-head">
              <span class="item-no">Item {{ idx + 1 }}</span>
              <span class="item-total">{{ formatRupiah(itemTotal(i)) }}</span>
              <button v-if="form.items.length > 1" type="button" class="item-remove" :aria-label="`Hapus item ${idx + 1}`" @click="form.items.splice(idx, 1)">Hapus</button>
            </div>
            <div class="item-grid">
              <div class="field c-4">
                <label class="form-label" :for="`pg-name-${idx}`">Nama barang atau jasa</label>
                <input :id="`pg-name-${idx}`" v-model="i.name" class="form-input" maxlength="200" required placeholder="Contoh: Kertas A4 80 gram" />
              </div>
              <div class="field c-2">
                <label class="form-label" :for="`pg-type-${idx}`">Kategori biaya</label>
                <select :id="`pg-type-${idx}`" v-model="i.costType" class="form-input">
                  <option v-for="t in COST_TYPES" :key="t.value" :value="t.value">{{ t.label }}</option>
                </select>
              </div>
              <div class="field c-6">
                <label class="form-label" :for="`pg-line-${idx}`">Dibebankan ke pos DRAUK</label>
                <select :id="`pg-line-${idx}`" v-model="i.budgetLineId" class="form-input" required :disabled="!drauk">
                  <option value="" disabled>Pilih pos anggaran</option>
                  <option v-for="l in drauk?.lines ?? []" :key="l.id" :value="l.id">
                    {{ l.description }} · sisa {{ formatRupiah(l.available) }}
                  </option>
                </select>
                <p v-if="lineById(i.budgetLineId)" class="pagu-hint" :class="{ over: lineAfter(i.budgetLineId) < 0 }">
                  Pagu kegiatan {{ formatRupiah(lineById(i.budgetLineId)?.pagu ?? 0) }} · sisa {{ formatRupiah(lineById(i.budgetLineId)?.available ?? 0) }} ·
                  sisa setelah pengajuan ini {{ formatRupiah(lineAfter(i.budgetLineId)) }}
                </p>
              </div>
              <div class="field c-1">
                <label class="form-label" :for="`pg-qty-${idx}`">Jumlah</label>
                <input :id="`pg-qty-${idx}`" v-model.number="i.quantity" class="form-input num" type="number" min="0.01" step="0.01" required />
              </div>
              <div class="field c-1">
                <label class="form-label" :for="`pg-unit-${idx}`">Satuan</label>
                <input :id="`pg-unit-${idx}`" v-model="i.unit" class="form-input" maxlength="30" placeholder="PKT" />
              </div>
              <div class="field c-2">
                <label class="form-label" :for="`pg-price-${idx}`">Estimasi harga satuan</label>
                <CurrencyInput :id="`pg-price-${idx}`" v-model="i.unitPrice" :min="0" />
              </div>
              <div class="field c-2">
                <label class="form-label" :for="`pg-inote-${idx}`">Keterangan <span class="opt">(opsional)</span></label>
                <input :id="`pg-inote-${idx}`" v-model="i.note" class="form-input" maxlength="500" placeholder="Spesifikasi, merek, dll." />
              </div>
            </div>
          </div>
          <button type="button" class="add-item" :disabled="!drauk" @click="form.items.push(emptyItem())">+ Tambah item</button>
        </section>

        <div class="field">
          <label class="form-label" for="pg-notes">Catatan untuk Manajer Unit <span class="opt">(opsional)</span></label>
          <textarea id="pg-notes" v-model="form.notes" class="form-input pg-notes" rows="2" maxlength="1000" />
        </div>

        <section v-if="overLines.length" class="special-box">
          <label class="special-toggle">
            <input v-model="special.enabled" type="checkbox" />
            <span><strong>Ajukan sebagai pengajuan khusus</strong>, misalnya untuk event. Kekurangan pagu ditutup dengan menggeser sisa pagu dari pos lain di DRAUK yang sama, dan disahkan GM PMO.</span>
          </label>
          <template v-if="special.enabled">
            <div class="field">
              <label class="form-label" for="pg-sp-reason">Alasan pengajuan khusus</label>
              <textarea id="pg-sp-reason" v-model="special.reason" class="form-input pg-notes" rows="2" maxlength="1000" placeholder="Contoh: Konsumsi wisuda semester ganjil, peserta bertambah 200 orang" />
            </div>
            <div v-for="o in overLines" :key="o.id" class="shift-row">
              <div class="shift-need">
                <span class="cell-sub">Pos {{ o.description }} kurang</span>
                <strong>{{ formatRupiah(o.shortfall) }}</strong>
              </div>
              <div class="field">
                <label class="form-label" :for="`pg-sp-${o.id}`">Ambil dari pos</label>
                <select :id="`pg-sp-${o.id}`" v-model="special.sources[o.id]" class="form-input">
                  <option :value="undefined" disabled>Pilih pos sumber</option>
                  <option v-for="l in sourceLines" :key="l.id" :value="l.id" :disabled="l.available < o.shortfall">
                    {{ l.description }} · sisa {{ formatRupiah(l.available) }}
                  </option>
                </select>
              </div>
            </div>
            <p v-if="!sourceLines.some((l) => l.available > 0)" class="note-box warn">Tidak ada pos lain yang masih punya sisa. Minta Bendahara merevisi DRAUK.</p>
          </template>
        </section>

        <div v-if="drauk" class="funds-row" :class="{ over: overBudget }">
          <div v-if="usedByLine.size"><span class="cell-sub">Sisa pagu kegiatan</span><strong>{{ formatRupiah(chosenLinesAvailable) }}</strong></div>
          <div><span class="cell-sub">Total pengajuan</span><strong>{{ formatRupiah(formTotal) }}</strong></div>
          <div><span class="cell-sub">Sisa dana unit setelah ini</span><strong>{{ formatRupiah(availableAfter) }}</strong></div>
        </div>
        <p v-if="overBudget" class="note-box warn">
          <template v-if="availableAfter < 0">Total melebihi dana unit yang sudah diterima dari block grant.</template>
          <template v-if="lineOver.length"> Pos {{ lineOver.join(', ') }} melebihi sisa pagunya.{{ special.enabled ? ' Pilih pos sumber yang sisanya cukup.' : ' Kalau memang perlu, centang pengajuan khusus untuk menggeser pagu dari pos lain.' }}</template>
          Pengajuan tetap bisa diajukan, tapi Manajer Unit baru bisa menyetujui setelah dananya cukup.
        </p>

        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" :disabled="busy" @click="formOpen = false">Batal</button>
          <button type="button" class="pill-btn-soft" :disabled="busy || !drauk || !form.neededDate" @click="saveForm(false)">Simpan Draft</button>
          <button type="submit" class="pill-btn-navy" :disabled="busy || !drauk || formTotal <= 0">
            {{ busy ? 'Menyimpan...' : 'Simpan dan Ajukan' }}
          </button>
        </div>
      </form>
    </ModalDialog>
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.pg-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; padding-bottom: 28px; }
.pg-top { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 16px; }
.pg-top > div:first-child { flex: 1; min-width: 240px; }
.pg-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; color: #111827; letter-spacing: -0.025em; }
.pg-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; line-height: 1.45; max-width: 700px; }
.pg-card { min-width:0; overflow-x:auto; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px; display: flex; flex-direction: column; gap: 14px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.pg-empty { padding: 28px; text-align: center; font-size: 13.5px; color: #6b7280; }

.filter-pills { display: flex; gap: 6px; flex-wrap: wrap; }
.filter-pill { height: 32px; padding: 0 12px; border-radius: 6px; border: 1px solid #e5e7eb; background: #fff; color: #374151; font-size: 13px; font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
.filter-pill.active { background: #034693; border-color: #034693; color: #fff; }
.pill-count { font-size: 11.5px; padding: 1px 7px; border-radius: 999px; background: rgba(0, 0, 0, 0.06); }
.filter-pill.active .pill-count { background: rgba(255, 255, 255, 0.2); }

.clean-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.clean-table.compact { font-size: 13px; }
.clean-table th { text-align: left; font-weight: 500; color: #6b7280; font-size: 12px; padding: 9px 12px; border-bottom: 1px solid #eef0f3; background: #fafbfc; }
.clean-table td { padding: 11px 12px; border-bottom: 1px solid #f3f4f6; color: #111827; vertical-align: middle; }
.clean-table .col-num { text-align: right; font-variant-numeric: tabular-nums; }
.clean-table .col-act { text-align: right; }
.clickable { cursor: pointer; }
.clickable:hover td { background: #f9fafb; }
.mono-code { font-variant-numeric: tabular-nums; font-size: 12.5px; font-weight: 500; color: #034693; }
.cell-main { font-weight: 500; color: #111827; margin-top: 2px; }
.cell-sub { font-size: 12px; color: #6b7280; }
.drauk-auto { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-height: 42px; padding: 9px 12px; border: 1px solid #e5e7eb; border-radius: 10px; background: #f9fafb; }
.drauk-auto strong { font-size: 14px; color: #1e3a8a; }
.drauk-auto span { font-size: 14px; color: #6b7280; }
.drauk-auto small { font-size: 12px; color: #6b7280; white-space: nowrap; }
.drauk-auto.empty strong, .drauk-auto.empty span { color: #9ca3af; }

.tag { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 500; white-space: nowrap; }
.tag.small { height: 20px; font-size: 11px; margin-left: 4px; }
.tone-neutral { background: #f3f4f6; color: #374151; }
.tone-warn { background: #fef3c7; color: #92400e; }
.tone-info { background: #e0ecfb; color: #034693; }
.tone-ok { background: #d1fae5; color: #065f46; }
.tone-bad { background: #fee2e2; color: #991b1b; }

.modal-body { display: flex; flex-direction: column; gap: 14px; }
.modal-footer { display: flex; justify-content: flex-end; align-items: center; gap: 8px; padding-top: 4px; }
.spacer { flex: 1; }
.summary-row, .funds-row { display: flex; gap: 28px; flex-wrap: wrap; padding: 12px 14px; border-radius: 10px; background: #f3f6fb; }
.summary-row > div, .funds-row > div { display: flex; flex-direction: column; gap: 3px; }
.summary-row strong, .funds-row strong { font-size: 14px; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.funds-row.over { background: #fffbeb; }
.pagu-hint { margin: 6px 0 0; font-size: 12px; color: #6b7280; font-variant-numeric: tabular-nums; }
.pagu-hint.over { color: #b45309; }
.note-box { margin: 0; padding: 10px 12px; border-radius: 8px; font-size: 13px; line-height: 1.5; }
.note-box ul { margin: 4px 0 0; padding-left: 18px; }
.note-box.info { background: #eef4fc; color: #1e3a5f; }
.note-box.bad { background: #fef2f2; color: #991b1b; }
.note-box.warn { background: #fffbeb; color: #92400e; }
.note-box.ok { background: #ecfdf5; color: #065f46; }
.stage-track { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 6px; }
.stage-track.three-step { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.stage-track li { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; padding: 8px 10px; border-radius: 8px; background: #f9fafb; border: 1px solid #eef0f3; min-width: 0; }
.st-dot { width: 20px; height: 20px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 600; background: #e5e7eb; color: #4b5563; }
.st-label { font-size: 12.5px; font-weight: 500; color: #111827; }
.st-actor { font-size: 11.5px; color: #6b7280; }
.st-done .st-dot { background: #d1fae5; color: #065f46; }
.st-current { background: #eef4fc; border-color: #bcd3f1; }
.st-current .st-dot { background: #034693; color: #fff; }
.st-muted { opacity: 0.55; }
.hint-text { margin: 0; font-size: 13px; color: #4b5563; }
.history .dx-timeline { margin-top: 6px; }
.dx-list-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }

.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.form-label { font-size: 13px; font-weight: 500; color: #374151; }
.form-input { height: 38px; padding: 0 10px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 13.5px; color: #111827; background: #fff; outline: none; width: 100%; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.form-input:disabled { background: #f9fafb; color: #6b7280; }
.pg-notes { height: auto; padding: 8px 10px; resize: vertical; font-family: inherit; }
.pg-sec { display: flex; flex-direction: column; gap: 12px; padding-bottom: 16px; border-bottom: 1px solid #eef0f3; }
.pg-sec-title { margin: 0; display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; color: #111827; }
.pg-sec-no { width: 22px; height: 22px; border-radius: 999px; background: #034693; color: #fff; font-size: 12px; display: inline-flex; align-items: center; justify-content: center; }
.pg-sec-count { margin-left: auto; font-size: 12px; font-weight: 500; color: #6b7280; }
.opt { font-weight: 400; color: #9ca3af; }
.pg-grid { display: grid; gap: 14px; }
.pg-grid.cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.pg-grid.cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.item-card { border: 1px solid #e5e7eb; border-radius: 10px; background: #fff; overflow: hidden; }
.item-card-head { display: flex; align-items: center; gap: 12px; padding: 8px 14px; background: #f9fafb; border-bottom: 1px solid #eef0f3; }
.item-no { font-size: 13px; font-weight: 600; color: #374151; }
.item-total { margin-left: auto; font-size: 14px; font-weight: 600; color: #034693; font-variant-numeric: tabular-nums; }
.item-remove { border: none; background: none; color: #9ca3af; font-size: 12.5px; cursor: pointer; padding: 2px 6px; border-radius: 6px; }
.item-remove:hover { background: #fef2f2; color: #b91c1c; }
.item-grid { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 12px 14px; padding: 14px; }
.c-1 { grid-column: span 1; }
.c-2 { grid-column: span 2; }
.c-4 { grid-column: span 4; }
.c-6 { grid-column: span 6; }
.form-input.num { text-align: right; }
.special-box { display: flex; flex-direction: column; gap: 12px; padding: 14px; border: 1px solid #c7d8ee; border-radius: 10px; background: #f5f8fc; }
.special-toggle { display: flex; gap: 10px; align-items: flex-start; font-size: 13px; color: #1e3a5f; line-height: 1.5; cursor: pointer; }
.special-toggle input { margin-top: 3px; }
.shift-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: 14px; align-items: end; }
.shift-need { display: flex; flex-direction: column; gap: 2px; padding-bottom: 8px; }
.shift-need strong { font-size: 14px; color: #b45309; font-variant-numeric: tabular-nums; }
.add-item { height: 40px; border: 1px dashed #c7d2e0; border-radius: 10px; background: #fff; color: #034693; font-size: 13px; font-weight: 500; cursor: pointer; }
.add-item:hover:not(:disabled) { background: #f5f8fc; border-color: #034693; }
.add-item:disabled { color: #9ca3af; cursor: not-allowed; }
.link-btn { background: none; border: none; color: #034693; font-size: 13px; font-weight: 500; cursor: pointer; padding: 0; }
.link-btn:disabled { color: #9ca3af; cursor: not-allowed; }

.pill-btn-navy, .pill-btn-soft { height: 36px; border-radius: 8px; font-size: 13.5px; font-weight: 500; cursor: pointer; white-space: nowrap; }
.pill-btn-navy { padding: 0 16px; border: 1px solid #034693; background: #034693; color: #fff; }
.pill-btn-navy:hover:not(:disabled) { background: #023470; }
.pill-btn-soft { padding: 0 14px; border: 1px solid #e5e7eb; background: #fff; color: #111827; }
.pill-btn-soft:hover:not(:disabled) { background: #f3f4f6; }
.pill-btn-soft.small { height: 30px; padding: 0 12px; font-size: 12.5px; }
.pill-btn-soft.danger { color: #b91c1c; border-color: #fecaca; }
.pill-btn-navy:disabled, .pill-btn-soft:disabled { opacity: 0.55; cursor: not-allowed; }

@media (max-width: 860px) {
  .pg-grid.cols-3, .pg-grid.cols-2, .item-grid { grid-template-columns: 1fr; }
  .stage-track { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .c-1, .c-2, .c-4, .c-6 { grid-column: auto; }
}
.approval-help { margin-top:6px; font-size:13px; color:#52667c; max-width:66ch }
.approval-help summary { cursor:pointer; font-weight:550; color:#184d83; width:fit-content }
.approval-help p { margin:8px 0; line-height:1.55 }
@media (max-width:860px), (min-width:1025px) and (max-width:1170px) {
  .pg-card { padding:16px 14px }
  .pg-card .dx-list-head { flex-wrap:wrap; gap:6px }
  .pg-card .filter-pills { display:flex; overflow-x:auto; flex-wrap:nowrap; padding:3px; gap:6px }
  .pg-card .filter-pill { flex:none; height:39px }
  .pg-card .clean-table,.pg-card tbody { display:block }
  .pg-card thead { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%) }
  .pg-card .clickable { display:grid; grid-template-columns:1fr auto; align-items:center; gap:9px; border-top:1px solid #dce3e9; padding:16px 0 }
  .pg-card .clickable td { border:0; padding:0; min-width:0; overflow-wrap:anywhere; grid-column:1/-1 }
  .pg-card .clickable td:nth-child(2) { color:#51657c; font-size:12px }
  .pg-card .clickable .col-num { text-align:left; font-weight:600; font-size:16px }
  .pg-card .clickable td:nth-child(5) { grid-column:1 }
  .pg-card .clickable td.col-act { grid-column:2 }
  .pg-card .tag { white-space:normal; line-height:1.4; height:auto; padding:5px 8px }
}
</style>
