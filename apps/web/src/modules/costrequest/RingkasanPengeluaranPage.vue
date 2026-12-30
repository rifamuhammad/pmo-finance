<script setup lang="ts">
/**
 * FIN-55: halaman awal modul Pengeluaran, mengikuti alur baru:
 * block grant > alokasi ke unit > pengajuan > pengadaan > pembayaran.
 * Menggantikan Ringkasan Keuangan lama (pendapatan faktur, piutang, laba rugi) di modul Pengeluaran.
 * Staf dan Manajer Unit hanya melihat unitnya (disaring di API).
 */
import { ref, computed, onMounted, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah, formatRupiahCompact } from '../../utils/format';
import DxIcon from '../../components/DxIcon.vue';
import { unitLook } from '../../utils/revenueUnits';
import AlertBanner from '../../components/AlertBanner.vue';
import { KIND_LABEL, waited, type Task } from './taskTypes';

interface UnitRow {
  budgetId: string;
  docNumber: string;
  businessUnit: { code: string; name: string };
  pagu: number;
  received: number;
  receivedUnchecked: number;
  reserved: number;
  committed: number;
  actual: number;
  availableFunds: number;
  actualPct: number;
}
interface Data {
  year: number;
  /** Tahun yang bisa dipilih: tahun yang punya DRAUK atau block grant, ditambah tahun di sekitar tahun berjalan. */
  years: number[];
  scoped: boolean;
  blockGrant: { approved: number; inProcess: number; count: number } | null;
  drauk: { units: UnitRow[]; totals: { pagu: number; received: number; receivedUnchecked: number; reserved: number; committed: number; actual: number; availableFunds: number; actualPct: number } } | null;
  pengajuan: { key: string; label: string; count: number; amount: number }[] | null;
  tasks: Task[];
  taskCount: number;
}

const auth = useAuthStore();
const router = useRouter();
const thisYear = new Date().getFullYear();
// Null sampai server memilih tahun yang punya data.
const year = ref<number | null>(null);
const years = computed(() => data.value?.years ?? [thisYear + 1, thisYear, thisYear - 1]);
const data = ref<Data | null>(null);
const loading = ref(true);
const errorMsg = ref('');

const t = computed(() => data.value?.drauk?.totals ?? null);
const used = computed(() => (t.value ? t.value.committed + t.value.actual : 0));
const unitLabel = computed(() => (data.value?.scoped ? auth.user?.businessUnitName ?? 'Unit Anda' : 'Seluruh unit PMO UTama'));
const pct = (part: number, whole: number) => (whole > 0 ? Math.min(100, Math.round((part / whole) * 1000) / 10) : 0);

const order = ref<'default' | 'pagu' | 'used' | 'percentage'>('default');
const displayedUnits = computed(() => {
  const units = data.value?.drauk?.units ?? [];
  if (order.value === 'default') return units;
  const amount = (u: UnitRow) => {
    if (order.value === 'pagu') return u.pagu;
    const usedAmount = u.committed + u.actual;
    return order.value === 'used' ? usedAmount : u.pagu ? usedAmount / u.pagu : 0;
  };
  return [...units].sort((a, b) => amount(b) - amount(a));
});

let loadId = 0;
async function load() {
  const current = ++loadId;
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.get<Data>(`/pengeluaran/ringkasan${year.value ? `?year=${year.value}` : ''}`);
    if (current !== loadId) return;
    data.value = res.data ?? null;
    if (res.data && year.value !== res.data.year) {
      skipWatch = true;
      year.value = res.data.year;
    }
    auth.pengeluaranTaskCount = res.data?.taskCount ?? 0;
  } catch (err) {
    if (current !== loadId) return;
    data.value = null;
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat ringkasan.';
  } finally {
    if (current === loadId) loading.value = false;
  }
}

let skipWatch = false;
watch(year, () => {
  if (skipWatch) {
    skipWatch = false;
    return;
  }
  load();
});
onMounted(load);
</script>

<template>
  <div class="rp-page dx-fade-in">
    <div class="rp-top">
      <div>
        <h1 class="rp-title">Ringkasan Pengeluaran</h1>
        <p class="rp-subtitle">{{ unitLabel }}. Pantau alokasi dan penggunaan dana per unit.</p>
      </div>
      <select v-model.number="year" class="rp-year" aria-label="Tahun anggaran">
        <option v-for="y in years" :key="y" :value="y">Tahun {{ y }}</option>
      </select>
    </div>

    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <div v-if="loading" class="kpi-metric-row" aria-hidden="true"><div v-for="i in 4" :key="i" class="dx-skel dx-skel-kpi"></div></div>
    <section v-else-if="data && (data.blockGrant || displayedUnits.length)" class="kpi-metric-row dx-stagger" aria-label="Ringkasan dana">
      <article v-if="data.blockGrant" class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row"><span class="kpi-label">Dana Block Grant</span></div>
        <strong class="kpi-value" :title="formatRupiah(data.blockGrant.approved)">{{ formatRupiahCompact(data.blockGrant.approved) }}</strong>
        <span class="kpi-foot">{{ data.blockGrant.inProcess ? `${formatRupiah(data.blockGrant.inProcess)} masih direkonsiliasi` : 'Sudah dikonfirmasi GM PMO' }}</span>
      </article>
      <article v-else class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row"><span class="kpi-label">Pagu DRAUK</span></div>
        <strong class="kpi-value" :title="formatRupiah(t?.pagu ?? 0)">{{ formatRupiahCompact(t?.pagu ?? 0) }}</strong>
        <span class="kpi-foot">Rencana anggaran setahun</span>
      </article>
      <template v-if="t && displayedUnits.length">
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row"><span class="kpi-label">Dana Diterima Unit</span></div>
        <strong class="kpi-value" :title="formatRupiah(t?.received ?? 0)">{{ formatRupiahCompact(t?.received ?? 0) }}</strong>
        <span class="kpi-foot">{{ t?.receivedUnchecked ? `${formatRupiah(t.receivedUnchecked)} belum dicek Manajer Unit` : `Dari pagu ${formatRupiah(t?.pagu ?? 0)}` }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row"><span class="kpi-label">Terpakai</span></div>
        <strong class="kpi-value" :title="formatRupiah(used)">{{ formatRupiahCompact(used) }}</strong>
        <span class="kpi-foot">Disahkan {{ formatRupiah(t?.committed ?? 0) }} · dibayar {{ formatRupiah(t?.actual ?? 0) }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row"><span class="kpi-label">Sisa Dana Unit</span></div>
        <strong class="kpi-value" :title="formatRupiah(t?.availableFunds ?? 0)">{{ formatRupiahCompact(t?.availableFunds ?? 0) }}</strong>
        <span class="kpi-foot">Setelah dipesan {{ formatRupiah(t?.reserved ?? 0) }}</span>
      </article>
      </template>
    </section>

    <div v-if="!loading && data" class="rp-grid">
      <section v-if="data.drauk" class="rp-card rp-wide">
        <div class="rp-card-head">
          <h2>Dana per Unit</h2>
          <select v-if="displayedUnits.length > 1" v-model="order" class="rp-year rp-order" aria-label="Urutan dana per unit">
            <option value="default">Urutan awal</option>
            <option value="pagu">Pagu tertinggi</option>
            <option value="used">Pemakaian terbesar</option>
            <option value="percentage">Serapan tertinggi</option>
          </select>
          <button v-if="auth.hasPermission('expense:view')" type="button" class="rp-link" @click="router.push('/pengeluaran/laporan')">Lihat laporan <i class="pi pi-arrow-up-right" aria-hidden="true"></i></button>
        </div>
        <div v-if="!data.drauk?.units.length" class="rp-empty">Belum ada DRAUK aktif untuk tahun {{ data.year }}. Periksa tahun anggaran atau hubungi Bendahara.</div>
        <div v-else class="rp-table-wrap">
          <table class="rp-table">
            <thead>
              <tr>
                <th>Unit</th>
                <th class="num">Pagu DRAUK</th>
                <th class="num">Diterima</th>
                <th class="num">Terpakai</th>
                <th class="num">Sisa Dana</th>
                <th class="bar">Serapan</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="u in displayedUnits" :key="u.budgetId">
                <td><div class="unit-name">
                  <span class="unit-icon" aria-hidden="true"><DxIcon :name="unitLook(u.businessUnit.code).icon"/></span>
                  <strong :title="u.businessUnit.name">{{ $unit(u.businessUnit) }}</strong>
                </div></td>
                <td class="num" data-label="Pagu DRAUK">{{ formatRupiah(u.pagu) }}</td>
                <td class="num" data-label="Diterima">{{ formatRupiah(u.received) }}</td>
                <td class="num" data-label="Terpakai">{{ formatRupiah(u.committed + u.actual) }}</td>
                <td class="num" data-label="Sisa Dana">{{ formatRupiah(u.availableFunds) }}</td>
                <td class="bar">
                  <div class="meter" :title="`Dibayar ${u.actualPct}% dari pagu`"><span :style="{ width: `${pct(u.committed + u.actual, u.pagu)}%` }"></span></div>
                  <small>{{ pct(u.committed + u.actual, u.pagu).toLocaleString('id-ID') }}%</small>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="rp-card">
        <div class="rp-card-head">
          <h2>Tugas Anda</h2>
          <button v-if="data.taskCount" type="button" class="rp-link" @click="router.push('/pengeluaran/antrean')">Semua ({{ data.taskCount }})</button>
        </div>
        <div v-if="!data.tasks.length" class="rp-empty">Tidak ada tugas yang menunggu Anda.</div>
        <ul v-else class="rp-tasks">
          <li v-for="tk in data.tasks" :key="tk.kind + tk.id">
            <button type="button" @click="router.push(tk.link)">
              <span class="tk-main"><strong>{{ tk.action }}</strong><span>{{ tk.docNumber }} · {{ tk.title }}</span></span>
              <span class="tk-side"><span>{{ KIND_LABEL[tk.kind] }}</span><span>{{ waited(tk.since) }}</span></span>
            </button>
          </li>
        </ul>
      </section>

      <section v-if="data.pengajuan" class="rp-card">
        <div class="rp-card-head">
          <h2>Pengajuan Biaya {{ data.year }}</h2>
          <button type="button" class="rp-link" @click="router.push({ path: '/pengeluaran/pengajuan', query: { year: data.year } })">Buka</button>
        </div>
        <ul class="rp-stages">
          <li v-for="s in data.pengajuan" :key="s.key" :class="`st-${s.key}`">
            <span class="dot" aria-hidden="true"></span>
            <span class="lbl">{{ s.label }}</span>
            <strong>{{ s.count }}</strong>
            <span class="amt">{{ formatRupiah(s.amount) }}</span>
          </li>
        </ul>
      </section>
    </div>
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.rp-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; padding-bottom: 28px; }
.rp-top { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 16px; }
.rp-top > div { flex: 1; min-width: 240px; }
.rp-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; color: #111827; letter-spacing: -0.025em; }
.rp-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; line-height: 1.45; max-width: 760px; }
.rp-year { height: 36px; padding: 0 10px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 13.5px; background: #fff; color: #111827; }
.rp-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; }
.rp-wide { grid-column: 1 / -1; }
.rp-card { min-width: 0; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.rp-card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.rp-card-head h2 { margin: 0; font-size: 15px; font-weight: 600; color: #111827; }
.rp-link { border: none; background: none; padding: 0; font-size: 13px; font-weight: 500; color: #034693; cursor: pointer; }
.rp-link:hover { text-decoration: underline; }
.rp-empty { padding: 24px 12px; text-align: center; font-size: 13.5px; color: #6b7280; }
.rp-table-wrap { overflow-x: auto; }
.rp-table { width: 100%; border-collapse: collapse; font-size: 13.5px; color: #111827; }
.rp-table th { padding: 9px 12px; font-size: 12px; font-weight: 500; color: #6b7280; text-align: left; background: #f9fafb; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.rp-table td { padding: 10px 12px; border-bottom: 1px solid #f3f4f6; vertical-align: middle; }
.rp-table .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.rp-table .bar { width: 180px; }
.rp-table .bar small { font-size: 12px; color: #6b7280; margin-left: 8px; }
.sub { display: block; font-size: 12px; color: #9ca3af; margin-top: 2px; }
.meter { display: inline-block; vertical-align: middle; width: 80px; height: 7px; border-radius: 999px; background: #eef2f7; overflow: hidden; }
.meter span { display: block; height: 100%; background:#266498; transition:width .25s ease; border-radius: 999px; }
.rp-tasks { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.rp-tasks button { width: 100%; display: flex; justify-content: space-between; gap: 12px; padding: 10px 4px; border: none; border-bottom: 1px solid #f3f4f6; background: none; text-align: left; cursor: pointer; }
.rp-tasks li:last-child button { border-bottom: none; }
.rp-tasks button:hover { background: #f5f8fc; }
.tk-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.tk-main strong { font-size: 13.5px; font-weight: 500; color: #111827; }
.tk-main span { font-size: 12px; color: #6b7280; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tk-side { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; font-size: 12px; color: #9ca3af; white-space: nowrap; }
.rp-stages { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.rp-stages li { display: grid; grid-template-columns: 14px 1fr auto 140px; align-items: center; gap: 10px; padding: 9px 2px; border-bottom: 1px solid #f3f4f6; font-size: 13.5px; }
.rp-stages li:last-child { border-bottom: none; }
.rp-stages .dot { width: 8px; height: 8px; border-radius: 50%; background: #9ca3af; }
.rp-stages .lbl { color: #374151; }
.rp-stages .amt { text-align: right; color: #6b7280; font-size: 12.5px; font-variant-numeric: tabular-nums; }
.st-unit .dot { background: #f59e0b; }
.st-pengadaan .dot { background: #0ea5e9; }
.st-bayar .dot { background: #034693; }
.st-selesai .dot { background: #10b981; }
.st-ditolak .dot { background: #ef4444; }
@media (max-width: 1000px) { .rp-grid { grid-template-columns: 1fr; } }
@media (max-width: 600px) {
  .rp-card-head { flex-wrap: wrap; }
  .rp-stages li { grid-template-columns: 14px minmax(0, 1fr) auto; gap: 6px; }
  .rp-stages .amt { grid-column: 2 / -1; text-align: left; }
}
.rp-order { margin-left:auto; height:34px; font-size:12px }
.rp-link { display:inline-flex; gap:6px; align-items:center }
.rp-table .bar { white-space:nowrap; width:155px }
.rp-table .bar small { display:inline-block; width:40px; text-align:right; color:#38536e; font-weight:550 }
.rp-table .num[data-label="Sisa Dana"] { font-weight:600; color:#12395f }
.unit-name { display:flex; gap:12px; align-items:center; color:var(--finance-ink); min-width:155px }
.unit-name strong { font-weight:590 }
.unit-icon { flex:none; display:grid; place-items:center; width:34px; height:34px; background:#edf3f8; color:#255783; border-radius:10px }
.rp-table tbody tr:last-child td { border-bottom:0 }
@media (max-width:850px), (min-width:1025px) and (max-width:1150px) {
  .rp-wide { padding:16px 14px }
  .rp-wide .rp-card-head { flex-wrap:wrap }
  .rp-order { width:100%; order:3; min-height:40px }
  .rp-table,.rp-table tbody { display:block }
  .rp-table thead { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%) }
  .rp-table tbody tr { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); border-top:1px solid #dce3e9; padding:16px 0; gap:12px }
  .rp-table tbody tr td { border:none; padding:0 }
  .rp-table tbody tr td:first-child,.rp-table tbody tr td.bar { grid-column:1/-1 }
  .rp-table tbody tr td.num { font-size:13px; font-weight:560; text-align:left }
  .rp-table tbody tr td.num::before { content:attr(data-label); display:block; color:#52687c; font-size:12px; font-weight:400; margin-bottom:3px }
  .rp-table tbody tr td.bar { width:100%; display:flex; align-items:center; gap:8px }
  .rp-table .bar::before { content:'Serapan'; color:#52687c; font-size:12px }
  .rp-table .bar small { margin:0 }
  .meter { flex:1 }
}
@media (max-width:360px) {
  .rp-table tbody tr { grid-template-columns:1fr }
  .rp-table tbody tr td.num { display:flex; justify-content:space-between; gap:4px; flex-wrap:wrap }
}
</style>
