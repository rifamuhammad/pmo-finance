<script setup lang="ts">
/**
 * FIN-31 Rekap Pembayaran per tanggal dan per sumber bayar (Bendahara).
 * Data dari GET /revenue/recap/daily-sources. Nominal diterima sebagai string desimal.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { apiFetch, downloadApiBlob } from '../services/api';
import { formatRupiah } from '../utils/format';

type Scope = 'SUBMITTED' | 'FINAL' | 'ALL';
interface SourceCol { code: string; label: string }
interface RecapRow { date: string; perSource: Record<string, string>; total: string; count: number }
interface UnitRow { unitCode: string; unitName: string; perSource: Record<string, string>; total: string; count: number }
interface RecapData {
  range: { from: string; to: string };
  sources: SourceCol[];
  rows: RecapRow[];
  perUnit: UnitRow[];
  totals: { perSource: Record<string, string>; total: string; count: number; legacyCount: number };
}

function localIso(d: Date): string {
  const off = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - off).toISOString().slice(0, 10);
}
const today = new Date();
const from = ref(localIso(new Date(today.getFullYear(), today.getMonth(), 1)));
const to = ref(localIso(today));
const scope = ref<Scope>('SUBMITTED');
const unitId = ref('');
const units = ref<Array<{ id: string; code: string; name: string }>>([]);

const loading = ref(false);
const exporting = ref(false);
const errorMsg = ref('');
const data = ref<RecapData | null>(null);

const SCOPE_LABEL: Record<Scope, string> = {
  SUBMITTED: 'Sudah dikirim unit',
  FINAL: 'Final saja',
  ALL: 'Termasuk Draft',
};

/** Kolom Lainnya hanya muncul kalau ada nominalnya (data Buku Harian lama dengan metode lain). */
const visibleSources = computed(() =>
  (data.value?.sources ?? []).filter((s) => s.code !== 'LAINNYA' || Number(data.value?.totals.perSource.LAINNYA ?? 0) !== 0)
);

function queryString(): string {
  const p = new URLSearchParams({ from: from.value, to: to.value, scope: scope.value });
  if (unitId.value) p.set('businessUnitId', unitId.value);
  return p.toString();
}

async function load() {
  if (!from.value || !to.value) return;
  loading.value = true;
  errorMsg.value = '';
  try {
    data.value = (await apiFetch<RecapData>(`/revenue/recap/daily-sources?${queryString()}`)).data;
  } catch (err: any) {
    data.value = null;
    errorMsg.value = err.message || 'Gagal memuat rekap.';
  } finally {
    loading.value = false;
  }
}

async function exportXlsx() {
  exporting.value = true;
  errorMsg.value = '';
  try {
    await downloadApiBlob(`/revenue/recap/daily-sources/export.xlsx?${queryString()}`, `rekap-sumber-bayar-${from.value}_${to.value}.xlsx`);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengekspor rekap.';
  } finally {
    exporting.value = false;
  }
}

function money(v: string | undefined): string {
  const n = Number(v ?? 0);
  return n === 0 ? '-' : formatRupiah(n);
}

function formatDate(iso: string): string {
  return new Date(`${iso}T00:00:00`).toLocaleDateString('id-ID', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
}

watch([from, to, scope, unitId], load);

onMounted(async () => {
  try {
    const res = await apiFetch<{ businessUnits: any[] }>('/master/overview');
    units.value = (res.data.businessUnits || []).filter((u: any) => u.isActive !== false && String(u.code || '').startsWith('BU-'));
  } catch {
    units.value = [];
  }
  await load();
});
</script>

<template>
  <div class="rk-page">
    <header class="rk-head">
      <div>
        <h1 class="rk-title">Rekap per Sumber Bayar</h1>
        <p class="rk-sub">Total pendapatan harian per tanggal dan per sumber bayar, untuk dicocokkan dengan mutasi rekening.</p>
      </div>
      <button type="button" class="btn btn-primary" :disabled="exporting || !data" @click="exportXlsx">
        {{ exporting ? 'Menyiapkan...' : 'Export .xlsx' }}
      </button>
    </header>

    <div class="rk-filters">
      <label class="rk-field">
        <span>Dari</span>
        <input v-model="from" type="date" class="input" :max="to" />
      </label>
      <label class="rk-field">
        <span>Sampai</span>
        <input v-model="to" type="date" class="input" :min="from" />
      </label>
      <label class="rk-field">
        <span>Unit</span>
        <select v-model="unitId" class="input">
          <option value="">Semua unit</option>
          <option v-for="u in units" :key="u.id" :value="u.id">{{ u.code }} - {{ u.name }}</option>
        </select>
      </label>
      <label class="rk-field">
        <span>Status</span>
        <select v-model="scope" class="input">
          <option v-for="(label, key) in SCOPE_LABEL" :key="key" :value="key">{{ label }}</option>
        </select>
      </label>
    </div>

    <div v-if="errorMsg" class="rk-alert" role="alert">{{ errorMsg }}</div>

    <section v-if="data" class="rk-cards" aria-label="Total per sumber">
      <div v-for="s in visibleSources" :key="s.code" class="rk-card">
        <span class="rk-card-label">{{ s.label }}</span>
        <strong class="rk-num">{{ money(data.totals.perSource[s.code]) }}</strong>
      </div>
      <div class="rk-card rk-card-total">
        <span class="rk-card-label">Total · {{ data.totals.count }} catatan</span>
        <strong class="rk-num">{{ money(data.totals.total) }}</strong>
      </div>
    </section>
    <p v-if="data && data.totals.legacyCount > 0" class="rk-note">
      {{ data.totals.legacyCount }} catatan Buku Harian lama (sebelum rincian per sumber) dihitung ke satu sumber sesuai metode bayarnya.
    </p>

    <div v-if="loading" class="rk-muted">Memuat rekap...</div>
    <template v-else-if="data">
      <h2 class="rk-h2">Per tanggal</h2>
      <div class="rk-table-wrap">
        <table class="rk-table">
          <thead>
            <tr>
              <th>Tanggal</th>
              <th v-for="s in visibleSources" :key="s.code" class="rk-num">{{ s.label }}</th>
              <th class="rk-num">Total</th>
              <th class="rk-num">Catatan</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!data.rows.length">
              <td :colspan="visibleSources.length + 3" class="rk-muted">Tidak ada pendapatan pada rentang ini.</td>
            </tr>
            <tr v-for="r in data.rows" :key="r.date">
              <td>{{ formatDate(r.date) }}</td>
              <td v-for="s in visibleSources" :key="s.code" class="rk-num">{{ money(r.perSource[s.code]) }}</td>
              <td class="rk-num"><strong>{{ money(r.total) }}</strong></td>
              <td class="rk-num">{{ r.count }}</td>
            </tr>
          </tbody>
          <tfoot v-if="data.rows.length">
            <tr>
              <th>Total</th>
              <th v-for="s in visibleSources" :key="s.code" class="rk-num">{{ money(data.totals.perSource[s.code]) }}</th>
              <th class="rk-num">{{ money(data.totals.total) }}</th>
              <th class="rk-num">{{ data.totals.count }}</th>
            </tr>
          </tfoot>
        </table>
      </div>

      <h2 v-if="data.perUnit.length" class="rk-h2">Per unit</h2>
      <div v-if="data.perUnit.length" class="rk-table-wrap">
        <table class="rk-table">
          <thead>
            <tr>
              <th>Unit</th>
              <th v-for="s in visibleSources" :key="s.code" class="rk-num">{{ s.label }}</th>
              <th class="rk-num">Total</th>
              <th class="rk-num">Catatan</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="u in data.perUnit" :key="u.unitCode">
              <td>{{ u.unitCode }} · {{ u.unitName }}</td>
              <td v-for="s in visibleSources" :key="s.code" class="rk-num">{{ money(u.perSource[s.code]) }}</td>
              <td class="rk-num"><strong>{{ money(u.total) }}</strong></td>
              <td class="rk-num">{{ u.count }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>

<style scoped>
.rk-page { display: flex; flex-direction: column; gap: 16px; padding: 4px 0 24px; }
.rk-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.rk-title { margin: 0; font-size: 1.35rem; }
.rk-sub { margin: 4px 0 0; color: #64748b; font-size: 0.9rem; }
.rk-filters { display: flex; flex-wrap: wrap; gap: 12px; }
.rk-field { display: flex; flex-direction: column; gap: 4px; font-size: 0.8rem; color: #475569; min-width: 160px; }
.rk-alert { padding: 10px 12px; border-radius: 8px; background: #fdecec; color: #9b1c1c; font-size: 0.88rem; }
.rk-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
.rk-card { display: flex; flex-direction: column; gap: 4px; padding: 12px; border: 1px solid #e2e8f0; border-radius: 10px; background: #fff; }
.rk-card-total { background: #f1f5f9; }
.rk-card-label { font-size: 0.78rem; color: #64748b; }
.rk-note { margin: 0; font-size: 0.82rem; color: #64748b; }
.rk-h2 { margin: 8px 0 0; font-size: 1rem; }
.rk-table-wrap { overflow-x: auto; border: 1px solid #e2e8f0; border-radius: 10px; background: #fff; }
.rk-table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
.rk-table th, .rk-table td { padding: 8px 12px; border-bottom: 1px solid #f1f5f9; text-align: left; white-space: nowrap; }
.rk-table thead th { background: #f8fafc; color: #475569; font-weight: 600; }
.rk-table tfoot th { background: #f8fafc; }
.rk-num { text-align: right !important; font-variant-numeric: tabular-nums; }
.rk-muted { color: #64748b; font-size: 0.88rem; }
</style>
