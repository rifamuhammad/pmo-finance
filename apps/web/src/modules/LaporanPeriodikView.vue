<script setup lang="ts">
/**
 * FIN-36 Laporan Periodik dan Target vs Realisasi.
 * Data dari GET /revenue/reports/periodic. Hanya data Final. Nominal diterima sebagai string desimal.
 * Target tampil di bulanan, triwulan, tahunan untuk pemegang revenuetarget:view. Manager Unit hanya unitnya sendiri.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { apiFetch, downloadApiBlob } from '../services/api';
import { useAuthStore } from '../stores/auth';
import { formatRupiah } from '../utils/format';

type Period = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'QUARTERLY' | 'YEARLY';
interface Amounts { eksternal: string; internalUt: string; total: string }
interface Achievement { eksternal: number | null; internalUt: number | null; total: number | null }
interface UnitRow extends Amounts {
  unitId: string;
  unitCode: string;
  unitName: string;
  count: number;
  target: Amounts | null;
  achievement: Achievement | null;
}
interface ReportData {
  period: Period;
  periodLabel: string;
  range: { from: string; to: string; label: string };
  showTarget: boolean;
  targetNote: string | null;
  rowGranularity: 'DAY' | 'MONTH';
  rows: Array<Amounts & { key: string; label: string; count: number }>;
  perUnit: UnitRow[];
  sources: Array<{ code: string; label: string; amount: string }>;
  totals: Amounts & { count: number; legacyCount: number; target: Amounts | null; achievement: Achievement | null };
}

const PERIODS: Array<{ code: Period; label: string }> = [
  { code: 'DAILY', label: 'Harian' },
  { code: 'WEEKLY', label: 'Mingguan' },
  { code: 'MONTHLY', label: 'Bulanan' },
  { code: 'QUARTERLY', label: 'Triwulan' },
  { code: 'YEARLY', label: 'Tahunan' },
];
const SOURCES = [
  { code: 'TRANSFER', label: 'Transfer' },
  { code: 'QRIS', label: 'QRIS' },
  { code: 'DEBIT', label: 'Debit' },
  { code: 'KREDIT', label: 'Kredit' },
  { code: 'TUNAI', label: 'Tunai' },
];

const auth = useAuthStore();
const isUnitScoped = computed(() => ['UNIT_MANAGER', 'STAFF_UNIT'].includes(auth.user?.roleCode || ''));

function localIso(d: Date): string {
  const off = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - off).toISOString().slice(0, 10);
}

const period = ref<Period>('MONTHLY');
const date = ref(localIso(new Date()));
const unitId = ref('');
const revenueType = ref('');
const source = ref('');
const units = ref<Array<{ id: string; code: string; name: string }>>([]);

const loading = ref(false);
const exporting = ref(false);
const errorMsg = ref('');
const data = ref<ReportData | null>(null);

const visibleSources = computed(() => (data.value?.sources ?? []).filter((s) => s.code !== 'LAINNYA' || Number(s.amount) !== 0));

function queryString(): string {
  const p = new URLSearchParams({ period: period.value, date: date.value });
  if (unitId.value && !isUnitScoped.value) p.set('businessUnitId', unitId.value);
  if (revenueType.value) p.set('revenueType', revenueType.value);
  if (source.value) p.set('source', source.value);
  return p.toString();
}

async function load() {
  if (!date.value) return;
  loading.value = true;
  errorMsg.value = '';
  try {
    data.value = (await apiFetch<ReportData>(`/revenue/reports/periodic?${queryString()}`)).data;
  } catch (err: any) {
    data.value = null;
    errorMsg.value = err.message || 'Gagal memuat laporan.';
  } finally {
    loading.value = false;
  }
}

async function exportXlsx() {
  if (!data.value) return;
  exporting.value = true;
  errorMsg.value = '';
  try {
    await downloadApiBlob(
      `/revenue/reports/periodic/export.xlsx?${queryString()}`,
      `laporan-pendapatan-${period.value.toLowerCase()}-${data.value.range.from}_${data.value.range.to}.xlsx`
    );
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengekspor laporan.';
  } finally {
    exporting.value = false;
  }
}

function money(v: string | undefined | null): string {
  const n = Number(v ?? 0);
  return n === 0 ? '-' : formatRupiah(n);
}

function percent(v: number | null | undefined): string {
  return v === null || v === undefined ? '-' : `${v.toFixed(1)}%`;
}

function pillClass(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'lp-pill-muted';
  if (v >= 100) return 'lp-pill-ok';
  if (v >= 80) return 'lp-pill-info';
  return 'lp-pill-warn';
}

/** Geser tanggal acuan satu periode ke belakang atau ke depan. */
function shift(step: number) {
  const d = new Date(`${date.value}T00:00:00`);
  if (period.value === 'DAILY') d.setDate(d.getDate() + step);
  else if (period.value === 'WEEKLY') d.setDate(d.getDate() + 7 * step);
  else if (period.value === 'MONTHLY') d.setMonth(d.getMonth() + step, 1);
  else if (period.value === 'QUARTERLY') d.setMonth(d.getMonth() + 3 * step, 1);
  else d.setFullYear(d.getFullYear() + step, 0, 1);
  date.value = localIso(d);
}

watch([period, date, unitId, revenueType, source], load);

onMounted(async () => {
  if (!isUnitScoped.value) {
    try {
      const res = await apiFetch<{ businessUnits: any[] }>('/master/overview');
      units.value = (res.data.businessUnits || []).filter((u: any) => u.isActive !== false && String(u.code || '').startsWith('BU-'));
    } catch {
      units.value = [];
    }
  }
  await load();
});
</script>

<template>
  <div class="lp-page">
    <header class="lp-head">
      <div>
        <h1 class="lp-title">Laporan Pendapatan Periodik</h1>
        <p class="lp-sub">
          Pendapatan harian berstatus Final per periode, dipisah Eksternal dan Internal UT. Target dibandingkan di laporan bulanan, triwulan, dan tahunan.
        </p>
      </div>
      <button type="button" class="btn btn-primary" :disabled="exporting || !data" @click="exportXlsx">
        {{ exporting ? 'Menyiapkan...' : 'Export .xlsx' }}
      </button>
    </header>

    <div class="lp-periods" role="tablist" aria-label="Periode laporan">
      <button
        v-for="p in PERIODS"
        :key="p.code"
        type="button"
        role="tab"
        class="lp-tab"
        :class="{ 'lp-tab-active': period === p.code }"
        :aria-selected="period === p.code"
        @click="period = p.code"
      >
        {{ p.label }}
      </button>
    </div>

    <div class="lp-filters">
      <label class="lp-field">
        <span>Tanggal acuan</span>
        <div class="lp-date">
          <button type="button" class="btn" aria-label="Periode sebelumnya" @click="shift(-1)">‹</button>
          <input v-model="date" type="date" class="input" min="2020-01-01" max="2035-12-31" />
          <button type="button" class="btn" aria-label="Periode berikutnya" @click="shift(1)">›</button>
        </div>
      </label>
      <label v-if="!isUnitScoped" class="lp-field">
        <span>Unit</span>
        <select v-model="unitId" class="input">
          <option value="">Semua unit</option>
          <option v-for="u in units" :key="u.id" :value="u.id">{{ u.code }} - {{ u.name }}</option>
        </select>
      </label>
      <label class="lp-field">
        <span>Jenis pendapatan</span>
        <select v-model="revenueType" class="input">
          <option value="">Semua jenis</option>
          <option value="EKSTERNAL">Eksternal</option>
          <option value="INTERNAL_UT">Internal UT</option>
        </select>
      </label>
      <label class="lp-field">
        <span>Sumber bayar</span>
        <select v-model="source" class="input">
          <option value="">Semua sumber</option>
          <option v-for="s in SOURCES" :key="s.code" :value="s.code">{{ s.label }}</option>
        </select>
      </label>
    </div>

    <div v-if="errorMsg" class="lp-alert" role="alert">{{ errorMsg }}</div>

    <template v-if="data">
      <p class="lp-range">
        <strong>{{ data.periodLabel }} · {{ data.range.label }}</strong>
        <span class="lp-muted"> ({{ data.range.from }} s.d. {{ data.range.to }})</span>
      </p>

      <section class="lp-cards" aria-label="Ringkasan">
        <div class="lp-card">
          <span class="lp-card-label">Eksternal</span>
          <strong class="lp-num">{{ money(data.totals.eksternal) }}</strong>
          <span v-if="data.totals.target" class="lp-card-sub">Target {{ money(data.totals.target.eksternal) }} · {{ percent(data.totals.achievement?.eksternal) }}</span>
        </div>
        <div class="lp-card">
          <span class="lp-card-label">Internal UT</span>
          <strong class="lp-num">{{ money(data.totals.internalUt) }}</strong>
          <span v-if="data.totals.target" class="lp-card-sub">Target {{ money(data.totals.target.internalUt) }} · {{ percent(data.totals.achievement?.internalUt) }}</span>
        </div>
        <div class="lp-card lp-card-total">
          <span class="lp-card-label">Total · {{ data.totals.count }} catatan Final</span>
          <strong class="lp-num">{{ money(data.totals.total) }}</strong>
          <span v-if="data.totals.target" class="lp-card-sub">Target {{ money(data.totals.target.total) }} · {{ percent(data.totals.achievement?.total) }}</span>
        </div>
      </section>
      <p v-if="data.targetNote" class="lp-note">{{ data.targetNote }}</p>
      <p v-if="data.totals.legacyCount > 0" class="lp-note">
        {{ data.totals.legacyCount }} catatan Buku Harian lama (sebelum rincian per sumber) dihitung ke satu sumber sesuai metode bayarnya.
      </p>
    </template>

    <div v-if="loading" class="lp-muted">Memuat laporan...</div>
    <template v-else-if="data">
      <h2 class="lp-h2">{{ data.showTarget ? 'Target vs realisasi per unit' : 'Realisasi per unit' }}</h2>
      <div class="lp-table-wrap">
        <table class="lp-table">
          <thead>
            <tr>
              <th>Unit</th>
              <th class="lp-num">Eksternal</th>
              <th class="lp-num">Internal UT</th>
              <th class="lp-num">Total</th>
              <th class="lp-num">Catatan</th>
              <template v-if="data.showTarget">
                <th class="lp-num">Target</th>
                <th class="lp-num">Capaian Eks</th>
                <th class="lp-num">Capaian Int UT</th>
                <th class="lp-num">Capaian Total</th>
              </template>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!data.perUnit.length">
              <td :colspan="data.showTarget ? 9 : 5" class="lp-muted">Tidak ada unit pada filter ini.</td>
            </tr>
            <tr v-for="u in data.perUnit" :key="u.unitId">
              <td>{{ u.unitCode }} · {{ u.unitName }}</td>
              <td class="lp-num">{{ money(u.eksternal) }}</td>
              <td class="lp-num">{{ money(u.internalUt) }}</td>
              <td class="lp-num"><strong>{{ money(u.total) }}</strong></td>
              <td class="lp-num">{{ u.count }}</td>
              <template v-if="data.showTarget">
                <td class="lp-num">{{ money(u.target?.total) }}</td>
                <td class="lp-num">{{ percent(u.achievement?.eksternal) }}</td>
                <td class="lp-num">{{ percent(u.achievement?.internalUt) }}</td>
                <td class="lp-num"><span class="lp-pill" :class="pillClass(u.achievement?.total)">{{ percent(u.achievement?.total) }}</span></td>
              </template>
            </tr>
          </tbody>
          <tfoot v-if="data.perUnit.length > 1">
            <tr>
              <th>Total</th>
              <th class="lp-num">{{ money(data.totals.eksternal) }}</th>
              <th class="lp-num">{{ money(data.totals.internalUt) }}</th>
              <th class="lp-num">{{ money(data.totals.total) }}</th>
              <th class="lp-num">{{ data.totals.count }}</th>
              <template v-if="data.showTarget">
                <th class="lp-num">{{ money(data.totals.target?.total) }}</th>
                <th class="lp-num">{{ percent(data.totals.achievement?.eksternal) }}</th>
                <th class="lp-num">{{ percent(data.totals.achievement?.internalUt) }}</th>
                <th class="lp-num">{{ percent(data.totals.achievement?.total) }}</th>
              </template>
            </tr>
          </tfoot>
        </table>
      </div>

      <h2 class="lp-h2">{{ data.rowGranularity === 'MONTH' ? 'Per bulan' : 'Per tanggal' }}</h2>
      <div class="lp-table-wrap">
        <table class="lp-table">
          <thead>
            <tr>
              <th>{{ data.rowGranularity === 'MONTH' ? 'Bulan' : 'Tanggal' }}</th>
              <th class="lp-num">Eksternal</th>
              <th class="lp-num">Internal UT</th>
              <th class="lp-num">Total</th>
              <th class="lp-num">Catatan</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in data.rows" :key="r.key" :class="{ 'lp-row-empty': r.count === 0 }">
              <td>{{ r.label }}</td>
              <td class="lp-num">{{ money(r.eksternal) }}</td>
              <td class="lp-num">{{ money(r.internalUt) }}</td>
              <td class="lp-num"><strong>{{ money(r.total) }}</strong></td>
              <td class="lp-num">{{ r.count || '-' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 class="lp-h2">Per sumber bayar</h2>
      <section class="lp-cards" aria-label="Total per sumber bayar">
        <div v-for="s in visibleSources" :key="s.code" class="lp-card">
          <span class="lp-card-label">{{ s.label }}</span>
          <strong class="lp-num">{{ money(s.amount) }}</strong>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.lp-page { display: flex; flex-direction: column; gap: 16px; padding: 4px 0 24px; }
.lp-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.lp-title { margin: 0; font-size: 1.35rem; }
.lp-sub { margin: 4px 0 0; color: #64748b; font-size: 0.9rem; max-width: 760px; }
.lp-periods { display: inline-flex; gap: 4px; padding: 4px; background: #f1f5f9; border-radius: 10px; align-self: flex-start; flex-wrap: wrap; }
.lp-tab { border: 0; background: transparent; padding: 6px 14px; border-radius: 8px; font-size: 0.86rem; color: #475569; cursor: pointer; }
.lp-tab-active { background: #fff; color: #0f172a; font-weight: 600; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08); }
.lp-filters { display: flex; flex-wrap: wrap; gap: 12px; }
.lp-field { display: flex; flex-direction: column; gap: 4px; font-size: 0.8rem; color: #475569; min-width: 160px; }
.lp-date { display: flex; gap: 4px; align-items: center; }
.lp-alert { padding: 10px 12px; border-radius: 8px; background: #fdecec; color: #9b1c1c; font-size: 0.88rem; }
.lp-range { margin: 0; font-size: 0.95rem; }
.lp-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 10px; }
.lp-card { display: flex; flex-direction: column; gap: 4px; padding: 12px; border: 1px solid #e2e8f0; border-radius: 10px; background: #fff; }
.lp-card-total { background: #f1f5f9; }
.lp-card-label { font-size: 0.78rem; color: #64748b; }
.lp-card-sub { font-size: 0.76rem; color: #64748b; }
.lp-note { margin: 0; font-size: 0.82rem; color: #64748b; }
.lp-h2 { margin: 8px 0 0; font-size: 1rem; }
.lp-table-wrap { overflow-x: auto; border: 1px solid #e2e8f0; border-radius: 10px; background: #fff; }
.lp-table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
.lp-table th, .lp-table td { padding: 8px 12px; border-bottom: 1px solid #f1f5f9; text-align: left; white-space: nowrap; }
.lp-table thead th { background: #f8fafc; color: #475569; font-weight: 600; }
.lp-table tfoot th { background: #f8fafc; }
.lp-row-empty td { color: #94a3b8; }
.lp-num { text-align: right !important; font-variant-numeric: tabular-nums; }
.lp-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; }
.lp-pill-ok { background: #e8f6ee; color: #14532d; }
.lp-pill-info { background: #e0edff; color: #1e3a8a; }
.lp-pill-warn { background: #fff4e5; color: #92400e; }
.lp-pill-muted { background: #f1f5f9; color: #64748b; }
.lp-muted { color: #64748b; font-size: 0.88rem; }
</style>
