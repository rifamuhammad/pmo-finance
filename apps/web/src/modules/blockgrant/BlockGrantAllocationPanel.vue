<script setup lang="ts">
/**
 * FIN-24 Alokasi Budget Unit, mengikuti DRAUK.
 * Dana block grant satu triwulan yang sudah dikonfirmasi GM PMO dibagi ke unit mengikuti Prognosis TW di DRAUK (RKATU).
 * Block grant tanpa triwulan, atau DRAUK tanpa prognosis, dibagi sesuai porsi pagu setahun.
 * DRAUK diimpor dari Excel format RKATU PMO (mapping COA dari KAK). Manajer Unit hanya melihat bagian unitnya,
 * lalu menerima alokasinya atau mengembalikannya ke Bendahara. Dana baru bisa dipakai setelah diterima.
 */
import { ref, computed, onMounted } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { useSorot } from '../../composables/useSorot';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah, formatRupiahCompact, formatDate } from '../../utils/format';
import Drawer from 'primevue/drawer';
import ModalDialog from '../../components/ModalDialog.vue';
import StateBanner from '../../components/StateBanner.vue';
import AlertBanner from '../../components/AlertBanner.vue';
import CurrencyInput from '../../components/CurrencyInput.vue';

interface UnitRow {
  budgetId: string;
  docNumber: string;
  businessUnit: { id: string; code: string; name: string };
  pagu: number;
  share: number;
  receivedOther: number;
  room: number;
  used: number;
  prognosisTw: number | null;
  target: number | null;
  proposed: number;
  allocated: number | null;
  allocationId: string | null;
  unitStatus: 'MENUNGGU' | 'DITERIMA' | 'DIKEMBALIKAN' | null;
  unitNote: string | null;
  unitDecidedByName: string | null;
  canDecide: boolean;
}
interface Source {
  id: string;
  code: string;
  fiscalYear: number;
  stage: string;
  quarter: 1 | 2 | 3 | 4 | null;
  basis: 'PROGNOSIS_TW' | 'PAGU';
  totalTarget: number | null;
  receivedDate: string;
  amount: number | null;
  allocated: number | null;
  remaining: number | null;
  isAllocated: boolean;
  returnedCount: number;
  drauk: { available: boolean; totalPagu: number | null; units: UnitRow[] };
}
interface Master {
  businessUnits: { id: string; code: string; name: string }[];
}

const props = defineProps<{ master: Master; openFor?: string }>();
const emit = defineEmits<{ (e: 'allocated', message: string): void }>();

const auth = useAuthStore();
const canAllocate = computed(() => auth.hasPermission('allocation:create'));
// Manajer Unit tidak membagi dana: yang dia lihat hanya bagian unitnya dan status cek unitnya sendiri.
const isUnitView = computed(() => !canAllocate.value);
const TW_ROMAN = ['I', 'II', 'III', 'IV'];
const twLabel = (s: Source) => (s.quarter ? `Prognosis TW ${TW_ROMAN[s.quarter - 1]}` : 'Prognosis TW');
const byTw = (s: Source) => s.basis === 'PROGNOSIS_TW';

const loading = ref(true);
const loadError = ref('');
const sources = ref<Source[]>([]);
const search = ref('');
const statusFilter = ref<string>('all');

// Yang belum selesai dibagi tampil paling atas. Riwayat yang sudah selesai dibagi ikut tampil, bisa disembunyikan.
const isDone = (s: Source) => s.remaining !== null && s.remaining <= 0 && s.isAllocated && s.returnedCount === 0;
const UNIT_STATUS: Record<string, { label: string; tone: string }> = {
  MENUNGGU: { label: 'Menunggu dicek', tone: 'warn' },
  DITERIMA: { label: 'Diterima', tone: 'ok' },
  DIKEMBALIKAN: { label: 'Dikembalikan', tone: 'bad' },
};

// Manajer Unit: terima atau kembalikan alokasi unitnya.
const decideBusy = ref(false);
const returnOpen = ref(false);
const returnTarget = ref<{ source: Source; unit: UnitRow } | null>(null);
const returnNote = ref('');
const returnError = ref('');

async function acceptAllocation(s: Source, u: UnitRow) {
  if (!u.allocationId) return;
  decideBusy.value = true;
  try {
    await api.post(`/budgets/block-grant-allocation/${u.allocationId}/accept`);
    emit('allocated', `Dana ${s.stage} ${s.fiscalYear} untuk ${u.businessUnit.name} sudah diterima. Staf Unit bisa memakainya untuk pengajuan.`);
    await load();
  } catch (err) {
    loadError.value = err instanceof ApiClientError ? err.message : 'Gagal menerima alokasi.';
  } finally {
    decideBusy.value = false;
  }
}
function openReturn(s: Source, u: UnitRow) {
  returnTarget.value = { source: s, unit: u };
  returnNote.value = '';
  returnError.value = '';
  returnOpen.value = true;
}
async function submitReturn() {
  const t = returnTarget.value;
  if (!t?.unit.allocationId) return;
  if (returnNote.value.trim().length < 5) {
    returnError.value = 'Tulis apa yang tidak sesuai, minimal 5 karakter.';
    return;
  }
  decideBusy.value = true;
  try {
    await api.post(`/budgets/block-grant-allocation/${t.unit.allocationId}/return`, { note: returnNote.value.trim() });
    returnOpen.value = false;
    emit('allocated', `Alokasi ${t.unit.businessUnit.name} dikembalikan ke Bendahara.`);
    await load();
  } catch (err) {
    returnError.value = err instanceof ApiClientError ? err.message : 'Gagal mengembalikan alokasi.';
  } finally {
    decideBusy.value = false;
  }
}
// Status satu block grant di halaman ini.
const waitingUnits = (s: Source) => s.drauk.units.filter((u) => u.unitStatus === 'MENUNGGU').length;
const acceptedUnits = (s: Source) => s.drauk.units.filter((u) => u.unitStatus === 'DITERIMA').length;
const allocatedUnits = (s: Source) => s.drauk.units.filter((u) => u.allocated).length;
function stateOf(s: Source): { key: 'todo' | 'waiting' | 'done' | 'nodrauk'; label: string; tone: string } {
  if (!s.drauk.available) return { key: 'nodrauk', label: 'DRAUK belum ada', tone: 'tone-neutral' };
  if (!isDone(s)) return { key: 'todo', label: s.returnedCount ? 'Dikembalikan unit' : 'Perlu dibagi', tone: s.returnedCount ? 'tone-bad' : 'tone-warn' };
  if (waitingUnits(s)) return { key: 'waiting', label: 'Menunggu cek unit', tone: 'tone-info' };
  return { key: 'done', label: 'Selesai', tone: 'tone-ok' };
}
// Status dari sisi Manajer Unit: bagian unitnya sendiri, bukan status pembagian seluruh block grant.
const myUnit = (s: Source): UnitRow | null => s.drauk.units.find((u) => u.allocated) ?? s.drauk.units[0] ?? null;
function unitStateOf(s: Source): { key: 'pending' | 'check' | 'accepted' | 'returned'; label: string; tone: string } {
  const u = myUnit(s);
  if (!u?.allocated || !u.unitStatus) return { key: 'pending', label: 'Belum dibagi Bendahara', tone: 'tone-neutral' };
  if (u.unitStatus === 'MENUNGGU') return { key: 'check', label: 'Perlu dicek', tone: 'tone-warn' };
  if (u.unitStatus === 'DIKEMBALIKAN') return { key: 'returned', label: 'Dikembalikan', tone: 'tone-bad' };
  return { key: 'accepted', label: 'Diterima', tone: 'tone-ok' };
}
const rowState = (s: Source) => (isUnitView.value ? unitStateOf(s) : stateOf(s));
const FILTERS = computed(() =>
  isUnitView.value
    ? [
        { key: 'all', label: 'Semua' },
        { key: 'check', label: 'Perlu dicek' },
        { key: 'accepted', label: 'Diterima' },
        { key: 'returned', label: 'Dikembalikan' },
      ]
    : [
        { key: 'all', label: 'Semua' },
        { key: 'todo', label: 'Perlu dibagi' },
        { key: 'waiting', label: 'Menunggu cek unit' },
        { key: 'done', label: 'Selesai' },
      ]
);
const matchesFilter = (s: Source, key: string) => {
  const st = rowState(s).key;
  return key === 'all' || st === key || (key === 'todo' && st === 'nodrauk');
};
const countFor = (key: string) => sources.value.filter((s) => matchesFilter(s, key)).length;
const visibleSources = computed(() => {
  const q = search.value.trim().toLowerCase();
  return sources.value
    .filter((s) => matchesFilter(s, statusFilter.value))
    .filter((s) => !q || `${s.code} ${s.stage} ${s.fiscalYear}`.toLowerCase().includes(q));
});

// Kartu ringkasan
const sum = (xs: (number | null)[]) => xs.reduce<number>((t, v) => t + (v ?? 0), 0);
const kpi = computed(() => {
  const all = sources.value;
  const waiting = all.flatMap((s) => s.drauk.units.filter((u) => u.unitStatus === 'MENUNGGU'));
  return {
    total: sum(all.map((s) => s.amount)),
    allocated: sum(all.map((s) => s.allocated)),
    remaining: sum(all.map((s) => s.remaining)),
    todo: all.filter((s) => stateOf(s).key === 'todo' || stateOf(s).key === 'nodrauk').length,
    waiting: sum(waiting.map((u) => u.allocated)),
    waitingCount: waiting.length,
  };
});
// Kartu ringkasan Manajer Unit: dana unitnya sendiri.
const unitKpi = computed(() => {
  const mine = sources.value.map(myUnit).filter((u): u is UnitRow => !!u?.allocated && !!u.unitStatus);
  const by = (st: string) => mine.filter((u) => u.unitStatus === st);
  return {
    accepted: sum(by('DITERIMA').map((u) => u.allocated)),
    acceptedCount: by('DITERIMA').length,
    check: sum(by('MENUNGGU').map((u) => u.allocated)),
    checkCount: by('MENUNGGU').length,
    returned: sum(by('DIKEMBALIKAN').map((u) => u.allocated)),
    returnedCount: by('DIKEMBALIKAN').length,
  };
});
const pctOf = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

// Panel samping: rincian pembagian satu block grant
const detailOpen = ref(false);
const detailId = ref('');
const detail = computed(() => sources.value.find((s) => s.id === detailId.value) ?? null);
// Antrean Tugas membuka halaman ini dengan ?buka=<id block grant>: barisnya ditandai dan detailnya dibuka.
const { sorotId, tandai, tampilkan: tampilkanSorot } = useSorot();
function openDetail(s: Source) {
  tandai(s.id);
  detailId.value = s.id;
  detailOpen.value = true;
}
// Modal dibuka setelah panel samping ditutup, supaya tidak tertutup panel.
function fromDrawer(fn: () => void) {
  detailOpen.value = false;
  setTimeout(fn, 150);
}
const pct = (s: Source) => (s.amount ? Math.min(100, Math.round(((s.allocated ?? 0) / s.amount) * 100)) : 0);

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    const res = await api.get<Source[]>('/budgets/block-grant-allocation');
    sources.value = res.data ?? [];
  } catch (err) {
    loadError.value = err instanceof ApiClientError ? err.message : 'Gagal memuat dana block grant.';
  } finally {
    loading.value = false;
  }
}

// ---------------- Bagi dana sesuai DRAUK ----------------
const allocOpen = ref(false);
const allocTarget = ref<Source | null>(null);
const allocAmounts = ref<Record<string, number>>({});
const allocNote = ref('');
const allocError = ref('');
const saving = ref(false);

const allocTotal = computed(() => Object.values(allocAmounts.value).reduce((s, v) => s + (Number(v) || 0), 0));
const allocLeft = computed(() => (allocTarget.value?.amount ?? 0) - allocTotal.value);
const overUnits = computed(() =>
  (allocTarget.value?.drauk.units ?? []).filter((u) => (allocAmounts.value[u.budgetId] ?? 0) > u.room)
);
const proposalTotal = computed(() => (allocTarget.value?.drauk.units ?? []).reduce((s, u) => s + u.proposed, 0));

function openAllocate(s: Source) {
  allocTarget.value = s;
  allocAmounts.value = Object.fromEntries(s.drauk.units.map((u) => [u.budgetId, u.allocated ?? u.proposed]));
  allocNote.value = '';
  allocError.value = '';
  allocOpen.value = true;
}
function useProposal() {
  if (!allocTarget.value) return;
  allocAmounts.value = Object.fromEntries(allocTarget.value.drauk.units.map((u) => [u.budgetId, u.proposed]));
}

async function saveAllocation() {
  if (!allocTarget.value) return;
  allocError.value = '';
  if (allocLeft.value < 0) {
    allocError.value = 'Total pembagian melebihi dana block grant. Kurangi dulu.';
    return;
  }
  if (overUnits.value.length) {
    allocError.value = `${overUnits.value.map((u) => u.businessUnit.name).join(', ')} melebihi sisa pagu DRAUK.`;
    return;
  }
  saving.value = true;
  try {
    await api.post('/budgets/block-grant-allocation', {
      blockGrantId: allocTarget.value.id,
      note: allocNote.value.trim() || undefined,
      allocations: allocTarget.value.drauk.units.map((u) => ({ budgetId: u.budgetId, amount: Number(allocAmounts.value[u.budgetId]) || 0 })),
    });
    const code = allocTarget.value.code;
    allocOpen.value = false;
    await load();
    emit('allocated', `Dana ${code} sudah dibagi ke unit sesuai DRAUK. Manajer Unit tiap unit perlu mengecek dan menerimanya sebelum dana bisa dipakai.`);
  } catch (err) {
    allocError.value = err instanceof ApiClientError ? err.message : 'Gagal menyimpan pembagian.';
  } finally {
    saving.value = false;
  }
}

onMounted(async () => {
  await load();
  const target = props.openFor ? sources.value.find((s) => s.id === props.openFor) : undefined;
  if (target && canAllocate.value && target.drauk.available) {
    openAllocate(target);
    return;
  }
  await tampilkanSorot({
    terlihat: () => visibleSources.value.some((s) => s.id === sorotId.value),
    tampilkanSemua: () => { statusFilter.value = 'all'; search.value = ''; },
  });
  const sorot = sources.value.find((s) => s.id === sorotId.value);
  if (sorot) openDetail(sorot);
});

defineExpose({ reload: load });
</script>

<template>
  <div class="alk-page">
    <AlertBanner v-if="loadError" variant="danger" title="Gagal" :message="loadError" @dismiss="loadError = ''" />

    <section v-if="isUnitView" class="kpi-metric-row" aria-label="Ringkasan dana unit">
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Dana Diterima Unit</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-check-circle"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(unitKpi.accepted)">{{ formatRupiahCompact(unitKpi.accepted) }}</div>
        <span class="kpi-foot">{{ unitKpi.acceptedCount }} alokasi sudah diterima, bisa dipakai untuk pengajuan</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Perlu Dicek</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-user-edit"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(unitKpi.check)">{{ formatRupiahCompact(unitKpi.check) }}</div>
        <span class="kpi-foot">{{ unitKpi.checkCount }} alokasi menunggu Anda terima atau kembalikan</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Dikembalikan ke Bendahara</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-replay"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(unitKpi.returned)">{{ formatRupiahCompact(unitKpi.returned) }}</div>
        <span class="kpi-foot">{{ unitKpi.returnedCount }} alokasi menunggu dibagi ulang Bendahara</span>
      </article>
    </section>
    <section v-else class="kpi-metric-row" aria-label="Ringkasan alokasi dana">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Dana Block Grant</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-building-columns"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.total)">{{ formatRupiahCompact(kpi.total) }}</div>
        <span class="kpi-foot">{{ sources.length }} block grant dikonfirmasi GM PMO</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Sudah Dibagi ke Unit</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-share-alt"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.allocated)">{{ formatRupiahCompact(kpi.allocated) }}</div>
        <span class="kpi-foot">{{ pctOf(kpi.allocated, kpi.total) }}% dari dana block grant</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Belum Dibagi</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-hourglass"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.remaining)">{{ formatRupiahCompact(kpi.remaining) }}</div>
        <span class="kpi-foot">{{ kpi.todo }} block grant perlu dibagi</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Menunggu Dicek Unit</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-user-edit"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.waiting)">{{ formatRupiahCompact(kpi.waiting) }}</div>
        <span class="kpi-foot">{{ kpi.waitingCount }} alokasi belum diterima Manajer Unit</span>
      </article>
    </section>

    <article class="poital-card">
      <div class="card-header-bar">
        <div class="card-title-wrap">
          <h2 class="card-title">Daftar Block Grant</h2>
          <span class="count-chip">{{ visibleSources.length }} dari {{ sources.length }}</span>
        </div>
        <div class="search-wrap">
          <i class="pi pi-search search-ico"></i>
          <input v-model="search" type="search" class="search-input" maxlength="60" placeholder="Cari kode atau triwulan" aria-label="Cari block grant" />
        </div>
      </div>

      <div class="range-pills" role="group" aria-label="Filter status pembagian">
        <button v-for="f in FILTERS" :key="f.key" type="button" class="range-btn" :class="{ active: statusFilter === f.key }" @click="statusFilter = f.key">
          {{ f.label }}
          <span class="range-count">{{ countFor(f.key) }}</span>
        </button>
      </div>

      <StateBanner v-if="loading" state="loading" title="Memuat Alokasi" message="Mengambil dana block grant yang sudah dikonfirmasi GM PMO..." />
      <StateBanner
        v-else-if="visibleSources.length === 0"
        state="empty"
        :title="sources.length === 0 ? 'Belum Ada Block Grant' : 'Tidak Ada yang Cocok'"
        :message="sources.length === 0 ? 'Dana bisa dibagi setelah block grant dicocokkan dan dikonfirmasi GM PMO di menu Dana Block Grant.' : 'Coba pilih filter lain atau ubah kata kunci.'"
      />

      <div v-else class="table-wrap">
        <table class="clean-products-table">
          <thead>
            <tr>
              <th>Block Grant</th>
              <th>Diterima</th>
              <template v-if="isUnitView">
                <th class="col-price">Dana untuk unit</th>
                <th>Diputuskan oleh</th>
              </template>
              <template v-else>
                <th class="col-price">Dana</th>
                <th class="col-price">Sudah dibagi</th>
                <th class="col-price">Belum dibagi</th>
                <th>Cek Manajer Unit</th>
              </template>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in visibleSources" :key="s.id" class="unit-row" :class="{ active: isUnitView ? unitStateOf(s).key === 'check' : stateOf(s).key === 'todo', 'is-sorot': s.id === sorotId }" @click="openDetail(s)">
              <td>
                <div class="doc-no">{{ s.code }}</div>
                <div class="cell-sub">{{ s.stage }} {{ s.fiscalYear }}</div>
              </td>
              <td>{{ formatDate(s.receivedDate) }}</td>
              <template v-if="isUnitView">
                <td class="col-price"><strong>{{ myUnit(s)?.allocated ? formatRupiah(myUnit(s)!.allocated!) : '-' }}</strong></td>
                <td>
                  <span v-if="myUnit(s)?.unitDecidedByName && myUnit(s)?.unitStatus !== 'MENUNGGU'">{{ myUnit(s)!.unitDecidedByName }}</span>
                  <span v-else class="cell-sub">-</span>
                </td>
              </template>
              <template v-else>
              <td class="col-price"><strong>{{ formatRupiah(s.amount ?? 0) }}</strong></td>
              <td class="col-price">{{ formatRupiah(s.allocated ?? 0) }}</td>
              <td class="col-price">{{ formatRupiah(s.remaining ?? 0) }}</td>
              <td>
                <template v-if="allocatedUnits(s)">
                  {{ acceptedUnits(s) }} dari {{ allocatedUnits(s) }} unit menerima
                  <div v-if="s.returnedCount" class="cell-sub text-rose">{{ s.returnedCount }} unit mengembalikan</div>
                </template>
                <span v-else class="cell-sub">Belum dibagi</span>
              </td>
              </template>
              <td><span class="tag" :class="rowState(s).tone">{{ rowState(s).label }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
    </article>

    <Drawer v-model:visible="detailOpen" position="right" :style="{ width: '760px', maxWidth: '96vw' }" class="pct-detail-drawer">
      <template #header>
        <div v-if="detail" class="drawer-header-meta">
          <span class="doc-code-pill">{{ detail.code }}</span>
          <span class="stage-badge" :class="rowState(detail).tone"><span class="stage-dot"></span>{{ rowState(detail).label }}</span>
        </div>
      </template>

      <div v-if="detail" class="drawer-inner-content">
        <div class="drawer-hero-card">
          <h2 class="drawer-title">Dana {{ detail.stage }} {{ detail.fiscalYear }}</h2>
          <div class="drawer-meta-list">
            <span class="meta-item"><i class="pi pi-calendar"></i> Diterima: <strong>{{ formatDate(detail.receivedDate) }}</strong></span>
            <span v-if="!isUnitView" class="meta-item"><i class="pi pi-database"></i> Pagu DRAUK {{ detail.fiscalYear }}: <strong>{{ detail.drauk.totalPagu !== null ? formatRupiah(detail.drauk.totalPagu) : 'belum diimpor' }}</strong></span>
            <span v-else-if="myUnit(detail)" class="meta-item"><i class="pi pi-database"></i> Pagu DRAUK unit: <strong>{{ formatRupiah(myUnit(detail)!.pagu) }}</strong></span>
          </div>
        </div>

        <div v-if="isUnitView && myUnit(detail)" class="drawer-kpi-grid">
          <div class="dropx-kpi-card mini kpi-grad-navy">
            <span class="kpi-label">Dana untuk Unit</span>
            <div class="kpi-value">{{ myUnit(detail)!.allocated ? formatRupiah(myUnit(detail)!.allocated!) : '-' }}</div>
            <span v-if="byTw(detail)" class="kpi-foot">{{ twLabel(detail) }} unit: {{ formatRupiah(myUnit(detail)!.prognosisTw ?? 0) }}</span>
            <span v-else class="kpi-foot">Porsi {{ myUnit(detail)!.share.toLocaleString('id-ID') }}% dari pagu DRAUK</span>
          </div>
          <div class="dropx-kpi-card mini" :class="unitStateOf(detail).key === 'accepted' ? 'kpi-grad-emerald' : 'kpi-grad-amber'">
            <span class="kpi-label">Status Unit</span>
            <div class="kpi-value">{{ unitStateOf(detail).label }}</div>
            <span class="kpi-foot">{{ unitStateOf(detail).key === 'check' ? 'Terima kalau nominalnya sesuai, kembalikan kalau tidak' : unitStateOf(detail).key === 'accepted' ? 'Dana bisa dipakai Staf Unit untuk pengajuan' : unitStateOf(detail).key === 'returned' ? 'Menunggu Bendahara membagi ulang' : 'Bendahara belum membagi dana ini' }}</span>
          </div>
        </div>
        <div v-else class="drawer-kpi-grid">
          <div class="dropx-kpi-card mini kpi-grad-navy">
            <span class="kpi-label">Dana Block Grant</span>
            <div class="kpi-value">{{ formatRupiah(detail.amount ?? 0) }}</div>
            <span class="kpi-foot">{{ formatRupiah(detail.allocated ?? 0) }} sudah dibagi ke unit</span>
          </div>
          <div class="dropx-kpi-card mini" :class="(detail.remaining ?? 0) > 0 ? 'kpi-grad-amber' : 'kpi-grad-emerald'">
            <span class="kpi-label">Belum Dibagi</span>
            <div class="kpi-value">{{ formatRupiah(detail.remaining ?? 0) }}</div>
            <span class="kpi-foot">{{ acceptedUnits(detail) }} dari {{ allocatedUnits(detail) }} unit sudah menerima</span>
          </div>
        </div>

        <p v-if="!detail.drauk.available" class="note-box info">
          DRAUK {{ detail.fiscalYear }} belum diimpor, jadi dana ini belum bisa dibagi. Impor lewat menu Anggaran, Ringkasan DRAUK.
        </p>

        <div v-if="detail.drauk.units.length" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <i class="pi pi-sitemap text-primary"></i>
              <div>
                <h3>{{ isUnitView ? 'Bagian Unit Anda' : 'Pembagian per Unit' }}</h3>
                <p class="section-hint">
                  <template v-if="byTw(detail)">{{ isUnitView ? `Nominal mengikuti ${twLabel(detail)} unit Anda di RKATU. Cek lalu terima, atau kembalikan ke Bendahara dengan catatan.` : `Bagian tiap unit mengikuti ${twLabel(detail)} di RKATU. Manajer Unit mengecek lalu menerima atau mengembalikan.` }}</template>
                  <template v-else>{{ isUnitView ? 'Nominal mengikuti porsi pagu unit Anda di DRAUK. Cek lalu terima, atau kembalikan ke Bendahara dengan catatan.' : 'Bagian tiap unit mengikuti porsi pagunya di DRAUK. Manajer Unit mengecek lalu menerima atau mengembalikan.' }}</template>
                </p>
              </div>
            </div>
          </div>
          <div class="table-wrap">
            <table class="drawer-table">
              <thead>
                <tr>
                  <th>Unit</th>
                  <th class="money-col">{{ byTw(detail) ? twLabel(detail) : 'Porsi' }}</th>
                  <th class="money-col">Dibagi</th>
                  <th class="money-col">Terpakai</th>
                  <th>{{ isUnitView ? 'Status' : 'Cek Manajer Unit' }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="u in detail.drauk.units" :key="u.budgetId">
                  <td>
                    <strong>{{ u.businessUnit.name }}</strong>
                    <div class="cell-sub">{{ u.docNumber }}</div>
                  </td>
                  <td class="money-col">{{ byTw(detail) ? formatRupiah(u.prognosisTw ?? 0) : `${u.share.toLocaleString('id-ID')}%` }}</td>
                  <td class="money-col strong">{{ u.allocated !== null ? formatRupiah(u.allocated) : '-' }}</td>
                  <td class="money-col">{{ formatRupiah(u.used) }}</td>
                  <td>
                    <template v-if="u.unitStatus && u.allocated">
                      <span class="tag" :class="`tone-${UNIT_STATUS[u.unitStatus].tone}`">{{ UNIT_STATUS[u.unitStatus].label }}</span>
                      <div v-if="u.unitNote" class="cell-sub">"{{ u.unitNote }}"<template v-if="u.unitDecidedByName"> · {{ u.unitDecidedByName }}</template></div>
                      <div v-if="u.canDecide && u.unitStatus === 'MENUNGGU'" class="unit-actions">
                        <button type="button" class="btn-drawer-action btn-drawer-danger btn-sm" :disabled="decideBusy" @click="fromDrawer(() => openReturn(detail!, u))">Kembalikan</button>
                        <button type="button" class="btn-drawer-action btn-drawer-success btn-sm" :disabled="decideBusy" @click="acceptAllocation(detail!, u)">Terima</button>
                      </div>
                    </template>
                    <span v-else class="cell-sub">Belum dibagi</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        <p v-else-if="detail.drauk.available" class="note-box info">Belum ada DRAUK untuk unit Anda di tahun ini.</p>
      </div>

      <template v-if="detail" #footer>
        <div class="drawer-actions-bar">
          <span class="spacer"></span>
          <button type="button" class="btn-drawer-action btn-drawer-ghost" @click="detailOpen = false">Tutup</button>
          <button
            v-if="canAllocate && detail.drauk.available"
            type="button"
            class="btn-drawer-action btn-drawer-primary"
            @click="fromDrawer(() => openAllocate(detail!))"
          >
            <i class="pi pi-share-alt"></i> {{ detail.isAllocated ? 'Ubah Pembagian' : byTw(detail) ? 'Bagi Sesuai RKATU' : 'Bagi Sesuai DRAUK' }}
          </button>
        </div>
      </template>
    </Drawer>
    <!-- Modal: Manajer Unit mengembalikan alokasi -->
    <ModalDialog :open="returnOpen" title="Kembalikan Alokasi ke Bendahara" maxWidth="520px" @close="returnOpen = false">
      <form v-if="returnTarget" class="modal-body" @submit.prevent="submitReturn">
        <AlertBanner v-if="returnError" variant="danger" title="Belum bisa dikirim" :message="returnError" @dismiss="returnError = ''" />
        <p class="hint-text">
          Dana {{ returnTarget.source.stage }} {{ returnTarget.source.fiscalYear }} untuk {{ returnTarget.unit.businessUnit.name }}:
          <strong>{{ formatRupiah(returnTarget.unit.allocated ?? 0) }}</strong>. Bendahara akan mengubah pembagian sesuai catatan Anda.
        </p>
        <label class="form-label" for="alk-return-note">Apa yang tidak sesuai</label>
        <textarea id="alk-return-note" v-model="returnNote" class="form-input alk-notes" rows="3" maxlength="1000" />
        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" :disabled="decideBusy" @click="returnOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="decideBusy">Kembalikan</button>
        </div>
      </form>
    </ModalDialog>

    <!-- Modal: bagi dana sesuai DRAUK -->
    <ModalDialog :open="allocOpen" :title="`Bagi Dana ${allocTarget?.code ?? ''} Sesuai DRAUK`" maxWidth="880px" @close="allocOpen = false">
      <form v-if="allocTarget" class="modal-body" @submit.prevent="saveAllocation">
        <AlertBanner v-if="allocError" variant="danger" title="Belum bisa disimpan" :message="allocError" @dismiss="allocError = ''" />
        <p class="hint-text">
          <template v-if="byTw(allocTarget)">
            Usulan mengikuti {{ twLabel(allocTarget) }} tiap unit di RKATU {{ allocTarget.fiscalYear }}. Kekurangan dari triwulan sebelumnya ikut
            ditambahkan. Kalau dana kurang dari total prognosis
            <template v-if="allocTarget.totalTarget !== null">({{ formatRupiah(allocTarget.totalTarget) }})</template>, dana dibagi sebanding
            prognosisnya. Ubah nominal kalau perlu.
          </template>
          <template v-else>
            Usulan dihitung dari porsi pagu tiap unit di DRAUK {{ allocTarget.fiscalYear }}, dibatasi sisa pagu yang belum diterima unit.
            Ubah nominal kalau perlu.
          </template>
        </p>
        <table class="clean-table compact">
          <thead>
            <tr>
              <th>Unit</th>
              <th class="col-num">{{ byTw(allocTarget) ? twLabel(allocTarget) : 'Porsi DRAUK' }}</th>
              <th class="col-num">Sisa pagu</th>
              <th class="col-num">Usulan</th>
              <th class="col-num alk-input-col">Dibagi</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="u in allocTarget.drauk.units" :key="u.budgetId">
              <td>{{ u.businessUnit.name }}</td>
              <td class="col-num">
                <template v-if="byTw(allocTarget)">
                  {{ formatRupiah(u.prognosisTw ?? 0) }}
                  <div v-if="u.target !== null && u.target !== (u.prognosisTw ?? 0)" class="cell-sub">Target {{ formatRupiah(u.target) }}</div>
                </template>
                <template v-else>{{ u.share.toLocaleString('id-ID') }}%</template>
              </td>
              <td class="col-num">{{ formatRupiah(u.room) }}</td>
              <td class="col-num">{{ formatRupiah(u.proposed) }}</td>
              <td class="col-num">
                <CurrencyInput v-model="allocAmounts[u.budgetId]" :min="0" />
                <div v-if="(allocAmounts[u.budgetId] ?? 0) > u.room" class="alk-over-text">Melebihi sisa pagu</div>
              </td>
            </tr>
          </tbody>
        </table>
        <button type="button" class="link-btn" @click="useProposal">Kembalikan ke usulan DRAUK</button>

        <div class="alk-summary" :class="{ over: allocLeft < 0 }">
          <div><span class="cell-sub">Dana {{ allocTarget.stage }}</span><strong>{{ formatRupiah(allocTarget.amount ?? 0) }}</strong></div>
          <div><span class="cell-sub">Total dibagi</span><strong>{{ formatRupiah(allocTotal) }}</strong></div>
          <div><span class="cell-sub">Belum dibagi</span><strong>{{ formatRupiah(allocLeft) }}</strong></div>
        </div>
        <p v-if="proposalTotal < (allocTarget.amount ?? 0)" class="hint-text">
          Pagu DRAUK yang tersisa hanya {{ formatRupiah(proposalTotal) }}, jadi sebagian dana belum bisa dibagi.
          Tambah pagu lewat revisi DRAUK kalau dana ini memang untuk unit.
        </p>

        <div class="field">
          <label class="form-label" for="alk-note">Catatan (opsional)</label>
          <textarea id="alk-note" v-model="allocNote" class="form-input alk-notes" rows="2" maxlength="1000" />
        </div>
        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" :disabled="saving" @click="allocOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="saving || allocLeft < 0 || overUnits.length > 0">
            {{ saving ? 'Menyimpan...' : 'Simpan Pembagian' }}
          </button>
        </div>
      </form>
    </ModalDialog>

  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.alk-page { display: flex; flex-direction: column; gap: 18px; min-width: 0; }
.unit-actions { display: flex; gap: 6px; margin-top: 6px; }
.btn-sm { padding: 5px 10px; font-size: 12px; }
.text-rose { color: #e11d48; }
/* ---------- Gaya sama dengan halaman Pengadaan (PengadaanPage.vue), yang mengikuti Dashboard ---------- */
.alk-unused { width: 100%; max-width: 1440px; margin: 0 auto; padding-bottom: 24px; display: flex; flex-direction: column; gap: 18px; }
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
.stage-track { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); position: relative; }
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
  .stage-track { grid-template-columns: repeat(4, minmax(0, 1fr)); row-gap: 12px; }
  .stage-track li::before { display: none; }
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
</style>

<style>
/* Footer drawer Pencatatan (drawer di-teleport ke body, jadi tidak bisa pakai scoped) */
.pct-detail-drawer .p-drawer-footer { padding: 14px 24px 18px; border-top: 1px solid #e2e8f0; background: #fff; box-shadow: 0 -8px 20px -16px rgba(15, 23, 42, 0.3); }

/* Modal pembagian dan pengembalian */
.alk-summary > div { display: flex; flex-direction: column; gap: 2px; }
.alk-summary strong { font-size: 14px; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.alk-warn { margin: 0; padding: 10px 12px; border-radius: 8px; background: #fffbeb; color: #92400e; font-size: 13px; }

.clean-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.clean-table th { text-align: left; font-weight: 500; color: #6b7280; font-size: 12px; padding: 8px 10px; border-bottom: 1px solid #eef0f3; background: #fafbfc; }
.clean-table td { padding: 9px 10px; border-bottom: 1px solid #f3f4f6; color: #111827; vertical-align: middle; }
.clean-table .col-num { text-align: right; font-variant-numeric: tabular-nums; }
.alk-input-col { width: 200px; }
.mono-code { font-variant-numeric: tabular-nums; font-size: 13px; font-weight: 500; color: #034693; }
.cell-sub { font-size: 12px; color: #6b7280; }
.warn-text { font-size: 12px; color: #b45309; }
.hint-text { margin: 0; font-size: 13px; color: #4b5563; line-height: 1.5; }

.modal-body { display: flex; flex-direction: column; gap: 14px; }
.modal-footer { display: flex; justify-content: flex-end; gap: 8px; padding-top: 4px; }
.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.form-row-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.form-label { font-size: 13px; font-weight: 500; color: #374151; }
.form-input {
  height: 38px;
  padding: 0 10px;
  border: 1px solid #d1d5db;
  border-radius: 8px;
  font-size: 13.5px;
  color: #111827;
  background: #ffffff;
  outline: none;
  width: 100%;
}
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.file-input { padding: 6px 10px; }
.alk-notes { height: auto; padding: 8px 10px; resize: vertical; font-family: inherit; }
.alk-check { min-width: 170px; }
.alk-actions { display: flex; gap: 6px; margin-top: 6px; }
.tag { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 500; white-space: nowrap; }
.tone-warn { background: #fef3c7; color: #92400e; }
.tone-ok { background: #d1fae5; color: #065f46; }
.tone-bad { background: #fee2e2; color: #991b1b; }
.pill-btn-navy.small, .pill-btn-soft.small { height: 30px; padding: 0 12px; font-size: 12.5px; }
.link-btn { align-self: flex-start; background: none; border: none; color: #034693; font-size: 13px; font-weight: 500; cursor: pointer; padding: 0; }
.alk-summary { display: flex; gap: 28px; flex-wrap: wrap; padding: 12px 14px; border-radius: 10px; background: #f3f6fb; }
.alk-summary.over { background: #fef2f2; }
.alk-summary.over > div:last-child strong { color: #b91c1c; }
.alk-over-text { margin: 2px 0 0; font-size: 12px; color: #b91c1c; }
.alk-errors { padding: 10px 12px; border-radius: 8px; background: #fef2f2; font-size: 13px; color: #991b1b; }
.alk-errors ul { margin: 6px 0 0; padding-left: 18px; }

.pill-btn-navy,
.pill-btn-soft { height: 36px; border-radius: 8px; font-size: 13.5px; font-weight: 500; cursor: pointer; white-space: nowrap; }
.pill-btn-navy { padding: 0 16px; border: 1px solid #034693; background: #034693; color: #ffffff; }
.pill-btn-navy:hover:not(:disabled) { background: #023470; }
.pill-btn-soft { padding: 0 14px; border: 1px solid #e5e7eb; background: #ffffff; color: #111827; }
.pill-btn-soft:hover:not(:disabled) { background: #f3f4f6; }
.pill-btn-navy:disabled,
.pill-btn-soft:disabled { opacity: 0.55; cursor: not-allowed; }

@media (max-width: 760px) {
  .form-row-2 { grid-template-columns: 1fr; }
}
</style>
