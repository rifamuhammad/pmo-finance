<script setup lang="ts">
import './report.css';
import { useLedgerFilters } from './filters';
/**
 * FIN-48: Buku Besar di modul Laporan Keuangan (hanya melihat).
 * Neraca Saldo per golongan akun, dan Buku Besar per akun dengan saldo awal, mutasi, dan saldo berjalan.
 * Jurnal umum tetap dibuat di menu Akuntansi, bukan di sini.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah, formatRupiahCompact } from '../../utils/format';
import AlertBanner from '../../components/AlertBanner.vue';
import StepHint from './StepHint.vue';
import { acc, buildTrial, fmtDate, sourceLabel, TYPE_LABEL, type LedgerAccount } from './ledger';
import { downloadLedgerPdf, downloadTrialPdf } from './ledgerPdf';

interface Unit { id: string; code: string; name: string }
interface Period { id: string; code: string; name: string; status?: string; startDate?: string; endDate?: string }

const auth = useAuthStore();
const units = ref<Unit[]>([]);
const periods = ref<Period[]>([]);
const { unitId, periodId, restore } = useLedgerFilters(units, periods);
const accountCode = ref('');
const showEmpty = ref(false);
const tab = ref<'neraca' | 'buku'>('neraca');
const accounts = ref<LedgerAccount[]>([]);
const loading = ref(true);
const errorMsg = ref('');

const trial = computed(() => buildTrial(accounts.value, showEmpty.value));
const active = computed(() => accounts.value.filter((a) => a.entries.length || (a.openingBalance ?? 0) !== 0));
const ledgerAccounts = computed(() => (accountCode.value ? accounts.value.filter((a) => a.accountCode === accountCode.value) : active.value));

const sortedPeriods = computed(() =>
  [...periods.value].sort((a, b) => {
    const fy = (p: Period) => (p.code.startsWith('FY-') ? 0 : 1);
    return (b.startDate ?? '').slice(0, 4).localeCompare((a.startDate ?? '').slice(0, 4)) || fy(a) - fy(b) || (a.startDate ?? '').localeCompare(b.startDate ?? '');
  })
);
const period = computed(() => periods.value.find((p) => p.id === periodId.value));
const unitLabel = computed(() => (unitId.value ? units.value.find((u) => u.id === unitId.value)?.name ?? 'Unit' : 'Konsolidasi Seluruh Unit PMO UTama'));
const d = (s: string) => new Date(s).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const periodLabel = computed(() => (period.value?.startDate && period.value.endDate ? `${d(period.value.startDate)} s.d. ${d(period.value.endDate)}` : 'Seluruh periode'));
const periodOption = (p: Period) => (p.code.startsWith('FY-') ? `Tahun ${p.code.slice(3)}` : p.startDate ? new Date(p.startDate).toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : p.name);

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
    const res = await api.get<any>(`/accounting/ledger${q.toString() ? `?${q}` : ''}`);
    if (request !== sequence) return;
    accounts.value = res.data?.accounts ?? [];
  } catch (err) {
    if (request !== sequence) return;
    accounts.value = [];
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat buku besar.';
  } finally {
    if (request === sequence) loading.value = false;
  }
}

function openLedger(code: string) {
  accountCode.value = code;
  tab.value = 'buku';
}

const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
const fileTail = () => `${slug(unitId.value ? units.value.find((u) => u.id === unitId.value)?.code ?? 'Unit' : 'Konsolidasi')}-${slug(period.value?.code ?? 'Semua-Periode')}`;
const meta = () => ({ unitLabel: unitLabel.value, periodLabel: periodLabel.value, printedBy: auth.user?.fullName ?? 'Pengguna' });

async function exportPdf() {
  try {
    if (tab.value === 'neraca') await downloadTrialPdf(trial.value, meta(), `Neraca-Saldo-${fileTail()}.pdf`);
    else await downloadLedgerPdf(ledgerAccounts.value, meta(), `Buku-Besar-${accountCode.value ? `${accountCode.value}-` : ''}${fileTail()}.pdf`);
  } catch {
    errorMsg.value = 'Gagal membuat PDF. Coba lagi.';
  }
}

function exportCsv() {
  const cell = (v: unknown) => {
    const s = String(v ?? '');
    return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  let rows: unknown[][];
  if (tab.value === 'neraca') {
    rows = [['Golongan', 'Kode Akun', 'Nama Akun', 'Mutasi Debit', 'Mutasi Kredit', 'Saldo Debit', 'Saldo Kredit']];
    for (const g of trial.value.groups) for (const r of g.rows) rows.push([g.label, r.code, r.name, r.debit, r.credit, r.endDebit, r.endCredit]);
  } else {
    rows = [['Kode Akun', 'Nama Akun', 'Tanggal', 'No. Jurnal', 'Sumber', 'Unit', 'Keterangan', 'Debit', 'Kredit', 'Saldo']];
    for (const a of ledgerAccounts.value) {
      rows.push([a.accountCode, a.accountName, '', '', '', '', 'Saldo awal', '', '', a.openingBalance ?? 0]);
      for (const e of a.entries) rows.push([a.accountCode, a.accountName, fmtDate(e.entryDate), e.journalNumber, e.sourceDocNumber ?? sourceLabel(e.sourceType), e.businessUnitCode, e.description, e.debit, e.credit, e.runningBalance]);
    }
  }
  const csv = '﻿' + rows.map((r) => r.map(cell).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${tab.value === 'neraca' ? 'Neraca-Saldo' : 'Buku-Besar'}-${fileTail()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

watch([unitId, periodId], load);
onMounted(async () => {
  try {
    await loadMaster();
  } catch {
    // Tanpa filter, buku besar seluruh periode tetap bisa dimuat.
  }
  if (!unitId.value && !periodId.value) await load();
});
</script>

<template>
  <div class="bb-page report-view dx-fade-in">
    <div class="report-heading">
      <div class="report-intro">
        <i class="pi pi-book" aria-hidden="true"></i>
        <div>
          <h1>Buku Besar</h1>
          <p>Cek keseimbangan neraca saldo dan telusuri mutasi per akun.</p>
        </div>
      </div>
      <div class="bb-actions">
        <button type="button" class="pill-btn-soft" :disabled="loading || !trial.activeCount" @click="exportCsv">Unduh CSV</button>
        <button type="button" class="pill-btn-navy" :disabled="loading || !trial.activeCount" @click="exportPdf">Unduh PDF</button>
      </div>
    </div>

    <StepHint />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <div v-if="loading && !accounts.length" class="kpi-metric-row" aria-hidden="true">
      <div v-for="i in 4" :key="i" class="dx-skel dx-skel-kpi"></div>
    </div>
    <section v-else class="kpi-metric-row dx-stagger" aria-label="Ringkasan buku besar">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Mutasi Debit</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg></span>
        </div>
        <strong class="kpi-value" :title="formatRupiah(trial.totals.debit)">{{ formatRupiahCompact(trial.totals.debit) }}</strong>
        <span class="kpi-foot">Jumlah sisi debit pada periode ini</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Mutasi Kredit</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 5v14"/><path d="M19 12l-7 7-7-7"/></svg></span>
        </div>
        <strong class="kpi-value" :title="formatRupiah(trial.totals.credit)">{{ formatRupiahCompact(trial.totals.credit) }}</strong>
        <span class="kpi-foot">Jumlah sisi kredit pada periode ini</span>
      </article>
      <article class="dropx-kpi-card" :class="trial.balanced ? 'kpi-grad-emerald' : 'kpi-grad-rose'">
        <div class="kpi-top-row">
          <span class="kpi-label">Neraca Saldo</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 3v18"/><path d="M5 7h14"/><path d="M5 7l-3 6a3 3 0 0 0 6 0z"/><path d="M19 7l-3 6a3 3 0 0 0 6 0z"/></svg></span>
        </div>
        <strong class="kpi-value">{{ trial.balanced ? 'Seimbang' : 'Tidak seimbang' }}</strong>
        <span class="kpi-foot">{{ trial.balanced ? 'Debit sama dengan kredit' : `Selisih ${formatRupiah(Math.abs(trial.totals.endDebit - trial.totals.endCredit))}` }}</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Akun Bermutasi</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg></span>
        </div>
        <strong class="kpi-value">{{ trial.activeCount }} <small>dari {{ accounts.length }}</small></strong>
        <span class="kpi-foot">Akun yang punya saldo atau transaksi</span>
      </article>
    </section>

    <section class="bb-card">
      <div class="bb-toolbar">
        <div class="bb-tabs" role="tablist" aria-label="Jenis laporan">
          <button type="button" role="tab" :aria-selected="tab === 'neraca'" :class="{ active: tab === 'neraca' }" @click="tab = 'neraca'">Neraca Saldo</button>
          <button type="button" role="tab" :aria-selected="tab === 'buku'" :class="{ active: tab === 'buku' }" @click="tab = 'buku'">Buku Besar per Akun</button>
        </div>
        <div class="bb-filters">
          <select v-model="unitId" class="form-input bb-select" aria-label="Unit bisnis">
            <option value="">Konsolidasi semua unit</option>
            <option v-for="u in units" :key="u.id" :value="u.id">{{ $unit(u) }}</option>
          </select>
          <select v-model="periodId" class="form-input bb-period" aria-label="Periode">
            <option value="">Seluruh periode</option>
            <option v-for="p in sortedPeriods" :key="p.id" :value="p.id">{{ periodOption(p) }}</option>
          </select>
          <select v-if="tab === 'buku'" v-model="accountCode" class="form-input bb-select" aria-label="Akun">
            <option value="">Semua akun bermutasi</option>
            <option v-for="a in accounts" :key="a.accountCode" :value="a.accountCode">{{ a.accountCode }} · {{ a.accountName }}</option>
          </select>
          <label v-else class="bb-zero"><input v-model="showEmpty" type="checkbox" /> Tampilkan akun tanpa saldo</label>
        </div>
      </div>

      <div class="bb-sheet-head">
        <div class="bb-org">PMO UTama</div>
        <h2>{{ tab === 'neraca' ? 'Neraca Saldo' : 'Buku Besar' }}</h2>
        <p>{{ unitLabel }}<br />{{ periodLabel }}</p>
        <p class="bb-unit-note">(Dalam Rupiah)</p>
      </div>

      <div v-if="loading" class="dx-skel-table" aria-busy="true"><div v-for="i in 6" :key="i" class="dx-skel-row"><span class="dx-skel"></span><span class="dx-skel"></span><span class="dx-skel"></span></div></div>

      <!-- Neraca Saldo -->
      <template v-else-if="tab === 'neraca'">
        <div v-if="!trial.groups.length" class="bb-empty">Belum ada jurnal yang diposting pada periode ini. Jurnal tercatat otomatis saat Bendahara membayar, menyetor pajak, atau saat Akuntansi membuat jurnal umum.</div>
        <div v-else class="bb-table-wrap">
          <table class="bb-table">
            <thead>
              <tr>
                <th class="code">Kode Akun</th>
                <th>Nama Akun</th>
                <th class="num">Mutasi Debit</th>
                <th class="num">Mutasi Kredit</th>
                <th class="num">Saldo Debit</th>
                <th class="num">Saldo Kredit</th>
              </tr>
            </thead>
            <tbody v-for="g in trial.groups" :key="g.type">
              <tr class="grp"><td colspan="6">{{ g.label }}</td></tr>
              <tr v-for="r in g.rows" :key="r.code" class="acc-row" :class="{ muted: !r.hasActivity }" @click="openLedger(r.code)">
                <td class="code">{{ r.code }}</td>
                <td>{{ r.name }}</td>
                <td class="num">{{ acc(r.debit) }}</td>
                <td class="num">{{ acc(r.credit) }}</td>
                <td class="num">{{ acc(r.endDebit) }}</td>
                <td class="num">{{ acc(r.endCredit) }}</td>
              </tr>
              <tr class="sub">
                <td></td>
                <td>Jumlah {{ g.label }}</td>
                <td></td>
                <td></td>
                <td class="num">{{ acc(g.endDebit) }}</td>
                <td class="num">{{ acc(g.endCredit) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr class="grand">
                <td></td>
                <td>Jumlah</td>
                <td class="num">{{ acc(trial.totals.debit) }}</td>
                <td class="num">{{ acc(trial.totals.credit) }}</td>
                <td class="num">{{ acc(trial.totals.endDebit) }}</td>
                <td class="num">{{ acc(trial.totals.endCredit) }}</td>
              </tr>
            </tfoot>
          </table>
          <p class="bb-note" :class="trial.balanced ? 'ok' : 'bad'">
            {{ trial.balanced ? 'Neraca saldo seimbang: jumlah debit sama dengan jumlah kredit.' : 'Neraca saldo tidak seimbang. Periksa jurnal pada periode ini.' }}
          </p>
          <p class="bb-foot">Klik satu akun untuk melihat rincian mutasinya di Buku Besar.</p>
        </div>
      </template>

      <!-- Buku Besar per akun -->
      <template v-else>
        <div v-if="!ledgerAccounts.length" class="bb-empty">{{ accountCode ? 'Akun ini tidak punya saldo atau transaksi pada periode ini.' : 'Belum ada akun yang bermutasi pada periode ini.' }}</div>
        <article v-for="a in ledgerAccounts" :key="a.accountCode" class="ledger">
          <header class="ledger-head">
            <div>
              <strong>{{ a.accountCode }} · {{ a.accountName }}</strong>
              <span>{{ TYPE_LABEL[a.accountType] ?? a.accountType }} · saldo normal {{ a.normalBalance === 'DEBIT' ? 'debit' : 'kredit' }}</span>
            </div>
            <div class="ledger-end"><span>Saldo akhir</span><strong>{{ formatRupiah(a.endingBalance) }}</strong></div>
          </header>
          <div class="bb-table-wrap">
            <table class="bb-table">
              <thead>
                <tr>
                  <th class="date">Tanggal</th>
                  <th>No. Jurnal</th>
                  <th>Sumber</th>
                  <th>Unit</th>
                  <th>Keterangan</th>
                  <th class="num">Debit</th>
                  <th class="num">Kredit</th>
                  <th class="num">Saldo</th>
                </tr>
              </thead>
              <tbody>
                <tr class="opening">
                  <td></td>
                  <td colspan="4">Saldo awal</td>
                  <td></td>
                  <td></td>
                  <td class="num">{{ acc(a.openingBalance ?? 0) }}</td>
                </tr>
                <tr v-for="e in a.entries" :key="e.id">
                  <td class="date">{{ fmtDate(e.entryDate) }}</td>
                  <td class="mono"><RouterLink :to="{ path: '/laporan/jurnal', query: { search: e.journalNumber } }">{{ e.journalNumber }}</RouterLink></td>
                  <td>{{ e.sourceDocNumber ?? sourceLabel(e.sourceType) }}</td>
                  <td>{{ e.businessUnitCode ? $unit(e.businessUnitCode) : '-' }}</td>
                  <td class="desc">{{ e.description }}</td>
                  <td class="num">{{ acc(e.debit) }}</td>
                  <td class="num">{{ acc(e.credit) }}</td>
                  <td class="num">{{ acc(e.runningBalance) }}</td>
                </tr>
              </tbody>
              <tfoot>
                <tr class="grand">
                  <td></td>
                  <td colspan="4">Jumlah mutasi dan saldo akhir</td>
                  <td class="num">{{ acc(a.totalDebit) }}</td>
                  <td class="num">{{ acc(a.totalCredit) }}</td>
                  <td class="num">{{ acc(a.endingBalance) }}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </article>
      </template>
    </section>
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.bb-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; padding-bottom: 28px; }
.bb-actions { display: flex; gap: 8px; align-items: center; }
.kpi-grad-rose { background: linear-gradient(135deg, #f43f5e 0%, #e11d48 100%); }
.kpi-value small { font-size: 13px; font-weight: 500; opacity: 0.8; }

.bb-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px 22px; display: flex; flex-direction: column; gap: 18px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.bb-toolbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
.bb-tabs { display: inline-flex; gap: 4px; padding: 4px; background: #f3f4f6; border-radius: 10px; }
.bb-tabs button { height: 32px; padding: 0 14px; border: none; border-radius: 7px; background: none; font-size: 13px; font-weight: 500; color: #4b5563; cursor: pointer; }
.bb-tabs button.active { background: #fff; color: #034693; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }
.bb-filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.form-input { height: 36px; padding: 0 10px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 13.5px; color: #111827; background: #fff; outline: none; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.bb-select { width: 240px; }
.bb-period { width: 170px; }
.bb-zero { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: #4b5563; cursor: pointer; }

.bb-sheet-head { text-align: center; padding-bottom: 14px; border-bottom: 1px solid #e5e7eb; }
.bb-org { font-size: 12px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: #034693; }
.bb-sheet-head h2 { margin: 4px 0 6px; font-size: 18px; font-weight: 600; color: #111827; letter-spacing: -0.01em; }
.bb-sheet-head p { margin: 0; font-size: 13px; color: #4b5563; line-height: 1.5; }
.bb-unit-note { color: #9ca3af !important; font-size: 12px !important; }
.bb-empty { padding: 32px; text-align: center; font-size: 13.5px; color: #6b7280; max-width: 620px; margin: 0 auto; line-height: 1.5; }

.bb-table-wrap { overflow-x: auto; }
.bb-table { width: 100%; border-collapse: collapse; font-size: 13.5px; color: #111827; }
.bb-table th { padding: 8px 12px; font-size: 12px; font-weight: 500; color: #6b7280; text-align: left; border-bottom: 1px solid #e5e7eb; background: #f9fafb; white-space: nowrap; }
.bb-table td { padding: 7px 12px; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
.bb-table .code { width: 120px; color: #6b7280; font-size: 12.5px; font-variant-numeric: tabular-nums; }
.bb-table .num { width: 150px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.bb-table .date { width: 110px; white-space: nowrap; }
.bb-table td:nth-child(3), .bb-table td:nth-child(4) { white-space: nowrap; }
.bb-table .mono { font-variant-numeric: tabular-nums; color: #034693; white-space: nowrap; }
.bb-table .desc { min-width: 220px; color: #374151; }
.bb-table .grp td { padding-top: 14px; font-size: 12px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: #034693; border-bottom: none; }
.bb-table .acc-row { cursor: pointer; }
.bb-table .acc-row:hover td { background: #f5f8fc; }
.bb-table .acc-row.muted td { color: #9ca3af; }
.bb-table .sub td { font-weight: 600; border-top: 1px solid #d1d5db; border-bottom: none; }
.bb-table .opening td { font-style: italic; color: #6b7280; background: #fafafa; }
.bb-table .grand td { font-weight: 700; background: #e8f0fa; color: #0b2144; border-top: 1px solid #111827; border-bottom: 3px double #111827; }

.bb-note { margin: 14px 0 0; padding: 8px 12px; border-radius: 8px; font-size: 12.5px; }
.bb-note.ok { background: #ecfdf5; color: #047857; }
.bb-note.bad { background: #fef2f2; color: #b91c1c; }
.bb-foot { margin: 8px 0 0; font-size: 12px; color: #9ca3af; }

.ledger { border: 1px solid #eef0f3; border-radius: 10px; overflow: hidden; }
.ledger + .ledger { margin-top: 4px; }
.ledger-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 14px; background: #f5f8fc; border-bottom: 1px solid #e5e7eb; }
.ledger-head strong { display: block; font-size: 14px; color: #111827; }
.ledger-head span { font-size: 12px; color: #6b7280; }
.ledger-end { text-align: right; }
.ledger-end strong { color: #034693; font-variant-numeric: tabular-nums; }
</style>
