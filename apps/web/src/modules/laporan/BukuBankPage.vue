<script setup lang="ts">
import './report.css';
import { useBookMonth } from './filters';
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import AlertBanner from '../../components/AlertBanner.vue';
import ModalDialog from '../../components/ModalDialog.vue';
import PaginationControl from '../../components/PaginationControl.vue';
import { api, downloadApiBlob } from '../../services/api';
import { useAuthStore } from '../../stores/auth';
import { formatDate } from '../../utils/format';
import { sourceLabel } from './ledger';

interface BankAccount {
  id: string;
  code: string;
  name: string;
  number: string;
  domain: string;
  isActive: boolean;
}

interface StatementBalance {
  openingBalance: string;
  closingBalance: string;
  reference: string;
  noActivity: boolean;
  recordedByName: string;
}

interface BankBookRow {
  id: string;
  date: string;
  description: string;
  reference: string;
  bankReference: string | null;
  journalNumber: string;
  sourceType: string;
  debit: string;
  credit: string;
  runningBalance: string;
}

interface BankBook {
  account: BankAccount;
  month: string;
  revision: string;
  periodStatus: string;
  openingBalance: string;
  totalDebit: string;
  totalCredit: string;
  closingBalance: string;
  entries: BankBookRow[];
  reconciliation: {
    status: 'MATCHED' | 'DIFFERENCE' | 'INCOMPLETE' | 'PENDING';
    evidence: StatementBalance | null;
    statementCount: number;
    pending: number;
    missingStatement: boolean;
    unexpectedStatement: boolean;
    openingDifference: string | null;
    closingDifference: string | null;
    ambiguous: string[];
    mismapped: string[];
    unpostedGrants: string[];
  };
}

const auth = useAuthStore();
const route = useRoute();
const accounts = ref<BankAccount[]>([]);
const accountId = ref('');
const monthPattern = /^20\d{2}-(0[1-9]|1[0-2])$/;
const month = useBookMonth();
const report = ref<BankBook | null>(null);
const loading = ref(false);
const loadingAccounts = ref(true);
const exporting = ref(false);
const error = ref('');
const saved = ref('');
const currentPage = ref(1);
const pageSize = ref(25);
const editOpen = ref(false);
const saving = ref(false);
const editError = ref('');
const evidenceForm = ref({ openingBalance: '', closingBalance: '', reference: '', noActivity: false });

const canRecord = computed(() => auth.hasPermission('bankstatement:import') && auth.user?.roleCode !== 'AUDITOR');
const canOpenJournal = computed(() => auth.hasPermission('accounting:view'));
const validMonth = computed(() => monthPattern.test(month.value));
const query = computed(() => new URLSearchParams({ bankAccountId: accountId.value, month: month.value }).toString());
const rows = computed(() => {
  const first = (currentPage.value - 1) * pageSize.value;
  return report.value?.entries.slice(first, first + pageSize.value) ?? [];
});
const balances = computed(() => report.value ? [
  { label: 'Saldo awal buku', value: report.value.openingBalance },
  { label: 'Debit (uang masuk)', value: report.value.totalDebit },
  { label: 'Kredit (uang keluar)', value: report.value.totalCredit },
  { label: 'Saldo akhir buku', value: report.value.closingBalance },
] : []);
const statusLabels = { MATCHED: 'Cocok', DIFFERENCE: 'Selisih', INCOMPLETE: 'Bukti belum lengkap', PENDING: 'Menunggu rekonsiliasi' };

function money(value: string | null | undefined) {
  if (value === null || value === undefined) return '—';
  const [whole, cents = '00'] = value.split('.');
  return 'Rp ' + whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + cents;
}

const bankCards = computed(() => accounts.value.map(account => {
  const [issuer, ...description] = account.name.split(/\s+[-–—]\s+/);
  const brand = issuer.match(/\b(BTN|Mandiri|BCA|BNI|BRI|BSI|CIMB|Danamon|Permata|BJB)\b/i)?.[0].toLowerCase();
  const digits = account.number.replace(/\D/g, '').slice(-4);
  return {
    ...account,
    brand: brand === 'btn' ? 'bank-btn' : brand ?? 'other',
    title: brand === 'mandiri' ? brand : brand?.toUpperCase() ?? issuer,
    caption: description.join(' – ') || account.code,
    masked: '•••• •••• •••• ' + (digits || '••••'),
  };
}));

function message(err: unknown, fallback: string) {
  return err instanceof Error ? err.message : fallback;
}

let request = 0;
async function load() {
  const current = ++request;
  report.value = null;
  error.value = '';
  currentPage.value = 1;
  loading.value = Boolean(accountId.value && validMonth.value);
  if (!loading.value) return;
  try {
    const result = await api.get<BankBook>('/accounting/bank-book?' + query.value);
    if (current === request) report.value = result.data;
  } catch (err) {
    if (current === request) error.value = message(err, 'Gagal memuat Buku Bank.');
  } finally {
    if (current === request) loading.value = false;
  }
}

watch([accountId, month], () => {
  saved.value = '';
  void load();
});
onMounted(async () => {
  try {
    const res = await api.get<{ accounts: BankAccount[] }>('/accounting/bank-book/accounts');
    accounts.value = res.data.accounts;
    accountId.value = (accounts.value.find((a) => a.id === route.query.bankAccountId) ?? accounts.value[0])?.id ?? '';
  } catch (err) {
    error.value = message(err, 'Gagal memuat daftar rekening.');
  } finally {
    loadingAccounts.value = false;
  }
});

async function download() {
  if (!report.value) return;
  exporting.value = true;
  error.value = '';
  try {
    const exportQuery = new URLSearchParams(query.value);
    exportQuery.set('revision', report.value.revision);
    await downloadApiBlob('/accounting/bank-book/export?' + exportQuery, `buku-bank-${report.value.account.code}-${report.value.month}.xlsx`);
  } catch (err) {
    const reason = message(err, 'Gagal mengunduh Buku Bank.');
    await load();
    error.value ||= reason;
  } finally {
    exporting.value = false;
  }
}

function openForm() {
  const evidence = report.value?.reconciliation.evidence;
  evidenceForm.value = {
    openingBalance: evidence?.openingBalance ?? '',
    closingBalance: evidence?.closingBalance ?? '',
    reference: evidence?.reference ?? '',
    noActivity: evidence?.noActivity ?? false,
  };
  editError.value = '';
  editOpen.value = true;
}

async function save() {
  saving.value = true;
  editError.value = '';
  try {
    await api.put('/accounting/bank-book/statement-balance?' + query.value, {
      ...evidenceForm.value,
      openingBalance: evidenceForm.value.openingBalance.trim().replace(',', '.'),
      closingBalance: evidenceForm.value.closingBalance.trim().replace(',', '.'),
    });
    editOpen.value = false;
    saved.value = 'Saldo rekening koran tersimpan.';
    await load();
  } catch (err) {
    editError.value = message(err, 'Gagal menyimpan saldo rekening koran.');
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="bank-book report-view dx-fade-in" :aria-busy="loading || loadingAccounts">
    <header class="report-heading">
      <div class="report-intro">
        <i class="pi pi-building" aria-hidden="true"></i>
        <div>
          <h1>Buku Bank</h1>
          <p>Cocokkan saldo buku dengan rekening koran dan periksa selisihnya.</p>
        </div>
      </div>
      <div class="bank-tools">
        <input v-model="month" class="form-input" type="month" aria-label="Bulan Buku Bank" />
        <button class="pill-btn-navy" type="button" :disabled="!report || exporting" @click="download">
          {{ exporting ? 'Menyiapkan Excel…' : 'Unduh Excel' }}
        </button>
      </div>
    </header>

    <section v-if="bankCards.length" class="wallet" aria-label="Rekening dan saldo">
      <div class="bank-strip" role="radiogroup" aria-label="Pilih rekening">
        <label v-for="bank in bankCards" :key="bank.id" class="bank-choice" :title="bank.name">
          <input v-model="accountId" type="radio" name="bank-account" :value="bank.id"
            :aria-label="bank.name + ' ' + bank.number + (bank.isActive ? '' : ' (Nonaktif)')" />
          <span class="plastic" :class="bank.brand" aria-hidden="true">
            <span class="card-top">
              <strong class="issuer">{{ bank.title }}</strong>
              <span class="priority">Prioritas</span>
            </span>
            <span class="card-middle">
              <span class="chip"></span>
              <span class="contactless"><i></i><i></i><i></i><i></i></span>
              <span v-if="!bank.isActive" class="inactive">Nonaktif</span>
            </span>
            <span class="account-number">{{ bank.masked }}</span>
            <span class="card-bottom">
              <span class="card-caption">{{ bank.caption }}</span>
              <span v-if="bank.brand === 'bank-btn' || bank.brand === 'mandiri'" class="network">VISA<small>Platinum</small></span>
            </span>
          </span>
          <span v-if="accountId === bank.id" class="selector" aria-hidden="true"><i class="pi pi-check"></i></span>
        </label>
      </div>
      <dl v-if="report" class="bank-summary" aria-label="Ringkasan saldo buku">
        <div v-for="balance in balances" :key="balance.label">
          <dt>{{ balance.label }}</dt>
          <dd>{{ money(balance.value) }}</dd>
        </div>
      </dl>
    </section>

    <AlertBanner v-if="error" variant="danger" :message="error" @dismiss="error = ''" />
    <AlertBanner v-if="saved" variant="success" :message="saved" @dismiss="saved = ''" />
    <p v-if="loading || loadingAccounts" class="bank-state" role="status">Memuat Buku Bank…</p>
    <p v-else-if="!validMonth" class="bank-state">Pilih bulan yang valid.</p>
    <p v-else-if="!accounts.length && !error" class="bank-state">Belum ada rekening bank di master.</p>

    <template v-if="report">
      <section class="bank-card" aria-labelledby="bank-recon">
        <div class="bank-card-head">
          <div>
            <h2 id="bank-recon">Rekonsiliasi rekening koran</h2>
            <p>
              <strong :class="['bank-status', report.reconciliation.status.toLowerCase()]">{{ statusLabels[report.reconciliation.status] }}</strong>
              · {{ report.periodStatus === 'CLOSED' ? 'Periode ditutup' : report.periodStatus === 'MISSING' ? 'Draf · periode fiskal belum dibuat' : 'Draf' }}
            </p>
          </div>
          <button v-if="canRecord" class="pill-btn-soft" type="button" @click="openForm">
            {{ report.reconciliation.evidence ? 'Ubah saldo rekening koran' : 'Catat saldo rekening koran' }}
          </button>
        </div>
        <div v-if="report.reconciliation.evidence" class="compare-bars">
          <div v-for="item in [
            {label: 'Saldo akhir buku', value: report.closingBalance},
            {label: 'Saldo akhir rekening koran', value: report.reconciliation.evidence.closingBalance}
          ]" :key="item.label">
            {{ item.label }} · {{ money(item.value) }}
            <div class="track">
              <span :class="{ negative: Number(item.value) < 0 }" :style="{ width: Math.abs(Number(item.value)) / Math.max(1, Math.abs(Number(report.closingBalance)), Math.abs(Number(report.reconciliation.evidence.closingBalance))) * 50 + '%' }"></span>
            </div>
          </div>
        </div>
        <dl class="bank-comparison">
          <div><dt>Saldo awal rekening koran</dt><dd>{{ money(report.reconciliation.evidence?.openingBalance) }}</dd></div>
          <div><dt>Selisih saldo awal</dt><dd>{{ money(report.reconciliation.openingDifference) }}</dd></div>
          <div><dt>Saldo akhir rekening koran</dt><dd>{{ money(report.reconciliation.evidence?.closingBalance) }}</dd></div>
          <div><dt>Selisih saldo akhir</dt><dd>{{ money(report.reconciliation.closingDifference) }}</dd></div>
        </dl>
        <div class="bank-notes">
          <p v-if="report.reconciliation.evidence">Referensi rekening koran · {{ report.reconciliation.evidence.reference }} · dicatat oleh {{ report.reconciliation.evidence.recordedByName }}</p>
          <p v-else>Saldo awal dan akhir dari rekening koran belum dicatat.</p>
          <p v-if="report.reconciliation.missingStatement">Belum ada mutasi rekening koran yang diimpor untuk bulan ini.</p>
          <p v-if="report.reconciliation.unexpectedStatement">Ada mutasi jurnal atau rekening koran pada bulan yang ditandai tanpa mutasi.</p>
          <p v-if="report.reconciliation.pending">{{ report.reconciliation.pending }} mutasi masih menunggu pencocokan atau penguncian rekening koran.</p>
          <p v-if="report.reconciliation.ambiguous.length">Rekening jurnal belum bisa dipastikan · {{ report.reconciliation.ambiguous.join(', ') }}</p>
          <p v-if="report.reconciliation.mismapped.length">COA jurnal berbeda dari master rekening · {{ report.reconciliation.mismapped.join(', ') }}</p>
          <p v-if="report.reconciliation.unpostedGrants.length">Block Grant belum punya jurnal penerimaan · {{ report.reconciliation.unpostedGrants.join(', ') }}</p>
        </div>
      </section>

      <section class="bank-card" aria-labelledby="bank-movements">
        <div class="bank-card-head"><h2 id="bank-movements">Mutasi buku</h2></div>
        <div class="table-scroll" tabindex="0" role="region" aria-label="Tabel mutasi Buku Bank">
          <table>
            <thead>
              <tr><th>Tanggal</th><th>Uraian</th><th>Referensi</th><th>Jurnal</th><th class="amount">Debit</th><th class="amount">Kredit</th><th class="amount">Saldo</th></tr>
            </thead>
            <tbody>
              <tr v-if="currentPage === 1"><th colspan="6" scope="row">Saldo awal</th><td class="amount">{{ money(report.openingBalance) }}</td></tr>
              <tr v-if="!rows.length"><td colspan="7" class="bank-state">Belum ada mutasi jurnal untuk rekening ini pada bulan terpilih.</td></tr>
              <tr v-for="row in rows" :key="row.id">
                <td class="nowrap">{{ formatDate(row.date) }}</td>
                <td>{{ row.description }}<small>{{ sourceLabel(row.sourceType) }}</small></td>
                <td>{{ row.reference }}<small v-if="row.bankReference && row.bankReference !== row.reference">{{ row.bankReference }}</small></td>
                <td class="nowrap">
                  <RouterLink v-if="canOpenJournal" :to="{ name: 'laporan-jurnal', query: { search: row.journalNumber } }">{{ row.journalNumber }}</RouterLink>
                  <template v-else>{{ row.journalNumber }}</template>
                </td>
                <td class="amount">{{ money(row.debit) }}</td><td class="amount">{{ money(row.credit) }}</td><td class="amount">{{ money(row.runningBalance) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr><th colspan="4" scope="row">Total dan saldo akhir</th><td class="amount">{{ money(report.totalDebit) }}</td><td class="amount">{{ money(report.totalCredit) }}</td><td class="amount">{{ money(report.closingBalance) }}</td></tr>
            </tfoot>
          </table>
        </div>
        <PaginationControl v-if="report.entries.length > 25" v-model:current-page="currentPage" v-model:page-size="pageSize" :total-items="report.entries.length" :page-size-options="[25, 50, 100]" item-label="mutasi" />
      </section>
    </template>

    <ModalDialog :open="editOpen" title="Saldo rekening koran" max-width="520px" @close="!saving && (editOpen = false)">
      <form class="bank-form" @submit.prevent="save">
        <p v-if="report">{{ report.account.name }} {{ report.account.number }} · {{ report.month }}</p>
        <AlertBanner v-if="editError" variant="danger" :message="editError" @dismiss="editError = ''" />
        <label>Saldo awal <input v-model="evidenceForm.openingBalance" class="form-input" inputmode="decimal" maxlength="20" required /></label>
        <label>Saldo akhir <input v-model="evidenceForm.closingBalance" class="form-input" inputmode="decimal" maxlength="20" required /></label>
        <small>Masukkan angka tanpa pemisah ribuan, misalnya 1250000,50.</small>
        <label>Referensi rekening koran <input v-model.trim="evidenceForm.reference" class="form-input" placeholder="Nomor atau nama file rekening koran" minlength="3" maxlength="180" required /></label>
        <label class="check"><input v-model="evidenceForm.noActivity" type="checkbox" /> Rekening koran bulan ini tidak memiliki mutasi</label>
        <div class="bank-form-actions">
          <button class="pill-btn-soft" type="button" :disabled="saving" @click="editOpen = false">Batal</button>
          <button class="pill-btn-navy" type="submit" :disabled="saving">{{ saving ? 'Menyimpan…' : 'Simpan saldo' }}</button>
        </div>
      </form>
    </ModalDialog>
  </div>
</template>

<style scoped>
.bank-tools { display: flex; align-items: center; gap: 10px; }
.bank-tools .form-input { width: auto; min-height: 38px; background: white; }
.wallet {
  display: grid;
  align-items: center;
  grid-template-columns: minmax(0, 1.6fr) minmax(350px, 1fr);
  gap: 20px;
}
.wallet .bank-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.wallet .bank-summary > div { display: grid; align-content: center; min-height: 88px; }
.bank-book .wallet .bank-summary dd { font-size: clamp(15px, 1.15vw, 18px); }
.bank-strip {
  display: flex;
  min-width: 0;
  gap: 18px;
  overflow-x: auto;
  scroll-snap-type: x proximity;
  scrollbar-width: thin;
  padding: 10px 8px 14px;
}
.bank-choice {
  position: relative;
  flex: 1 0 min(235px, 92%);
  max-width: 360px;
  scroll-snap-align: center;
  container-type: inline-size;
  cursor: pointer;
}
.bank-choice input { position: absolute; inset: 0; margin: 0; opacity: 0; width: 100%; height: 100%; cursor: pointer; }
.plastic {
  --base: #182434;
  --edge: #536775;
  --glow: #a4b0b5;
  position: relative;
  isolation: isolate;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  aspect-ratio: 1.586;
  padding: 6% 6.5% 4.5%;
  border-radius: 5cqw;
  background:
    radial-gradient(ellipse at 110% 115%, var(--glow), transparent 52%),
    linear-gradient(132deg, var(--edge), var(--base) 62%);
  color: white;
  box-shadow: inset 0 1px 1px #ffffff70, inset 0 -1px 2px #0004, 0 6px 12px -5px #09295255;
  transition: transform .18s ease, outline-color .18s;
  outline: 2px solid transparent;
  outline-offset: 3px;
  pointer-events: none;
}
.plastic::before, .plastic::after { content: ''; position: absolute; z-index: -1; }
.plastic::before {
  inset: -50% -20%;
  background: repeating-radial-gradient(ellipse at 84% 107%, transparent 0 1.6cqw, #fff3 1.75cqw, transparent 1.95cqw);
  transform: rotate(-23deg);
  mask-image: linear-gradient(110deg, transparent 34%, black);
}
.plastic::after { inset: 0; background: linear-gradient(119deg, transparent 20%, #fff1 35%, transparent 47%, #0002 78%); }
.plastic:is(.bri,.bca,.bjb) { --base: #002d73; --edge: #0866bf; --glow: #00c3fc; }
.plastic.bank-btn {
  background:
    repeating-linear-gradient(4deg, #fff0 0 1px, #ffffff08 1px 2px),
    radial-gradient(ellipse at 92% 0%, #69c9ff60, transparent 55%),
    linear-gradient(115deg, #032c72, #0c65ba 38%, #073f93 65%, #041e53);
}
.bank-btn::before {
  inset: -45% -38% -35% 18%;
  transform: rotate(35deg);
  background: repeating-radial-gradient(ellipse at 40% 12%, transparent 0 1.4cqw, #e3f5ff77 1.55cqw, transparent 1.85cqw);
  mask-image: linear-gradient(90deg, transparent, black 60%);
}
.plastic.mandiri {
  background: radial-gradient(ellipse at 88% 35%, #615038 0%, #2d281f 31%, #121213 66%, #242326);
}
.mandiri::before {
  inset: -10% -10% -10% 26%;
  transform: rotate(-14deg);
  background:
    radial-gradient(ellipse 46% 46% at 50% 0, transparent 92%, #e7bf78aa 96%, transparent 100%),
    radial-gradient(ellipse 46% 46% at 0 50%, transparent 92%, #e7bf78aa 96%, transparent 100%),
    radial-gradient(ellipse 46% 46% at 100% 50%, transparent 92%, #e7bf78aa 96%, transparent 100%),
    radial-gradient(ellipse 46% 46% at 50% 100%, transparent 92%, #e7bf78aa 96%, transparent 100%);
  background-size: 8cqw 8cqw;
  mask-image: radial-gradient(ellipse at 70% 44%, black, transparent 68%);
}
.plastic:is(.bni,.danamon) { --base: #004459; --edge: #008591; --glow: #ff8b42; }
.plastic:is(.bsi,.permata) { --base: #004b48; --edge: #109689; --glow: #c9bb60; }
.plastic.cimb { --base: #610c26; --edge: #c72437; --glow: #fa7951; }
.card-top, .card-middle { display: flex; align-items: center; gap: 3cqw; }
.card-top { justify-content: space-between; }
.issuer { font-size: 7cqw; letter-spacing: -.045em; line-height: 1.2; max-width: 84%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.plastic.bank-btn .issuer { font: 900 italic 9cqw/1 Arial, sans-serif; letter-spacing: -.06em; padding-right: .2em; }
.plastic.bank-btn .issuer::before { content: ''; display: inline-block; width: 10cqw; height: 8cqw; margin-right: 1.4cqw; background: #ffcf38; clip-path: polygon(0 48%,50% 0,100% 48%,100% 74%,50% 28%,0 74%,0 87%,50% 42%,100% 87%,100% 100%,50% 60%,0 100%); }
.mandiri .issuer { position: relative; font: bold 8cqw/1 Arial, sans-serif; overflow: visible; }
.mandiri .issuer::after { content: ''; position: absolute; right: 0; top: -3cqw; width: 15cqw; height: 4cqw; background: #ffbf35; clip-path: polygon(0 48%, 27% 0, 48% 36%, 73% 0, 100% 26%, 100% 75%, 73% 52%, 48% 95%, 27% 58%, 0 100%); }
.priority { font: italic 6cqw Georgia, serif; letter-spacing: .025em; color: #f5dda4; }
.bank-btn .priority { color: #eef2fa; }
.card-bottom { display: flex; align-items: center; justify-content: space-between; gap: 2cqw; }
.network { display: grid; text-align: center; font: italic 1000 7.7cqw/.95 Arial, sans-serif; letter-spacing: -.055em; }
.network small { color: inherit; font: 3cqw/1.2 Arial, sans-serif; letter-spacing: .04em; }
.selector { position: absolute; top: -7px; right: -6px; display: grid; place-items: center; width: 24px; height: 24px; border-radius: 50%; border: 2px solid white; color: white; background: #1757ad; pointer-events: none; }
.selector i { font-size: 11px; font-weight: bold; }
.bank-choice input:checked + .plastic { outline-color: #1757ad; }
.bank-choice input:focus-visible + .plastic { outline: 3px solid #008979; }
@media (hover: hover) and (prefers-reduced-motion: no-preference) {
  .bank-choice:hover .plastic { transform: translateY(-3px); }
}
.chip {
  display: block; position: relative; width: 13cqw; height: 10cqw; border-radius: 2cqw;
  background: linear-gradient(90deg, transparent 31%, #79571a 32%, transparent 34% 66%, #79571a 68%, transparent 69%),
    repeating-linear-gradient(transparent 0 3cqw, #916824 3.1cqw 3.3cqw),
    linear-gradient(135deg, #be8e3b, #ffecaf 42%, #d8ad59 68%, #ffefa2);
  box-shadow: inset 0 0 0 1px #67490755;
}
.chip::after { content: ''; position: absolute; inset: 18% 27%; border: 1px solid #916824; border-radius: 1cqw; background: linear-gradient(130deg, #ffecaf, #d5ab52); }
.contactless { display: flex; align-items: center; }
.contactless i { width: 1.35cqw; height: 3cqw; border-right: .55cqw solid white; border-radius: 50%; }
.contactless i:nth-child(2) { height: 4.6cqw; }
.contactless i:nth-child(3) { height: 6.2cqw; }
.contactless i:nth-child(4) { height: 7.8cqw; }
.inactive { margin-left: auto; font-size: 4cqw; }
.account-number { font: 500 5.9cqw/1 ui-monospace, monospace; letter-spacing: .7cqw; color: #f4f2ec; text-shadow: 0 1px 2px #000, 0 -1px 0 #fff6; }
.card-caption { font-size: 3.35cqw; line-height: 1.25; letter-spacing: .08em; text-transform: uppercase; overflow-wrap: anywhere; }
.bank-book { container-type: inline-size; }
@container (max-width: 885px) {
  .wallet { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .wallet .bank-summary { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
@container (max-width: 650px) {
  .wallet .bank-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .bank-tools { width: 100%; justify-content: space-between; }
}
@container (max-width: 510px) {
  .bank-choice { flex-basis: 85%; }
}

.bank-book { display: grid; gap: 16px; min-width: 0; color: #111827; }
.bank-card-head, .bank-form-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.bank-card-head { justify-content: space-between; }
.bank-form label { display: grid; gap: 6px; font-size: 13px; font-weight: 500; }
.bank-card, .bank-summary > div { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; min-width: 0; }
.bank-summary, .bank-comparison { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin: 0; }
.bank-summary > div { padding: 14px; }
.compare-bars { margin: 0 16px 20px; display: grid; gap: 12px; color: var(--ink); font-size: 13px; }
.track { margin-top: 6px; height: 10px; background: #edf3f9; position: relative; border-radius: 5px; }
.track span { position: absolute; left: 50%; height: 100%; background: #17619e; border-radius: 4px; }
.track .negative { left: auto; right: 50%; background: #b4482c; }
.bank-comparison { padding: 0 16px 12px; }
.bank-book dt, .bank-notes, small, .bank-state, .bank-card-head p { color: #6b7280; font-size: 12px; }
.bank-book dd { margin: 6px 0 0; font-weight: 650; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.bank-summary dd { font-size: 17px; }
.bank-card-head { padding: 14px 16px; }
.bank-card-head h2 { margin: 0; font-size: 15px; }
.bank-card-head p { margin: 5px 0 0; }
.bank-status { color: #92400e; }
.bank-status.matched { color: #047857; }
.bank-status.difference { color: #b91c1c; }
.bank-notes { padding: 0 16px 12px; overflow-wrap: anywhere; }
.bank-notes p { margin: 3px 0; }
.table-scroll { overflow: auto; }
table { width: 100%; border-collapse: collapse; min-width: 780px; }
th, td { border-top: 1px solid #e5e7eb; padding: 10px 12px; text-align: left; vertical-align: top; }
thead { background: #f9fafb; font-size: 12px; }
tbody td { font-size: 13px; }
td small { display: block; margin-top: 3px; }
td a { color: #034693; text-decoration: underline; }
.amount { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.nowrap { white-space: nowrap; }
tfoot { font-weight: 650; background: #f9fafb; }
.bank-state { padding: 12px; margin: 0; }
.bank-form { display: grid; gap: 14px; }
.bank-form p { margin: 0; }
.bank-form .check { display: flex; align-items: center; gap: 8px; }
.bank-form-actions { justify-content: flex-end; }
@media (max-width: 760px) {
  .bank-summary, .bank-comparison { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
