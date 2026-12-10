<script setup lang="ts">
/**
 * FIN-28 Riwayat dan Laporan Pengeluaran.
 * Ringkasan DRAUK tiap unit terhadap realisasi, dan riwayat pengajuan sampai pencatatan.
 * Manager Unit hanya melihat unitnya (dibatasi di server).
 */
import { ref, computed, watch, onMounted } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError, downloadApiBlob } from '../../services/api';
import { formatRupiah, formatDate } from '../../utils/format';
import AlertBanner from '../../components/AlertBanner.vue';

interface Line { id: string; description: string; pagu: number; reserved: number; committed: number; actual: number; remaining: number; actualPct: number }
interface UnitSummary {
  budgetId: string;
  docNumber: string;
  businessUnit: { id: string; code: string; name: string };
  pagu: number;
  received: number;
  receivedUnchecked: number;
  reserved: number;
  committed: number;
  actual: number;
  remainingPagu: number;
  availableFunds: number;
  actualPct: number;
  lines: Line[];
}
interface Summary { fiscalYear: number; units: UnitSummary[]; totals: Omit<UnitSummary, 'budgetId' | 'docNumber' | 'businessUnit' | 'lines'> }
interface HistoryRow {
  id: string;
  docNumber: string;
  title: string;
  businessUnit: { id: string; name: string };
  costType: 'FIXED' | 'VARIABLE' | 'CAMPURAN';
  status: string;
  date: string;
  totalAmount: number;
  completedRef: string | null;
  createdByName: string;
}
interface History { rows: HistoryRow[]; totals: { count: number; amount: number; actual: number } }

const STATUS: Record<string, { label: string; tone: string }> = {
  DRAFT: { label: 'Draft', tone: 'neutral' },
  DIAJUKAN: { label: 'Menunggu Manager Unit', tone: 'warn' },
  DIKEMBALIKAN: { label: 'Dikembalikan', tone: 'info' },
  DISETUJUI_UNIT: { label: 'Di Purchasing', tone: 'info' },
  MENUNGGU_CC: { label: 'Menunggu Cost Control', tone: 'warn' },
  MENUNGGU_KEUANGAN: { label: 'Menunggu Manager Keuangan', tone: 'warn' },
  MENUNGGU_GM: { label: 'Menunggu GM PMO', tone: 'warn' },
  MENUNGGU_BENDAHARA: { label: 'Menunggu Bendahara', tone: 'warn' },
  SELESAI: { label: 'Selesai', tone: 'ok' },
  DITOLAK: { label: 'Ditolak', tone: 'bad' },
};
const TYPE: Record<string, string> = { FIXED: 'Fixed Cost', VARIABLE: 'Variable Cost', CAMPURAN: 'Campuran' };

const auth = useAuthStore();
const canExport = computed(() => auth.hasPermission('expense:export'));
const thisYear = new Date().getFullYear();
const years = [thisYear + 1, thisYear, thisYear - 1];

const tab = ref<'ringkasan' | 'riwayat'>('ringkasan');
const fiscalYear = ref(thisYear);
const errorMsg = ref('');
const loadingSummary = ref(true);
const loadingHistory = ref(true);
const summary = ref<Summary | null>(null);
const history = ref<History | null>(null);
const expanded = ref<Set<string>>(new Set());
const filters = ref({ businessUnitId: '', status: '', costType: '', from: '', to: '' });
const exporting = ref(false);

const unitOptions = computed(() => summary.value?.units.map((u) => u.businessUnit) ?? []);
const query = computed(() => {
  const p = new URLSearchParams({ fiscalYear: String(fiscalYear.value) });
  for (const [k, v] of Object.entries(filters.value)) if (v) p.set(k, v);
  return p.toString();
});

async function loadSummary() {
  loadingSummary.value = true;
  try {
    summary.value = (await api.get<Summary>(`/expense-reports/summary?fiscalYear=${fiscalYear.value}`)).data ?? null;
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat ringkasan.';
  } finally {
    loadingSummary.value = false;
  }
}
async function loadHistory() {
  loadingHistory.value = true;
  try {
    history.value = (await api.get<History>(`/expense-reports/history?${query.value}`)).data ?? null;
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat riwayat.';
  } finally {
    loadingHistory.value = false;
  }
}
async function exportExcel() {
  exporting.value = true;
  try {
    await downloadApiBlob(`/expense-reports/export?${query.value}`, `laporan-pengeluaran-${fiscalYear.value}.xlsx`);
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : 'Gagal mengunduh laporan.';
  } finally {
    exporting.value = false;
  }
}
function toggle(id: string) {
  const next = new Set(expanded.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expanded.value = next;
}
function resetFilters() {
  filters.value = { businessUnitId: '', status: '', costType: '', from: '', to: '' };
}

watch(fiscalYear, () => {
  filters.value.businessUnitId = '';
  loadSummary();
  loadHistory();
});
watch(filters, loadHistory, { deep: true });
onMounted(() => {
  loadSummary();
  loadHistory();
});
</script>

<template>
  <div class="lp-page">
    <div class="lp-top">
      <div>
        <h1 class="lp-title">Riwayat dan Laporan</h1>
        <p class="lp-subtitle">Anggaran DRAUK tiap unit dibandingkan dengan dana yang diterima dan yang sudah terpakai, lengkap dengan riwayat pengeluarannya.</p>
      </div>
      <div class="lp-actions">
        <label class="sr-only" for="lp-year">Tahun anggaran</label>
        <select id="lp-year" v-model.number="fiscalYear" class="form-input lp-year">
          <option v-for="y in years" :key="y" :value="y">DRAUK {{ y }}</option>
        </select>
        <button v-if="canExport" type="button" class="pill-btn-soft" :disabled="exporting" @click="exportExcel">
          {{ exporting ? 'Mengunduh...' : 'Unduh Excel' }}
        </button>
      </div>
    </div>

    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <div class="lp-tabs" role="tablist">
      <button type="button" role="tab" :aria-selected="tab === 'ringkasan'" :class="{ active: tab === 'ringkasan' }" @click="tab = 'ringkasan'">
        Ringkasan Anggaran
      </button>
      <button type="button" role="tab" :aria-selected="tab === 'riwayat'" :class="{ active: tab === 'riwayat' }" @click="tab = 'riwayat'">
        Riwayat Pengeluaran
      </button>
    </div>

    <!-- Ringkasan -->
    <section v-if="tab === 'ringkasan'" class="lp-card">
      <div v-if="loadingSummary" class="lp-empty">Memuat ringkasan...</div>
      <div v-else-if="!summary || summary.units.length === 0" class="lp-empty">
        Belum ada DRAUK {{ fiscalYear }}. Bendahara mengimpor DRAUK unit di menu Anggaran.
      </div>
      <template v-else>
        <div class="lp-kpis">
          <div><span class="cell-sub">Pagu DRAUK</span><strong>{{ formatRupiah(summary.totals.pagu) }}</strong></div>
          <div><span class="cell-sub">Dana diterima unit</span><strong>{{ formatRupiah(summary.totals.received) }}</strong></div>
          <div><span class="cell-sub">Komitmen dan dipesan</span><strong>{{ formatRupiah(summary.totals.committed + summary.totals.reserved) }}</strong></div>
          <div>
            <span class="cell-sub">Realisasi</span>
            <strong>{{ formatRupiah(summary.totals.actual) }}</strong>
            <span class="cell-sub">{{ summary.totals.actualPct.toLocaleString('id-ID') }}% dari pagu</span>
          </div>
          <div><span class="cell-sub">Sisa pagu</span><strong>{{ formatRupiah(summary.totals.remainingPagu) }}</strong></div>
        </div>

        <table class="clean-table">
          <thead>
            <tr>
              <th>Unit / Pos</th>
              <th class="col-num">Pagu DRAUK</th>
              <th class="col-num">Dana diterima</th>
              <th class="col-num">Dipesan</th>
              <th class="col-num">Komitmen</th>
              <th class="col-num">Realisasi</th>
              <th class="col-num">Sisa pagu</th>
              <th class="col-bar">Realisasi</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="u in summary.units" :key="u.budgetId">
              <tr class="unit-row" @click="toggle(u.budgetId)">
                <td>
                  <button type="button" class="expand-btn" :aria-expanded="expanded.has(u.budgetId)" :aria-label="`Rincian pos ${u.businessUnit.name}`">
                    {{ expanded.has(u.budgetId) ? '▾' : '▸' }}
                  </button>
                  <strong>{{ u.businessUnit.name }}</strong>
                  <div class="cell-sub indent">{{ u.docNumber }} · {{ u.lines.length }} pos</div>
                </td>
                <td class="col-num">{{ formatRupiah(u.pagu) }}</td>
                <td class="col-num">
                  {{ formatRupiah(u.received) }}
                  <div v-if="u.receivedUnchecked" class="cell-sub">+{{ formatRupiah(u.receivedUnchecked) }} belum dicek</div>
                </td>
                <td class="col-num">{{ formatRupiah(u.reserved) }}</td>
                <td class="col-num">{{ formatRupiah(u.committed) }}</td>
                <td class="col-num">{{ formatRupiah(u.actual) }}</td>
                <td class="col-num" :class="{ neg: u.remainingPagu < 0 }">{{ formatRupiah(u.remainingPagu) }}</td>
                <td class="col-bar">
                  <div class="bar" :title="`${u.actualPct}%`"><span :style="{ width: `${Math.min(100, u.actualPct)}%` }"></span></div>
                  <span class="cell-sub">{{ u.actualPct.toLocaleString('id-ID') }}%</span>
                </td>
              </tr>
              <template v-if="expanded.has(u.budgetId)">
                <tr v-for="l in u.lines" :key="l.id" class="line-row">
                  <td><span class="indent">{{ l.description }}</span></td>
                  <td class="col-num">{{ formatRupiah(l.pagu) }}</td>
                  <td class="col-num cell-sub">·</td>
                  <td class="col-num">{{ formatRupiah(l.reserved) }}</td>
                  <td class="col-num">{{ formatRupiah(l.committed) }}</td>
                  <td class="col-num">{{ formatRupiah(l.actual) }}</td>
                  <td class="col-num" :class="{ neg: l.remaining < 0 }">{{ formatRupiah(l.remaining) }}</td>
                  <td class="col-bar">
                    <div class="bar"><span :style="{ width: `${Math.min(100, l.actualPct)}%` }"></span></div>
                    <span class="cell-sub">{{ l.actualPct.toLocaleString('id-ID') }}%</span>
                  </td>
                </tr>
              </template>
            </template>
          </tbody>
        </table>
        <p class="hint-text">
          Dipesan: pengajuan yang sudah disetujui Manager Unit dan sedang diproses. Komitmen: sudah disahkan GM PMO, menunggu dibayar Bendahara.
          Realisasi: sudah dibayar dan dicatat Bendahara.
        </p>
      </template>
    </section>

    <!-- Riwayat -->
    <section v-else class="lp-card">
      <div class="lp-filters">
        <div v-if="unitOptions.length > 1" class="field">
          <label class="form-label" for="lp-unit">Unit</label>
          <select id="lp-unit" v-model="filters.businessUnitId" class="form-input">
            <option value="">Semua unit</option>
            <option v-for="u in unitOptions" :key="u.id" :value="u.id">{{ u.name }}</option>
          </select>
        </div>
        <div class="field">
          <label class="form-label" for="lp-status">Status</label>
          <select id="lp-status" v-model="filters.status" class="form-input">
            <option value="">Semua status</option>
            <option value="SELESAI">Selesai (realisasi)</option>
            <option value="PROSES">Dalam proses</option>
            <option value="DIKEMBALIKAN">Dikembalikan</option>
            <option value="DITOLAK">Ditolak</option>
            <option value="DRAFT">Draft</option>
          </select>
        </div>
        <div class="field">
          <label class="form-label" for="lp-type">Kategori</label>
          <select id="lp-type" v-model="filters.costType" class="form-input">
            <option value="">Semua kategori</option>
            <option value="FIXED">Fixed Cost</option>
            <option value="VARIABLE">Variable Cost</option>
          </select>
        </div>
        <div class="field">
          <label class="form-label" for="lp-from">Dari tanggal</label>
          <input id="lp-from" v-model="filters.from" type="date" class="form-input" />
        </div>
        <div class="field">
          <label class="form-label" for="lp-to">Sampai tanggal</label>
          <input id="lp-to" v-model="filters.to" type="date" class="form-input" />
        </div>
        <button type="button" class="link-btn" @click="resetFilters">Hapus filter</button>
      </div>

      <div v-if="loadingHistory" class="lp-empty">Memuat riwayat...</div>
      <div v-else-if="!history || history.rows.length === 0" class="lp-empty">Tidak ada pengeluaran dengan filter ini.</div>
      <template v-else>
        <table class="clean-table">
          <thead>
            <tr>
              <th>Tanggal</th>
              <th>Pengajuan</th>
              <th>Unit</th>
              <th>Kategori</th>
              <th>Status</th>
              <th class="col-num">Total</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in history.rows" :key="r.id">
              <td>{{ formatDate(r.date) }}</td>
              <td>
                <div class="mono-code">{{ r.docNumber }}</div>
                <div class="cell-main">{{ r.title }}</div>
                <div v-if="r.completedRef" class="cell-sub">Bukti {{ r.completedRef }}</div>
              </td>
              <td>{{ r.businessUnit.name }}</td>
              <td>{{ TYPE[r.costType] }}</td>
              <td><span class="tag" :class="`tone-${STATUS[r.status]?.tone}`">{{ STATUS[r.status]?.label ?? r.status }}</span></td>
              <td class="col-num">{{ formatRupiah(r.totalAmount) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <td colspan="5">{{ history.totals.count }} pengajuan · realisasi (selesai)</td>
              <td class="col-num"><strong>{{ formatRupiah(history.totals.actual) }}</strong></td>
            </tr>
          </tfoot>
        </table>
        <p class="hint-text">
          Tanggal untuk pengeluaran yang selesai adalah tanggal dicatat Bendahara. Untuk yang lain, tanggal diajukan.
        </p>
      </template>
    </section>
  </div>
</template>

<style scoped>
.lp-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; padding-bottom: 28px; }
.lp-top { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 16px; }
.lp-top > div:first-child { flex: 1; min-width: 240px; }
.lp-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; color: #111827; letter-spacing: -0.025em; }
.lp-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; line-height: 1.45; max-width: 700px; }
.lp-actions { display: flex; gap: 8px; align-items: center; }
.lp-year { width: 150px; }
.lp-tabs { display: flex; gap: 4px; border-bottom: 1px solid #e5e7eb; }
.lp-tabs button { height: 38px; padding: 0 14px; border: none; background: none; font-size: 14px; font-weight: 500; color: #6b7280; cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; }
.lp-tabs button.active { color: #034693; border-bottom-color: #034693; }
.lp-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px; display: flex; flex-direction: column; gap: 14px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.lp-empty { padding: 28px; text-align: center; font-size: 13.5px; color: #6b7280; }
.lp-kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px; }
.lp-kpis > div { display: flex; flex-direction: column; gap: 3px; padding: 12px 14px; border-radius: 10px; background: #f3f6fb; }
.lp-kpis strong { font-size: 16px; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.lp-filters { display: flex; gap: 12px; flex-wrap: wrap; align-items: flex-end; }
.lp-filters .field { flex: 0 1 180px; min-width: 150px; }
.lp-filters .field:first-child { flex-basis: 260px; }

.clean-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.clean-table th { text-align: left; font-weight: 500; color: #6b7280; font-size: 12px; padding: 9px 12px; border-bottom: 1px solid #eef0f3; background: #fafbfc; }
.clean-table td { padding: 10px 12px; border-bottom: 1px solid #f3f4f6; color: #111827; vertical-align: middle; }
.clean-table tfoot td { background: #fafbfc; font-size: 13px; color: #374151; }
.clean-table .col-num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.col-bar { width: 130px; }
.unit-row { cursor: pointer; }
.unit-row:hover td { background: #f9fafb; }
.line-row td { background: #fcfcfd; font-size: 13px; }
.indent { padding-left: 26px; display: inline-block; }
.expand-btn { width: 20px; height: 20px; border: none; background: none; color: #6b7280; cursor: pointer; margin-right: 6px; padding: 0; }
.neg { color: #b91c1c; }
.bar { height: 6px; border-radius: 999px; background: #eef0f3; overflow: hidden; margin-bottom: 3px; }
.bar span { display: block; height: 100%; background: #034693; border-radius: 999px; }
.mono-code { font-variant-numeric: tabular-nums; font-size: 12.5px; font-weight: 500; color: #034693; }
.cell-main { font-weight: 500; color: #111827; margin-top: 2px; }
.cell-sub { font-size: 12px; color: #6b7280; }
.hint-text { margin: 0; font-size: 12.5px; color: #6b7280; line-height: 1.5; }
.tag { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 500; white-space: nowrap; }
.tone-neutral { background: #f3f4f6; color: #374151; }
.tone-warn { background: #fef3c7; color: #92400e; }
.tone-info { background: #e0ecfb; color: #034693; }
.tone-ok { background: #d1fae5; color: #065f46; }
.tone-bad { background: #fee2e2; color: #991b1b; }
.field { display: flex; flex-direction: column; gap: 5px; }
.form-label { font-size: 13px; font-weight: 500; color: #374151; }
.form-input { height: 38px; padding: 0 10px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 13.5px; color: #111827; background: #fff; outline: none; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.pill-btn-soft { height: 38px; padding: 0 14px; border-radius: 8px; border: 1px solid #e5e7eb; background: #fff; color: #111827; font-size: 13.5px; font-weight: 500; cursor: pointer; }
.pill-btn-soft:hover:not(:disabled) { background: #f3f4f6; }
.pill-btn-soft:disabled { opacity: 0.55; cursor: not-allowed; }
.link-btn { height: 38px; background: none; border: none; color: #034693; font-size: 13px; font-weight: 500; cursor: pointer; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
@media (max-width: 1100px) {
  .lp-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .clean-table { display: block; overflow-x: auto; }
}
</style>
