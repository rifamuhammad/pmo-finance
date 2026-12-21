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

/** Warna dan ikon per sumber bayar, supaya kartu, batang komposisi, dan legenda konsisten. */
const SOURCE_STYLE: Record<string, { color: string; soft: string; icon: string }> = {
  TRANSFER: { color: '#1d4ed8', soft: '#dbeafe', icon: 'M7 10h14l-4-4M17 14H3l4 4' },
  QRIS: { color: '#7c3aed', soft: '#ede9fe', icon: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 18h2v2h-2zM14 18h2' },
  DEBIT: { color: '#059669', soft: '#d1fae5', icon: 'M3 6h18v12H3zM3 10h18M7 15h4' },
  KREDIT: { color: '#0d9488', soft: '#ccfbf1', icon: 'M3 6h18v12H3zM3 10h18M15 15h2' },
  TUNAI: { color: '#d97706', soft: '#fef3c7', icon: 'M3 7h18v10H3zM12 12m-2.5 0a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M6 10v4M18 10v4' },
  LAINNYA: { color: '#64748b', soft: '#f1f5f9', icon: 'M5 12h.01M12 12h.01M19 12h.01' },
};
const styleOf = (code: string) => SOURCE_STYLE[code] ?? SOURCE_STYLE.LAINNYA;

const grandTotal = computed(() => Number(data.value?.totals.total ?? 0));
/** Porsi tiap sumber terhadap total, untuk kartu dan batang komposisi. */
const shares = computed(() =>
  visibleSources.value.map((s) => {
    const amount = Number(data.value?.totals.perSource[s.code] ?? 0);
    return { ...s, amount, pct: grandTotal.value > 0 ? (amount / grandTotal.value) * 100 : 0 };
  })
);
const activeDays = computed(() => (data.value?.rows ?? []).filter((r) => Number(r.total) !== 0).length);
const maxRowTotal = computed(() => Math.max(1, ...(data.value?.rows ?? []).map((r) => Number(r.total))));
const maxUnitTotal = computed(() => Math.max(1, ...(data.value?.perUnit ?? []).map((u) => Number(u.total))));
const pctText = (v: number) => `${v >= 10 || v === 0 ? Math.round(v) : v.toFixed(1)}%`;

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
      <button type="button" class="rk-export" :disabled="exporting || !data" @click="exportXlsx">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" /></svg>
        {{ exporting ? 'Menyiapkan...' : 'Export .xlsx' }}
      </button>
    </header>

    <section class="rk-toolbar">
      <label class="rk-field">
        <span>Dari</span>
        <input v-model="from" type="date" class="input" :max="to" />
      </label>
      <span class="rk-arrow" aria-hidden="true">→</span>
      <label class="rk-field">
        <span>Sampai</span>
        <input v-model="to" type="date" class="input" :min="from" />
      </label>
      <label class="rk-field grow">
        <span>Unit</span>
        <select v-model="unitId" class="input">
          <option value="">Semua unit</option>
          <option v-for="u in units" :key="u.id" :value="u.id">{{ u.code }} - {{ u.name }}</option>
        </select>
      </label>
      <div class="rk-field">
        <span>Status</span>
        <div class="rk-seg" role="group" aria-label="Status catatan">
          <button v-for="(label, key) in SCOPE_LABEL" :key="key" type="button" :class="{ on: scope === key }" @click="scope = key as Scope">{{ label }}</button>
        </div>
      </div>
    </section>

    <div v-if="errorMsg" class="rk-alert" role="alert">{{ errorMsg }}</div>

    <template v-if="data">
      <section class="rk-summary">
        <div class="rk-total">
          <span class="rk-total-label">Total pendapatan</span>
          <strong class="rk-total-value">{{ formatRupiah(grandTotal) }}</strong>
          <span class="rk-total-meta">{{ data.totals.count }} catatan · {{ activeDays }} hari ada transaksi</span>
          <span class="rk-total-meta">{{ formatDate(data.range.from) }} – {{ formatDate(data.range.to) }}</span>
        </div>
        <div class="rk-cards" aria-label="Total per sumber">
          <div v-for="s in shares" :key="s.code" class="rk-card" :class="{ zero: !s.amount }" :style="{ '--c': styleOf(s.code).color, '--soft': styleOf(s.code).soft }">
            <div class="rk-card-top">
              <span class="rk-icon" aria-hidden="true">
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path :d="styleOf(s.code).icon" /></svg>
              </span>
              <span class="rk-card-label">{{ s.label }}</span>
              <span class="rk-pct">{{ pctText(s.pct) }}</span>
            </div>
            <strong class="rk-card-value">{{ money(String(s.amount)) }}</strong>
            <div class="rk-meter"><span :style="{ width: `${s.pct}%` }"></span></div>
          </div>
        </div>
      </section>

      <section v-if="grandTotal > 0" class="rk-panel rk-compo">
        <div class="rk-panel-head">
          <h2>Komposisi sumber bayar</h2>
        </div>
        <div class="rk-stack" role="img" :aria-label="shares.map((s) => `${s.label} ${pctText(s.pct)}`).join(', ')">
          <span v-for="s in shares.filter((x) => x.amount > 0)" :key="s.code" :style="{ width: `${s.pct}%`, background: styleOf(s.code).color }" :title="`${s.label}: ${money(String(s.amount))} (${pctText(s.pct)})`"></span>
        </div>
        <div class="rk-legend">
          <span v-for="s in shares.filter((x) => x.amount > 0)" :key="s.code"><i :style="{ background: styleOf(s.code).color }"></i>{{ s.label }} <b>{{ pctText(s.pct) }}</b></span>
        </div>
      </section>

      <p v-if="data.totals.legacyCount > 0" class="rk-note">
        {{ data.totals.legacyCount }} catatan Buku Harian lama (sebelum rincian per sumber) dihitung ke satu sumber sesuai metode bayarnya.
      </p>
    </template>

    <div v-if="loading" class="rk-panel rk-loading">Memuat rekap...</div>
    <template v-else-if="data">
      <section class="rk-panel">
        <div class="rk-panel-head">
          <h2>Per tanggal</h2>
          <span>{{ activeDays }} hari ada transaksi</span>
        </div>
        <div class="rk-table-wrap">
          <table class="rk-table">
            <thead>
              <tr>
                <th>Tanggal</th>
                <th v-for="s in visibleSources" :key="s.code" class="rk-num">
                  <span class="rk-th-dot" :style="{ background: styleOf(s.code).color }"></span>{{ s.label }}
                </th>
                <th class="rk-num rk-col-total">Total</th>
                <th class="rk-num">Catatan</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!data.rows.length">
                <td :colspan="visibleSources.length + 3" class="rk-empty">Tidak ada pendapatan pada rentang ini.</td>
              </tr>
              <tr v-for="r in data.rows" :key="r.date">
                <td class="rk-date">{{ formatDate(r.date) }}</td>
                <td v-for="s in visibleSources" :key="s.code" class="rk-num" :class="{ dim: !Number(r.perSource[s.code] ?? 0) }">{{ money(r.perSource[s.code]) }}</td>
                <td class="rk-num rk-col-total">
                  <strong>{{ money(r.total) }}</strong>
                  <div class="rk-mini"><span :style="{ width: `${(Number(r.total) / maxRowTotal) * 100}%` }"></span></div>
                </td>
                <td class="rk-num"><span class="rk-count">{{ r.count }}</span></td>
              </tr>
            </tbody>
            <tfoot v-if="data.rows.length">
              <tr>
                <th>Total</th>
                <th v-for="s in visibleSources" :key="s.code" class="rk-num">{{ money(data.totals.perSource[s.code]) }}</th>
                <th class="rk-num rk-col-total">{{ money(data.totals.total) }}</th>
                <th class="rk-num">{{ data.totals.count }}</th>
              </tr>
            </tfoot>
          </table>
        </div>
      </section>

      <section v-if="data.perUnit.length" class="rk-panel">
        <div class="rk-panel-head">
          <h2>Per unit</h2>
          <span>{{ data.perUnit.length }} unit</span>
        </div>
        <div class="rk-table-wrap">
          <table class="rk-table">
            <thead>
              <tr>
                <th>Unit</th>
                <th v-for="s in visibleSources" :key="s.code" class="rk-num">
                  <span class="rk-th-dot" :style="{ background: styleOf(s.code).color }"></span>{{ s.label }}
                </th>
                <th class="rk-num rk-col-total">Total</th>
                <th class="rk-num">Catatan</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="u in data.perUnit" :key="u.unitCode">
                <td><span class="rk-unit">{{ u.unitCode.replace('BU-', '') }}</span> {{ u.unitName }}</td>
                <td v-for="s in visibleSources" :key="s.code" class="rk-num" :class="{ dim: !Number(u.perSource[s.code] ?? 0) }">{{ money(u.perSource[s.code]) }}</td>
                <td class="rk-num rk-col-total">
                  <strong>{{ money(u.total) }}</strong>
                  <div class="rk-mini"><span :style="{ width: `${(Number(u.total) / maxUnitTotal) * 100}%` }"></span></div>
                </td>
                <td class="rk-num"><span class="rk-count">{{ u.count }}</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.rk-page { display: flex; flex-direction: column; gap: 16px; padding: 4px 0 24px; }
.rk-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.rk-title { margin: 0; font-size: 1.5rem; font-weight: 700; color: #0b2144; letter-spacing: -0.01em; }
.rk-sub { margin: 4px 0 0; color: #64748b; font-size: 0.9rem; }
.rk-export { display: inline-flex; align-items: center; gap: 8px; height: 38px; padding: 0 16px; border-radius: 9px; border: 1px solid #034693; background: #034693; color: #fff; font-size: 13px; font-weight: 600; cursor: pointer; box-shadow: 0 2px 6px rgba(3, 70, 147, 0.25); }
.rk-export:hover:not(:disabled) { background: #02386f; }
.rk-export:disabled { opacity: 0.6; cursor: not-allowed; }

.rk-toolbar { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; padding: 14px 16px; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04); }
.rk-field { display: flex; flex-direction: column; gap: 5px; font-size: 0.74rem; font-weight: 600; color: #64748b; text-transform: uppercase; letter-spacing: 0.03em; }
.rk-field .input { min-height: 38px; height: 38px; padding-top: 6px; padding-bottom: 6px; font-size: 13px; text-transform: none; letter-spacing: 0; }
.rk-field.grow { flex: 1; min-width: 200px; max-width: 320px; }
.rk-arrow { color: #94a3b8; padding-bottom: 9px; }
.rk-seg { display: inline-flex; gap: 3px; padding: 3px; background: #eef1f6; border-radius: 9px; }
.rk-seg button { height: 32px; padding: 0 12px; border: none; border-radius: 7px; background: transparent; color: #4b5563; font-size: 12.5px; font-weight: 600; cursor: pointer; text-transform: none; letter-spacing: 0; }
.rk-seg button.on { background: #fff; color: #034693; box-shadow: 0 1px 3px rgba(15, 23, 42, 0.12); }
.rk-alert { padding: 10px 12px; border-radius: 8px; background: #fdecec; color: #9b1c1c; font-size: 0.88rem; }

.rk-summary { display: grid; grid-template-columns: minmax(240px, 300px) minmax(0, 1fr); gap: 12px; }
.rk-total { display: flex; flex-direction: column; justify-content: center; gap: 4px; padding: 18px 20px; border-radius: 14px; color: #fff; background: linear-gradient(135deg, #034693 0%, #0b2144 100%); box-shadow: 0 8px 20px rgba(3, 70, 147, 0.25); position: relative; overflow: hidden; }
.rk-total::after { content: ''; position: absolute; right: -40px; top: -40px; width: 140px; height: 140px; border-radius: 50%; background: rgba(255, 255, 255, 0.08); }
.rk-total-label { font-size: 0.78rem; opacity: 0.8; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; }
.rk-total-value { font-size: 1.6rem; font-weight: 700; font-variant-numeric: tabular-nums; }
.rk-total-meta { font-size: 0.78rem; opacity: 0.78; }
.rk-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 10px; }
.rk-card { display: flex; flex-direction: column; gap: 8px; padding: 14px; border: 1px solid #e5e7eb; border-top: 3px solid var(--c); border-radius: 12px; background: #fff; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04); transition: transform 140ms ease, box-shadow 140ms ease; }
.rk-card:hover { transform: translateY(-1px); box-shadow: 0 6px 14px rgba(15, 23, 42, 0.08); }
.rk-card.zero { opacity: 0.55; }
.rk-card-top { display: flex; align-items: center; gap: 8px; }
.rk-icon { width: 32px; height: 32px; border-radius: 9px; display: inline-flex; align-items: center; justify-content: center; background: var(--soft); color: var(--c); flex: none; }
.rk-card-label { flex: 1; font-size: 0.82rem; font-weight: 600; color: #334155; }
.rk-pct { font-size: 0.74rem; font-weight: 700; color: var(--c); background: var(--soft); padding: 2px 7px; border-radius: 999px; }
.rk-card-value { font-size: 1.08rem; color: #0f172a; font-variant-numeric: tabular-nums; }
.rk-meter { height: 5px; border-radius: 999px; background: #f1f5f9; overflow: hidden; }
.rk-meter span { display: block; height: 100%; border-radius: inherit; background: var(--c); }

.rk-panel { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(15, 23, 42, 0.05); }
.rk-panel-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; padding: 14px 18px 10px; }
.rk-panel-head h2 { margin: 0; font-size: 0.98rem; font-weight: 700; color: #0f172a; }
.rk-panel-head span { font-size: 0.8rem; color: #64748b; }
.rk-compo { padding-bottom: 14px; }
.rk-stack { display: flex; height: 14px; margin: 0 18px; border-radius: 999px; overflow: hidden; background: #f1f5f9; gap: 2px; }
.rk-stack span { height: 100%; min-width: 3px; }
.rk-legend { display: flex; flex-wrap: wrap; gap: 6px 16px; padding: 10px 18px 0; font-size: 0.8rem; color: #475569; }
.rk-legend span { display: inline-flex; align-items: center; gap: 6px; }
.rk-legend i { width: 9px; height: 9px; border-radius: 3px; display: inline-block; }
.rk-legend b { color: #0f172a; }
.rk-note { margin: 0; font-size: 0.82rem; color: #64748b; }
.rk-loading { padding: 28px; text-align: center; color: #64748b; font-size: 0.88rem; }

.rk-table-wrap { overflow-x: auto; border-top: 1px solid #f1f5f9; }
.rk-table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
.rk-table th, .rk-table td { padding: 10px 14px; border-bottom: 1px solid #f1f5f9; text-align: left; white-space: nowrap; }
.rk-table thead th { background: #f8fafc; color: #475569; font-weight: 600; font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.03em; }
.rk-table tbody tr:nth-child(even) td { background: #fcfdfe; }
.rk-table tbody tr:hover td { background: #f3f8ff; }
.rk-table tfoot th { background: #eef4fb; color: #0b2144; font-weight: 700; border-top: 2px solid #dbe5f2; }
.rk-num { text-align: right !important; font-variant-numeric: tabular-nums; }
.rk-table td.dim { color: #cbd5e1; }
.rk-date { color: #0f172a; font-weight: 500; }
.rk-th-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }
.rk-col-total { min-width: 140px; }
.rk-mini { height: 4px; margin-top: 5px; margin-left: auto; width: 100%; max-width: 120px; border-radius: 999px; background: #eef2f7; overflow: hidden; }
.rk-mini span { display: block; height: 100%; background: linear-gradient(90deg, #60a5fa, #034693); border-radius: inherit; }
.rk-count { display: inline-block; min-width: 26px; padding: 1px 8px; border-radius: 999px; background: #f1f5f9; color: #334155; font-size: 0.76rem; font-weight: 600; text-align: center; }
.rk-unit { display: inline-block; padding: 2px 8px; margin-right: 6px; border-radius: 6px; background: #e0ebf8; color: #034693; font-size: 0.74rem; font-weight: 700; }
.rk-empty { text-align: center !important; color: #94a3b8; padding: 30px 14px !important; }
@media (max-width: 860px) {
  .rk-summary { grid-template-columns: 1fr; }
}
</style>
