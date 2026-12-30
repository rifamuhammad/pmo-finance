<script setup lang="ts">
import './report.css';
import { useLedgerFilters } from './filters';
/**
 * FIN-58: Daftar Jurnal di modul Akuntansi (hanya melihat).
 * Jurnal tercatat otomatis dari transaksi: pembayaran, setor pajak, penerimaan, penyusutan.
 * Salah catat diperbaiki lewat jurnal koreksi oleh Manajer Keuangan di halaman Tutup Buku.
 */
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah } from '../../utils/format';
import AlertBanner from '../../components/AlertBanner.vue';
import StepHint from './StepHint.vue';
import { acc, fmtDate, sourceLabel } from './ledger';

interface Unit { id: string; code: string; name: string }
interface Period { id: string; code: string; name: string; startDate?: string }
interface Line { id: string; accountCode: string; account?: { name: string }; description: string; debit: number; credit: number }
interface Journal {
  id: string;
  journalNumber: string;
  entryDate: string;
  sourceType: string;
  sourceDocNumber: string | null;
  entryKind?: string;
  description: string;
  status: string;
  totalDebit: number;
  createdByName: string;
  businessUnit?: { code: string };
  lines: Line[];
}

const auth = useAuthStore();
const route = useRoute();
const units = ref<Unit[]>([]);
const periods = ref<Period[]>([]);
const { unitId, periodId, restore } = useLedgerFilters(units, periods, true);
const source = ref('');
const journalSearch = typeof route.query.search === 'string' ? route.query.search : '';
const search = ref(journalSearch);
const journals = ref<Journal[]>([]);
const loading = ref(true);
const errorMsg = ref('');
const selected = ref<Journal>();
const drawer = ref<HTMLDialogElement>();
function showEntry(entry: Journal) {
  selected.value = entry;
  drawer.value?.showModal();
}
const limit = ref(50);
const isCloser = computed(() => ['FINANCE_MANAGER', 'SUPER_ADMIN'].includes(auth.user?.roleCode ?? ''));

const monthOptions = computed(() => periods.value.filter((p) => p.code.startsWith('FP-')).sort((a, b) => b.code.localeCompare(a.code)));
const monthLabel = (p: Period) => (p.startDate ? new Date(p.startDate).toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : p.name);
const selectedMonth = computed(() => {
  const period = monthOptions.value.find(p => p.id === periodId.value);
  return period ? monthLabel(period) : 'Semua bulan';
});
const sources = computed(() => [...new Set(journals.value.map((j) => j.sourceType))].sort((a, b) => sourceLabel(a).localeCompare(sourceLabel(b))));
const filtered = computed(() => (source.value ? journals.value.filter((j) => j.sourceType === source.value) : journals.value));
const shown = computed(() => filtered.value.slice(0, limit.value));
const total = computed(() => filtered.value.reduce((s, j) => s + j.totalDebit, 0));

const breakdown = computed(() => {
  const sums = new Map<string, number>();
  for (const journal of filtered.value) {
    sums.set(journal.sourceType, (sums.get(journal.sourceType) ?? 0) + journal.totalDebit);
  }
  const sorted = [...sums].sort((a, b) => b[1] - a[1]);
  const groups = sorted.slice(0, 2).map(([key, amount]) => ({ label: sourceLabel(key), amount }));
  if (sorted.length > 2) {
    groups.push({ label: 'Lainnya', amount: sorted.slice(2).reduce((sum, [, amount]) => sum + amount, 0) });
  }
  return groups;
});

const STATUS: Record<string, { label: string; cls: string }> = {
  POSTED: { label: 'Tercatat', cls: 'ok' },
  REVERSED: { label: 'Dibalik', cls: 'muted' },
  DRAFT: { label: 'Draf', cls: 'warn' },
};

let timer: ReturnType<typeof setTimeout> | undefined;
let sequence = 0;
async function load() {
  const request = ++sequence;
  loading.value = true;
  errorMsg.value = '';
  try {
    const q = new URLSearchParams();
    if (unitId.value) q.set('businessUnitId', unitId.value);
    if (periodId.value) q.set('fiscalPeriodId', periodId.value);
    if (search.value.trim()) q.set('search', search.value.trim());
    const results = (await api.get<Journal[]>(`/accounting/journals?${q}`)).data ?? [];
    if (request !== sequence) return;
    journals.value = results;
    const exact = results.find(j => j.journalNumber === journalSearch);
    if (exact && search.value === journalSearch && !selected.value) showEntry(exact);
    limit.value = 50;
  } catch (err) {
    if (request !== sequence) return;
    journals.value = [];
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat jurnal.';
  } finally {
    if (request === sequence) loading.value = false;
  }
}

watch([unitId, periodId], load);
onUnmounted(() => clearTimeout(timer));
watch(search, () => {
  sequence++;
  loading.value = true;
  clearTimeout(timer);
  timer = setTimeout(load, 350);
});

onMounted(async () => {
  try {
    const res = await api.get<any>('/master/overview');
    units.value = res.data?.businessUnits ?? [];
    periods.value = res.data?.fiscalPeriods ?? [];
    restore();
  } catch {
    // Tanpa filter, semua jurnal tetap dimuat.
  }
  if (!periodId.value && !unitId.value) await load();
});
</script>

<template>
  <div class="dj-page report-view dx-fade-in">
    <div class="report-heading">
      <div class="report-intro">
        <i class="pi pi-list" aria-hidden="true"></i>
        <div>
          <h1>Daftar Jurnal</h1>
          <p>Telusuri jurnal otomatis dan periksa rincian debit serta kredit tiap transaksi.</p>
        </div>
      </div>
      <router-link v-if="isCloser" to="/laporan/siklus-akuntansi" class="pill-btn-soft"><i class="pi pi-pencil" aria-hidden="true"></i>Buat jurnal koreksi</router-link>
    </div>

    <StepHint />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <section v-if="!loading && filtered.length" class="journal-overview" aria-label="Ringkasan jurnal">
      <div class="journal-total">
        <span>Total debit</span>
        <strong>{{ formatRupiah(total) }}</strong>
        <span>{{ filtered.length }} jurnal · {{ selectedMonth }}</span>
      </div>
      <div class="composition">
        <strong>Debit per sumber</strong>
        <div v-if="total > 0" class="distribution" aria-hidden="true">
          <span v-for="group in breakdown" :key="group.label" :style="{ flexGrow: group.amount / total }"></span>
        </div>
        <div class="legend">
          <div v-for="group in breakdown" :key="group.label">
            <span>{{ group.label }}</span>
            <b>{{ formatRupiah(group.amount) }}</b>
          </div>
        </div>
      </div>
    </section>

    <section class="dj-card">
      <h2>Transaksi jurnal</h2>
      <div class="dj-filters">
        <select v-model="periodId" class="form-input" aria-label="Bulan">
          <option value="">Semua bulan</option>
          <option v-for="p in monthOptions" :key="p.id" :value="p.id">{{ monthLabel(p) }}</option>
        </select>
        <select v-model="unitId" class="form-input" aria-label="Unit">
          <option value="">Semua unit</option>
          <option v-for="u in units" :key="u.id" :value="u.id">{{ $unit(u) }}</option>
        </select>
        <select v-model="source" class="form-input" aria-label="Sumber">
          <option value="">Semua sumber</option>
          <option v-for="s in sources" :key="s" :value="s">{{ sourceLabel(s) }}</option>
        </select>
        <input v-model="search" class="form-input dj-search" placeholder="Cari nomor jurnal, dokumen, atau keterangan" aria-label="Cari" />
      </div>



      <div v-if="loading" class="dx-skel" style="height: 220px; border-radius: 10px"></div>
      <div v-else-if="!filtered.length" class="dj-empty">
        Belum ada jurnal di bulan ini. Jurnal muncul sendiri saat Bendahara membayar vendor, menyetor pajak, atau saat penerimaan dicatat.
      </div>
      <div v-else class="dj-table-wrap">
        <table class="dj-table">
          <thead>
            <tr>
              <th class="date">Tanggal</th>
              <th>Sumber</th>
              <th>Keterangan</th>
              <th>Unit</th>
              <th class="num">Jumlah</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="j in shown" :key="j.id">
              <tr class="row" @click="showEntry(j)">
                <td class="date">
                  <button type="button" class="expand-entry" aria-haspopup="dialog" :aria-label="'Rincian ' + j.journalNumber">
                    <i class="pi pi-chevron-right" aria-hidden="true"></i>
                    {{ fmtDate(j.entryDate) }}
                  </button>
                </td>
                <td>
                  <strong>{{ sourceLabel(j.sourceType) }}</strong>
                  <span class="sub">{{ j.sourceDocNumber || j.journalNumber }}</span>
                </td>
                <td class="desc">{{ j.description }}</td>
                <td>{{ j.businessUnit ? $unit(j.businessUnit) : '-' }}</td>
                <td class="num">{{ acc(j.totalDebit) }}</td>
                <td><span class="chip" :class="STATUS[j.status]?.cls">{{ STATUS[j.status]?.label ?? j.status }}</span></td>
              </tr>
            </template>
          </tbody>
        </table>
        <button v-if="filtered.length > shown.length" type="button" class="pill-btn-soft dj-more" @click="limit += 50">Tampilkan {{ Math.min(50, filtered.length - shown.length) }} lagi</button>
      </div>
    </section>
    <dialog ref="drawer" aria-labelledby="journal-title" @close="selected = undefined">
      <template v-if="selected">
        <header>
          <h2 id="journal-title">{{ selected.journalNumber }}</h2>
          <button autofocus type="button" aria-label="Tutup rincian" @click="drawer?.close()"><i class="pi pi-times"></i></button>
        </header>
        <p>{{ fmtDate(selected.entryDate) }} · {{ sourceLabel(selected.sourceType) }}</p>
        <p>{{ selected.description }}</p>
        <p>Dicatat oleh {{ selected.createdByName }}</p>
        <div class="dj-table-wrap">
          <table class="inner">
            <thead><tr><th>Akun</th><th class="num">Debit</th><th class="num">Kredit</th></tr></thead>
            <tbody>
              <tr v-for="line in selected.lines" :key="line.id">
                <td>{{ line.accountCode }} · {{ line.account?.name ?? line.description }}</td>
                <td class="num">{{ acc(line.debit) }}</td>
                <td class="num">{{ acc(line.credit) }}</td>
              </tr>
            </tbody>
            <tfoot><tr><th>Total</th><th class="num">{{ acc(selected.totalDebit) }}</th><th class="num">{{ acc(selected.lines.reduce((sum, line) => sum + Number(line.credit), 0)) }}</th></tr></tfoot>
          </table>
        </div>
      </template>
    </dialog>
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.dj-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; padding-bottom: 28px; }
.dj-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px 20px; display: flex; flex-direction: column; gap: 12px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.dj-filters { display: flex; gap: 8px; flex-wrap: wrap; }
.form-input { height: 36px; padding: 0 10px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 13.5px; color: #111827; background: #fff; outline: none; width: 200px; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.dj-search { flex: 1; min-width: 240px; }

.dj-empty { padding: 32px; text-align: center; font-size: 13.5px; color: #6b7280; max-width: 620px; margin: 0 auto; line-height: 1.5; }
.dj-table-wrap { overflow-x: auto; }
.dj-table { width: 100%; border-collapse: collapse; font-size: 13.5px; color: #111827; }
.dj-table th { padding: 8px 12px; font-size: 12px; font-weight: 500; color: #6b7280; text-align: left; border-bottom: 1px solid #e5e7eb; background: #f9fafb; white-space: nowrap; }
.dj-table td { padding: 9px 12px; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
.dj-table .date { width: 110px; white-space: nowrap; }
.dj-table .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.dj-table .desc { color: #374151; min-width: 260px; }
.dj-table strong { display: block; font-weight: 500; }
.dj-table .sub { font-size: 12px; color: #6b7280; }
.row { cursor: pointer; }
.row:hover td, .row.open td { background: #f5f8fc; }
.chip { font-size: 12px; padding: 2px 8px; border-radius: 999px; white-space: nowrap; }
.chip.ok { background: #ecfdf5; color: #047857; }
.chip.muted { background: #f3f4f6; color: #6b7280; }
.chip.warn { background: #fffbeb; color: #b45309; }
.inner { width: 100%; max-width: 720px; border-collapse: collapse; font-size: 13px; }
.inner th { background: none; border-bottom: 1px solid #e5e7eb; padding: 4px 0; }
.inner td { padding: 4px 0; border-bottom: 1px dashed #eef0f3; background: none; }
.inner .num { width: 140px; }
dialog { position: fixed; margin: 0 0 0 auto; width: min(620px, 100%); max-width: 100%; height: 100dvh; max-height: 100dvh; padding: 24px; border: 0; color: var(--ink); font-size: 14px; }
dialog::backdrop { background: #10294766; }
dialog header { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
dialog h2 { font-size: 18px; overflow-wrap: anywhere; }
dialog button { background: #eef4fb; border: none; border-radius: 9px; padding: 12px; cursor: pointer; }
dialog .inner :is(td, th) { padding: 12px 8px; }
dialog .inner .num { text-align: right; white-space: nowrap; }
.dj-more { margin: 12px auto 0; display: block; }

.journal-overview {
  display: grid;
  grid-template-columns: minmax(240px, 32%) 1fr;
  background: white;
  border: 1px solid var(--line);
  border-radius: 16px;
  overflow: hidden;
}
.journal-total, .composition {
  display: grid;
  align-content: center;
  gap: 10px;
  padding: 22px 24px;
  font-size: 13px;
  color: var(--ink);
}
.journal-total { background: var(--finance-feature,#153b61); color: #d9ebff; }
.journal-total strong { font-size: clamp(22px, 2vw, 30px); color: white; letter-spacing: -.035em; overflow-wrap: anywhere; }
.distribution { display: flex; height: 9px; border-radius: 6px; overflow: hidden; gap: 2px; }
.legend { display: flex; gap: 12px 24px; flex-wrap: wrap; }
.legend div { display: grid; gap: 4px; color: var(--muted); }
.legend b { color: var(--ink); padding-left: 15px; }
.legend span::before { content: ''; display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 7px; }
.distribution span, .legend span::before { background: #2864c5; }
.distribution span:nth-child(2), .legend div:nth-child(2) span::before { background: #0fa88f; }
.distribution span:nth-child(3), .legend div:nth-child(3) span::before { background: #eeac36; }
.dj-card h2 { margin: 0; font-size: 16px; color: var(--ink); }
.dj-card .dj-filters { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)) minmax(0, 2fr); background: transparent; border: none; padding: 0; }
.dj-card .dj-filters .form-input { width: 100%; min-width: 0; }
.expand-entry { background: none; border: none; padding: 0; font: inherit; color: inherit; cursor: pointer; }
.expand-entry i { color: #2864c5; font-size: 11px; margin-right: 5px; }
.dj-table .row td { padding-block: 15px; vertical-align: middle; }
.dj-table .row .num { font-weight: 650; }
@media (max-width: 900px) {
  .journal-overview { grid-template-columns: 1fr; }
  .dj-card .dj-filters { grid-template-columns: 1fr 1fr; }
  .dj-filters .dj-search { grid-column: 1 / -1; grid-row: 1; }
  .dj-filters select:last-of-type { grid-column: 1 / -1; }
  .journal-total, .composition { padding: 16px; }
}
@media (max-width: 600px) {
  .dj-table > thead { display: none; }
  .dj-table, .dj-table > tbody { display: block; }
  .dj-table .row { display: grid; grid-template-columns: 1fr auto; gap: 8px; border-top: 1px solid var(--line); padding: 14px 0; }
  .dj-table .row td { padding: 0; border: none; min-width: 0; overflow-wrap: anywhere; }
  .row td:nth-child(2), .row .desc { grid-column: 1 / -1; }
  .row td:last-child { grid-area: 1 / 2; text-align: right; }
  .lines > td { overflow-x: auto; }
}
</style>
