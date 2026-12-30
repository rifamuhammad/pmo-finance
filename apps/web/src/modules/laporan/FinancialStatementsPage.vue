<script setup lang="ts">
import './report.css';
import { useLedgerFilters } from './filters';
/**
 * FIN-48: Laporan Keuangan PMO sesuai ISAK 335 (entitas nirlaba).
 * Laporan Aktivitas, Laporan Posisi Keuangan, dan Laporan Arus Kas, per unit atau konsolidasi, per periode.
 * Bisa diunduh sebagai PDF siap tanda tangan.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah, formatRupiahCompact } from '../../utils/format';
import AlertBanner from '../../components/AlertBanner.vue';
import StepHint from './StepHint.vue';
import { buildStatements, formatAccounting, type Statement } from './statements';
import { downloadStatementsPdf } from './pdf';

interface Unit { id: string; code: string; name: string }
interface Period { id: string; code: string; name: string; status?: string; startDate?: string; endDate?: string }

const auth = useAuthStore();
const units = ref<Unit[]>([]);
const periods = ref<Period[]>([]);
const { unitId, periodId, restore } = useLedgerFilters(units, periods);
const showZero = ref(false);
const tab = ref<Statement['key']>('aktivitas');
const fin = ref<any>(null);
const loading = ref(true);
const exporting = ref(false);
const errorMsg = ref('');

const statements = computed(() => buildStatements(fin.value, showZero.value));
const current = computed(() => statements.value.find((s) => s.key === tab.value) ?? null);
const unitLabel = computed(() => (unitId.value ? units.value.find((u) => u.id === unitId.value)?.name ?? 'Unit' : 'Konsolidasi Seluruh Unit PMO UTama'));
// FIN-58: laporan final hanya kalau semua bulan di periode ini sudah ditutup Manajer Keuangan.
const openMonths = computed(() => {
  const p = periods.value.find((x) => x.id === periodId.value);
  const months = periods.value.filter((x) => x.code.startsWith('FP-'));
  const inScope = !p ? months : p.code.startsWith('FP-') ? [p] : months.filter((m) => m.code.startsWith(`FP-${p.code.replace(/^FY-/, '')}-`));
  return inScope.filter((m) => m.status !== 'CLOSED');
});
const isDraft = computed(() => !periods.value.length || openMonths.value.length > 0);
const periodLabel = computed(() => {
  const p = periods.value.find((x) => x.id === periodId.value);
  if (!p) return 'Seluruh periode';
  if (p.endDate) {
    const end = new Date(p.endDate).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    return `Untuk periode yang berakhir ${end}`;
  }
  return p.name;
});

const kpi = computed(() => {
  const f = fin.value;
  if (!f) return null;
  const pos = f.statementOfFinancialPosition ?? {};
  return {
    assets: pos.totalAssets ?? 0,
    liabilities: pos.totalLiabilities ?? 0,
    netAssets: pos.netAssets?.totalNetAssets ?? 0,
    surplus: f.statementOfActivities?.surplusDeficit ?? 0,
    revenue: f.statementOfActivities?.totalRevenue ?? 0,
    expense: f.statementOfActivities?.totalExpense ?? 0,
    cash: f.directCashFlowStatement?.reconciliation?.endingCashBalance ?? 0,
    balanced: Boolean(pos.isBalanced),
  };
});

const TABS: { key: Statement['key']; label: string }[] = [
  { key: 'aktivitas', label: 'Laporan Aktivitas' },
  { key: 'posisi', label: 'Posisi Keuangan' },
  { key: 'aruskas', label: 'Arus Kas' },
];

async function loadMaster() {
  const res = await api.get<any>('/master/overview');
  units.value = res.data?.businessUnits ?? [];
  periods.value = res.data?.fiscalPeriods ?? [];
  restore();
}

let sequence = 0;
async function load() {
  const request = ++sequence;
  loading.value = true;
  errorMsg.value = '';
  try {
    const q = new URLSearchParams();
    if (unitId.value) q.set('businessUnitId', unitId.value);
    if (periodId.value) q.set('fiscalPeriodId', periodId.value);
    const res = await api.get<any>(`/reports/financial${q.toString() ? `?${q}` : ''}`);
    if (request !== sequence) return;
    fin.value = res.data ?? null;
  } catch (err) {
    if (request !== sequence) return;
    fin.value = null;
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat laporan keuangan.';
  } finally {
    if (request === sequence) loading.value = false;
  }
}

function slug(s: string) {
  return s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

async function exportPdf(all: boolean) {
  if (!statements.value.length) return;
  exporting.value = true;
  try {
    const list = all ? statements.value : current.value ? [current.value] : [];
    const period = periods.value.find((p) => p.id === periodId.value)?.code ?? 'Semua-Periode';
    const unit = unitId.value ? units.value.find((u) => u.id === unitId.value)?.code ?? 'Unit' : 'Konsolidasi';
    const name = all ? 'Laporan-Keuangan' : slug(list[0].title);
    await downloadStatementsPdf(list, { unitLabel: unitLabel.value, periodLabel: periodLabel.value, printedBy: auth.user?.fullName ?? 'Pengguna', draft: isDraft.value }, `${name}-${slug(unit)}-${slug(period)}.pdf`);
  } catch {
    errorMsg.value = 'Gagal membuat PDF. Coba lagi.';
  } finally {
    exporting.value = false;
  }
}

watch([unitId, periodId], load);
onMounted(async () => {
  try {
    await loadMaster();
  } catch {
    // Filter tetap kosong, laporan konsolidasi seluruh periode tetap bisa dimuat.
  }
  if (!unitId.value && !periodId.value) await load();
});
</script>

<template>
  <div class="fs-page report-view dx-fade-in">
    <div class="report-heading">
      <div class="report-intro">
        <i class="pi pi-chart-bar" aria-hidden="true"></i>
        <div>
          <h1>Laporan Keuangan</h1>
          <p>Tinjau aktivitas, posisi keuangan, dan arus kas dari jurnal yang sudah diposting (ISAK 335).</p>
        </div>
      </div>
      <div class="fs-actions">
        <button type="button" class="pill-btn-soft" :disabled="exporting || loading || !fin" @click="exportPdf(false)">Unduh PDF</button>
        <button type="button" class="pill-btn-navy" :disabled="exporting || loading || !fin" @click="exportPdf(true)">Unduh Semua Laporan</button>
      </div>
    </div>

    <StepHint />
    <div v-if="!loading && !periods.length" class="fs-draft" role="status">Draf · Status periode belum tersedia.</div>
    <div v-else-if="!loading && isDraft" class="fs-draft" role="status">
      <strong>Sementara, belum tutup buku.</strong>
      {{ openMonths.length === 1 ? `Bulan ${new Date(openMonths[0].startDate!).toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' })} belum ditutup` : `${openMonths.length} bulan belum ditutup` }}, jadi angka masih bisa berubah. Laporan menjadi final setelah Manajer Keuangan menutup buku.
      <router-link v-if="auth.hasPermission('accounting:view')" to="/laporan/siklus-akuntansi" >Buka Tutup Buku</router-link>
    </div>
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <div v-if="loading && !fin" class="kpi-metric-row" aria-hidden="true">
      <div v-for="i in 4" :key="i" class="dx-skel dx-skel-kpi"></div>
    </div>
    <section v-else-if="kpi" class="kpi-metric-row dx-stagger" aria-label="Ringkasan posisi keuangan">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Jumlah Aset</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></span>
        </div>
        <strong class="kpi-value" :title="formatRupiah(kpi.assets)">{{ formatRupiahCompact(kpi.assets) }}</strong>
        <span class="kpi-foot">Kas dan bank {{ formatRupiah(kpi.cash) }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Jumlah Liabilitas</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></span>
        </div>
        <strong class="kpi-value" :title="formatRupiah(kpi.liabilities)">{{ formatRupiahCompact(kpi.liabilities) }}</strong>
        <span class="kpi-foot">Termasuk utang pajak dan vendor</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Aset Neto</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 21h18"/><path d="M3 10h18"/><path d="M5 6l7-3 7 3"/><path d="M6 10v11"/><path d="M18 10v11"/></svg></span>
        </div>
        <strong class="kpi-value" :title="formatRupiah(kpi.netAssets)">{{ formatRupiahCompact(kpi.netAssets) }}</strong>
        <span class="kpi-foot">{{ kpi.balanced ? 'Neraca seimbang' : 'Neraca belum seimbang' }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Surplus (Defisit)</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/></svg></span>
        </div>
        <strong class="kpi-value" :title="formatRupiah(kpi.surplus)">{{ formatRupiahCompact(kpi.surplus) }}</strong>
        <span class="kpi-foot">Pendapatan {{ formatRupiah(kpi.revenue) }} · Beban {{ formatRupiah(kpi.expense) }}</span>
      </article>
    </section>

    <section class="fs-card">
      <div class="fs-toolbar">
        <div class="fs-tabs" role="tablist" aria-label="Jenis laporan">
          <button v-for="t in TABS" :key="t.key" type="button" role="tab" :aria-selected="tab === t.key" :class="{ active: tab === t.key }" @click="tab = t.key">
            {{ t.label }}
          </button>
        </div>
        <div class="fs-filters">
          <label class="sr-only" for="fs-unit">Unit</label>
          <select id="fs-unit" v-model="unitId" class="form-input fs-select">
            <option value="">Konsolidasi seluruh unit</option>
            <option v-for="u in units" :key="u.id" :value="u.id">{{ u.name }}</option>
          </select>
          <label class="sr-only" for="fs-period">Periode</label>
          <select id="fs-period" v-model="periodId" class="form-input fs-select fs-period">
            <option value="">Seluruh periode</option>
            <option v-for="p in periods" :key="p.id" :value="p.id">{{ p.name }}</option>
          </select>
          <label class="fs-zero">
            <input v-model="showZero" type="checkbox" />
            Tampilkan akun bersaldo nol
          </label>
        </div>
      </div>

      <div v-if="loading" class="dx-skel-table" aria-busy="true" aria-label="Memuat laporan">
        <div v-for="i in 8" :key="i" class="dx-skel-row"><span class="dx-skel"></span><span class="dx-skel"></span><span class="dx-skel"></span></div>
      </div>

      <article v-else-if="current" class="fs-sheet" :aria-label="current.title">
        <header class="fs-sheet-head">
          <span class="fs-org">PMO UTama · {{ isDraft ? 'Draf' : 'Final' }}</span>
          <h2>{{ current.title }}</h2>
          <p>{{ unitLabel }}</p>
          <p>{{ periodLabel }}</p>
          <p class="fs-unit-note">(Dalam Rupiah)</p>
        </header>

        <table class="fs-table">
          <thead>
            <tr>
              <th scope="col">Uraian</th>
              <th scope="col" class="code">Kode Akun</th>
              <th scope="col" class="num">Jumlah</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(r, i) in current.rows" :key="i" :class="[`k-${r.kind}`, `lv-${r.level}`]">
              <td :style="{ paddingLeft: `${12 + r.level * 18}px` }">{{ r.label }}</td>
              <td class="code">{{ r.code ?? '' }}</td>
              <td class="num" :class="{ neg: (r.amount ?? 0) < 0 }">{{ r.kind === 'heading' ? '' : formatAccounting(r.amount) }}</td>
            </tr>
          </tbody>
        </table>

        <p v-if="current.note" class="fs-note" :class="current.note.tone">{{ current.note.text }}</p>
        <p class="fs-foot">{{ current.subtitle }} Angka negatif ditulis dalam kurung.</p>
      </article>
    </section>
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.fs-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; padding-bottom: 28px; }
.fs-actions { display: flex; gap: 8px; align-items: center; }

.fs-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px 22px; display: flex; flex-direction: column; gap: 18px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.fs-toolbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
.fs-tabs { display: inline-flex; gap: 4px; padding: 4px; background: #f3f4f6; border-radius: 10px; }
.fs-tabs button { height: 32px; padding: 0 14px; border: none; border-radius: 7px; background: none; font-size: 13px; font-weight: 500; color: #4b5563; cursor: pointer; }
.fs-tabs button.active { background: #fff; color: #034693; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }
.fs-filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.fs-select { width: 220px; height: 36px; }
.fs-period { width: 200px; }
.fs-draft { background: #fffbeb; border: 1px solid #fde68a; color: #92400e; border-radius: 10px; padding: 10px 14px; font-size: 13px; line-height: 1.5; }
.fs-draft a { color: #034693; font-weight: 500; margin-left: 6px; }
.fs-zero { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: #4b5563; cursor: pointer; }

.fs-sheet { width: 100%; max-width: 880px; margin: 0 auto; border: 1px solid var(--line); border-top: 5px solid #14467d; box-shadow: 0 10px 30px #132c4810; overflow-x: auto; border-radius: 10px; padding: 28px 32px 22px; background: #fff; }
.fs-sheet-head { text-align: center; margin-bottom: 18px; padding-bottom: 14px; border-bottom: 1px solid #e5e7eb; }
.fs-org { font-size: 12px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: #034693; }
.fs-sheet-head h2 { margin: 4px 0 6px; font-size: 18px; font-weight: 600; color: #111827; letter-spacing: -0.01em; }
.fs-sheet-head p { margin: 0; font-size: 13px; color: #4b5563; line-height: 1.5; }
.fs-unit-note { color: #9ca3af !important; font-size: 12px !important; }

.fs-table { width: 100%; border-collapse: collapse; font-size: 13.5px; color: #111827; }
.fs-table th { padding: 8px 12px; font-size: 12px; font-weight: 500; color: #6b7280; text-align: left; border-bottom: 1px solid #e5e7eb; background: #f9fafb; }
.fs-table td { padding: 7px 12px; border-bottom: 1px solid #f3f4f6; }
.fs-table .code { width: 130px; color: #9ca3af; font-size: 12px; font-variant-numeric: tabular-nums; }
.fs-table .num { width: 190px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.fs-table .num.neg { color: #b91c1c; }
.k-heading td { font-weight: 600; border-bottom: none; padding-top: 14px; }
.k-heading.lv-0 td { color: #034693; font-size: 12.5px; letter-spacing: 0.04em; text-transform: uppercase; }
.k-heading.lv-1 td { color: #374151; padding-top: 10px; }
.k-row td:first-child { color: #374151; }
.k-subtotal td { font-weight: 600; }
.k-subtotal .num, .k-total .num { border-top: 1px solid #9ca3af; }
.k-total td { font-weight: 600; background: #f9fafb; }
.k-grand td { font-weight: 700; background: #eef4fb; color: #0b2144; border-bottom: none; }
.k-grand .num { border-top: 1px solid #111827; border-bottom: 3px double #111827; }

.fs-note { margin: 14px 0 0; padding: 8px 12px; border-radius: 8px; font-size: 12.5px; }
.fs-note.ok { background: #ecfdf5; color: #047857; }
.fs-note.bad { background: #fef2f2; color: #b91c1c; }
.fs-foot { margin: 10px 0 0; font-size: 12px; color: #9ca3af; }

.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); border: 0; }

@media (max-width: 768px) {
  .fs-sheet { padding: 18px 12px; }
  .fs-select, .fs-period { width: 100%; }
  .fs-table .code { display: none; }
}
</style>
