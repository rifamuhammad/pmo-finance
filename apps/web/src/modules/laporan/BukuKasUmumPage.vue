<script setup lang="ts">
import './report.css';
import { useRoute } from 'vue-router';
import CashTrend from './CashTrend.vue';
import { useBookMonth } from './filters';
import { computed, ref, watch } from 'vue';
import AlertBanner from '../../components/AlertBanner.vue';
import PaginationControl from '../../components/PaginationControl.vue';
import { api, downloadApiBlob } from '../../services/api';
import { useAuthStore } from '../../stores/auth';
import { formatDate } from '../../utils/format';

type Scope = 'TUNAI' | 'GABUNGAN' | 'PENERIMAAN' | 'PENGELUARAN';
interface Row {
  date: string;
  journalNumber: string;
  description: string;
  reference: string;
  books: string[];
  cashIn: string;
  cashOut: string;
  transfer: string;
  balance: string;
}
interface CashBook {
  revision: string;
  status: string;
  opening: string;
  totalIn: string;
  totalOut: string;
  totalTransfer: string;
  closing: string;
  rows: Row[];
  notices: { account: string; status: string; detail: string; link: string }[];
}

const auth = useAuthStore();
const month = useBookMonth();
const scope = ref<Scope>(useRoute().query.scope === 'TUNAI' ? 'TUNAI' : 'GABUNGAN');
const report = ref<CashBook>();
const busy = ref(false);
const exporting = ref(false);
const error = ref('');
const currentPage = ref(1);
const pageSize = ref(25);
const validMonth = computed(() => /^20\d{2}-(0[1-9]|1[0-2])$/.test(month.value));
const query = computed(() => new URLSearchParams({ month: month.value, scope: scope.value }).toString());
const rows = computed(() => report.value?.rows.slice((currentPage.value - 1) * pageSize.value, currentPage.value * pageSize.value) ?? []);
const summary = computed(() => report.value ? [
  { label: 'Saldo awal', value: report.value.opening },
  { label: 'Kas masuk', value: report.value.totalIn },
  { label: 'Kas keluar', value: report.value.totalOut },
  { label: 'Saldo akhir', value: report.value.closing },
] : []);
const statusLabels: Record<string, string> = { PENDING: 'Menunggu rekonsiliasi', DIFFERENCE: 'Selisih', INCOMPLETE: 'Bukti belum lengkap', MATCHED: 'Cocok' };

function money(value: string) {
  const [whole, cents = '00'] = value.split('.');
  return 'Rp ' + whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + cents;
}

let sequence = 0;
async function load() {
  const request = ++sequence;
  report.value = undefined;
  error.value = '';
  currentPage.value = 1;
  busy.value = validMonth.value;
  if (!busy.value) return;
  try {
    const result = await api.get<CashBook>('/accounting/cash-book?' + query.value);
    if (request === sequence) report.value = result.data;
  } catch (err) {
    if (request === sequence) error.value = err instanceof Error ? err.message : 'Gagal memuat BKU.';
  } finally {
    if (request === sequence) busy.value = false;
  }
}
watch([month, scope], load, { immediate: true });

async function download() {
  if (!report.value) return;
  exporting.value = true;
  try {
    const params = new URLSearchParams(query.value);
    params.set('revision', report.value.revision);
    await downloadApiBlob('/accounting/cash-book/export?' + params, 'bku-pmo.xlsx');
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Gagal mengunduh BKU.';
    await load();
    error.value ||= message;
  } finally {
    exporting.value = false;
  }
}
</script>

<template>
  <div class="cash-page report-view dx-fade-in" :aria-busy="busy">
    <header class="report-heading">
      <div class="report-intro">
        <i class="pi pi-wallet" aria-hidden="true"></i>
        <div>
          <h1>Buku Kas Umum</h1>
          <p>Telusuri penerimaan, pengeluaran, dan saldo berjalan kas atau bank.</p>
        </div>
      </div>
      <button type="button" class="pill-btn-navy" :disabled="!report || exporting" @click="download">
        {{ exporting ? 'Menyiapkan Excel…' : 'Unduh Excel' }}
      </button>
    </header>

    <div class="cash-filters">
      <label>Bulan <input v-model="month" type="month" class="form-input" /></label>
      <label>Cakupan
        <select v-model="scope" class="form-input">
          <option value="GABUNGAN">Gabungan kas dan bank</option>
          <option value="TUNAI">Kas tunai</option>
          <option value="PENERIMAAN">Rekening Penerimaan</option>
          <option value="PENGELUARAN">Rekening Pengeluaran</option>
        </select>
      </label>
    </div>
    <AlertBanner v-if="error" variant="danger" :message="error" @dismiss="error = ''" />
    <p v-if="busy" role="status">Memuat Buku Kas Umum…</p>
    <p v-else-if="!validMonth">Pilih bulan yang valid.</p>

    <template v-if="report">
      <dl class="cash-summary">
        <div v-for="item in summary" :key="item.label"><dt>{{ item.label }}</dt><dd>{{ money(item.value) }}</dd></div>
      </dl>
      <CashTrend :rows="report.rows" :month="month" />
      <section v-if="report.notices.length" class="cash-card cash-notices" aria-label="Pemeriksaan rekening">
        <h2>Pemeriksaan rekening</h2>
        <ul>
          <li v-for="notice in report.notices" :key="notice.link">
            <RouterLink :to="notice.link">{{ notice.account }}</RouterLink>
            · {{ statusLabels[notice.status] }}<template v-if="notice.detail"> · {{ notice.detail }}</template>
          </li>
        </ul>
      </section>
      <section class="cash-card">
        <div class="cash-header cash-table-heading">
          <h2>Mutasi kas</h2>
          <span>{{ report.status === 'CLOSED' ? 'Periode ditutup' : report.status === 'MISSING' ? 'Draf · periode fiskal belum tersedia' : 'Draf' }}</span>
        </div>
        <div class="cash-scroll" tabindex="0" role="region" aria-label="Tabel mutasi Buku Kas Umum">
          <table>
            <thead>
              <tr><th>Tanggal</th><th>Uraian</th><th>Dokumen dan jurnal</th><th class="number">Masuk</th><th class="number">Keluar</th><th class="number">Transfer internal</th><th class="number">Saldo</th></tr>
            </thead>
            <tbody>
              <tr v-if="currentPage === 1"><th scope="row" colspan="6">Saldo awal</th><td class="number">{{ money(report.opening) }}</td></tr>
              <tr v-if="!rows.length"><td colspan="7">Belum ada mutasi pada bulan dan cakupan ini.</td></tr>
              <tr v-for="row in rows" :key="row.journalNumber">
                <td>{{ formatDate(row.date) }}</td>
                <td>{{ row.description }}<small>{{ row.books.join(' · ') }}</small></td>
                <td>{{ row.reference }}<br />
                  <RouterLink v-if="auth.hasPermission('accounting:view')" :to="{ name: 'laporan-jurnal', query: { search: row.journalNumber } }">{{ row.journalNumber }}</RouterLink>
                  <span v-else>{{ row.journalNumber }}</span>
                </td>
                <td class="number">{{ money(row.cashIn) }}</td><td class="number">{{ money(row.cashOut) }}</td>
                <td class="number">{{ money(row.transfer) }}</td><td class="number">{{ money(row.balance) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr><th scope="row" colspan="3">Total dan saldo akhir</th><td class="number">{{ money(report.totalIn) }}</td><td class="number">{{ money(report.totalOut) }}</td><td class="number">{{ money(report.totalTransfer) }}</td><td class="number">{{ money(report.closing) }}</td></tr>
            </tfoot>
          </table>
        </div>
        <PaginationControl v-if="report.rows.length > 25" v-model:current-page="currentPage" v-model:page-size="pageSize" :total-items="report.rows.length" :page-size-options="[25, 50, 100]" item-label="mutasi" />
      </section>
    </template>
  </div>
</template>

<style scoped>
.cash-page { display: grid; gap: 16px; min-width: 0; color: #111827; }
.cash-filters { display: flex; flex-wrap: wrap; gap: 12px; }
h1 { font-size: 20px; font-weight: 600; margin: 0; }
h2 { font-size: 15px; margin: 0; }
.cash-filters label { display: grid; gap: 6px; font-size: 13px; font-weight: 500; }
.cash-filters .form-input { min-height: 42px; }
.cash-summary { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin: 0; }
.cash-card, .cash-summary > div { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; min-width: 0; }
.cash-summary > div, .cash-table-heading, .cash-notices { padding: 14px; }
dt, small, .cash-table-heading span { color: #6b7280; font-size: 12px; }
dd { margin: 6px 0 0; font-size: 17px; font-weight: 650; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.cash-notices ul { margin: 8px 0 0; padding-left: 18px; }
.cash-notices li { margin-top: 4px; font-size: 13px; }
.cash-scroll { overflow: auto; }
table { width: 100%; border-collapse: collapse; min-width: 850px; }
th, td { border-top: 1px solid #e5e7eb; padding: 10px 12px; text-align: left; vertical-align: top; font-size: 13px; }
thead, tfoot { background: #f9fafb; }
tfoot { font-weight: 650; }
small { display: block; margin-top: 3px; }
a { color: #034693; text-decoration: underline; }
.number { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
@media (max-width: 760px) { .cash-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
