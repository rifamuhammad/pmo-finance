<script setup lang="ts">
/**
 * FIN-24 Anggaran.
 * Anggaran unit mengikuti DRAUK. Bendahara mengimpor DRAUK, lalu membagi dana block grant tiap triwulan ke unit.
 * Manajer Unit mengecek dana yang masuk ke unitnya, lalu Staf Unit memakainya untuk pengajuan.
 * Manajer Unit hanya melihat unitnya (dibatasi di server).
 */
import { ref, computed, watch, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah, formatRupiahCompact } from '../../utils/format';
import AlertBanner from '../../components/AlertBanner.vue';
import BlockGrantAllocationPanel from '../blockgrant/BlockGrantAllocationPanel.vue';
import DraukImportDialog from './DraukImportDialog.vue';
import PrognosisDialog from './PrognosisDialog.vue';

interface Line {
  id: string;
  description: string;
  accountCode: string;
  pagu: number;
  reserved: number;
  committed: number;
  actual: number;
  remaining: number;
  triwulan: number[] | null;
  realisasiTriwulan: number[];
  bulanPelaksanaan: string | null;
  kodeDetil: string | null;
  subActivity: string | null;
  kelompokPagu: string | null;
  sumberDana: string | null;
  statusBarjas: string | null;
  prognosisBulanan: number[] | null;
  realisasiBulanan: number[];
}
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
  /** Rencana per triwulan dari impor DRAUK. Null kalau DRAUK diimpor tanpa pembagian triwulan. */
  triwulan: number[] | null;
  /** Realisasi per triwulan dari pembayaran yang sudah dicatat Bendahara. */
  realisasiTriwulan: number[];
  lines: Line[];
}
interface Summary {
  fiscalYear: number;
  units: UnitSummary[];
  totals: Omit<UnitSummary, 'budgetId' | 'docNumber' | 'businessUnit' | 'lines' | 'triwulan' | 'realisasiTriwulan'>;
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
const importOpen = ref(false);

const years = computed(() => [...new Set([thisYear + 1, thisYear, ...(summary.value?.yearsWithDrauk ?? [])])].sort((a, b) => b - a));
const isSingleUnit = computed(() => summary.value?.units.length === 1);
const shownUnits = computed(() => (summary.value?.units ?? []).filter((u) => !unitFilter.value || u.businessUnit.id === unitFilter.value));
const usedPct = (u: { pagu: number; committed: number; actual: number }) => (u.pagu > 0 ? ((u.committed + u.actual) / u.pagu) * 100 : 0);
const receivedPct = (u: { pagu: number; received: number }) => (u.pagu > 0 ? (u.received / u.pagu) * 100 : 0);
const usedTone = (pct: number) => (pct > 100 ? 'tone-bad' : pct >= 85 ? 'tone-warn' : '');
const formatPct = (pct: number) => `${pct.toLocaleString('id-ID', { maximumFractionDigits: 1 })}%`;
const TW = ['TW I', 'TW II', 'TW III', 'TW IV'];
/** Angka di tabel triwulan tanpa "Rp" supaya 8 sub-kolom muat; satuannya disebut di judul kartu. */
const formatAngka = (n: number) => Math.round(n).toLocaleString('id-ID');
/** Tampilan tabel DRAUK per Unit: per triwulan (seperti laporan RKATU) atau posisi dana. */
const view = ref<'triwulan' | 'dana'>('triwulan');
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const twMissing = computed(() => shownUnits.value.filter((u) => !u.triwulan).length);
const twTotals = computed(() => ({
  prognosis: [0, 1, 2, 3].map((i) => shownUnits.value.reduce((s, u) => s + (u.triwulan?.[i] ?? 0), 0)),
  realisasi: [0, 1, 2, 3].map((i) => shownUnits.value.reduce((s, u) => s + (u.realisasiTriwulan?.[i] ?? 0), 0)),
}));
/** Triwulan berjalan, hanya untuk tahun anggaran yang sedang berjalan. */
const currentTw = computed(() => (fiscalYear.value === thisYear ? Math.floor(new Date().getMonth() / 3) : -1));
/** Persen realisasi terhadap prognosis. Tanpa prognosis (DRAUK lama) tidak diberi label. */
const twPct = (real: number, prog: number | undefined) =>
  prog === undefined ? '' : prog > 0 ? formatPct((real / prog) * 100) : real > 0 ? 'di luar rencana' : '';
const BULAN_PENDEK = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
/** "2,3,4,5,9" menjadi "Feb-Mei, Sep": bulan berurutan diringkas jadi rentang. */
const bulanLabel = (b: string) => {
  const ms = b.split(',').map(Number).filter((m) => m >= 1 && m <= 12);
  const parts: string[] = [];
  for (let i = 0; i < ms.length; ) {
    let j = i;
    while (j + 1 < ms.length && ms[j + 1] === ms[j] + 1) j++;
    const a = BULAN_PENDEK[ms[i] - 1];
    parts.push(j - i >= 2 ? `${a}-${BULAN_PENDEK[ms[j] - 1]}` : ms.slice(i, j + 1).map((m) => BULAN_PENDEK[m - 1]).join(', '));
    i = j + 1;
  }
  return parts.length === 12 ? 'Jan-Des' : parts.join(', ');
};

/** Lihat Prognosis per pos (bulan, triwulan, deviasi), seperti di e-Budgeting. */
const prognosisOf = ref<{ line: Line; unitName: string } | null>(null);
const openPrognosis = (line: Line, unitName: string) => (prognosisOf.value = { line, unitName });

/** Rekap per Kelompok Pagu atau Sumber Dana, dihitung dari pos unit yang sedang ditampilkan. */
const rekapBy = ref<'kelompokPagu' | 'sumberDana'>('kelompokPagu');
interface RekapRow { key: string; pos: number; pagu: number; realisasi: number; remaining: number }
const rekap = computed(() => {
  const map = new Map<string, RekapRow>();
  for (const u of shownUnits.value) {
    for (const l of u.lines) {
      const key = l[rekapBy.value]?.trim() || 'Belum diisi';
      const r = map.get(key) ?? { key, pos: 0, pagu: 0, realisasi: 0, remaining: 0 };
      r.pos += 1;
      r.pagu += l.pagu;
      r.realisasi += sum(l.realisasiBulanan ?? l.realisasiTriwulan);
      r.remaining += l.remaining;
      map.set(key, r);
    }
  }
  const rows = [...map.values()].sort((a, b) => (a.key === 'Belum diisi' ? 1 : b.key === 'Belum diisi' ? -1 : b.pagu - a.pagu));
  const total = rows.reduce((t, r) => ({ ...t, pos: t.pos + r.pos, pagu: t.pagu + r.pagu, realisasi: t.realisasi + r.realisasi, remaining: t.remaining + r.remaining }), {
    key: 'Total', pos: 0, pagu: 0, realisasi: 0, remaining: 0,
  });
  return { rows, total };
});
const rekapPct = (r: { pagu: number; realisasi: number }) => (r.pagu > 0 ? (r.realisasi / r.pagu) * 100 : 0);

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

async function onImported(message: string, year: number) {
  importOpen.value = false;
  notice.value = message;
  if (fiscalYear.value !== year) fiscalYear.value = year;
  else await load();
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
        <p v-if="isAlokasi && canImport" class="rev-subtitle">
          Bendahara mengimpor DRAUK dan membagi dana block grant tiap triwulan ke unit. Manajer Unit mengecek dana yang masuk ke unitnya.
        </p>
        <p v-else-if="isAlokasi" class="rev-subtitle">
          Dana block grant yang dibagi Bendahara untuk unit Anda. Cek nominalnya, lalu terima supaya bisa dipakai untuk pengajuan, atau kembalikan kalau tidak sesuai.
        </p>
        <p v-else class="rev-subtitle">
          Bandingkan pagu tahunan, dana yang diterima, dan penggunaannya per unit.
        </p>
      </div>
      <div v-if="!isAlokasi" class="rev-top-actions">
        <select v-model.number="fiscalYear" class="pill-month-input" aria-label="Tahun anggaran">
          <option v-for="y in years" :key="y" :value="y">DRAUK {{ y }}</option>
        </select>
        <button v-if="canImport" type="button" class="pill-btn-navy" @click="importOpen = true">Impor DRAUK</button>
      </div>
    </div>

    <PrognosisDialog
      :open="!!prognosisOf"
      :line="prognosisOf?.line ?? null"
      :unit-name="prognosisOf?.unitName ?? ''"
      :fiscal-year="fiscalYear"
      @close="prognosisOf = null"
    />
    <DraukImportDialog v-if="canImport && !isAlokasi" :open="importOpen" :master="master" :year="fiscalYear" @close="importOpen = false" @imported="onImported" />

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
          {{ $unit(u.businessUnit) }}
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
        <strong class="kpi-value money" :title="formatRupiah(summary.totals.pagu)">{{ formatRupiahCompact(summary.totals.pagu) }}</strong>
        <span class="kpi-foot">{{ summary.units.length }} unit bisnis</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Dana Block Grant Diterima</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 21h18"/><path d="M3 10h18"/><path d="M5 6l7-3 7 3"/><path d="M6 10v11"/><path d="M18 10v11"/></svg></span>
        </div>
        <strong class="kpi-value money" :title="formatRupiah(summary.totals.received)">{{ formatRupiahCompact(summary.totals.received) }}</strong>
        <span class="kpi-foot">
          {{ summary.totals.receivedUnchecked ? `${formatRupiah(summary.totals.receivedUnchecked)} menunggu dicek unit` : 'Semua dana sudah dicek unit' }}
        </span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Terpakai</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/></svg></span>
        </div>
        <strong class="kpi-value money" :title="formatRupiah(summary.totals.committed + summary.totals.actual)">{{ formatRupiahCompact(summary.totals.committed + summary.totals.actual) }}</strong>
        <span class="kpi-foot">{{ formatRupiah(summary.totals.reserved) }} masih dipesan pengajuan</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Dana Unit Tersedia</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="2" y="6" width="20" height="14" rx="2"/><path d="M16 13h2"/><path d="M2 10h20"/></svg></span>
        </div>
        <strong class="kpi-value money" :title="formatRupiah(summary.totals.availableFunds)">{{ formatRupiahCompact(summary.totals.availableFunds) }}</strong>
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

    <section v-if="!loading && shownUnits.length" class="poital-card dx-fade-in" aria-label="Rekap pagu">
      <div class="card-head-row">
        <div>
          <h2 class="card-title">Rekap per {{ rekapBy === 'kelompokPagu' ? 'Kelompok Pagu' : 'Sumber Dana' }}</h2>
          <span class="card-sub">Pagu dan realisasi pembayaran, dikelompokkan dari kolom DRAUK.</span>
        </div>
        <div class="view-switch" role="tablist" aria-label="Kelompok rekap">
          <button type="button" role="tab" :aria-selected="rekapBy === 'kelompokPagu'" :class="{ active: rekapBy === 'kelompokPagu' }" @click="rekapBy = 'kelompokPagu'">Kelompok Pagu</button>
          <button type="button" role="tab" :aria-selected="rekapBy === 'sumberDana'" :class="{ active: rekapBy === 'sumberDana' }" @click="rekapBy = 'sumberDana'">Sumber Dana</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="clean-table rekap-table">
          <thead>
            <tr>
              <th>{{ rekapBy === 'kelompokPagu' ? 'Kelompok Pagu' : 'Sumber Dana' }}</th>
              <th class="col-num">Pos</th>
              <th class="col-num">Pagu</th>
              <th class="col-num">Realisasi</th>
              <th class="rekap-bar-col">% Realisasi</th>
              <th class="col-num">Sisa Pagu</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rekap.rows" :key="r.key">
              <td :class="{ 'text-muted': r.key === 'Belum diisi' }">{{ r.key }}</td>
              <td class="col-num">{{ r.pos }}</td>
              <td class="col-num money">{{ formatRupiah(r.pagu) }}</td>
              <td class="col-num money text-pos">{{ formatRupiah(r.realisasi) }}</td>
              <td class="rekap-bar-col">
                <div class="rekap-bar">
                  <div class="dx-progress-track"><div class="dx-progress-fill" :class="usedTone(rekapPct(r))" :style="{ width: `${Math.min(100, rekapPct(r))}%` }"></div></div>
                  <span>{{ formatPct(rekapPct(r)) }}</span>
                </div>
              </td>
              <td class="col-num money" :class="{ 'text-neg': r.remaining < 0 }">{{ formatRupiah(r.remaining) }}</td>
            </tr>
            <tr v-if="rekap.rows.length > 1" class="total-row">
              <td>Total</td>
              <td class="col-num">{{ rekap.total.pos }}</td>
              <td class="col-num money">{{ formatRupiah(rekap.total.pagu) }}</td>
              <td class="col-num money">{{ formatRupiah(rekap.total.realisasi) }}</td>
              <td class="rekap-bar-col"><div class="rekap-bar"><span>{{ formatPct(rekapPct(rekap.total)) }}</span></div></td>
              <td class="col-num money">{{ formatRupiah(rekap.total.remaining) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="rekap.rows.some((r) => r.key === 'Belum diisi')" class="card-note">
        "Belum diisi" berisi pos dari DRAUK lama yang diimpor sebelum kolom {{ rekapBy === 'kelompokPagu' ? 'Kelompok Pagu' : 'Sumber Dana' }} dibaca.
      </p>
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
          <span v-if="view === 'triwulan'" class="card-sub">
            Prognosis (rencana) dan realisasi tiap triwulan, seperti laporan RKATU. Nilai dalam Rupiah. Klik unit untuk melihat rincian per pos.
          </span>
          <span v-else class="card-sub">Pagu, dana yang sudah diterima, dan sisa tiap unit. Klik unit untuk melihat rincian per pos.</span>
        </div>
        <div class="view-switch" role="tablist" aria-label="Tampilan tabel">
          <button type="button" role="tab" :aria-selected="view === 'triwulan'" :class="{ active: view === 'triwulan' }" @click="view = 'triwulan'">Per Triwulan</button>
          <button type="button" role="tab" :aria-selected="view === 'dana'" :class="{ active: view === 'dana' }" @click="view = 'dana'">Posisi Dana</button>
        </div>
      </div>

      <div v-if="view === 'triwulan'" class="table-wrap">
        <table class="clean-table tw-table">
          <thead>
            <tr>
              <th rowspan="2" class="sticky-col">Unit Bisnis / Pos</th>
              <th rowspan="2" class="col-num">Pagu</th>
              <th v-for="(t, i) in TW" :key="t" colspan="2" class="tw-group" :class="{ 'tw-now': i === currentTw }">
                {{ t }}<span v-if="i === currentTw" class="tw-now-tag">berjalan</span>
              </th>
              <th rowspan="2" class="col-num tw-sep">Total Realisasi</th>
              <th rowspan="2" class="col-num">Sisa Pagu</th>
            </tr>
            <tr class="tw-subhead">
              <template v-for="(t, i) in TW" :key="t">
                <th class="col-num tw-sep" :class="{ 'tw-now': i === currentTw }">Prognosis</th>
                <th class="col-num" :class="{ 'tw-now': i === currentTw }">Realisasi</th>
              </template>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!shownUnits.length">
              <td colspan="12" class="empty-cell">
                Belum ada DRAUK {{ fiscalYear }}.
                {{ canImport ? 'Impor file DRAUK lewat tombol Impor DRAUK di kanan atas.' : 'DRAUK diimpor oleh Bendahara.' }}
              </td>
            </tr>
            <template v-for="u in shownUnits" :key="u.budgetId">
              <tr class="unit-row" :aria-expanded="expanded.has(u.budgetId)" @click="toggle(u.budgetId)">
                <td class="sticky-col">
                  <div class="unit-cell">
                    <span class="expand-caret" :class="{ open: expanded.has(u.budgetId) }" aria-hidden="true">›</span>
                    <div>
                      <strong>{{ u.businessUnit.name }}</strong>
                      <span class="unit-mini-tag">{{ $unit(u.businessUnit) }}</span>
                      <div class="cell-sub">{{ u.docNumber }} · {{ u.lines.length }} pos</div>
                    </div>
                  </div>
                </td>
                <td class="col-num money"><strong>{{ formatAngka(u.pagu) }}</strong></td>
                <template v-for="(t, i) in TW" :key="t">
                  <td class="col-num money tw-sep" :class="{ 'tw-now': i === currentTw, 'tw-muted': !u.triwulan?.[i] }">{{ u.triwulan ? formatAngka(u.triwulan[i]) : '-' }}</td>
                  <td class="col-num tw-real-cell" :class="{ 'tw-now': i === currentTw }">
                    <div class="money" :class="u.realisasiTriwulan[i] === 0 ? 'tw-muted' : u.triwulan && u.realisasiTriwulan[i] > u.triwulan[i] ? 'text-neg' : 'text-pos'">{{ formatAngka(u.realisasiTriwulan[i]) }}</div>
                    <div v-if="u.realisasiTriwulan[i] > 0 && twPct(u.realisasiTriwulan[i], u.triwulan?.[i])" class="tw-pct">{{ twPct(u.realisasiTriwulan[i], u.triwulan?.[i]) }}</div>
                  </td>
                </template>
                <td class="col-num tw-sep"><strong class="money">{{ formatAngka(sum(u.realisasiTriwulan)) }}</strong></td>
                <td class="col-num money" :class="{ 'text-neg': u.remainingPagu < 0 }">{{ formatAngka(u.remainingPagu) }}</td>
              </tr>
              <template v-if="expanded.has(u.budgetId)">
                <tr v-for="l in u.lines" :key="l.id" class="line-row line-click" title="Lihat prognosis per bulan" @click="openPrognosis(l, u.businessUnit.name)">
                  <td class="sticky-col">
                    <div class="caret-indent">{{ l.description }}</div>
                    <div class="cell-sub caret-indent">
                      {{ l.accountCode || 'Akun belum diisi' }}<template v-if="l.bulanPelaksanaan"> · {{ bulanLabel(l.bulanPelaksanaan) }}</template>
                    </div>
                    <button type="button" class="prog-link" @click.stop="openPrognosis(l, u.businessUnit.name)">Lihat Prognosis ›</button>
                  </td>
                  <td class="col-num money">{{ formatAngka(l.pagu) }}</td>
                  <template v-for="(t, i) in TW" :key="t">
                    <td class="col-num money tw-sep" :class="{ 'tw-now': i === currentTw, 'tw-muted': !l.triwulan?.[i] }">{{ l.triwulan ? formatAngka(l.triwulan[i]) : '-' }}</td>
                    <td class="col-num tw-real-cell" :class="{ 'tw-now': i === currentTw }">
                      <div class="money" :class="l.realisasiTriwulan[i] === 0 ? 'tw-muted' : l.triwulan && l.realisasiTriwulan[i] > l.triwulan[i] ? 'text-neg' : 'text-pos'">{{ formatAngka(l.realisasiTriwulan[i]) }}</div>
                      <div v-if="l.realisasiTriwulan[i] > 0 && twPct(l.realisasiTriwulan[i], l.triwulan?.[i])" class="tw-pct">{{ twPct(l.realisasiTriwulan[i], l.triwulan?.[i]) }}</div>
                    </td>
                </template>
                  <td class="col-num money tw-sep">{{ formatAngka(sum(l.realisasiTriwulan)) }}</td>
                  <td class="col-num money" :class="{ 'text-neg': l.remaining < 0 }">{{ formatAngka(l.remaining) }}</td>
                </tr>
              </template>
            </template>
            <tr v-if="summary && shownUnits.length > 1" class="total-row">
              <td class="sticky-col">Total {{ shownUnits.length }} unit</td>
              <td class="col-num money">{{ formatAngka(sum(shownUnits.map((u) => u.pagu))) }}</td>
              <template v-for="(t, i) in TW" :key="t">
                <td class="col-num money tw-sep" :class="{ 'tw-now': i === currentTw }">{{ formatAngka(twTotals.prognosis[i]) }}</td>
                <td class="col-num tw-real-cell" :class="{ 'tw-now': i === currentTw }">
                  <div class="money">{{ formatAngka(twTotals.realisasi[i]) }}</div>
                  <div v-if="twTotals.realisasi[i] > 0 && twTotals.prognosis[i] > 0" class="tw-pct">{{ twPct(twTotals.realisasi[i], twTotals.prognosis[i]) }}</div>
                </td>
              </template>
              <td class="col-num money tw-sep">{{ formatAngka(sum(twTotals.realisasi)) }}</td>
              <td class="col-num money">{{ formatAngka(sum(shownUnits.map((u) => u.remainingPagu))) }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else class="table-wrap">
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
                {{ canImport ? 'Impor file DRAUK lewat tombol Impor DRAUK di kanan atas.' : 'DRAUK diimpor oleh Bendahara.' }}
              </td>
            </tr>
            <template v-for="u in shownUnits" :key="u.budgetId">
              <tr class="unit-row" :aria-expanded="expanded.has(u.budgetId)" @click="toggle(u.budgetId)">
                <td>
                  <div class="unit-cell">
                    <span class="expand-caret" :class="{ open: expanded.has(u.budgetId) }" aria-hidden="true">›</span>
                    <div>
                      <strong>{{ u.businessUnit.name }}</strong>
                      <span class="unit-mini-tag">{{ $unit(u.businessUnit) }}</span>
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
                      {{ l.accountCode || 'Akun belum diisi' }}<template v-if="l.pagu === 0"> · harga belum diisi di DRAUK</template><template v-if="l.bulanPelaksanaan"> · {{ bulanLabel(l.bulanPelaksanaan) }}</template>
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
      <p v-if="view === 'triwulan' && shownUnits.length" class="card-note">
        Baris atas tiap triwulan adalah prognosis (rencana dari file DRAUK), baris bawah realisasi dari pembayaran yang sudah dicatat Bendahara
        menurut tanggal bayar. Merah berarti realisasi melebihi rencana triwulan itu. Klik pos untuk melihat prognosis per bulan beserta deviasinya.
        <template v-if="twMissing"> {{ twMissing }} unit belum punya prognosis karena DRAUK-nya diimpor tanpa kolom bulan atau Prognosis TW; impor ulang pakai template supaya terisi.</template>
      </p>
      <p v-if="view === 'dana' && shownUnits.length" class="card-note">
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
.view-switch { display: inline-flex; padding: 3px; border-radius: 10px; background: #f1f3f6; gap: 2px; flex-shrink: 0; }
.view-switch button { height: 30px; padding: 0 14px; border: none; border-radius: 8px; background: transparent; color: #4b5563; font-size: 13px; font-weight: 500; cursor: pointer; }
.view-switch button.active { background: #ffffff; color: #034693; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }
.tw-table th, .tw-table td { white-space: nowrap; padding-left: 8px; padding-right: 8px; }
.tw-table td:first-child { white-space: normal; min-width: 200px; }
.tw-table { font-variant-numeric: tabular-nums; }
.tw-table th.tw-group { text-align: center; color: #374151; font-weight: 600; border-bottom: 1px solid #e5e7eb; border-left: 1px solid #e5e7eb; padding-top: 8px; padding-bottom: 8px; }
.tw-table .tw-subhead th { border-top: none; font-size: 11px; padding-top: 7px; padding-bottom: 7px; }
.tw-table .tw-sep { border-left: 1px solid #eef0f3; }
.tw-table thead .tw-sep { border-left-color: #e5e7eb; }
.tw-table td.tw-real-cell { vertical-align: middle; }
.tw-muted { color: #c0c4cc !important; }
.text-pos { color: #047857; }
.tw-pct { margin-top: 2px; color: #6b7280; font-size: 11px; }
.tw-table .tw-now { background: #f5f8fd; }
.tw-table .sticky-col { position: sticky; left: 0; z-index: 1; background: #ffffff; box-shadow: inset -1px 0 0 #eef0f3; }
.tw-table th.sticky-col { background: #fafafa; z-index: 2; }
.tw-table .line-row td.sticky-col, .tw-table .total-row td.sticky-col { background: #fafafa; }
.tw-table tbody tr:hover td.sticky-col { background: #f9fafb; }
.tw-now-tag { margin-left: 6px; padding: 1px 6px; border-radius: 999px; background: #034693; color: #ffffff; font-size: 10px; font-weight: 500; vertical-align: middle; }
.line-click { cursor: pointer; }
.line-click:hover td { background: #f8fafd; }
.prog-link { display: inline-block; margin: 3px 0 0 22px; padding: 0; border: none; background: none; color: #034693; font-size: 12px; font-weight: 500; cursor: pointer; }
.prog-link:hover { text-decoration: underline; }
.rekap-table th, .rekap-table td { white-space: nowrap; }
.rekap-table td:first-child { white-space: normal; min-width: 180px; }
.rekap-bar-col { width: 200px; }
.rekap-bar { display: flex; align-items: center; gap: 10px; }
.rekap-bar .dx-progress-track { flex: 1; }
.rekap-bar span { min-width: 48px; text-align: right; font-size: 12.5px; color: #374151; font-variant-numeric: tabular-nums; }
.text-muted { color: #9ca3af; font-style: italic; }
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
