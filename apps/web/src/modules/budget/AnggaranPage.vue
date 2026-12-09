<script setup lang="ts">
/**
 * FIN-24 Anggaran.
 * Anggaran unit mengikuti DRAUK. Bendahara mengimpor DRAUK, lalu membagi dana block grant tiap triwulan ke unit.
 * Manager Unit mengecek dana yang masuk ke unitnya, lalu Staff Unit memakainya untuk pengajuan.
 * Manager Unit hanya melihat unitnya (dibatasi di server).
 */
import { ref, computed, watch, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah } from '../../utils/format';
import AlertBanner from '../../components/AlertBanner.vue';
import BlockGrantAllocationPanel from '../blockgrant/BlockGrantAllocationPanel.vue';

interface Line { id: string; description: string; accountCode: string; pagu: number; reserved: number; committed: number; actual: number; remaining: number }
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
  lines: Line[];
}
interface Summary {
  fiscalYear: number;
  units: UnitSummary[];
  totals: Omit<UnitSummary, 'budgetId' | 'docNumber' | 'businessUnit' | 'lines'>;
  yearsWithDrauk: number[];
}

const auth = useAuthStore();
const route = useRoute();
const allocateFor = typeof route.query.allocate === 'string' ? route.query.allocate : '';
const canImport = computed(() => auth.hasPermission('allocation:create'));
const canSeeAllocation = computed(() => auth.hasPermission('allocation:view'));
const canSeeDocuments = computed(() => auth.hasPermission('budget:view'));

const thisYear = new Date().getFullYear();
const fiscalYear = ref(thisYear);
const summary = ref<Summary | null>(null);
const master = ref<{ businessUnits: { id: string; code: string; name: string }[] }>({ businessUnits: [] });
const loading = ref(true);
const errorMsg = ref('');
const notice = ref('');
const expanded = ref<Set<string>>(new Set());
const panelKey = ref(0);

const years = computed(() => [...new Set([thisYear + 1, thisYear, ...(summary.value?.yearsWithDrauk ?? [])])].sort((a, b) => b - a));
const isSingleUnit = computed(() => summary.value?.units.length === 1);

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const [s, m] = await Promise.all([
      api.get<Summary>(`/budgets/drauk-summary?fiscalYear=${fiscalYear.value}`),
      master.value.businessUnits.length ? Promise.resolve(null) : api.get<typeof master.value>('/master/overview'),
    ]);
    summary.value = s.data ?? null;
    if (m?.data) master.value = m.data;
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat anggaran.';
  } finally {
    loading.value = false;
  }
}

function onPanelChanged(message: string) {
  notice.value = message;
  load();
}
function toggle(id: string) {
  const next = new Set(expanded.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expanded.value = next;
}

watch(fiscalYear, load);
onMounted(async () => {
  await load();
  // Tahun berjalan belum punya DRAUK: tampilkan tahun DRAUK terbaru.
  const latest = summary.value?.yearsWithDrauk?.[0];
  if (summary.value && summary.value.units.length === 0 && latest && latest !== fiscalYear.value) fiscalYear.value = latest;
  if (isSingleUnit.value && summary.value) expanded.value = new Set([summary.value.units[0].budgetId]);
});
</script>

<template>
  <div class="ag-page">
    <div class="ag-top">
      <div>
        <h1 class="ag-title">Anggaran</h1>
        <p class="ag-subtitle">
          Anggaran tiap unit mengikuti DRAUK. Bendahara membagi dana block grant ke unit, Manager Unit mengecek dana yang masuk, lalu unit
          memakainya untuk pengajuan.
        </p>
      </div>
      <div class="ag-actions">
        <label class="sr-only" for="ag-year">Tahun anggaran</label>
        <select id="ag-year" v-model.number="fiscalYear" class="form-input ag-year">
          <option v-for="y in years" :key="y" :value="y">DRAUK {{ y }}</option>
        </select>
        <router-link v-if="canSeeDocuments" to="/budgets/dokumen" class="pill-btn-soft">Dokumen dan Revisi</router-link>
      </div>
    </div>

    <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <!-- Ringkasan -->
    <section v-if="summary && summary.units.length" class="ag-kpis" aria-label="Ringkasan anggaran">
      <div>
        <span class="cell-sub">Pagu DRAUK {{ summary.fiscalYear }}</span>
        <strong>{{ formatRupiah(summary.totals.pagu) }}</strong>
        <span class="cell-sub">{{ summary.units.length }} unit</span>
      </div>
      <div>
        <span class="cell-sub">Dana block grant diterima</span>
        <strong>{{ formatRupiah(summary.totals.received) }}</strong>
        <span v-if="summary.totals.receivedUnchecked" class="cell-sub warn">+{{ formatRupiah(summary.totals.receivedUnchecked) }} menunggu dicek</span>
      </div>
      <div>
        <span class="cell-sub">Terpakai</span>
        <strong>{{ formatRupiah(summary.totals.committed + summary.totals.actual) }}</strong>
        <span class="cell-sub">ditambah {{ formatRupiah(summary.totals.reserved) }} dipesan</span>
      </div>
      <div class="focal">
        <span class="cell-sub">Dana unit tersedia</span>
        <strong>{{ formatRupiah(summary.totals.availableFunds) }}</strong>
        <span class="cell-sub">bisa dipakai untuk pengajuan</span>
      </div>
    </section>

    <!-- Dana block grant ke unit -->
    <BlockGrantAllocationPanel
      v-if="canSeeAllocation && master.businessUnits.length"
      :key="panelKey"
      :master="master"
      :open-for="allocateFor"
      @allocated="onPanelChanged"
    />

    <!-- DRAUK unit -->
    <section class="ag-card" aria-label="DRAUK unit">
      <div class="ag-card-head">
        <div>
          <h2 class="ag-card-title">DRAUK Unit {{ fiscalYear }}</h2>
          <p class="cell-sub">Pagu tiap unit dan sisa dananya. Klik unit untuk melihat rincian per pos.</p>
        </div>
      </div>

      <div v-if="loading" class="ag-empty">Memuat DRAUK...</div>
      <div v-else-if="!summary || summary.units.length === 0" class="ag-empty">
        <strong>Belum ada DRAUK {{ fiscalYear }}.</strong>
        <span v-if="canImport">Impor file DRAUK lewat tombol Impor DRAUK di bagian Dana Block Grant.</span>
        <span v-else>DRAUK diimpor oleh Bendahara.</span>
      </div>
      <table v-else class="clean-table">
        <thead>
          <tr>
            <th>Unit</th>
            <th class="col-num">Pagu DRAUK</th>
            <th class="col-num">Dana diterima</th>
            <th class="col-num">Dipesan</th>
            <th class="col-num">Terpakai</th>
            <th class="col-num">Dana tersedia</th>
            <th class="col-num">Sisa pagu</th>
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
                <div class="cell-sub sub-indent">{{ u.docNumber }} · {{ u.lines.length }} pos</div>
              </td>
              <td class="col-num">{{ formatRupiah(u.pagu) }}</td>
              <td class="col-num">
                {{ formatRupiah(u.received) }}
                <div v-if="u.receivedUnchecked" class="cell-sub warn">+{{ formatRupiah(u.receivedUnchecked) }} menunggu dicek</div>
              </td>
              <td class="col-num">{{ formatRupiah(u.reserved) }}</td>
              <td class="col-num">{{ formatRupiah(u.committed + u.actual) }}</td>
              <td class="col-num"><strong>{{ formatRupiah(u.availableFunds) }}</strong></td>
              <td class="col-num" :class="{ neg: u.remainingPagu < 0 }">{{ formatRupiah(u.remainingPagu) }}</td>
            </tr>
            <template v-if="expanded.has(u.budgetId)">
              <tr class="line-head">
                <td><span class="indent">Pos DRAUK</span></td>
                <td class="col-num">Pagu</td>
                <td></td>
                <td class="col-num">Dipesan</td>
                <td class="col-num">Terpakai</td>
                <td></td>
                <td class="col-num">Sisa pagu</td>
              </tr>
              <tr v-for="l in u.lines" :key="l.id" class="line-row" :class="{ zero: l.pagu === 0 }">
                <td>
                  <span class="indent">{{ l.description }}</span>
                  <div class="cell-sub sub-indent">{{ l.accountCode || 'Akun belum diisi' }}<template v-if="l.pagu === 0"> · harga belum diisi di DRAUK</template></div>
                </td>
                <td class="col-num">{{ formatRupiah(l.pagu) }}</td>
                <td></td>
                <td class="col-num">{{ formatRupiah(l.reserved) }}</td>
                <td class="col-num">{{ formatRupiah(l.committed + l.actual) }}</td>
                <td></td>
                <td class="col-num" :class="{ neg: l.remaining < 0 }">{{ formatRupiah(l.remaining) }}</td>
              </tr>
            </template>
          </template>
        </tbody>
      </table>
      <p v-if="summary && summary.units.length" class="hint-text">
        Dana tersedia: dana block grant yang sudah diterima unit, dikurangi yang terpakai dan dipesan pengajuan. Realisasi lengkap ada di menu
        <router-link to="/pengeluaran/laporan">Riwayat dan Laporan</router-link>.
      </p>
    </section>
  </div>
</template>

<style scoped>
.ag-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; padding-bottom: 28px; }
.ag-top { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 16px; }
.ag-top > div:first-child { flex: 1; min-width: 260px; }
.ag-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; color: #111827; letter-spacing: -0.025em; }
.ag-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; line-height: 1.45; max-width: 760px; }
.ag-actions { display: flex; gap: 8px; align-items: center; }
.ag-year { width: 150px; }
.ag-kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
.ag-kpis > div { display: flex; flex-direction: column; gap: 3px; padding: 14px 16px; border-radius: 12px; background: #fff; border: 1px solid #e5e7eb; }
.ag-kpis > div.focal { background: #f3f6fb; border-color: #d6e2f3; }
.ag-kpis strong { font-size: 18px; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.ag-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.ag-card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.ag-card-title { margin: 0; font-size: 16px; font-weight: 600; color: #111827; }
.ag-empty { padding: 28px; text-align: center; font-size: 13.5px; color: #6b7280; display: flex; flex-direction: column; gap: 4px; }
.ag-empty strong { color: #111827; font-weight: 600; }

.clean-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.clean-table th { text-align: left; font-weight: 500; color: #6b7280; font-size: 12px; padding: 9px 12px; border-bottom: 1px solid #eef0f3; background: #fafbfc; }
.clean-table td { padding: 10px 12px; border-bottom: 1px solid #f3f4f6; color: #111827; vertical-align: middle; }
.clean-table .col-num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.unit-row { cursor: pointer; }
.unit-row:hover td { background: #f9fafb; }
.line-head td { background: #fcfcfd; font-size: 11.5px; color: #6b7280; padding-top: 6px; padding-bottom: 6px; }
.line-row td { background: #fcfcfd; font-size: 13px; }
.line-row.zero td { color: #9ca3af; }
.indent { padding-left: 26px; display: inline-block; }
.sub-indent { padding-left: 26px; }
.expand-btn { width: 20px; height: 20px; border: none; background: none; color: #6b7280; cursor: pointer; margin-right: 6px; padding: 0; }
.neg { color: #b91c1c; }
.cell-sub { font-size: 12px; color: #6b7280; }
.cell-sub.warn { color: #92400e; }
.hint-text { margin: 0; font-size: 12.5px; color: #6b7280; line-height: 1.5; }
.hint-text a { color: #034693; }
.form-input { height: 38px; padding: 0 10px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 13.5px; color: #111827; background: #fff; outline: none; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.pill-btn-soft { height: 38px; padding: 0 14px; border-radius: 8px; border: 1px solid #e5e7eb; background: #fff; color: #111827; font-size: 13.5px; font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; text-decoration: none; }
.pill-btn-soft:hover { background: #f3f4f6; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
@media (max-width: 1100px) {
  .ag-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .clean-table { display: block; overflow-x: auto; }
}
</style>
