<script setup lang="ts">
import './report.css';
import { computed, ref, watch } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { api } from '../../services/api';
import { formatRupiah } from '../../utils/format';
import { useBookMonth, validMonth } from './filters';
import AnnualOverview from './AnnualOverview.vue';
import CashTrend from './CashTrend.vue';
import type { LpjPackageResponse } from './PaketLpjPage.vue';

const auth = useAuthStore();
const month = useBookMonth();
const report = ref<LpjPackageResponse>();
const error = ref('');
const checks = ref<{ ok: boolean; required: boolean; label: string }[]>([]);
const accounting = computed(() => auth.hasPermission('accounting:view'));
const banking = computed(() => accounting.value || auth.hasPermission('accounting:bank:view'));
const pending = computed(() => checks.value.filter(c => c.required && !c.ok));
const unmatched = computed(() => report.value?.bankBooks.filter(b => b.reconciliation.status !== 'MATCHED') ?? []);
const highlights = computed(() => {
  const data = report.value;
  if (!data) return [];
  return [
    { label: 'Saldo akhir kas & bank', value: data.cashBook.closing, icon: 'wallet' },
    { label: 'Kas masuk', value: data.cashBook.totalIn, icon: 'arrow-down-left' },
    { label: 'Kas keluar', value: data.cashBook.totalOut, icon: 'arrow-up-right' },
    { label: 'Saldo akhir pajak', value: data.taxBook.closingBalance, icon: 'receipt' },
  ];
});
interface Grant { id: string; code: string; auditStatus: string }
const grantLabels: Record<string, string> = {
  NOT_CONFIGURED: 'Periksa konfigurasi akun kredit',
  AMOUNT_MISMATCH: 'Selisih nominal',
  MANUAL_JOURNAL_DETECTED: 'Periksa jurnal manual',
  PERIOD_BLOCKED: 'Periode terkunci',
  READY_TO_POST: 'Siap ditinjau untuk posting',
};
const audit = ref<Grant[]>([]);
const auditError = ref(false);
async function loadAudit() {
  if (!accounting.value) return;
  auditError.value = false;
  try {
    const res = await api.get<{ grants: Grant[] }>('/block-grants/journal-audit');
    audit.value = res.data.grants.filter(grant => grant.auditStatus !== 'POSTED');
  } catch {
    auditError.value = true;
  }
}
loadAudit();
let sequence = 0;
async function load() {
  const current = ++sequence;
  report.value = undefined;
  checks.value = [];
  error.value = '';
  if (!validMonth.test(month.value)) {
    error.value = 'Pilih bulan yang valid.';
    return;
  }
  try {
    const result = await api.get<LpjPackageResponse>('/accounting/lpj?month=' + month.value);
    if (sequence !== current) return;
    const data = result.data;
    if (accounting.value && data.periodId && data.periodStatus !== 'CLOSED') {
      const detail = await api.get<{checks: typeof checks.value}>('/siklus/bulan/' + data.periodId);
      if (sequence !== current) return;
      checks.value = detail.data.checks;
    }
    report.value = data;
  } catch (err) {
    if (sequence === current) error.value = err instanceof Error ? err.message : 'Ringkasan gagal dimuat.';
  }
}
watch(month, load, { immediate: true });
</script>

<template>
  <div class="report-view overview dx-fade-in">
    <header class="report-heading">
      <div class="report-intro">
        <i class="pi pi-chart-line" aria-hidden="true"></i>
        <div><h1>Ringkasan Akuntansi</h1><p>Kas, bank, dan kewajiban pajak seluruh unit PMO.</p></div>
      </div>
      <input v-model="month" type="month" aria-label="Bulan pembukuan" class="form-input" />
    </header>
    <p v-if="error" role="alert">{{ error }} <button @click="load">Coba lagi</button></p>
    <p v-else-if="!report" role="status">Memuat ringkasan…</p>
    <template v-else>
      <dl class="cash-summary">
        <div v-for="item in highlights" :key="item.label">
          <dt><i :class="'pi pi-' + item.icon" aria-hidden="true"></i>{{ item.label }}</dt>
          <dd>{{ formatRupiah(Number(item.value)) }}</dd>
        </div>
      </dl>
      <div class="overview-body">
        <CashTrend :rows="report.cashBook.rows" :month="month" />
        <section class="tasks">
          <h2>Agenda bulan ini</h2>
          <RouterLink :to="banking ? '/laporan/buku-bank' : '/laporan/lpj#lpj-bank-title'">
            <span>Rekonsiliasi bank<small>{{ report.bankBooks.length ? unmatched.length + ' dari ' + report.bankBooks.length + ' rekening belum cocok' : 'Belum ada rekening' }}</small></span>
            <i class="pi pi-angle-right"></i>
          </RouterLink>
          <RouterLink :to="accounting ? '/laporan/siklus-akuntansi' : '/laporan/lpj'">
            <span>Tutup buku<small>{{ report.periodStatus === 'CLOSED' ? 'Sudah ditutup' : !report.periodId ? 'Periode belum tersedia' : pending.length ? pending.length + ' syarat wajib tersisa' : checks.length ? 'Syarat wajib terpenuhi' : 'Belum ditutup' }}</small></span>
            <i class="pi pi-angle-right"></i>
          </RouterLink>
          <RouterLink to="/laporan/lpj">
            <span>Paket LPJ<small>{{ report.changedSinceFinal ? 'Perubahan perlu ditinjau' : report.latestFinalVersion ? 'Final v' + report.latestFinalVersion.version : 'Draf' }} · {{ report.attachments.length }} lampiran</small></span>
            <i class="pi pi-angle-right"></i>
          </RouterLink>
        </section>
      </div>
      <section v-if="unmatched.length && banking" class="tasks">
        <h2>Rekening yang perlu diperiksa</h2>
        <RouterLink v-for="bank in unmatched" :key="bank.account.id" :to="{path:'/laporan/buku-bank',query:{bankAccountId:bank.account.id, month}}">
          <span>{{ bank.account.name }} · {{ bank.account.code }}</span>
          <small>{{ bank.reconciliation.status === 'DIFFERENCE' ? 'Ada selisih' : bank.reconciliation.status === 'PENDING' ? 'Menunggu pencocokan' : 'Bukti belum lengkap' }}</small>
          <i class="pi pi-angle-right"></i>
        </RouterLink>
      </section>
    </template>
    <AnnualOverview v-if="validMonth.test(month)" :month="month" />
    <section v-if="audit.length || auditError" class="tasks">
      <h2>Audit Block Grant · seluruh periode</h2>
      <p v-if="auditError">Audit gagal dimuat. <button @click="loadAudit">Coba lagi</button></p>
      <RouterLink v-if="auth.hasPermission('blockgrant:view')" to="/pengeluaran/block-grant">Buka Dana Block Grant <i class="pi pi-angle-right"></i></RouterLink>
      <p v-for="grant in audit" :key="grant.id">{{ grant.code }} · {{ grantLabels[grant.auditStatus] ?? grant.auditStatus }}</p>
    </section>
  </div>
</template>
<style scoped>
.overview, .overview-body, dl { display: grid; gap: 16px; }
.overview input { width: auto; max-width: 100%; }
dl { margin: 0; grid-template-columns: repeat(4, minmax(0, 1fr)); }
dt { font-size: 13px; }
dt i { margin-right: 8px; }
dd { margin: 14px 0 0; font-weight: 650; }
.overview-body { grid-template-columns: minmax(0, 1.7fr) minmax(280px, 1fr); }
.tasks { padding: 20px; background: white; border: 1px solid var(--line); border-radius: 16px; }
h2 { color: var(--ink); font-size: 16px; margin: 0 0 8px; }
a { display: flex; align-items: center; gap: 12px; padding: 14px 0; text-decoration: none; font-weight: 600; font-size: 14px; color: var(--ink); }
a + a { border-top: 1px solid var(--line); }
a:hover { color: #165aba; }
a span { flex: 1; }
small { display: block; margin-top: 4px; font-weight: 400; font-size: 12px; color: var(--muted); }
@media(max-width:1000px) {
  dl { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .overview-body { grid-template-columns: minmax(0,1fr); }
}
@media(max-width:480px) { .tasks a { flex-wrap: wrap; } }
</style>
