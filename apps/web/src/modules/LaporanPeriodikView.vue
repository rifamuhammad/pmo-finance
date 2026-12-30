<script setup lang="ts">
/**
 * FIN-36 Laporan Periodik dan Target vs Realisasi.
 * Data dari GET /revenue/reports/periodic. Hanya data Final. Nominal diterima sebagai string desimal.
 * Target tampil di bulanan, triwulan, tahunan untuk pemegang revenuetarget:view. Manajer Unit hanya unitnya sendiri.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { apiFetch, downloadApiBlob } from '../services/api';
import { useAuthStore } from '../stores/auth';
import { formatRupiah, formatRupiahCompact } from '../utils/format';
import DxIcon from '../components/DxIcon.vue';
import { unitLook, achievementTone } from '../utils/revenueUnits';

type Period = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'QUARTERLY' | 'YEARLY';
/** adhoc: bagian dari eksternal untuk layanan di luar DRAUK/RAB. */
interface Amounts { eksternal: string; adhoc?: string; internalUt: string; total: string }
interface UnitRow extends Amounts {
  unitId: string;
  unitCode: string;
  unitName: string;
  count: number;
  /** Target satu angka per unit, tidak dipecah per jenis. */
  target: string | null;
  achievement: number | null;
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
  totals: Amounts & { count: number; legacyCount: number; target: string | null; achievement: number | null };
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

const SOURCE_ICON: Record<string, string> = { TRANSFER: 'transfer', QRIS: 'qr', DEBIT: 'card', KREDIT: 'card', TUNAI: 'cash' };
const SOURCE_TONE: Record<string, string> = { TRANSFER: '', QRIS: 'tone-info', DEBIT: 'tone-ok', KREDIT: 'tone-ok', TUNAI: 'tone-warn' };

/** Grafik per tanggal atau per bulan: batang bertumpuk Eksternal dan Internal UT. */
const showRows = ref(false);
watch(period, () => { showRows.value = false; });
const chart = computed(() => {
  const rows = data.value?.rows ?? [];
  const max = Math.max(1, ...rows.map((r) => Number(r.total) || 0));
  const byMonth = data.value?.rowGranularity === 'MONTH';
  return rows.map((r) => {
    const ek = Number(r.eksternal) || 0;
    const iu = Number(r.internalUt) || 0;
    return {
      key: r.key,
      tick: byMonth ? r.label.slice(0, 3) : String(Number(r.key.slice(8, 10))),
      title: `${r.label}: ${formatRupiah(ek + iu)} (${r.count} catatan)`,
      ekPct: (ek / max) * 100,
      iuPct: (iu / max) * 100,
    };
  });
});
const activeRows = computed(() => (data.value?.rows ?? []).filter((r) => r.count > 0));
const bestRow = computed(() => activeRows.value.reduce<(typeof activeRows.value)[number] | null>((b, r) => (!b || Number(r.total) > Number(b.total) ? r : b), null));
const typeSplit = computed(() => {
  const ek = Number(data.value?.totals.eksternal) || 0;
  const iu = Number(data.value?.totals.internalUt) || 0;
  const sum = ek + iu;
  return { ekPct: sum ? (ek / sum) * 100 : 0, iuPct: sum ? (iu / sum) * 100 : 0 };
});
const totalTone = computed(() => achievementTone(data.value?.totals.achievement));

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
  <div class="lp-page dx-fade-in">
    <header class="lp-head">
      <div>
        <h1 class="lp-title">Laporan Pendapatan Periodik</h1>
        <p class="lp-sub">Pendapatan Final per periode, dibanding target unit.</p>
      </div>
      <button type="button" class="btn btn-primary lp-export" :disabled="exporting || !data" @click="exportXlsx">
        <DxIcon name="download" :size="16" /> {{ exporting ? 'Menyiapkan...' : 'Export .xlsx' }}
      </button>
    </header>

    <section class="lp-toolbar">
      <div class="lp-seg" role="tablist" aria-label="Periode laporan">
        <button
          v-for="p in PERIODS"
          :key="p.code"
          type="button"
          role="tab"
          :class="{ on: period === p.code }"
          :aria-selected="period === p.code"
          @click="period = p.code"
        >
          {{ p.label }}
        </button>
      </div>
      <div class="lp-filters">
        <div class="lp-date">
          <button type="button" class="lp-nav" aria-label="Periode sebelumnya" @click="shift(-1)">‹</button>
          <input v-model="date" type="date" class="input" min="2020-01-01" max="2035-12-31" aria-label="Tanggal acuan" />
          <button type="button" class="lp-nav" aria-label="Periode berikutnya" @click="shift(1)">›</button>
        </div>
        <select v-if="!isUnitScoped" v-model="unitId" class="input" aria-label="Unit">
          <option value="">Semua unit</option>
          <option v-for="u in units" :key="u.id" :value="u.id" :title="u.name">{{ $unit(u) }}</option>
        </select>
        <select v-model="revenueType" class="input" aria-label="Jenis pendapatan">
          <option value="">Semua jenis</option>
          <option value="EKSTERNAL">Eksternal</option>
          <option value="INTERNAL_UT">Internal UT</option>
        </select>
        <select v-model="source" class="input" aria-label="Sumber bayar">
          <option value="">Semua sumber</option>
          <option v-for="s in SOURCES" :key="s.code" :value="s.code">{{ s.label }}</option>
        </select>
      </div>
    </section>

    <div v-if="errorMsg" class="lp-alert" role="alert">{{ errorMsg }}</div>

    <div v-if="loading && !data" class="kpi-metric-row" aria-hidden="true">
      <div v-for="i in 4" :key="i" class="dx-skel dx-skel-kpi"></div>
    </div>

    <template v-if="data">
      <p class="lp-range"><DxIcon name="calendar" :size="15" /> <strong>{{ data.range.label }}</strong></p>

      <section class="kpi-metric-row dx-stagger" aria-label="Ringkasan">
        <article class="dropx-kpi-card kpi-grad-navy">
          <div class="kpi-top-row"><span class="kpi-label">Total Realisasi</span><span class="kpi-icon-box"><DxIcon name="wallet" /></span></div>
          <strong class="kpi-value" :title="formatRupiah(data.totals.total)">{{ formatRupiahCompact(data.totals.total) }}</strong>
          <span class="kpi-foot"><strong>{{ data.totals.count }}</strong> catatan Final</span>
        </article>
        <article class="dropx-kpi-card kpi-grad-emerald">
          <div class="kpi-top-row"><span class="kpi-label">Capaian Target</span><span class="kpi-icon-box"><DxIcon name="target" /></span></div>
          <template v-if="data.totals.target != null">
            <strong class="kpi-value">{{ percent(data.totals.achievement) }}</strong>
            <div class="lp-kbar"><span :style="{ width: Math.min(100, data.totals.achievement ?? 0) + '%' }"></span></div>
            <span class="kpi-foot">dari target <strong>{{ formatRupiahCompact(data.totals.target) }}</strong> · {{ totalTone.label }}</span>
          </template>
          <template v-else>
            <strong class="kpi-value">-</strong>
            <span class="kpi-foot">{{ data.targetNote || 'Target ada di laporan bulanan, triwulan, dan tahunan' }}</span>
          </template>
        </article>
        <article class="dropx-kpi-card kpi-grad-ocean">
          <div class="kpi-top-row"><span class="kpi-label">Eksternal</span><span class="kpi-icon-box"><DxIcon name="users" /></span></div>
          <strong class="kpi-value" :title="formatRupiah(data.totals.eksternal)">{{ formatRupiahCompact(data.totals.eksternal) }}</strong>
          <span class="kpi-foot">
            {{ Math.round(typeSplit.ekPct) }}% dari total<template v-if="Number(data.totals.adhoc) > 0"> · termasuk Adhoc {{ formatRupiahCompact(data.totals.adhoc) }}</template>
          </span>
        </article>
        <article class="dropx-kpi-card kpi-grad-amber">
          <div class="kpi-top-row"><span class="kpi-label">Internal UT</span><span class="kpi-icon-box"><DxIcon name="landmark" /></span></div>
          <strong class="kpi-value" :title="formatRupiah(data.totals.internalUt)">{{ formatRupiahCompact(data.totals.internalUt) }}</strong>
          <span class="kpi-foot">{{ Math.round(typeSplit.iuPct) }}% dari total</span>
        </article>
      </section>
      <p v-if="data.totals.legacyCount > 0" class="lp-note">
        {{ data.totals.legacyCount }} catatan lama dihitung ke satu sumber sesuai metode bayarnya.
      </p>

      <section class="dx-card">
        <div class="dx-card-head">
          <h2 class="dx-card-title"><DxIcon name="target" /> {{ data.showTarget ? 'Capaian Target per Unit' : 'Realisasi per Unit' }}</h2>
        </div>
        <div class="dx-card-body">
          <div v-if="!data.perUnit.length" class="lp-empty">Tidak ada unit pada filter ini.</div>
          <div v-else class="lp-units">
            <div v-for="u in data.perUnit" :key="u.unitId" class="lp-unit">
              <div class="lp-unit-top">
                <span class="lp-unit-ico" :style="{ background: unitLook(u.unitCode).bg, color: unitLook(u.unitCode).color }"><DxIcon :name="unitLook(u.unitCode).icon" :size="18" /></span>
                <div class="lp-unit-name"><strong>{{ $unit(u.unitCode) }}</strong><small>{{ u.unitName }}</small></div>
                <span v-if="data.showTarget" class="lp-badge" :class="'tone-' + achievementTone(u.achievement).tone">{{ percent(u.achievement) }}</span>
              </div>
              <div class="lp-unit-val">
                <strong :title="formatRupiah(u.total)">{{ formatRupiahCompact(u.total) }}</strong>
                <span v-if="data.showTarget" :title="formatRupiah(u.target)">dari {{ formatRupiahCompact(u.target) }}</span>
              </div>
              <div v-if="data.showTarget" class="dx-progress-track"><div class="dx-progress-fill" :class="'tone-' + achievementTone(u.achievement).tone" :style="{ width: Math.min(100, u.achievement ?? 0) + '%' }"></div></div>
              <!-- Rincian per baris (label kiri, nilai kanan) supaya tetap rapi walau ada Adhoc. -->
              <div class="lp-unit-split">
                <div class="lp-split-row"><span><i class="dot ek"></i>Eksternal</span><strong :title="formatRupiah(u.eksternal)">{{ formatRupiahCompact(u.eksternal) }}</strong></div>
                <div v-if="Number(u.adhoc) > 0" class="lp-split-row lp-split-sub" title="Bagian dari Eksternal: layanan di luar DRAUK/RAB">
                  <span>termasuk Adhoc</span><strong :title="formatRupiah(u.adhoc)">{{ formatRupiahCompact(u.adhoc) }}</strong>
                </div>
                <div class="lp-split-row"><span><i class="dot iu"></i>Internal UT</span><strong :title="formatRupiah(u.internalUt)">{{ formatRupiahCompact(u.internalUt) }}</strong></div>
                <div class="lp-split-count">{{ u.count }} catatan</div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- Tren di kiri, Per Sumber Bayar ringkas di kanan. -->
      <div class="lp-trend-row">
      <section class="dx-card lp-trend-card">
        <div class="dx-card-head">
          <h2 class="dx-card-title"><DxIcon name="chart" /> {{ data.rowGranularity === 'MONTH' ? 'Tren per Bulan' : 'Tren per Tanggal' }}</h2>
          <button v-if="activeRows.length" type="button" class="dx-card-link" @click="showRows = !showRows">
            {{ showRows ? 'Sembunyikan tabel' : `Lihat tabel (${activeRows.length} ${data.rowGranularity === 'MONTH' ? 'bulan' : 'hari'} ada transaksi)` }}
          </button>
        </div>
        <p class="dx-card-sub">
          <span class="lp-legend"><i class="dot ek"></i>Eksternal</span>
          <span class="lp-legend"><i class="dot iu"></i>Internal UT</span>
          <template v-if="bestRow"> · Tertinggi {{ bestRow.label }} ({{ formatRupiahCompact(bestRow.total) }})</template>
        </p>
        <div class="dx-card-body">
          <div v-if="!activeRows.length" class="lp-empty">Belum ada pendapatan Final di periode ini.</div>
          <template v-else>
            <div class="lp-chart" :class="{ dense: chart.length > 16 }">
              <div v-for="c in chart" :key="c.key" class="lp-col" :title="c.title">
                <div class="lp-stack">
                  <span class="ek" :style="{ height: c.ekPct + '%' }"></span>
                  <span class="iu" :style="{ height: c.iuPct + '%' }"></span>
                </div>
                <small>{{ c.tick }}</small>
              </div>
            </div>
            <table v-if="showRows" class="lp-table">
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
                <tr v-for="r in activeRows" :key="r.key">
                  <td>{{ r.label }}</td>
                  <td class="lp-num">{{ money(r.eksternal) }}</td>
                  <td class="lp-num">{{ money(r.internalUt) }}</td>
                  <td class="lp-num"><strong>{{ money(r.total) }}</strong></td>
                  <td class="lp-num">{{ r.count }}</td>
                </tr>
              </tbody>
            </table>
          </template>
        </div>
      </section>

      <section class="dx-card lp-src-card">
        <div class="dx-card-head"><h2 class="dx-card-title"><DxIcon name="card" /> Per Sumber Bayar</h2></div>
        <ul class="lp-sources">
          <li v-for="s in visibleSources" :key="s.code" :class="{ 'lp-zero': !Number(s.amount) }">
            <span class="dx-stat-icon" :class="SOURCE_TONE[s.code] || ''"><DxIcon :name="SOURCE_ICON[s.code] || 'dots'" /></span>
            <span class="lp-src-label">{{ s.label }}</span>
            <strong class="lp-src-value" :title="formatRupiah(s.amount)">{{ formatRupiahCompact(s.amount) }}</strong>
          </li>
        </ul>
      </section>
      </div>
    </template>
  </div>
</template>

<style scoped src="../assets/dropx-kit.css"></style>
<style scoped>
.lp-page { display: flex; flex-direction: column; gap: 16px; padding: 4px 0 24px; }
.lp-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.lp-title { margin: 0; font-size: 20px; font-weight: 600; letter-spacing: -0.025em; color: #111827; }
.lp-sub { margin: 4px 0 0; color: #6b7280; font-size: 13px; }
.lp-export { display: inline-flex; align-items: center; gap: 6px; }
.lp-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
.lp-seg { display: inline-flex; gap: 4px; padding: 4px; background: #eef1f6; border-radius: 10px; flex-wrap: wrap; }
.lp-seg button { height: 32px; padding: 0 14px; border: none; border-radius: 7px; background: transparent; color: #4b5563; font: 500 13px inherit; cursor: pointer; }
.lp-seg button.on { background: #034693; color: #fff; }
.lp-filters { display: flex; flex-wrap: nowrap; gap: 8px; align-items: center; min-width: 0; }
/* Satu deret dengan tanggal: timpa lebar 100% dan tinggi 44px dari .input global. */
.lp-filters .input { width: auto; min-height: 38px; height: 38px; padding-top: 6px; padding-bottom: 6px; font-size: 13px; }
.lp-filters select.input { flex: 0 1 auto; min-width: 0; max-width: 200px; }
.lp-filters input[type='date'].input { width: 150px; }
.lp-date { display: flex; gap: 4px; align-items: center; }
.lp-nav { width: 34px; height: 38px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; color: #374151; font-size: 18px; cursor: pointer; }
.lp-nav:hover { background: #f3f4f6; }
.lp-alert { padding: 10px 12px; border-radius: 8px; background: #fef2f2; color: #b91c1c; font-size: 13px; }
.lp-range { margin: 0; display: flex; align-items: center; gap: 6px; font-size: 14px; color: #0b2144; }
.lp-note { margin: -6px 0 0; font-size: 12px; color: #6b7280; }
.lp-kbar { position: relative; z-index: 1; height: 6px; border-radius: 999px; background: rgba(255, 255, 255, 0.25); overflow: hidden; margin-top: 4px; }
.lp-kbar span { display: block; height: 100%; border-radius: 999px; background: #fff; }

.lp-units { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; }
.lp-unit { border: 1px solid #f0f2f5; border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 10px; background: #fcfcfd; }
.lp-unit-top { display: flex; align-items: center; gap: 10px; }
.lp-unit-ico { width: 36px; height: 36px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
.lp-unit-name { display: flex; flex-direction: column; min-width: 0; flex: 1; line-height: 1.25; }
.lp-unit-name strong { font-size: 13px; }
.lp-unit-name small { font-size: 11.5px; color: #6b7280; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lp-unit-val { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
.lp-unit-val strong { font-size: 18px; font-weight: 700; letter-spacing: -0.02em; color: #111827; font-variant-numeric: tabular-nums; }
.lp-unit-val span { font-size: 12px; color: #6b7280; }
.lp-unit-split { display: flex; flex-direction: column; gap: 3px; font-size: 11.5px; color: #4b5563; margin-top: auto; }
.lp-split-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.lp-split-row strong { font-weight: 600; color: #374151; font-variant-numeric: tabular-nums; white-space: nowrap; }
.lp-split-sub { padding-left: 13px; color: #92400e; }
.lp-split-sub strong { color: #92400e; font-weight: 500; }
.lp-split-count { color: #9ca3af; margin-top: 2px; }
.lp-badge { padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; }
.lp-badge.tone-ok { background: #ecfdf5; color: #047857; }
.lp-badge.tone-info { background: #eff6ff; color: #034693; }
.lp-badge.tone-warn { background: #fffbeb; color: #b45309; }
.lp-badge.tone-bad { background: #fef2f2; color: #dc2626; }
.lp-badge.tone-muted { background: #f3f4f6; color: #6b7280; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 3px; margin-right: 5px; }
.dot.ek { background: #034693; }
.dot.iu { background: #7c3aed; }
.lp-legend { margin-right: 12px; }
.lp-muted-sm { color: #9ca3af; }

.lp-chart { display: flex; gap: 6px; flex: 1; min-height: 190px; align-items: stretch; border-bottom: 1px solid #e5e7eb; }
.lp-chart.dense { gap: 3px; }
.lp-col { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: center; gap: 4px; }
.lp-stack { flex: 1; width: 72%; display: flex; flex-direction: column-reverse; justify-content: flex-start; }
.lp-chart.dense .lp-stack { width: 86%; }
.lp-stack span { display: block; width: 100%; border-radius: 3px 3px 0 0; transition: height 0.4s ease-out; }
.lp-stack .ek { background: #034693; }
.lp-stack .iu { background: #7c3aed; }
.lp-col small { font-size: 10.5px; color: #9ca3af; height: 14px; }
.lp-col:hover .lp-stack { filter: brightness(1.15); }

.lp-table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 14px; }
.lp-table th, .lp-table td { padding: 9px 12px; border-bottom: 1px solid #f3f4f6; text-align: left; }
.lp-table thead th { background: #fafafa; color: #6b7280; font-weight: 500; font-size: 12px; }
.lp-num { text-align: right !important; font-variant-numeric: tabular-nums; }
/* Kartu tren setinggi kartu Per Sumber Bayar: grafik ikut memanjang mengisi sisa tinggi. */
.lp-trend-row { display: grid; grid-template-columns: minmax(0, 1fr) 260px; gap: 16px; align-items: stretch; }
.lp-trend-card { min-width: 0; display: flex; flex-direction: column; }
.lp-trend-card > .dx-card-body { flex: 1; display: flex; flex-direction: column; }
.lp-sources { list-style: none; margin: 0; padding: 0 16px 14px; display: flex; flex-direction: column; gap: 4px; }
.lp-sources li { display: flex; align-items: center; gap: 10px; padding: 8px 0; border-bottom: 1px solid #f1f5f9; }
.lp-sources li:last-child { border-bottom: none; }
.lp-sources .dx-stat-icon { width: 32px; height: 32px; flex: none; }
.lp-src-label { flex: 1; font-size: 13px; color: #4b5563; }
.lp-src-value { font-size: 14px; font-weight: 600; color: #111827; white-space: nowrap; }
@media (max-width: 980px) {
  .lp-trend-row { grid-template-columns: 1fr; }
}
.lp-zero { opacity: 0.55; }
.lp-empty { padding: 18px; text-align: center; color: #9ca3af; font-size: 13px; }
@media (max-width: 680px) {
  .lp-filters { flex-wrap: wrap; }
  .lp-filters select.input { flex: 1 1 140px; max-width: none; }
  .lp-col small { font-size: 9px; }
}
</style>
