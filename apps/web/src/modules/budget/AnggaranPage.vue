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
/** Halaman ini dipakai dua menu sidebar: Ringkasan DRAUK (/budgets) dan Alokasi Dana (/budgets/alokasi). */
const isAlokasi = computed(() => route.meta.view === 'alokasi');
const canImport = computed(() => auth.hasPermission('allocation:create'));
const canSeeAllocation = computed(() => auth.hasPermission('allocation:view'));

const thisYear = new Date().getFullYear();
const fiscalYear = ref(thisYear);
const summary = ref<Summary | null>(null);
const master = ref<{ businessUnits: { id: string; code: string; name: string }[] }>({ businessUnits: [] });
const loading = ref(true);
const errorMsg = ref('');
const notice = ref('');
const expanded = ref<Set<string>>(new Set());
const unitFilter = ref('');
const panelKey = ref(0);

const years = computed(() => [...new Set([thisYear + 1, thisYear, ...(summary.value?.yearsWithDrauk ?? [])])].sort((a, b) => b - a));
const isSingleUnit = computed(() => summary.value?.units.length === 1);
const shownUnits = computed(() => (summary.value?.units ?? []).filter((u) => !unitFilter.value || u.businessUnit.id === unitFilter.value));
const shortCode = (code: string) => code.replace('BU-', '');
const usedPct = (u: { pagu: number; committed: number; actual: number }) => (u.pagu > 0 ? ((u.committed + u.actual) / u.pagu) * 100 : 0);
const receivedPct = (u: { pagu: number; received: number }) => (u.pagu > 0 ? (u.received / u.pagu) * 100 : 0);
const usedTone = (pct: number) => (pct > 100 ? 'tone-bad' : pct >= 85 ? 'tone-warn' : '');
const formatPct = (pct: number) => `${pct.toLocaleString('id-ID', { maximumFractionDigits: 1 })}%`;
const totalsShown = computed(() =>
  shownUnits.value.reduce(
    (t, u) => ({ pagu: t.pagu + u.pagu, received: t.received + u.received, committed: t.committed + u.committed, actual: t.actual + u.actual }),
    { pagu: 0, received: 0, committed: 0, actual: 0 },
  ),
);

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

watch(fiscalYear, () => {
  unitFilter.value = '';
  load();
});
onMounted(async () => {
  await load();
  // Tahun berjalan belum punya DRAUK: tampilkan tahun DRAUK terbaru.
  const latest = summary.value?.yearsWithDrauk?.[0];
  if (summary.value && summary.value.units.length === 0 && latest && latest !== fiscalYear.value) fiscalYear.value = latest;
  if (isSingleUnit.value && summary.value) expanded.value = new Set([summary.value.units[0].budgetId]);
});
</script>

<template>
  <div class="poital-anggaran">
    <div class="rev-top-bar">
      <div>
        <h1 class="rev-title">{{ isAlokasi ? 'Alokasi Dana' : 'Ringkasan DRAUK' }}</h1>
        <p v-if="isAlokasi" class="rev-subtitle">
          Bendahara mengimpor DRAUK dan membagi dana block grant tiap triwulan ke unit. Manager Unit mengecek dana yang masuk ke unitnya.
        </p>
        <p v-else class="rev-subtitle">
          Pagu tiap unit mengikuti DRAUK. Di sini terlihat dana yang sudah diterima unit, yang terpakai, dan sisanya.
        </p>
      </div>
      <div v-if="!isAlokasi" class="rev-top-actions">
        <select v-model.number="fiscalYear" class="pill-month-input" aria-label="Tahun anggaran">
          <option v-for="y in years" :key="y" :value="y">DRAUK {{ y }}</option>
        </select>
      </div>
    </div>

    <AlertBanner v-if="isAlokasi && notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />
    <AlertBanner v-if="isAlokasi && errorMsg" variant="danger" title="Perhatian" :message="errorMsg" @dismiss="errorMsg = ''" />
    <BlockGrantAllocationPanel
      v-if="isAlokasi && canSeeAllocation && master.businessUnits.length"
      :key="panelKey"
      :master="master"
      :open-for="allocateFor"
      @allocated="onPanelChanged"
    />

    <template v-if="!isAlokasi">
    <div v-if="summary && summary.units.length > 1" class="unit-filter-bar">
      <div class="unit-filter-row" role="tablist" aria-label="Filter unit bisnis">
        <button type="button" class="unit-pill" :class="{ active: unitFilter === '' }" @click="unitFilter = ''">Semua Unit</button>
        <button
          v-for="u in summary.units"
          :key="u.businessUnit.id"
          type="button"
          class="unit-pill"
          :class="{ active: unitFilter === u.businessUnit.id }"
          @click="unitFilter = u.businessUnit.id"
        >
          {{ shortCode(u.businessUnit.code) }}
        </button>
      </div>
    </div>

    <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Perhatian" :message="errorMsg" @dismiss="errorMsg = ''" />

    <div v-if="loading && !summary" class="kpi-metric-row" aria-hidden="true">
      <div v-for="i in 4" :key="i" class="dx-skel dx-skel-kpi"></div>
    </div>

    <section v-if="summary && summary.units.length" class="kpi-metric-row dx-stagger" aria-label="Ringkasan anggaran">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Pagu DRAUK {{ summary.fiscalYear }}</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg></span>
        </div>
        <strong class="kpi-value money">{{ formatRupiah(summary.totals.pagu) }}</strong>
        <span class="kpi-foot">{{ summary.units.length }} unit bisnis</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Dana Block Grant Diterima</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 21h18"/><path d="M3 10h18"/><path d="M5 6l7-3 7 3"/><path d="M6 10v11"/><path d="M18 10v11"/></svg></span>
        </div>
        <strong class="kpi-value money">{{ formatRupiah(summary.totals.received) }}</strong>
        <span class="kpi-foot">
          {{ summary.totals.receivedUnchecked ? `${formatRupiah(summary.totals.receivedUnchecked)} menunggu dicek unit` : 'Semua dana sudah dicek unit' }}
        </span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Terpakai</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/></svg></span>
        </div>
        <strong class="kpi-value money">{{ formatRupiah(summary.totals.committed + summary.totals.actual) }}</strong>
        <span class="kpi-foot">{{ formatRupiah(summary.totals.reserved) }} masih dipesan pengajuan</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Dana Unit Tersedia</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="2" y="6" width="20" height="14" rx="2"/><path d="M16 13h2"/><path d="M2 10h20"/></svg></span>
        </div>
        <strong class="kpi-value money">{{ formatRupiah(summary.totals.availableFunds) }}</strong>
        <span class="kpi-foot">Bisa dipakai untuk pengajuan</span>
      </article>
    </section>

    <section v-if="!loading && shownUnits.length" class="dx-grid-2 dx-fade-in" aria-label="Serapan per unit">
      <article class="dx-card">
        <div class="dx-card-head">
          <h2 class="dx-card-title">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9"/><path d="M21 3v6h-6"/></svg>
            Serapan Pagu per Unit
          </h2>
          <span class="dx-progress-val">{{ formatPct(usedPct(totalsShown)) }} dari pagu</span>
        </div>
        <div class="dx-card-body">
          <div class="dx-progress-list">
            <div v-for="u in shownUnits" :key="u.budgetId">
              <div class="dx-progress-top">
                <span class="dx-progress-name">{{ u.businessUnit.name }}</span>
                <span class="dx-progress-val">{{ formatPct(usedPct(u)) }}</span>
              </div>
              <div class="dx-progress-track" role="progressbar" :aria-label="`Serapan ${u.businessUnit.name}`" :aria-valuenow="Math.round(usedPct(u))" aria-valuemin="0" aria-valuemax="100">
                <div class="dx-progress-fill" :class="usedTone(usedPct(u))" :style="{ width: `${Math.min(100, usedPct(u))}%` }"></div>
              </div>
              <div class="dx-progress-note">{{ formatRupiah(u.committed + u.actual) }} terpakai dari {{ formatRupiah(u.pagu) }}</div>
            </div>
          </div>
        </div>
      </article>
      <article class="dx-card">
        <div class="dx-card-head">
          <h2 class="dx-card-title">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 21h18"/><path d="M3 10h18"/><path d="M5 6l7-3 7 3"/><path d="M6 10v11"/><path d="M18 10v11"/></svg>
            Dana Block Grant Diterima
          </h2>
          <span class="dx-progress-val">{{ formatPct(receivedPct(totalsShown)) }} dari pagu</span>
        </div>
        <div class="dx-card-body">
          <div class="dx-progress-list">
            <div v-for="u in shownUnits" :key="u.budgetId">
              <div class="dx-progress-top">
                <span class="dx-progress-name">{{ u.businessUnit.name }}</span>
                <span class="dx-progress-val">{{ formatPct(receivedPct(u)) }}</span>
              </div>
              <div class="dx-progress-track" role="progressbar" :aria-label="`Dana diterima ${u.businessUnit.name}`" :aria-valuenow="Math.round(receivedPct(u))" aria-valuemin="0" aria-valuemax="100">
                <div class="dx-progress-fill tone-ok" :style="{ width: `${Math.min(100, receivedPct(u))}%` }"></div>
              </div>
              <div class="dx-progress-note">
                {{ formatRupiah(u.received) }} diterima · {{ formatRupiah(u.availableFunds) }} tersedia
              </div>
            </div>
          </div>
        </div>
      </article>
    </section>

    <section v-if="loading" class="poital-card" aria-busy="true" aria-label="Memuat anggaran">
      <div class="dx-skel-table">
        <div v-for="i in 5" :key="i" class="dx-skel-row"><span class="dx-skel"></span><span class="dx-skel"></span><span class="dx-skel"></span><span class="dx-skel"></span></div>
      </div>
    </section>

    <section v-else class="poital-card">
      <div class="card-head-row">
        <div>
          <h2 class="card-title">DRAUK per Unit · {{ fiscalYear }}</h2>
          <span class="card-sub">Pagu, dana yang sudah diterima, dan sisa tiap unit. Klik unit untuk melihat rincian per pos.</span>
        </div>
      </div>
      <div class="table-wrap">
        <table class="clean-table">
          <thead>
            <tr>
              <th>Unit Bisnis</th>
              <th class="col-num">Pagu DRAUK</th>
              <th class="col-num">Dana Diterima</th>
              <th class="col-num">Dipesan</th>
              <th class="col-num">Terpakai</th>
              <th class="col-num">Dana Tersedia</th>
              <th class="col-num">Sisa Pagu</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!shownUnits.length">
              <td colspan="7" class="empty-cell">
                Belum ada DRAUK {{ fiscalYear }}.
                {{ canImport ? 'Impor file DRAUK lewat menu Anggaran, Alokasi Dana.' : 'DRAUK diimpor oleh Bendahara.' }}
              </td>
            </tr>
            <template v-for="u in shownUnits" :key="u.budgetId">
              <tr class="unit-row" :aria-expanded="expanded.has(u.budgetId)" @click="toggle(u.budgetId)">
                <td>
                  <div class="unit-cell">
                    <span class="expand-caret" :class="{ open: expanded.has(u.budgetId) }" aria-hidden="true">›</span>
                    <div>
                      <strong>{{ u.businessUnit.name }}</strong>
                      <span class="unit-mini-tag">{{ shortCode(u.businessUnit.code) }}</span>
                      <div class="cell-sub">{{ u.docNumber }} · {{ u.lines.length }} pos</div>
                    </div>
                  </div>
                </td>
                <td class="col-num money">{{ formatRupiah(u.pagu) }}</td>
                <td class="col-num">
                  <strong class="money">{{ formatRupiah(u.received) }}</strong>
                  <div v-if="u.receivedUnchecked" class="cell-sub text-warn">+{{ formatRupiah(u.receivedUnchecked) }} menunggu dicek</div>
                </td>
                <td class="col-num money">{{ formatRupiah(u.reserved) }}</td>
                <td class="col-num money">{{ formatRupiah(u.committed + u.actual) }}</td>
                <td class="col-num"><strong class="money text-pos">{{ formatRupiah(u.availableFunds) }}</strong></td>
                <td class="col-num money" :class="{ 'text-neg': u.remainingPagu < 0 }">{{ formatRupiah(u.remainingPagu) }}</td>
              </tr>
              <template v-if="expanded.has(u.budgetId)">
                <tr v-for="l in u.lines" :key="l.id" class="line-row">
                  <td>
                    <div class="caret-indent">{{ l.description }}</div>
                    <div class="cell-sub caret-indent">
                      {{ l.accountCode || 'Akun belum diisi' }}<template v-if="l.pagu === 0"> · harga belum diisi di DRAUK</template>
                    </div>
                  </td>
                  <td class="col-num money">{{ formatRupiah(l.pagu) }}</td>
                  <td></td>
                  <td class="col-num money">{{ formatRupiah(l.reserved) }}</td>
                  <td class="col-num money">{{ formatRupiah(l.committed + l.actual) }}</td>
                  <td></td>
                  <td class="col-num money" :class="{ 'text-neg': l.remaining < 0 }">{{ formatRupiah(l.remaining) }}</td>
                </tr>
              </template>
            </template>
            <tr v-if="summary && shownUnits.length > 1" class="total-row">
              <td>Total {{ shownUnits.length }} unit</td>
              <td class="col-num money">{{ formatRupiah(summary.totals.pagu) }}</td>
              <td class="col-num money">{{ formatRupiah(summary.totals.received) }}</td>
              <td class="col-num money">{{ formatRupiah(summary.totals.reserved) }}</td>
              <td class="col-num money">{{ formatRupiah(summary.totals.committed + summary.totals.actual) }}</td>
              <td class="col-num money text-pos">{{ formatRupiah(summary.totals.availableFunds) }}</td>
              <td class="col-num money">{{ formatRupiah(summary.totals.remainingPagu) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="shownUnits.length" class="card-note">
        Dana tersedia dihitung dari dana block grant yang sudah diterima unit, dikurangi yang terpakai dan yang masih dipesan pengajuan.
        Realisasi lengkap ada di <router-link to="/pengeluaran/laporan">Riwayat dan Laporan</router-link>.
      </p>
    </section>
    </template>
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.poital-anggaran {
  width: 100%;
  max-width: 1440px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding-bottom: 28px;
}

.rev-top-bar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 16px;
}

.rev-top-bar > div:first-child {
  flex: 1;
  min-width: 240px;
}

.rev-title {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
  font-weight: 600;
  color: #111827;
  letter-spacing: -0.025em;
}

.rev-subtitle {
  margin: 2px 0 0;
  font-size: 14px;
  color: #6b7280;
  line-height: 1.45;
  max-width: 560px;
}

.rev-top-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  flex-shrink: 0;
}

.pill-month-input,
.pill-search-input {
  height: 36px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #111827;
  font-size: 13.5px;
  font-weight: 400;
  outline: none;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
.pill-month-input:focus,
.pill-search-input:focus {
  border-color: #034693;
  box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2);
}

.pill-search-input {
  min-width: 240px;
}

.pill-btn-navy,
.pill-btn-soft {
  height: 36px;
  padding: 0 15px;
  border-radius: 8px;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid transparent;
  transition: background 140ms ease, border-color 140ms ease;
}

.pill-btn-navy {
  background: #034693;
  border-color: #034693;
  color: #ffffff;
}
.pill-btn-navy:hover:not(:disabled) {
  background: #023470;
}

.pill-btn-soft {
  background: #ffffff;
  color: #111827;
  border-color: #e5e7eb;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
.pill-btn-soft:hover:not(:disabled) {
  background: #f3f4f6;
}

.unit-filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.unit-filter-row,
.recon-toggle-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.unit-pill,
.recon-pill {
  height: 30px;
  padding: 0 11px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: #6b7280;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}
.unit-pill:hover:not(.active),
.recon-pill:hover:not(.active) {
  background: #f3f4f6;
  color: #111827;
}

.unit-pill.active,
.recon-pill.active {
  background: #034693;
  color: #ffffff;
}


.rev-tab-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  border-bottom: 1px solid #e5e7eb;
  padding-bottom: 6px;
}

.tab-pills {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: -7px;
}

.tab-pill {
  padding: 8px 12px 10px;
  border-radius: 6px 6px 0 0;
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: #6b7280;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  transition: color 140ms ease, border-color 140ms ease;
}

.tab-pill:hover {
  color: #111827;
}

.tab-pill.active {
  color: #034693;
  border-bottom-color: #034693;
  font-weight: 600;
}

.rev-stack {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.split-2-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 16px;
}

.poital-card {
  background: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 20px;
  box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05);
}

.card-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 14px;
}

.card-title {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: -0.015em;
  color: #111827;
}

.card-sub {
  font-size: 13px;
  font-weight: 400;
  color: #6b7280;
}

.table-wrap {
  width: 100%;
  overflow-x: auto;
}

.clean-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;
}

.clean-table.compact {
  font-size: 13px;
}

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
  padding: 12px 12px;
  color: #111827;
  font-weight: 400;
  border-bottom: 1px solid #f3f4f6;
  vertical-align: middle;
}

.clean-table tbody tr:hover td {
  background: rgba(249, 250, 251, 0.85);
}

.col-num {
  text-align: right !important;
  white-space: nowrap;
}

.empty-cell {
  text-align: center;
  padding: 32px !important;
  color: #6b7280;
}

.mono-code {
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-feature-settings: 'tnum' 1;
  font-size: 13px;
  font-weight: 500;
  letter-spacing: -0.005em;
  color: #034693;
}

.cell-sub {
  font-size: 12px;
  color: #6b7280;
  margin-top: 2px;
}

.unit-mini-tag {
  display: inline-block;
  margin-left: 6px;
  padding: 1px 7px;
  border-radius: 9999px;
  background: #f3f4f6;
  color: #4b5563;
  font-size: 11px;
  font-weight: 500;
}

.text-pos {
  color: #059669;
}


.tag-pill {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 2px 10px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  border: none;
}
.tag-pill.ok { background: rgba(16, 185, 129, 0.12); color: #059669; }
.tag-pill.warn { background: rgba(245, 158, 11, 0.14); color: #d97706; }
.tag-pill.info { background: rgba(59, 130, 246, 0.12); color: #2563eb; }
.tag-pill.muted { background: #f3f4f6; color: #4b5563; }
.tag-pill.danger { background: rgba(239, 68, 68, 0.12); color: #dc2626; }

.text-pos { color: #059669; }
.text-warn { color: #d97706; }
.text-neg { color: #dc2626; }
a.pill-btn-soft { text-decoration: none; display: inline-flex; align-items: center; }
.clean-table th:first-child,
.clean-table td:first-child { min-width: 260px; }
.clean-table .col-num { white-space: nowrap; }
.unit-row { cursor: pointer; }
.expand-caret { display: inline-block; width: 16px; margin-right: 6px; color: #9ca3af; font-size: 15px; transition: transform 0.15s ease; }
.expand-caret.open { transform: rotate(90deg); }
.caret-indent { padding-left: 22px; }
.unit-cell { display: flex; align-items: flex-start; gap: 6px; }
.unit-cell .expand-caret { margin-right: 0; margin-top: 1px; flex-shrink: 0; }
.line-row td { background: #fafafa; font-size: 13px; }
.total-row td { background: #fafafa; font-weight: 600; }
.card-note { margin: 12px 0 0; font-size: 12.5px; color: #6b7280; line-height: 1.5; }
.card-note a { color: #034693; font-weight: 500; }

@media (max-width: 1120px) {
  .kpi-metric-row {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .aging-kpi-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .split-2-grid {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 680px) {
  .kpi-metric-row,
  .aging-kpi-grid {
    grid-template-columns: 1fr;
  }
}
</style>
