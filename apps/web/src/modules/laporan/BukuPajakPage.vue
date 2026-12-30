<script setup lang="ts">
import './report.css';
import { useBookMonth } from './filters';
/**
 * Buku Pajak PMO:
 * 1) Mutasi Bulanan berbasis jurnal kewajiban pajak (saldo awal, potong/pungut, setor/pembalik, saldo berjalan, saldo akhir, referensi & nomor jurnal, ekspor Excel).
 * 2) Rekap Masa & Setor (FIN-54): rekap PPh Pengadaan per masa pajak, pencatatan setor oleh Bendahara, rincian e-Bupot, dan PDF.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError, downloadApiBlob } from '../../services/api';
import { formatRupiah, formatDate } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';
import StateBanner from '../../components/StateBanner.vue';
import AlertBanner from '../../components/AlertBanner.vue';
import PaginationControl from '../../components/PaginationControl.vue';
import { downloadBukuPajakPdf } from './pajakPdf';

interface Remit {
  id: string;
  amount: number;
  paidAt: string;
  reference: string;
  bank: string;
  createdByName: string;
}

interface Masa {
  period: string;
  pphType: string;
  pphLabel: string;
  accountCode: string | null;
  count: number;
  dpp: number;
  withheld: number;
  remitted: number;
  outstanding: number;
  status: 'DISETOR' | 'BELUM_DISETOR' | 'SEBAGIAN' | 'LEBIH_SETOR';
  remittances: Remit[];
}

interface Row {
  id: string;
  docNumber: string;
  title: string;
  paidAt: string;
  period: string;
  unit: { code: string; name: string };
  vendor: string;
  npwp: string | null;
  pphType: string;
  pphLabel: string;
  rate: number;
  total: number;
  dpp: number;
  ppn: number;
  pph: number;
  borne?: boolean;
}

interface AnnualData {
  year: number;
  rows: Row[];
  masa: Masa[];
  totals: { withheld: number; remitted: number; outstanding: number; ppn: number; transactions: number };
  canRemit: boolean;
  bankAccounts: { id: string; bankName: string; accountNumberMasked: string }[];
}

interface TaxAccountOption {
  accountCode: string;
  taxType: string;
  taxLabel: string;
}

interface TaxAccountSummary extends TaxAccountOption {
  openingBalance: string;
  totalWithheld: string;
  totalRemitted: string;
  closingBalance: string;
  entryCount: number;
}

interface TaxLedgerEntry {
  id: string;
  date: string;
  accountCode: string;
  taxType: string;
  taxLabel: string;
  taxPeriod: string | null;
  direction: 'WITHHELD' | 'REMITTED';
  isReversal: boolean;
  description: string;
  reference: string;
  counterparty: string | null;
  journalId: string;
  journalNumber: string;
  sourceType: string;
  withheld: string;
  remitted: string;
  runningBalance: string;
}

interface MonthlyTaxBook {
  month: string;
  taxAccount: string;
  periodStatus: string;
  revision: string;
  openingBalance: string;
  totalWithheld: string;
  totalRemitted: string;
  closingBalance: string;
  availableAccounts: TaxAccountOption[];
  accounts: TaxAccountSummary[];
  entries: TaxLedgerEntry[];
  invoicePpnInfo: {
    totalAmount: string;
    transactionCount: number;
    note: string;
  };
  notices: { code: string; message: string }[];
}

const route = useRoute();
const auth = useAuthStore();

const monthPattern = /^20\d{2}-(0[1-9]|1[0-2])$/;
const nowJakarta = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit' }).format(new Date());
const thisYear = Number(nowJakarta.slice(0, 4));

const defaultTab = computed<'mutasi' | 'masa'>(() => (route.path.startsWith('/pengeluaran/') ? 'masa' : 'mutasi'));
const activeTab = ref<'mutasi' | 'masa'>(route.query.tab === 'masa' ? 'masa' : route.query.tab === 'mutasi' ? 'mutasi' : defaultTab.value);

// ---------------- Mutasi Bulanan ----------------
const selectedMonth = useBookMonth();
const selectedTaxAccount = ref(typeof route.query.taxAccount === 'string' && route.query.taxAccount ? route.query.taxAccount : 'ALL');
const monthlyReport = ref<MonthlyTaxBook | null>(null);
const monthlyLoading = ref(false);
const monthlyError = ref('');
const exportingExcel = ref(false);
const currentPage = ref(1);
const pageSize = ref(25);

const validMonth = computed(() => monthPattern.test(selectedMonth.value));
const canOpenJournal = computed(() => auth.hasPermission('accounting:view'));
const taxAccountOptions = computed<TaxAccountOption[]>(() => {
  const list = monthlyReport.value?.availableAccounts ?? [];
  if (selectedTaxAccount.value !== 'ALL' && !list.some((a) => a.accountCode === selectedTaxAccount.value)) {
    return [{ accountCode: selectedTaxAccount.value, taxType: selectedTaxAccount.value, taxLabel: `Akun ${selectedTaxAccount.value}` }, ...list];
  }
  return list;
});

const pagedEntries = computed(() => {
  const first = (currentPage.value - 1) * pageSize.value;
  return monthlyReport.value?.entries.slice(first, first + pageSize.value) ?? [];
});

const monthlySummaryCards = computed(() =>
  monthlyReport.value
    ? [
        { label: 'Saldo awal bulan', value: monthlyReport.value.openingBalance },
        { label: 'Potong / pungut', value: monthlyReport.value.totalWithheld },
        { label: 'Setor / pengurangan', value: monthlyReport.value.totalRemitted },
        { label: 'Saldo akhir bulan', value: monthlyReport.value.closingBalance },
      ]
    : []
);

function moneyDecimal(value: string | null | undefined): string {
  if (value === null || value === undefined) return '-';
  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [whole, cents = '00'] = unsigned.split('.');
  const formatted = 'Rp ' + whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + cents;
  return negative ? '-' + formatted : formatted;
}

function isZeroAmount(value: string): boolean {
  return value === '0.00' || value === '0' || Number(value) === 0;
}

const monthName = (p: string) => new Date(`${p}-01T00:00:00Z`).toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const shortMonthName = (p: string) => new Date(`${p}-01T00:00:00Z`).toLocaleDateString('id-ID', { month: 'short', year: 'numeric', timeZone: 'UTC' });

let monthlySeq = 0;
async function loadMonthly() {
  const reqId = ++monthlySeq;
  monthlyError.value = '';
  currentPage.value = 1;
  if (!validMonth.value) {
    monthlyReport.value = null;
    return;
  }
  monthlyLoading.value = true;
  try {
    const params = new URLSearchParams({ month: selectedMonth.value, taxAccount: selectedTaxAccount.value });
    const res = await api.get<MonthlyTaxBook>(`/buku-pajak/mutasi?${params.toString()}`);
    if (reqId === monthlySeq) {
      monthlyReport.value = res.data ?? null;
    }
  } catch (err) {
    if (reqId === monthlySeq) {
      monthlyReport.value = null;
      monthlyError.value = err instanceof ApiClientError ? err.message : 'Gagal memuat mutasi Buku Pajak.';
    }
  } finally {
    if (reqId === monthlySeq) monthlyLoading.value = false;
  }
}

async function downloadMonthlyExcel() {
  if (!monthlyReport.value) return;
  exportingExcel.value = true;
  monthlyError.value = '';
  try {
    const params = new URLSearchParams({
      month: selectedMonth.value,
      taxAccount: selectedTaxAccount.value,
      revision: monthlyReport.value.revision,
    });
    const suffix = selectedTaxAccount.value === 'ALL' ? '' : `-${selectedTaxAccount.value}`;
    await downloadApiBlob(`/buku-pajak/mutasi/export?${params.toString()}`, `buku-pajak-${selectedMonth.value}${suffix}.xlsx`);
  } catch (err) {
    const msg = err instanceof ApiClientError ? err.message : 'Gagal mengunduh Excel Buku Pajak.';
    await loadMonthly();
    monthlyError.value ||= msg;
  } finally {
    exportingExcel.value = false;
  }
}

function selectTaxAccountFilter(accountCode: string) {
  selectedTaxAccount.value = selectedTaxAccount.value === accountCode ? 'ALL' : accountCode;
}

// ---------------- Rekap Masa & Setor (FIN-54) ----------------
const year = ref(thisYear);
const years = [thisYear + 1, thisYear, thisYear - 1, thisYear - 2];
const data = ref<AnnualData | null>(null);
const loading = ref(true);
const errorMsg = ref('');
const notice = ref('');
const periodFilter = ref('');
const expanded = ref<string | null>(null);

const STATUS: Record<Masa['status'], { label: string; tone: string }> = {
  DISETOR: { label: 'Sudah disetor', tone: 'ok' },
  BELUM_DISETOR: { label: 'Belum disetor', tone: 'warn' },
  SEBAGIAN: { label: 'Sebagian disetor', tone: 'warn' },
  LEBIH_SETOR: { label: 'Lebih setor', tone: 'bad' },
};

const periods = computed(() => [...new Set((data.value?.rows ?? []).map((r) => r.period))].sort());
const rows = computed(() => (data.value?.rows ?? []).filter((r) => !periodFilter.value || r.period === periodFilter.value));

let annualRequest = 0;
async function loadAnnual() {
  const request = ++annualRequest;
  data.value = null;
  expanded.value = null;
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.get<AnnualData>(`/buku-pajak?year=${year.value}`);
    if (request !== annualRequest) return;
    data.value = res.data ?? null;
    if (periodFilter.value && !periods.value.includes(periodFilter.value)) periodFilter.value = '';
  } catch (err) {
    if (request !== annualRequest) return;
    errorMsg.value = err instanceof ApiClientError
      ? [err.message, err.requestId].filter(Boolean).join(' ')
      : 'Periksa koneksi dan coba lagi.';
  } finally {
    if (request === annualRequest) loading.value = false;
  }
}

// ---------------- Setor ----------------
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
const setorOpen = ref(false);
const setorTarget = ref<Masa | null>(null);
const setorForm = ref({ paidAt: '', reference: '', bankAccountId: '' });
const setorError = ref('');
const busy = ref(false);

function openSetor(m: Masa) {
  setorTarget.value = m;
  setorForm.value = { paidAt: today(), reference: '', bankAccountId: data.value?.bankAccounts[0]?.id ?? '' };
  setorError.value = '';
  setorOpen.value = true;
}

async function saveSetor() {
  if (!setorTarget.value) return;
  setorError.value = '';
  busy.value = true;
  try {
    await api.post('/buku-pajak/setor', {
      period: setorTarget.value.period,
      pphType: setorTarget.value.pphType,
      ...setorForm.value,
      reference: setorForm.value.reference.trim(),
    });
    notice.value = `Setor ${setorTarget.value.pphLabel} masa ${monthName(setorTarget.value.period)} sebesar ${formatRupiah(setorTarget.value.outstanding)} tercatat dan sudah dijurnal.`;
    setorOpen.value = false;
    await Promise.all([loadAnnual(), loadMonthly()]);
  } catch (err) {
    setorError.value = err instanceof ApiClientError ? err.message : 'Gagal mencatat setor.';
  } finally {
    busy.value = false;
  }
}

async function downloadPdf() {
  if (!data.value) return;
  try {
    await downloadBukuPajakPdf(
      {
        year: year.value,
        masa: data.value.masa.filter((m) => !periodFilter.value || m.period === periodFilter.value),
        rows: rows.value,
        monthName,
        printedBy: auth.user?.fullName ?? 'Pengguna',
      },
      `Buku-Pajak-Pengeluaran-${year.value}${periodFilter.value ? `-${periodFilter.value}` : ''}.pdf`
    );
  } catch {
    errorMsg.value = 'Gagal menyiapkan PDF Buku Pajak. Coba lagi.';
  }
}

watch([selectedMonth, selectedTaxAccount], loadMonthly);
watch(year, loadAnnual);
watch(
  () => route.path,
  () => {
    activeTab.value = defaultTab.value;
  }
);

onMounted(() => {
  loadMonthly();
  loadAnnual();
});
</script>

<template>
  <div class="bp-page report-view dx-fade-in">
    <header class="report-heading">
      <div class="report-intro">
        <i class="pi pi-file" aria-hidden="true"></i>
        <div>
          <h1>Buku Pajak</h1>
          <p>Cek pajak yang dipotong, jumlah yang sudah disetor, dan sisa kewajiban tiap masa pajak.</p>
        </div>
      </div>
      <div class="bp-actions">
        <template v-if="activeTab === 'mutasi'">
          <button type="button" class="pill-btn-navy" :disabled="!monthlyReport || exportingExcel" @click="downloadMonthlyExcel">
            {{ exportingExcel ? 'Menyiapkan Excel...' : 'Unduh Excel' }}
          </button>
        </template>
        <template v-else>
          <label class="sr-only" for="bp-year">Tahun pajak</label>
          <select id="bp-year" v-model.number="year" class="form-input bp-year">
            <option v-for="y in years" :key="y" :value="y">Tahun {{ y }}</option>
          </select>
          <button type="button" class="pill-btn-navy" :disabled="!data || !data.masa.length" @click="downloadPdf">Unduh PDF</button>
        </template>
      </div>
    </header>

    <nav class="bp-tabs" role="tablist" aria-label="Tampilan Buku Pajak">
      <button
        type="button"
        role="tab"
        :aria-selected="activeTab === 'mutasi'"
        class="bp-tab"
        :class="{ active: activeTab === 'mutasi' }"
        @click="activeTab = 'mutasi'"
      >
        Mutasi Bulanan
      </button>
      <button
        type="button"
        role="tab"
        :aria-selected="activeTab === 'masa'"
        class="bp-tab"
        :class="{ active: activeTab === 'masa' }"
        @click="activeTab = 'masa'"
      >
        Rekap Masa &amp; Setor
      </button>
    </nav>

    <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />

    <!-- ==================== TAB 1: MUTASI BULANAN ==================== -->
    <template v-if="activeTab === 'mutasi'">
      <div class="bp-filters">
        <label class="filter-field">
          <span>Bulan</span>
          <input v-model="selectedMonth" type="month" class="form-input" />
        </label>
        <label class="filter-field">
          <span>Jenis Pajak</span>
          <select v-model="selectedTaxAccount" class="form-input bp-tax-select">
            <option value="ALL">Semua jenis pajak bertransaksi</option>
            <option v-for="acc in taxAccountOptions" :key="acc.accountCode" :value="acc.accountCode">
              {{ acc.taxLabel }} ({{ acc.accountCode }})
            </option>
          </select>
        </label>
      </div>

      <AlertBanner v-if="monthlyError" variant="danger" title="Gagal" :message="monthlyError" @dismiss="monthlyError = ''" />

      <p v-if="!validMonth" class="bp-status-note">Pilih bulan yang valid.</p>
      <p v-else-if="monthlyLoading && !monthlyReport" class="bp-status-note" role="status">Memuat Buku Pajak bulanan...</p>

      <template v-if="monthlyReport">
        <dl class="tax-summary" aria-label="Ringkasan mutasi pajak bulanan">
          <div v-for="item in monthlySummaryCards" :key="item.label">
            <dt>{{ item.label }}</dt>
            <dd>{{ moneyDecimal(item.value) }}</dd>
          </div>
        </dl>

        <div class="tax-position">
          <i class="pi pi-info-circle" aria-hidden="true"></i>
          <span v-if="Number(monthlyReport.closingBalance) > 0">Sisa kewajiban {{ moneyDecimal(monthlyReport.closingBalance) }}. Periksa rincian per akun dan bukti setoran.</span>
          <span v-else-if="Number(monthlyReport.closingBalance) < 0">Saldo debit pajak. Periksa pengurangan dan koreksi per akun.</span>
          <span v-else>Saldo akhir nol. Periksa rincian per akun untuk memastikan setoran.</span>
        </div>
        <section v-if="monthlyReport.notices.length" class="bp-card bp-notices" aria-label="Catatan sumber data pajak">
          <h2>Catatan sumber data</h2>
          <ul>
            <li v-for="n in monthlyReport.notices" :key="n.code">{{ n.message }}</li>
          </ul>
        </section>

        <section v-if="monthlyReport.accounts.length && selectedTaxAccount === 'ALL'" class="bp-card">
          <div class="bp-card-head">
            <div>
              <h2>Ringkasan per Jenis Pajak</h2>
              <p>Menampilkan jenis pajak yang memiliki saldo awal atau mutasi pada {{ monthName(monthlyReport.month) }}. Klik baris untuk menyaring mutasi.</p>
            </div>
          </div>
          <div class="bp-table-wrap">
            <table class="bp-table">
              <thead>
                <tr>
                  <th>Jenis Pajak</th>
                  <th>COA</th>
                  <th class="num">Saldo Awal</th>
                  <th class="num">Potong / Pungut</th>
                  <th class="num">Setor / Kurang</th>
                  <th class="num">Saldo Akhir</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="acc in monthlyReport.accounts" :key="acc.accountCode" class="masa-row" @click="selectTaxAccountFilter(acc.accountCode)">
                  <td><strong>{{ acc.taxLabel }}</strong></td>
                  <td class="doc-code-cell">{{ acc.accountCode }}</td>
                  <td class="num">{{ moneyDecimal(acc.openingBalance) }}</td>
                  <td class="num">{{ moneyDecimal(acc.totalWithheld) }}</td>
                  <td class="num">{{ moneyDecimal(acc.totalRemitted) }}</td>
                  <td class="num" :class="{ warn: Number(acc.closingBalance) > 0 }"><strong>{{ moneyDecimal(acc.closingBalance) }}</strong></td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section class="bp-card">
          <div class="bp-card-head">
            <div>
              <h2>Mutasi Kewajiban Pajak</h2>
              <p>Setiap baris ditelusuri langsung ke jurnal dan referensi transaksi sumber.</p>
            </div>
            <span class="period-pill" :class="monthlyReport.periodStatus === 'CLOSED' ? 'closed' : 'draft'">
              {{
                monthlyReport.periodStatus === 'CLOSED'
                  ? 'Periode ditutup'
                  : monthlyReport.periodStatus === 'MISSING'
                    ? 'Draf · periode fiskal belum tersedia'
                    : 'Draf'
              }}
            </span>
          </div>
          <div class="bp-table-wrap" tabindex="0" role="region" aria-label="Tabel mutasi Buku Pajak bulanan">
            <table class="bp-table ledger-table">
              <thead>
                <tr>
                  <th>Tanggal</th>
                  <th>Jenis Pajak</th>
                  <th>Uraian &amp; Pihak</th>
                  <th>Referensi &amp; Jurnal</th>
                  <th class="num">Potong / Pungut</th>
                  <th class="num">Setor / Kurang</th>
                  <th class="num">Saldo</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="currentPage === 1" class="opening-row">
                  <th scope="row" colspan="6">Saldo awal {{ monthName(monthlyReport.month) }}</th>
                  <td class="num"><strong>{{ moneyDecimal(monthlyReport.openingBalance) }}</strong></td>
                </tr>
                <tr v-if="!pagedEntries.length">
                  <td colspan="7" class="bp-empty">Belum ada mutasi kewajiban pajak pada bulan dan filter ini.</td>
                </tr>
                <tr v-for="entry in pagedEntries" :key="entry.id">
                  <td class="nowrap">
                    {{ formatDate(entry.date) }}
                    <span v-if="entry.taxPeriod && entry.taxPeriod !== monthlyReport.month" class="sub masa-carry">
                      Masa {{ shortMonthName(entry.taxPeriod) }}
                    </span>
                  </td>
                  <td class="nowrap">
                    <strong>{{ entry.taxLabel }}</strong>
                    <span class="sub doc-code-sub">{{ entry.accountCode }}</span>
                  </td>
                  <td>
                    <div class="desc-text">{{ entry.description }}</div>
                    <span v-if="entry.counterparty" class="sub">{{ entry.counterparty }}</span>
                  </td>
                  <td class="nowrap">
                    <span class="doc">{{ entry.reference }}</span>
                    <span class="sub">
                      <RouterLink
                        v-if="canOpenJournal"
                        class="journal-link"
                        :to="{ name: 'laporan-jurnal', query: { search: entry.journalNumber } }"
                      >
                        {{ entry.journalNumber }}
                      </RouterLink>
                      <span v-else class="doc-code-sub">{{ entry.journalNumber }}</span>
                      <span v-if="entry.isReversal" class="rev-chip">Pembalik</span>
                    </span>
                  </td>
                  <td class="num">{{ isZeroAmount(entry.withheld) ? '-' : moneyDecimal(entry.withheld) }}</td>
                  <td class="num">{{ isZeroAmount(entry.remitted) ? '-' : moneyDecimal(entry.remitted) }}</td>
                  <td class="num"><strong>{{ moneyDecimal(entry.runningBalance) }}</strong></td>
                </tr>
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row" colspan="4">Total dan saldo akhir</th>
                  <td class="num">{{ moneyDecimal(monthlyReport.totalWithheld) }}</td>
                  <td class="num">{{ moneyDecimal(monthlyReport.totalRemitted) }}</td>
                  <td class="num">{{ moneyDecimal(monthlyReport.closingBalance) }}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <PaginationControl
            v-if="monthlyReport.entries.length > 25"
            v-model:current-page="currentPage"
            v-model:page-size="pageSize"
            :total-items="monthlyReport.entries.length"
            :page-size-options="[25, 50, 100]"
            item-label="mutasi"
          />
        </section>

        <section class="bp-card ppn-info-card" aria-label="Informasi terpisah PPN tagihan pengadaan">
          <div class="ppn-info-row">
            <div>
              <h2>PPN pada Tagihan Pengadaan (Informasi Terpisah)</h2>
              <p>{{ monthlyReport.invoicePpnInfo.note }}</p>
            </div>
            <div class="ppn-info-val">
              <strong>{{ moneyDecimal(monthlyReport.invoicePpnInfo.totalAmount) }}</strong>
              <span class="sub">
                {{
                  monthlyReport.invoicePpnInfo.transactionCount > 0
                    ? `Dari ${monthlyReport.invoicePpnInfo.transactionCount} pembayaran vendor pada ${monthName(monthlyReport.month)}`
                    : `Tidak ada PPN tagihan pengadaan pada ${monthName(monthlyReport.month)}`
                }}
              </span>
            </div>
          </div>
        </section>
      </template>
    </template>

    <!-- ==================== TAB 2: REKAP MASA & SETOR (FIN-54) ==================== -->
    <template v-else>
      <StateBanner v-if="errorMsg" state="error" title="Rekap pajak gagal dimuat" :message="errorMsg"
        action-label="Coba lagi" @action="loadAnnual" />
      <div v-else-if="loading" class="dx-skel annual-placeholder" role="status" aria-label="Memuat rekap pajak"></div>
      <section v-else-if="data" class="annual-tax" aria-label="Ringkasan pajak tahunan">
        <dl class="pph-totals">
          <div class="pph-total">
            <dt>PPh dipotong · {{ data.year }}</dt>
            <dd>{{ formatRupiah(data.totals.withheld) }}</dd>
            <dd class="tax-note">{{ data.totals.transactions }} pembayaran vendor</dd>
          </div>
          <div class="pph-paid">
            <dt><i class="pi pi-check-circle" aria-hidden="true"></i>Sudah disetor</dt>
            <dd>{{ formatRupiah(data.totals.remitted) }}</dd>
            <dd class="tax-note">Tercatat dengan NTPN</dd>
          </div>
          <div class="pph-balance">
            <dt>{{ data.totals.outstanding < 0 ? 'Lebih setor' : 'Belum disetor' }}</dt>
            <dd :class="{ due: data.totals.outstanding > 0 }">{{ formatRupiah(Math.abs(data.totals.outstanding)) }}</dd>
            <dd class="tax-note">Saldo PPh tahun {{ data.year }}</dd>
          </div>
        </dl>
        <dl class="ppn-total">
          <div>
            <dt>PPN tagihan pengadaan</dt>
            <dd>{{ formatRupiah(data.totals.ppn) }}</dd>
            <dd class="tax-note">Dibayar ke vendor di luar setoran PPh</dd>
          </div>
        </dl>
      </section>

      <section v-if="!errorMsg" class="bp-card">
        <div class="bp-card-head">
          <div>
            <h2>Rekap per Masa Pajak</h2>
            <p>Setor dilakukan per masa dan jenis PPh. Nominal setor otomatis sebesar sisa yang belum disetor.</p>
          </div>
        </div>
        <div v-if="loading" class="dx-skel-table" aria-busy="true">
          <div v-for="i in 4" :key="i" class="dx-skel-row"><span class="dx-skel"></span><span class="dx-skel"></span><span class="dx-skel"></span></div>
        </div>
        <div v-else-if="!data?.masa.length" class="bp-empty">Belum ada PPh yang dipotong di tahun {{ year }}. PPh tercatat saat Bendahara membayar pengadaan yang dikenai PPh.</div>
        <div v-else class="bp-table-wrap">
          <table class="bp-table annual-table">
            <thead>
              <tr>
                <th>Masa Pajak</th>
                <th>Jenis PPh</th>
                <th class="num">Transaksi</th>
                <th class="num">DPP</th>
                <th class="num">PPh Dipotong</th>
                <th class="num">Disetor</th>
                <th class="num">Sisa</th>
                <th>Status</th>
                <th class="act"></th>
              </tr>
            </thead>
            <tbody>
              <template v-for="m in data.masa" :key="m.period + m.pphType">
                <tr class="masa-row" :class="{ open: expanded === m.period + m.pphType }" @click="expanded = expanded === m.period + m.pphType ? null : m.period + m.pphType">
                  <td>
                    <button type="button" class="masa-button" :aria-expanded="expanded === m.period + m.pphType">
                      <i aria-hidden="true" class="pi" :class="expanded === m.period + m.pphType ? 'pi-angle-down' : 'pi-angle-right'"></i>
                      {{ monthName(m.period) }}
                    </button>
                  </td>
                  <td>{{ m.pphLabel }}<span class="sub doc-code-sub">{{ m.accountCode }}</span></td>
                  <td data-label="Transaksi" class="num">{{ m.count }}</td>
                  <td data-label="DPP" class="num">{{ formatRupiah(m.dpp) }}</td>
                  <td data-label="PPh dipotong" class="num">{{ formatRupiah(m.withheld) }}</td>
                  <td data-label="Disetor" class="num">{{ formatRupiah(m.remitted) }}</td>
                  <td data-label="Sisa" class="num" :class="{ warn: m.outstanding > 0 }"><strong>{{ formatRupiah(m.outstanding) }}</strong></td>
                  <td><span class="tag" :class="`tone-${STATUS[m.status].tone}`">{{ STATUS[m.status].label }}</span></td>
                  <td class="act">
                    <button v-if="data.canRemit && m.outstanding > 0" type="button" class="pill-btn-navy sm" @click.stop="openSetor(m)">Catat Setor</button>
                  </td>
                </tr>
                <tr v-if="expanded === m.period + m.pphType" class="masa-detail">
                  <td colspan="9">
                    <p v-if="!m.remittances.length" class="sub">Belum ada setor untuk masa ini.</p>
                    <ul v-else>
                      <li v-for="t in m.remittances" :key="t.id">
                        <strong>{{ formatRupiah(t.amount) }}</strong> disetor {{ formatDate(t.paidAt) }} dari {{ t.bank }}, NTPN <span class="ref-chip">{{ t.reference }}</span>, dicatat {{ t.createdByName }}
                      </li>
                    </ul>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </section>

      <section v-if="data" class="bp-card">
        <div class="bp-card-head">
          <div>
            <h2>Rincian Pemotongan</h2>
            <p>Gunakan rincian tiap pembayaran untuk membuat bukti potong di e-Bupot.</p>
          </div>
          <select v-model="periodFilter" class="form-input bp-filter" aria-label="Filter masa pajak">
            <option value="">Semua masa</option>
            <option v-for="p in periods" :key="p" :value="p">{{ monthName(p) }}</option>
          </select>
        </div>
        <div v-if="!loading && !rows.length" class="bp-empty">Tidak ada pemotongan di masa ini.</div>
        <div v-else-if="!loading" class="bp-table-wrap">
          <table class="bp-table annual-table">
            <thead>
              <tr>
                <th>Tanggal Bayar</th>
                <th>Pengadaan</th>
                <th>Vendor</th>
                <th>Jenis</th>
                <th class="num">DPP</th>
                <th class="num">Tarif</th>
                <th class="num">PPh</th>
                <th class="num">PPN Tagihan</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in rows" :key="r.id">
                <td>{{ formatDate(r.paidAt) }}</td>
                <td><strong class="doc">{{ r.docNumber }}</strong><span class="sub">{{ $unit(r.unit) }} · {{ r.title }}</span></td>
                <td>{{ r.vendor }}<span class="sub">NPWP {{ r.npwp ?? 'belum diisi' }}</span></td>
                <td>{{ r.pphLabel }}<span v-if="r.borne" class="sub borne">Ditanggung PMO</span></td>
                <td data-label="DPP" class="num">{{ formatRupiah(r.dpp) }}</td>
                <td data-label="Tarif" class="num">{{ r.rate.toLocaleString('id-ID') }}%</td>
                <td data-label="PPh" class="num"><strong>{{ formatRupiah(r.pph) }}</strong></td>
                <td data-label="PPN tagihan" class="num">{{ formatRupiah(r.ppn) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <ModalDialog :open="setorOpen" title="Catat Setor PPh" maxWidth="560px" @close="setorOpen = false">
      <form v-if="setorTarget" class="modal-body" @submit.prevent="saveSetor">
        <AlertBanner v-if="setorError" variant="danger" title="Belum bisa disimpan" :message="setorError" @dismiss="setorError = ''" />
        <div class="setor-sum">
          <div><span class="sub">Masa pajak</span><strong>{{ monthName(setorTarget.period) }}</strong></div>
          <div><span class="sub">Jenis</span><strong>{{ setorTarget.pphLabel }}</strong></div>
          <div><span class="sub">Nominal setor</span><strong>{{ formatRupiah(setorTarget.outstanding) }}</strong></div>
        </div>
        <div class="field">
          <label class="form-label" for="st-date">Tanggal setor</label>
          <input id="st-date" v-model="setorForm.paidAt" class="form-input" type="date" :max="today()" required />
        </div>
        <div class="field">
          <label class="form-label" for="st-ref">NTPN atau nomor bukti setor</label>
          <input id="st-ref" v-model="setorForm.reference" class="form-input" maxlength="60" required placeholder="16 karakter NTPN dari bukti penerimaan negara" />
        </div>
        <div class="field">
          <label class="form-label" for="st-bank">Dibayar dari rekening</label>
          <select id="st-bank" v-model="setorForm.bankAccountId" class="form-input" required>
            <option v-for="b in data?.bankAccounts ?? []" :key="b.id" :value="b.id">{{ b.bankName }} {{ b.accountNumberMasked }}</option>
          </select>
        </div>
        <p class="note">Jurnal otomatis: debit {{ setorTarget.pphLabel }} ({{ setorTarget.accountCode }}), kredit rekening bank yang dipilih.</p>
        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" :disabled="busy" @click="setorOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="busy">{{ busy ? 'Menyimpan...' : 'Simpan Setor' }}</button>
        </div>
      </form>
    </ModalDialog>
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.bp-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; padding-bottom: 28px; min-width: 0; }
.bp-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }

.annual-placeholder { height: 116px; border-radius: 14px; }
.annual-tax {
  display: grid;
  grid-template-columns: minmax(0, 3fr) minmax(0, 1.1fr);
  gap: 14px;
  color: var(--ink);
}
.annual-tax dl {
  margin: 0;
  display: grid;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: white;
  overflow: hidden;
}
.pph-totals { grid-template-columns: 1.1fr 1fr 1fr; }
.annual-tax dl > div { padding: 20px; min-width: 0; }
.annual-tax dt { display: flex; gap: 7px; align-items: center; font-size: 13px; font-weight: 550; }
.annual-tax dd {
  margin: 7px 0 0;
  font-size: clamp(19px, 1.55vw, 25px);
  letter-spacing: -.03em;
  line-height: 1.25;
  font-weight: 640;
  overflow-wrap: anywhere;
}
.annual-tax .tax-note { color: var(--muted); font-size: 12px; font-weight: 400; letter-spacing: 0; line-height: 1.4; }
.pph-total { background: #153b61; color: white; }
.annual-tax .pph-total dt, .pph-total .tax-note { color: #d4e3f3; }
.pph-paid i { color: #08735b; font-size: 14px; }
.pph-balance { position: relative; }
.pph-balance::before { content: ''; position: absolute; inset: 20px auto 20px 0; width: 1px; background: var(--line); }
.pph-balance .due { color: #995309; }
.annual-tax .ppn-total { background: #f9fbfd; }
@media (max-width: 950px), (min-width: 1025px) and (max-width: 1210px) {
  .annual-tax { grid-template-columns: minmax(0,1fr); gap: 10px; }
  .annual-tax .ppn-total > div { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 18px; }
  .ppn-total dd { margin: 0; }
}
@media (max-width: 680px) {
  .pph-totals { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .pph-total { grid-column: 1/-1; }
  .annual-tax dl > div { padding: 15px 13px; }
  .annual-tax dd:not(.tax-note) { font-size: 17px; }
  .annual-tax .pph-total dd:first-of-type { font-size: 23px; }
  .annual-tax .ppn-total > div { justify-content: space-between; }
  .ppn-total .tax-note { flex-basis: 100%; }
  .bp-filters .filter-field { width: 100%; min-width: 0; }
  .bp-card-head .bp-filter { width: 100%; }
  .bp-page .bp-tabs { display: grid; width: 100%; grid-template-columns: 1fr 1fr; }
  .bp-page .bp-tab { padding: 6px 3px; height: auto; min-height: 36px; }
}
@media (max-width: 374px) {
  .pph-totals { grid-template-columns: minmax(0, 1fr); }
  .pph-balance::before { inset: 0 13px auto; width: auto; height: 1px; }
}
.bp-tabs { display: inline-flex; gap: 4px; padding: 4px; background: #f3f4f6; border-radius: 10px; align-self: flex-start; }
.bp-tab {
  border: 0;
  background: transparent;
  padding: 7px 14px;
  border-radius: 8px;
  font-size: 13.5px;
  font-weight: 500;
  color: #4b5563;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.bp-tab.active { background: #ffffff; color: #034693; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06); font-weight: 600; }

.bp-filters { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-end; }
.filter-field { display: grid; gap: 6px; font-size: 13px; font-weight: 500; color: #374151; }
.filter-field .form-input { min-height: 40px; height: 40px; }
.bp-tax-select { min-width: 250px; }
.bp-status-note { margin: 0; font-size: 13.5px; color: #6b7280; }

.tax-position { display: flex; align-items: center; gap: 10px; font-size: 13px; padding: 14px; border-radius: 10px; color: #15457c; background: #edf5ff; }
.tax-summary { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin: 0; }
.tax-summary > div { background: #ffffff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 14px 16px; min-width: 0; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.tax-summary dt { font-size: 12.5px; color: #6b7280; }
.tax-summary dd { margin: 6px 0 0; font-size: 17px; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }

.bp-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px; display: flex; flex-direction: column; gap: 14px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); min-width: 0; }
.bp-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.bp-card-head h2 { margin: 0; font-size: 15px; font-weight: 600; color: #111827; }
.bp-card-head p { margin: 2px 0 0; font-size: 13px; color: #6b7280; }
.bp-notices { border-color: #fde68a; background: #fffbeb; }
.bp-notices ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: #92400e; }

.period-pill { display: inline-flex; align-items: center; height: 26px; padding: 0 10px; border-radius: 999px; font-size: 12px; font-weight: 500; }
.period-pill.draft { background: #f3f4f6; color: #4b5563; }
.period-pill.closed { background: #ecfdf5; color: #047857; }

.bp-card-head .bp-filter { width: auto; min-width: 160px; height: 36px; }
.bp-actions .bp-year { width: auto; min-width: 130px; }
.bp-empty { padding: 28px; text-align: center; font-size: 13.5px; color: #6b7280; }

.bp-table-wrap { overflow-x: auto; }
.bp-table { width: 100%; border-collapse: collapse; font-size: 13px; color: #111827; }
.bp-table th { padding: 9px 10px; font-size: 12px; font-weight: 500; color: #6b7280; text-align: left; background: #f9fafb; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.bp-table td { padding: 10px; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
.bp-table tfoot th,
.bp-table tfoot td { background: #f9fafb; border-top: 1px solid #e5e7eb; font-weight: 600; color: #111827; }
.opening-row th,
.opening-row td { background: #f9fafb; font-weight: 500; color: #374151; }
.bp-table .num { text-align: right; font-variant-numeric: tabular-nums; font-feature-settings: 'tnum' 1; white-space: nowrap; }
.bp-table .num.warn { color: #b45309; }
.bp-table .act { width: 1%; white-space: nowrap; text-align: right; }
.nowrap { white-space: nowrap; }
.desc-text { max-width: 300px; line-height: 1.4; }
.sub { display: block; font-size: 12px; color: #6b7280; margin-top: 2px; }
.doc { font-family: var(--font-sans); font-variant-numeric: tabular-nums; font-feature-settings: 'tnum' 1; font-weight: 500; color: #034693; }
.doc-code-cell,
.doc-code-sub { font-family: var(--font-sans); font-variant-numeric: tabular-nums; font-feature-settings: 'tnum' 1; }
.journal-link { color: #034693; text-decoration: none; font-variant-numeric: tabular-nums; font-feature-settings: 'tnum' 1; }
.journal-link:hover { text-decoration: underline; text-underline-offset: 2px; }
.masa-carry { color: #1d4ed8; font-weight: 500; }
.rev-chip { display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 999px; background: #fef2f2; color: #b91c1c; font-size: 11px; font-weight: 500; }
.ref-chip { font-family: var(--font-sans); font-variant-numeric: tabular-nums; font-size: 12.5px; font-weight: 500; background: #eef2f7; color: #1f2937; padding: 1px 6px; border-radius: 5px; }

.masa-button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0;
  background: transparent;
  border: 0;
  font: inherit;
  font-weight: 600;
  color: var(--ink);
  cursor: pointer;
  text-align: left;
}
.masa-button i { font-size: 13px; color: var(--muted); }
.masa-row { cursor: pointer; }
.sub.borne { color: #b45309; font-weight: 500; }
.masa-row:hover td, .masa-row.open td { background: #f9fafb; }
.masa-detail td { background: #f9fafb; padding-top: 0; }
.masa-detail ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: #374151; }

.ppn-info-card { background: #f8fafc; border-color: #e2e8f0; }
.ppn-info-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.ppn-info-row h2 { margin: 0; font-size: 14px; font-weight: 600; color: #1e293b; }
.ppn-info-row p { margin: 4px 0 0; font-size: 13px; color: #64748b; max-width: 680px; }
.ppn-info-val { text-align: right; }
.ppn-info-val strong { font-size: 16px; font-weight: 600; color: #0f172a; font-variant-numeric: tabular-nums; }

.tag { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 500; white-space: nowrap; }
.tone-ok { background: #ecfdf5; color: #047857; }
.tone-warn { background: #fffbeb; color: #b45309; }
.tone-bad { background: #fef2f2; color: #b91c1c; }
.pill-btn-navy.sm { height: 30px; padding: 0 12px; font-size: 12.5px; }

.modal-body { display: flex; flex-direction: column; gap: 14px; }
.modal-footer { display: flex; justify-content: flex-end; gap: 8px; }
.field { display: flex; flex-direction: column; gap: 5px; }
.form-label { font-size: 13px; font-weight: 500; color: #374151; }
.form-input { height: 38px; padding: 0 10px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 13.5px; color: #111827; background: #fff; outline: none; width: 100%; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.setor-sum { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; padding: 12px 14px; border-radius: 10px; background: #f5f8fc; }
.setor-sum strong { font-size: 14px; color: #111827; }
.note { margin: 0; font-size: 12.5px; color: #6b7280; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); border: 0; }

@media (max-width: 900px) {
  .tax-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ppn-info-val { text-align: left; }
}

@media (max-width: 760px) {
  .annual-table, .annual-table tbody { display: block; }
  .annual-table thead { position: absolute; height: 1px; width: 1px; overflow: hidden; clip-path: inset(50%); }
  .annual-table tr {
    display: grid;
    grid-template-columns: minmax(0,1fr) auto;
    align-items: center;
    gap: 7px;
    border-top: 1px solid var(--line);
    padding: 14px 0;
  }
  .annual-table tr:last-child { padding-bottom: 0; }
  .annual-table td {
    grid-column: 1/-1;
    padding: 0;
    border: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .annual-table .masa-row td:first-child { grid-column: 1; }
  .annual-table .masa-row td:nth-child(8) { grid-column: 2; grid-row: 1; }
  .annual-table .masa-row td.act { width: auto; }
  .annual-table .masa-row td.act:empty { display: none; }
  .annual-table td[data-label] { display: flex; flex-wrap: wrap; gap: 5px; justify-content: space-between; }
  .annual-table td[data-label]::before { content: attr(data-label); color: var(--muted); }
  .annual-table .doc-code-sub { display: inline; margin-left: 8px; }
  .annual-table .masa-detail { display: block; }
  .annual-table .masa-detail td { display: block; padding: 12px; }
  .annual-table .tag { white-space: normal; height: auto; padding: 4px 7px; }
  .annual-table .masa-button { min-height: 36px; }
  .setor-sum { grid-template-columns: 1fr; }
}
@media (max-width: 374px) {
  .annual-table .masa-row td:first-child,
  .annual-table .masa-row td:nth-child(8) { grid-column: 1/-1; grid-row: auto; }
}
</style>
