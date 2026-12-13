<script setup lang="ts">
/**
 * FIN-32 Rekonsiliasi Tiga Sumber Data (Bendahara): mutasi rekening koran, invoice, dan faktur pajak.
 * Hasil per baris Cocok atau Selisih. Baris Selisih menjadi bahan pencatatan selisih (FIN-33).
 * Server tetap memeriksa permission dan status; tampilan ini hanya memudahkan.
 */
import { computed, ref, onMounted } from 'vue';
import { apiFetch, fetchApiBlob } from '../services/api';
import { useAuthStore } from '../stores/auth';
import Select from 'primevue/select';
import ModalDialog from './ModalDialog.vue';
import LampiranPanel from './LampiranPanel.vue';

type Status = 'COCOK' | 'SELISIH' | 'BELUM_ADA';
// Belum Lengkap: masih ada bagian yang belum diisi. Selisih: ada beda angka.
type Result = 'COCOK' | 'SELISIH' | 'BELUM_LENGKAP';
const RESULT_LABEL: Record<Result, string> = { COCOK: 'Cocok', SELISIH: 'Selisih', BELUM_LENGKAP: 'Belum Lengkap' };
interface InvoiceCandidate {
  id: string;
  docNumber: string;
  customerName: string | null;
  activityTitle: string | null;
  invoiceType: string;
  issueDate: string;
  totalAmount: string;
  paidAmount: string;
  balanceDue: string;
  current: boolean;
}
interface SourceRow {
  id: string;
  source: string;
  label: string;
  amount: string;
  kind: 'BANK' | 'MANUAL';
  status: Status;
  hasProof?: boolean;
  cashCheckNote?: string | null;
  cashCheckedByName?: string | null;
  bank?: { id: string; transactionDate: string; referenceNo: string; description: string; amount: string; difference: string; bankAccountCode: string } | null;
  mdrFee?: string | null;
  mdrRecordedByName?: string | null;
}
interface Row {
  paymentId: string;
  receiptNumber: string;
  status: string;
  locked: boolean;
  paymentDate: string;
  payerName: string | null;
  activityTitle: string | null;
  businessUnitCode: string | null;
  grossAmount: string;
  result: Result;
  reasons: string[];
  rincianLabel?: string | null;
  receivedByName?: string | null;
  paymentStage?: string;
  businessUnitName?: string | null;
  invoice: { status: Status; id?: string; docNumber?: string; customerName?: string | null; totalAmount?: string; dppPpn?: string; ppnAmount?: string; balanceBefore?: string; expectedAmount?: string; paymentStage?: string; difference?: string };
  faktur: { status: Status; invoiceId?: string; nomorFaktur?: string; tanggalFaktur?: string; dpp?: string; ppn?: string };
  sources: SourceRow[];
  discrepancy: { id: string; docNumber: string; status: string } | null;
}
interface Candidate {
  id: string;
  transactionDate: string;
  referenceNo: string;
  description: string;
  amount: string;
  difference: string;
  bankAccountCode: string;
}

function monthStart(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const filters = ref({ from: monthStart(), to: today(), result: 'ALL' as 'ALL' | Result });
const rows = ref<Row[]>([]);
const summary = ref({ total: 0, cocok: 0, selisih: 0, belumLengkap: 0 });
const loading = ref(false);
const busy = ref(false);
const errorMsg = ref('');
const infoMsg = ref('');

const auth = useAuthStore();
const detail = ref<Row | null>(null);
const candidates = ref<Record<string, Candidate[]>>({});
const cashNote = ref('');
const fakturForm = ref({ nomorFaktur: '', tanggalFaktur: today(), dpp: '', ppn: '' });

// FIN-33
const DISC_LABEL: Record<string, string> = {
  SELISIH: 'Menunggu Manajer Unit',
  DIKONFIRMASI_MU: 'Dikonfirmasi Manajer Unit',
  DIKOREKSI: 'Dikoreksi',
  BELUM_TERVERIFIKASI: 'Belum Terverifikasi',
};
const discForm = ref({ amount: '', cause: '' });
const MDR_SOURCES = ['QRIS', 'DEBIT', 'KREDIT'];
const STAGE_LABEL: Record<string, string> = { UANG_MUKA: 'DP', TERMIN: 'Termin', PELUNASAN: 'Pelunasan' };
/** Pembayaran bertahap: nominal pembanding adalah tagihan tahap ini, bukan total invoice. */
const isStaged = (inv: Row['invoice']) =>
  Boolean(inv.paymentStage && inv.paymentStage !== 'PELUNASAN') || (inv.balanceBefore !== undefined && inv.balanceBefore !== inv.totalAmount);
const invoiceAmount = (inv: Row['invoice']) => Number(inv.expectedAmount ?? inv.totalAmount ?? 0);
const idr = (v: string | number | undefined) =>
  new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 2 }).format(Number(v || 0));

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const qs = new URLSearchParams({ from: filters.value.from, to: filters.value.to, result: filters.value.result });
    const res = await apiFetch<{ summary: typeof summary.value; rows: Row[] }>(`/reconciliation/three-way?${qs.toString()}`);
    rows.value = res.data.rows;
    summary.value = res.data.summary;
    if (detail.value) detail.value = rows.value.find((r) => r.paymentId === detail.value!.paymentId) ?? detail.value;
  } catch (err: any) {
    rows.value = [];
    errorMsg.value = err.message || 'Gagal memuat rekonsiliasi.';
  } finally {
    loading.value = false;
  }
}

// Notifikasi singkat setiap kali satu bagian Periksa tersimpan.
const toast = ref('');
let toastTimer: ReturnType<typeof setTimeout> | null = null;
function showToast(msg = 'Tersimpan') {
  toast.value = msg;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.value = ''), 2200);
}

async function run<T>(fn: () => Promise<T>, okMsg?: string): Promise<T | null> {
  busy.value = true;
  errorMsg.value = '';
  infoMsg.value = '';
  try {
    const out = await fn();
    if (okMsg) infoMsg.value = okMsg;
    if (detail.value) showToast(okMsg || 'Tersimpan');
    return out;
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal memproses.';
    return null;
  } finally {
    busy.value = false;
  }
}

async function autoMatch() {
  const res = await run(() =>
    apiFetch<{ matched: number }>('/reconciliation/three-way/auto-match', {
      method: 'POST',
      body: JSON.stringify({ from: filters.value.from, to: filters.value.to }),
    })
  );
  if (res) {
    infoMsg.value = `${res.data.matched} mutasi bank dicocokkan otomatis (nominal persis, tanggal H atau H+1).`;
    await load();
  }
}

function openDetail(row: Row) {
  detail.value = row;
  candidates.value = {};
  bankSel.value = {};
  invoiceCands.value = [];
  invoiceSel.value = row.invoice.id || '';
  toast.value = '';
  cashNote.value = '';
  void loadDetailOptions(row);
  discForm.value = { amount: '', cause: '' };
  fakturForm.value = {
    nomorFaktur: row.faktur.nomorFaktur || '',
    tanggalFaktur: row.faktur.tanggalFaktur || row.paymentDate,
    dpp: row.faktur.dpp || row.invoice.dppPpn || '',
    ppn: row.faktur.ppn || row.invoice.ppnAmount || '',
  };
}

function applyRow(updated: Row | null) {
  if (!updated) return;
  detail.value = updated;
  rows.value = rows.value.map((r) => (r.paymentId === updated.paymentId ? updated : r));
}

// Dropdown mutasi (bisa dicari): semua mutasi masuk yang belum dipakai, per sumber bayar non-Tunai.
const bankSel = ref<Record<string, string>>({});
async function loadBankCandidates(s: SourceRow) {
  try {
    const res = await apiFetch<Candidate[]>(`/reconciliation/three-way/source-lines/${s.id}/bank-candidates?all=1`);
    candidates.value = { ...candidates.value, [s.id]: res.data };
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal memuat mutasi bank.';
  }
}
function bankOptions(s: SourceRow) {
  return (candidates.value[s.id] || []).map((c) => ({
    ...c,
    optionLabel: `${c.referenceNo} · ${idr(c.amount)}`,
    searchText: `${c.referenceNo} ${c.description} ${c.transactionDate} ${Math.round(Number(c.amount))}`,
  }));
}
function selectedCandidate(s: SourceRow): Candidate | null {
  return (candidates.value[s.id] || []).find((c) => c.id === bankSel.value[s.id]) || null;
}
async function saveBankMatch(s: SourceRow) {
  const c = selectedCandidate(s);
  if (!c) return;
  await matchBank(s, c);
  bankSel.value = { ...bankSel.value, [s.id]: '' };
}

// Dropdown invoice (bisa dicari): invoice unit yang sama yang masih punya sisa tagihan.
const invoiceCands = ref<InvoiceCandidate[]>([]);
const invoiceSel = ref('');
const invoiceOptions = computed(() =>
  invoiceCands.value.map((c) => ({
    ...c,
    optionLabel: `${c.docNumber} · ${c.customerName || '-'}`,
    searchText: `${c.docNumber} ${c.customerName || ''} ${c.activityTitle || ''}`,
  }))
);
const selectedInvoiceCand = computed(() => invoiceCands.value.find((c) => c.id === invoiceSel.value) || null);
async function loadDetailOptions(row: Row) {
  const tasks: Promise<unknown>[] = row.sources.filter((s) => s.kind === 'BANK' && !s.bank).map((s) => loadBankCandidates(s));
  tasks.push(
    apiFetch<InvoiceCandidate[]>(`/reconciliation/three-way/payments/${row.paymentId}/invoice-candidates`)
      .then((res) => (invoiceCands.value = res.data))
      .catch(() => (invoiceCands.value = []))
  );
  await Promise.all(tasks);
}
async function saveInvoice() {
  if (!detail.value || !invoiceSel.value || invoiceSel.value === detail.value.invoice.id) return;
  const res = await run(() =>
    apiFetch<Row>(`/reconciliation/three-way/payments/${detail.value!.paymentId}/invoice`, {
      method: 'PUT',
      body: JSON.stringify({ customerInvoiceId: invoiceSel.value }),
    })
  );
  if (res) {
    applyRow(res.data);
    await load();
  }
}

// Finalisasi langsung dari Periksa kalau hasilnya sudah Cocok. Status invoice ikut (Lunas atau Belum Lunas).
async function finalizeDetail() {
  if (!detail.value) return;
  const no = detail.value.receiptNumber;
  const res = await run(() => apiFetch(`/revenue/daily-revenues/${detail.value!.paymentId}/finalize`, { method: 'POST', body: JSON.stringify({}) }), `${no} difinalisasi.`);
  if (res) await load();
}

// Ikon status di judul tiap bagian: ✓ cocok, ! ada beda angka, ○ belum diisi.
function stateOf(key: string): string {
  return checklist.value.find((c) => c.key === key)?.state || 'todo';
}
function stateIcon(key: string): string {
  const st = stateOf(key);
  return st === 'ok' ? '✓' : st === 'bad' ? '!' : '○';
}

// Status per bagian: bagian mana yang sudah lengkap.
const checklist = computed(() => {
  const d = detail.value;
  if (!d) return [];
  const sourcesDone = d.sources.length > 0 && d.sources.every((s) => s.status !== 'BELUM_ADA');
  const sourcesOk = d.sources.length > 0 && d.sources.every((s) => s.status === 'COCOK');
  return [
    { key: 'mutasi', label: 'Mutasi/Tunai', state: sourcesOk ? 'ok' : sourcesDone ? 'bad' : 'todo' },
    { key: 'invoice', label: 'Invoice', state: d.invoice.status === 'COCOK' ? 'ok' : d.invoice.status === 'SELISIH' ? 'bad' : 'todo' },
    { key: 'faktur', label: 'Faktur', state: d.faktur.status === 'COCOK' ? 'ok' : d.faktur.status === 'SELISIH' ? 'bad' : 'todo' },
  ];
});

// Detail invoice untuk pengecekan sebelum mencocokkan.
const invDetail = ref<any | null>(null);
async function openInvoiceDetail() {
  if (!detail.value?.invoice.docNumber) return;
  const docNumber = detail.value.invoice.docNumber;
  const res = await run(() => apiFetch<any[]>(`/revenue/customer-invoices?search=${encodeURIComponent(docNumber)}`));
  if (res) invDetail.value = res.data.find((x) => x.id === detail.value?.invoice.id) || res.data[0] || null;
}
async function openInvoiceFile() {
  if (!invDetail.value) return;
  await run(async () => {
    const { blob } = await fetchApiBlob(`/revenue/customer-invoices/${invDetail.value.id}/proof`);
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
}

async function matchBank(s: SourceRow, c: Candidate) {
  const res = await run(() =>
    apiFetch<Row>(`/reconciliation/three-way/source-lines/${s.id}/bank-match`, { method: 'POST', body: JSON.stringify({ bankLineId: c.id }) })
  );
  if (res) {
    applyRow(res.data);
    candidates.value = { ...candidates.value, [s.id]: [] };
    await load();
  }
}

async function unmatchBank(s: SourceRow) {
  const res = await run(() => apiFetch<Row>(`/reconciliation/three-way/source-lines/${s.id}/bank-match`, { method: 'DELETE' }));
  if (res) {
    applyRow(res.data);
    await load();
  }
}

async function cashCheck(s: SourceRow, result: 'COCOK' | 'SELISIH') {
  const body = result === 'SELISIH' ? { result, note: cashNote.value.trim() } : { result };
  const res = await run(() =>
    apiFetch<Row>(`/reconciliation/three-way/source-lines/${s.id}/cash-check`, { method: 'POST', body: JSON.stringify(body) })
  );
  if (res) {
    applyRow(res.data);
    cashNote.value = '';
    await load();
  }
}

async function viewCashProof(row: Row, s: SourceRow) {
  await run(async () => {
    const { blob } = await fetchApiBlob(`/revenue/daily-revenues/${row.paymentId}/lines/${s.source}/proof`);
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
}

function moneyString(v: string): string {
  const n = Number(String(v).replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n.toFixed(2) : v;
}

async function saveFaktur() {
  if (!detail.value?.invoice.id) return;
  const res = await run(
    () =>
      apiFetch(`/reconciliation/three-way/invoices/${detail.value!.invoice.id}/faktur`, {
        method: 'PUT',
        body: JSON.stringify({
          nomorFaktur: fakturForm.value.nomorFaktur.trim(),
          tanggalFaktur: fakturForm.value.tanggalFaktur,
          dpp: moneyString(fakturForm.value.dpp),
          ppn: moneyString(fakturForm.value.ppn),
        }),
      }),
    'Faktur pajak disimpan.'
  );
  if (res) await load();
}

async function recordMdr(s: SourceRow) {
  if (!s.bank) return;
  const fee = (-Number(s.bank.difference)).toFixed(2);
  const res = await run(() =>
    apiFetch<Row>(`/reconciliation/three-way/source-lines/${s.id}/mdr`, { method: 'POST', body: JSON.stringify({ feeAmount: fee }) })
  );
  if (res) {
    applyRow(res.data);
    await load();
  }
}

async function removeMdr(s: SourceRow) {
  const res = await run(() => apiFetch<Row>(`/reconciliation/three-way/source-lines/${s.id}/mdr`, { method: 'DELETE' }));
  if (res) {
    applyRow(res.data);
    await load();
  }
}

async function createDiscrepancy() {
  if (!detail.value) return;
  const res = await run(
    () =>
      apiFetch('/revenue/discrepancies', {
        method: 'POST',
        body: JSON.stringify({ paymentId: detail.value!.paymentId, amount: moneyString(discForm.value.amount), cause: discForm.value.cause.trim() }),
      }),
    'Selisih dicatat dan dikirim ke Manajer Unit. Lampirkan bukti di menu Selisih Rekonsiliasi.'
  );
  if (res) await load();
}

const canRecordDiscrepancy = computed(
  () => canEditDetail.value && detail.value?.result === 'SELISIH' && detail.value?.discrepancy?.status !== 'SELISIH'
);

const canFinalize = computed(() => Boolean(canEditDetail.value && detail.value?.result === 'COCOK' && auth.hasPermission('revenue:finalize')));
const canEditDetail = computed(() => Boolean(detail.value && !detail.value.locked && ['UNIT_VERIFIED', 'PENDING_APPROVAL'].includes(detail.value.status)));

onMounted(load);
</script>

<template>
  <section class="tw-card">
    <div class="tw-card-head">
      <div>
        <h2 class="card-title">Rekonsiliasi Tiga Sumber Data</h2>
        <p class="card-sub">
          Pendapatan harian yang sudah sampai di Bendahara (invoice sudah dilengkapi) dicocokkan ke mutasi rekening koran, invoice, dan faktur pajak.
          Nominal harus sama persis. Tunai diperiksa dari bukti yang diunggah.
        </p>
      </div>
      <button type="button" class="pill-btn-navy" :disabled="busy" @click="autoMatch">Cocokkan Mutasi Otomatis</button>
    </div>

    <form class="tw-toolbar" @submit.prevent="load">
      <label>Dari <input v-model="filters.from" type="date" class="input" required /></label>
      <label>Sampai <input v-model="filters.to" type="date" class="input" required /></label>
      <label>
        Hasil
        <select v-model="filters.result" class="input">
          <option value="ALL">Semua</option>
          <option value="COCOK">Cocok</option>
          <option value="SELISIH">Selisih</option>
          <option value="BELUM_LENGKAP">Belum Lengkap</option>
        </select>
      </label>
      <button type="submit" class="pill-btn-soft" :disabled="loading">Tampilkan</button>
      <span class="tw-summary">
        {{ summary.total }} pendapatan · <strong class="ok">{{ summary.cocok }} Cocok</strong> ·
        <strong class="bad">{{ summary.selisih }} Selisih</strong> ·
        <strong class="muted">{{ summary.belumLengkap }} Belum Lengkap</strong>
      </span>
    </form>

    <div v-if="errorMsg" class="tw-alert tw-pad" role="alert">{{ errorMsg }}</div>
    <div v-if="infoMsg" class="tw-info tw-pad" role="status">{{ infoMsg }}</div>

    <div class="table-wrap">
      <table class="clean-table">
        <thead>
          <tr>
            <th>No. Bukti</th>
            <th>Tanggal</th>
            <th>Unit</th>
            <th>Pembayar</th>
            <th class="col-num">Total</th>
            <th>Mutasi / Tunai</th>
            <th>Invoice</th>
            <th>Faktur</th>
            <th>Hasil</th>
            <th class="col-num">Aksi</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="loading"><td colspan="10" class="empty-cell">Memuat...</td></tr>
          <tr v-else-if="!rows.length"><td colspan="10" class="empty-cell">Tidak ada pendapatan pada rentang ini.</td></tr>
          <tr v-for="r in rows" v-else :key="r.paymentId">
            <td>
              <span class="mono-code">{{ r.receiptNumber }}</span>
              <div v-if="r.locked" class="cell-sub">Final</div>
            </td>
            <td class="nowrap">{{ r.paymentDate }}</td>
            <td>{{ (r.businessUnitCode || '').replace(/^BU-/, '') }}</td>
            <td>{{ r.payerName }}</td>
            <td class="col-num">{{ idr(r.grossAmount) }}</td>
            <td>
              <div v-for="s in r.sources" :key="s.id" class="src-line">
                <template v-if="s.kind === 'BANK' && s.bank">
                  <span class="mono-code">{{ s.bank.referenceNo }}</span>
                </template>
                <template v-else-if="s.kind === 'MANUAL' && s.status !== 'BELUM_ADA'">
                  <span>Tunai</span>
                  <span class="cell-sub">diperiksa</span>
                </template>
              </div>
            </td>
            <td>
              <template v-if="r.invoice.docNumber">
                <div class="cell-main">{{ r.invoice.docNumber }}</div>
                <div v-if="isStaged(r.invoice)" class="cell-sub">{{ STAGE_LABEL[r.invoice.paymentStage || 'PELUNASAN'] }} dari {{ idr(r.invoice.totalAmount) }}</div>
              </template>
            </td>
            <td><span v-if="r.faktur.nomorFaktur" class="mono-code">{{ r.faktur.nomorFaktur }}</span></td>
            <td>
              <span class="tag-pill strong" :data-s="r.result">{{ RESULT_LABEL[r.result] }}</span>
              <div v-if="r.discrepancy" class="cell-sub">{{ DISC_LABEL[r.discrepancy.status] || r.discrepancy.status }}</div>
            </td>
            <td class="col-num"><button type="button" class="mini-btn" @click="openDetail(r)">Periksa</button></td>
          </tr>
        </tbody>
      </table>
    </div>

    <ModalDialog
      :open="Boolean(detail)"
      :title="detail ? `Periksa ${detail.receiptNumber}` : 'Periksa'"
      maxWidth="880px"
      @close="detail = null"
    >
      <div v-if="detail" class="tw-detail">
        <div v-if="errorMsg" class="tw-alert" role="alert">{{ errorMsg }}</div>

        <p v-if="detail.locked" class="tw-muted">Pendapatan sudah Final. Rekonsiliasi terkunci.</p>

        <!-- 1. Detail Buku Harian: acuan yang dicocokkan ke mutasi, invoice, dan faktur di bawahnya -->
        <section class="tw-section tw-bh">
          <div class="tw-bh-head">
            <h4>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><line x1="9" y1="7" x2="16" y2="7"/><line x1="9" y1="11" x2="14" y2="11"/></svg>
              Detail Buku Harian
            </h4>
            <span class="tag-pill strong tw-result-pill" :data-s="detail.result">{{ RESULT_LABEL[detail.result] }}</span>
          </div>
          <div class="tw-picked tw-bh-grid">
            <div><span>No. Bukti</span><strong class="mono">{{ detail.receiptNumber }}</strong></div>
            <div><span>Tanggal</span><strong>{{ detail.paymentDate }}</strong></div>
            <div><span>Unit</span><strong>{{ detail.businessUnitName || detail.businessUnitCode || '-' }}</strong></div>
            <div><span>Pembayar</span><strong>{{ detail.payerName || '-' }}</strong></div>
            <div><span>Operator</span><strong>{{ detail.receivedByName || '-' }}</strong></div>
            <div><span>Nominal</span><strong>{{ idr(detail.grossAmount) }}</strong></div>
            <div class="wide"><span>Kegiatan &amp; Rincian</span><strong>{{ detail.activityTitle || '-' }}<template v-if="detail.rincianLabel"> · {{ detail.rincianLabel }}</template></strong></div>
            <div class="wide">
              <span>Sumber bayar</span>
              <strong>
                <template v-for="(s, i) in detail.sources" :key="s.id">{{ i ? ' · ' : '' }}{{ s.label }} {{ idr(s.amount) }}</template>
              </strong>
            </div>
          </div>
        </section>

        <!-- 2. Mutasi bank dan Tunai -->
        <section class="tw-section">
          <h4 class="tw-sec-title"><span class="tw-state" :data-state="stateOf('mutasi')" aria-hidden="true">{{ stateIcon('mutasi') }}</span>Mutasi Bank</h4>
          <div v-for="s in detail.sources" :key="s.id" class="tw-block">
            <div class="tw-block-head">
              <strong>{{ s.label }} {{ idr(s.amount) }}</strong>
            </div>

            <template v-if="s.kind === 'BANK'">
              <template v-if="s.bank">
                <div class="tw-picked">
                  <div><span>Kode</span><strong class="mono">{{ s.bank.referenceNo }}</strong></div>
                  <div><span>Tanggal</span><strong>{{ s.bank.transactionDate }}</strong></div>
                  <div><span>Nominal mutasi</span><strong>{{ idr(s.bank.amount) }}</strong></div>
                  <div class="wide"><span>Uraian</span><strong>{{ s.bank.description }}</strong></div>
                  <div v-if="Number(s.bank.difference) !== 0">
                    <span>Selisih (mutasi − Buku Harian)</span><strong class="bad">{{ idr(s.bank.difference) }}</strong>
                  </div>
                  <div v-if="s.mdrFee"><span>Potongan MDR</span><strong>{{ idr(s.mdrFee) }} · {{ s.mdrRecordedByName }}</strong></div>
                </div>
                <div v-if="canEditDetail" class="tw-picker-actions">
                  <button v-if="s.mdrFee" type="button" class="pill-btn-soft" :disabled="busy" @click="removeMdr(s)">Hapus MDR</button>
                  <button
                    v-else-if="MDR_SOURCES.includes(s.source) && Number(s.bank.difference) < 0"
                    type="button"
                    class="pill-btn-soft"
                    :disabled="busy"
                    @click="recordMdr(s)"
                  >
                    Catat {{ idr(-Number(s.bank.difference)) }} sebagai potongan MDR
                  </button>
                  <button type="button" class="pill-btn-soft" :disabled="busy" @click="unmatchBank(s)">Lepas Mutasi</button>
                </div>
              </template>

              <template v-else-if="canEditDetail">
                <div class="tw-pick-row">
                  <Select
                    v-model="bankSel[s.id]"
                    :options="bankOptions(s)"
                    optionLabel="optionLabel"
                    optionValue="id"
                    :filterFields="['searchText']"
                    filter
                    filterPlaceholder="Cari kode, uraian, tanggal, atau nominal..."
                    emptyFilterMessage="Mutasi tidak ditemukan"
                    emptyMessage="Belum ada mutasi yang belum dipakai. Upload dulu di Mutasi Bank."
                    placeholder="Pilih mutasi bank..."
                    class="poital-pv-select"
                    :loading="!candidates[s.id]"
                  >
                    <template #option="{ option }">
                      <div class="tw-opt">
                        <div class="tw-opt-top">
                          <span class="mono">{{ option.referenceNo }}</span>
                          <strong>{{ idr(option.amount) }}</strong>
                        </div>
                        <div class="tw-opt-sub">{{ option.transactionDate }} · {{ option.description }}</div>
                      </div>
                    </template>
                  </Select>
                  <button type="button" class="pill-btn-navy" :disabled="busy || !selectedCandidate(s)" @click="saveBankMatch(s)">Simpan</button>
                </div>
                <div v-if="selectedCandidate(s)" class="tw-picked">
                  <div><span>Kode</span><strong class="mono">{{ selectedCandidate(s)!.referenceNo }}</strong></div>
                  <div><span>Tanggal</span><strong>{{ selectedCandidate(s)!.transactionDate }}</strong></div>
                  <div><span>Nominal mutasi</span><strong>{{ idr(selectedCandidate(s)!.amount) }}</strong></div>
                  <div class="wide"><span>Uraian</span><strong>{{ selectedCandidate(s)!.description }}</strong></div>
                  <div>
                    <span>Selisih ({{ s.label }} − mutasi)</span>
                    <strong :class="Number(s.amount) - Number(selectedCandidate(s)!.amount) === 0 ? 'ok' : 'bad'">
                      {{ idr(Number(s.amount) - Number(selectedCandidate(s)!.amount)) }}
                    </strong>
                  </div>
                </div>
              </template>
              <p v-else class="tw-muted">Belum ada mutasi.</p>
            </template>

            <template v-else>
              <div class="tw-line">
                <button v-if="s.hasProof" type="button" class="pill-btn-soft" @click="viewCashProof(detail, s)">Lihat bukti Tunai</button>
                <span v-else class="bad">Bukti Tunai belum diunggah</span>
                <span v-if="s.cashCheckedByName" class="tw-muted">
                  Diperiksa {{ s.cashCheckedByName }}: {{ s.status === 'COCOK' ? 'Cocok' : 'Selisih' }}{{ s.cashCheckNote ? `, ${s.cashCheckNote}` : '' }}
                </span>
              </div>
              <div v-if="canEditDetail" class="tw-line">
                <button type="button" class="pill-btn-soft ok-btn" :disabled="busy" @click="cashCheck(s, 'COCOK')">Tunai Cocok</button>
                <input v-model="cashNote" type="text" class="input tw-grow" maxlength="500" placeholder="Alasan kalau Tunai tidak sesuai" />
                <button type="button" class="pill-btn-soft bad-btn" :disabled="busy || cashNote.trim().length < 5" @click="cashCheck(s, 'SELISIH')">Tunai Selisih</button>
              </div>
            </template>
          </div>
        </section>

        <!-- 3. Invoice -->
        <section class="tw-section">
          <h4 class="tw-sec-title"><span class="tw-state" :data-state="stateOf('invoice')" aria-hidden="true">{{ stateIcon('invoice') }}</span>Invoice</h4>
          <div class="tw-block">
            <div v-if="canEditDetail" class="tw-pick-row">
              <Select
                v-model="invoiceSel"
                :options="invoiceOptions"
                optionLabel="optionLabel"
                optionValue="id"
                :filterFields="['searchText']"
                filter
                filterPlaceholder="Cari nomor invoice, pelanggan, atau kegiatan..."
                emptyFilterMessage="Invoice tidak ditemukan"
                emptyMessage="Tidak ada invoice unit ini yang masih punya sisa tagihan"
                placeholder="Pilih invoice..."
                class="poital-pv-select"
              >
                <template #option="{ option }">
                  <div class="tw-opt">
                    <div class="tw-opt-top">
                      <span class="mono">{{ option.docNumber }}</span>
                      <strong>Sisa {{ idr(option.balanceDue) }}</strong>
                    </div>
                    <div class="tw-opt-sub">
                      {{ option.customerName || '-' }}<template v-if="option.activityTitle"> · {{ option.activityTitle }}</template>
                      <template v-if="option.current"> · tertaut sekarang</template>
                    </div>
                  </div>
                </template>
              </Select>
              <button
                type="button"
                class="pill-btn-navy"
                :disabled="busy || !invoiceSel || invoiceSel === detail.invoice.id"
                @click="saveInvoice"
              >
                Simpan
              </button>
            </div>
            <template v-if="detail.invoice.id">
              <div class="tw-picked">
                <div><span>No. Invoice</span><strong class="mono">{{ detail.invoice.docNumber }}</strong></div>
                <div><span>Pelanggan</span><strong>{{ detail.invoice.customerName || '-' }}</strong></div>
                <div><span>Total invoice</span><strong>{{ idr(detail.invoice.totalAmount) }}</strong></div>
                <div>
                  <span>{{ isStaged(detail.invoice) ? `Tagihan tahap ini (${STAGE_LABEL[detail.invoice.paymentStage || 'PELUNASAN']})` : 'Tagihan' }}</span>
                  <strong>{{ idr(invoiceAmount(detail.invoice)) }}</strong>
                </div>
                <div><span>Sisa sebelum catatan ini</span><strong>{{ idr(detail.invoice.balanceBefore ?? detail.invoice.totalAmount) }}</strong></div>
                <div>
                  <span>Selisih (Buku Harian − tagihan)</span>
                  <strong :class="Number(detail.invoice.difference || 0) === 0 ? 'ok' : 'bad'">{{ idr(detail.invoice.difference) }}</strong>
                </div>
              </div>
              <div class="tw-picker-actions">
                <button type="button" class="pill-btn-soft" :disabled="busy" @click="openInvoiceDetail">Lihat detail invoice</button>
              </div>
            </template>
            <p v-else-if="!canEditDetail" class="tw-muted">Belum ada invoice.</p>
          </div>
        </section>

        <!-- 4. Faktur pajak -->
        <section class="tw-section">
          <h4 class="tw-sec-title"><span class="tw-state" :data-state="stateOf('faktur')" aria-hidden="true">{{ stateIcon('faktur') }}</span>Faktur Pajak</h4>
          <div class="tw-block">
            <p v-if="!detail.invoice.id" class="tw-muted">Pilih invoice dulu. Faktur pajak diisi per invoice.</p>
            <template v-else>
              <p v-if="canEditDetail" class="tw-muted">
                Salin dari faktur pajak keluaran yang terbit di Coretax untuk invoice ini. Nomor faktur 17 digit, contoh 04002600000012345.
                DPP dan PPN sudah terisi dari invoice ({{ idr(detail.invoice.dppPpn) }} dan {{ idr(detail.invoice.ppnAmount) }}), ubah kalau di faktur berbeda.
              </p>
              <form v-if="canEditDetail" class="tw-faktur" @submit.prevent="saveFaktur">
                <label>Nomor faktur <input v-model="fakturForm.nomorFaktur" type="text" class="input" maxlength="30" placeholder="04002600000012345" required /></label>
                <label>Tanggal faktur <input v-model="fakturForm.tanggalFaktur" type="date" class="input" required /></label>
                <label>DPP <input v-model="fakturForm.dpp" type="text" inputmode="decimal" class="input" placeholder="2477477.48" required /></label>
                <label>PPN <input v-model="fakturForm.ppn" type="text" inputmode="decimal" class="input" placeholder="272522.52" required /></label>
                <button type="submit" class="pill-btn-navy" :disabled="busy">Simpan</button>
              </form>
              <p v-else-if="detail.faktur.nomorFaktur" class="tw-line">
                <span class="mono">{{ detail.faktur.nomorFaktur }}</span> · {{ detail.faktur.tanggalFaktur }} · DPP {{ idr(detail.faktur.dpp) }} · PPN {{ idr(detail.faktur.ppn) }}
              </p>
              <LampiranPanel
                module="FAKTUR_PAJAK"
                :entity-id="detail.invoice.id"
                :document-types="[{ value: 'FAKTUR_PAJAK', label: 'File faktur pajak' }]"
                :can-upload="canEditDetail"
              />
            </template>
          </div>
        </section>

        <!-- 5. Catat Selisih Resmi: hanya kalau memang ada beda angka -->
        <section v-if="detail.result === 'SELISIH' || detail.discrepancy" class="tw-section">
          <h4>Catat Selisih Resmi</h4>
          <div class="tw-block">
            <p class="tw-muted">
              DP dan termin tidak dihitung selisih selama nominalnya tidak melebihi sisa tagihan. Selisih di sini berarti angka memang tidak sama,
              misalnya mutasi lebih kecil dari Buku Harian atau pelunasan tidak sama dengan sisa tagihan.
            </p>
            <div v-if="detail.discrepancy" class="tw-line">
              <span class="mono">{{ detail.discrepancy.docNumber }}</span>
              <span>{{ DISC_LABEL[detail.discrepancy.status] || detail.discrepancy.status }}</span>
              <RouterLink :to="`/penerimaan/selisih?id=${detail.discrepancy.id}`" class="pill-btn-soft tw-link-btn">Buka</RouterLink>
            </div>
            <form v-if="canRecordDiscrepancy" class="tw-faktur" @submit.prevent="createDiscrepancy">
              <label>Nominal selisih <input v-model="discForm.amount" type="text" inputmode="decimal" class="input" placeholder="0.00" required /></label>
              <label class="tw-grow">Penyebab <input v-model="discForm.cause" type="text" class="input" maxlength="1000" required /></label>
              <button type="submit" class="pill-btn-navy" :disabled="busy || discForm.cause.trim().length < 5">Kirim ke Manajer Unit</button>
            </form>
          </div>
        </section>

        <div class="tw-foot">
          <span v-if="toast" class="tw-toast" role="status">✓ {{ toast }}</span>
          <button type="button" class="pill-btn-soft" @click="detail = null">Tutup</button>
          <button v-if="canFinalize" type="button" class="pill-btn-navy" :disabled="busy" @click="finalizeDetail">Finalisasi</button>
        </div>
      </div>
    </ModalDialog>

    <ModalDialog :open="Boolean(invDetail)" :title="invDetail ? `Detail Invoice ${invDetail.docNumber}` : 'Detail Invoice'" maxWidth="760px" @close="invDetail = null">
      <div v-if="invDetail" class="tw-detail">
        <div class="tw-picked">
          <div><span>Pelanggan</span><strong>{{ invDetail.customer?.name || '-' }}</strong></div>
          <div><span>Unit</span><strong>{{ invDetail.businessUnit?.name || '-' }}</strong></div>
          <div><span>Tanggal</span><strong>{{ String(invDetail.issueDate || '').slice(0, 10) }}</strong></div>
          <div><span>Jatuh tempo</span><strong>{{ String(invDetail.dueDate || '').slice(0, 10) }}</strong></div>
          <div><span>Jenis tagihan</span><strong>{{ invDetail.invoiceType === 'UANG_MUKA' ? 'Uang Muka' : invDetail.invoiceType === 'TERMIN' ? 'Termin' : 'Pelunasan' }}</strong></div>
          <div><span>Skema pajak</span><strong>{{ invDetail.taxScheme || '-' }}</strong></div>
          <div class="wide"><span>Uraian kegiatan</span><strong>{{ invDetail.activityTitle || '-' }}</strong></div>
        </div>
        <table class="tw-table">
          <thead>
            <tr><th>Layanan</th><th class="num">Volume</th><th class="num">Durasi</th><th class="num">Harga satuan</th><th class="num">Jumlah</th></tr>
          </thead>
          <tbody>
            <tr v-for="l in invDetail.lines || []" :key="l.id">
              <td>{{ l.description }}</td>
              <td class="num">{{ Number(l.quantity) }}</td>
              <td class="num">{{ Number(l.duration || 1) }} {{ l.durationUnit || '' }}</td>
              <td class="num">{{ idr(l.unitPrice) }}</td>
              <td class="num">{{ idr(l.lineTotal) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr><td colspan="4" class="num">Subtotal</td><td class="num">{{ idr(invDetail.subtotal) }}</td></tr>
            <tr><td colspan="4" class="num">Pajak</td><td class="num">{{ idr(invDetail.taxAmount) }}</td></tr>
            <tr><td colspan="4" class="num"><strong>Total</strong></td><td class="num"><strong>{{ idr(invDetail.totalAmount) }}</strong></td></tr>
          </tfoot>
        </table>
        <div class="tw-picker-actions">
          <button v-if="invDetail.invoiceProof || invDetail.proofFileName" type="button" class="btn btn-sm" @click="openInvoiceFile">Lihat file invoice</button>
          <button type="button" class="btn btn-sm btn-ghost" @click="invDetail = null">Tutup</button>
        </div>
      </div>
    </ModalDialog>
  </section>
</template>

<style scoped>
.tw-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05); }
.tw-card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; padding: 16px 20px 4px; }
.card-title { margin: 0; font-size: 14.5px; font-weight: 600; color: #111827; }
.card-sub { margin: 3px 0 0; font-size: 13px; color: #6b7280; max-width: 760px; }
.tw-toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; padding: 12px 20px 16px; }
.tw-toolbar label { display: flex; flex-direction: column; font-size: 12px; color: #6b7280; gap: 4px; }
.tw-pad { margin: 0 20px 12px; }
.clean-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.clean-table th { text-align: left; padding: 11px 14px; color: #6b7280; background: #fafafa; font-size: 12px; font-weight: 500; border-top: 1px solid #e5e7eb; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.clean-table td { padding: 12px 14px; color: #111827; border-bottom: 1px solid #f3f4f6; vertical-align: middle; }
.clean-table tbody tr:hover td { background: rgba(249, 250, 251, 0.85); }
.col-num { text-align: right !important; white-space: nowrap; }
.nowrap { white-space: nowrap; }
.empty-cell { text-align: center; padding: 32px !important; color: #6b7280; }
.cell-sub { font-size: 12px; color: #6b7280; margin-top: 2px; }
.cell-main { font-size: 13px; margin-bottom: 4px; }
.mono-code { font-variant-numeric: tabular-nums; font-weight: 600; }
.src-line { display: flex; align-items: center; gap: 8px; margin: 2px 0; }
.tag-pill { display: inline-flex; align-items: center; height: 22px; padding: 2px 10px; border-radius: 9999px; font-size: 12px; font-weight: 500; white-space: nowrap; background: #f3f4f6; color: #6b7280; }
.tag-pill.strong { font-weight: 600; }
.tag-pill[data-s='COCOK'] { background: rgba(16, 185, 129, 0.12); color: #059669; }
.tag-pill[data-s='SELISIH'] { background: rgba(239, 68, 68, 0.12); color: #dc2626; }
.tag-pill[data-s='BELUM_ADA'] { background: rgba(245, 158, 11, 0.14); color: #b45309; }
.mini-btn { height: 30px; padding: 0 12px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; font-size: 12.5px; font-weight: 500; cursor: pointer; }
.mini-btn:hover { background: #f9fafb; }
.pill-btn-navy { height: 36px; padding: 0 14px; border: none; border-radius: 8px; background: #0b2144; color: #fff; font-size: 13.5px; font-weight: 500; cursor: pointer; white-space: nowrap; }
.pill-btn-navy:disabled, .pill-btn-soft:disabled { opacity: 0.6; cursor: not-allowed; }
.pill-btn-soft { height: 36px; padding: 0 14px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; color: #111827; font-size: 13.5px; font-weight: 500; cursor: pointer; }
.tw-summary { margin-left: auto; font-size: 0.85rem; }
.ok { color: #047857; }
.bad { color: #b91c1c; }
.tw-alert { padding: 8px 10px; border-radius: 8px; background: #fdecec; color: #9b1c1c; font-size: 0.85rem; margin-bottom: 8px; }
.tw-info { padding: 8px 10px; border-radius: 8px; background: #ecfdf5; color: #065f46; font-size: 0.85rem; margin-bottom: 8px; }
.tw-muted { color: #64748b; font-size: 0.82rem; }
.tw-chip { display: inline-block; margin: 1px 3px 1px 0; padding: 1px 8px; border-radius: 999px; font-size: 0.74rem; background: #f1f5f9; color: #475569; }
.tw-chip[data-s='COCOK'] { background: #d1fae5; color: #065f46; }
.tw-chip[data-s='SELISIH'] { background: #fee2e2; color: #991b1b; }
.tw-chip[data-s='BELUM_ADA'] { background: #fef3c7; color: #92400e; }
.tw-result { font-weight: 700; font-size: 0.82rem; }
.tw-result[data-r='COCOK'] { color: #047857; }
.tw-result[data-r='SELISIH'] { color: #b91c1c; }
.tw-detail { display: flex; flex-direction: column; gap: 10px; }
.tw-detail h4 { margin: 8px 0 0; font-size: 0.9rem; }
.tw-head { display: flex; justify-content: space-between; gap: 10px; }
.tw-reasons { margin: 0; padding-left: 18px; color: #991b1b; font-size: 0.84rem; }
.tw-block { border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
.tw-block-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.tw-line { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 0.84rem; }
.tw-cands { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; font-size: 0.82rem; }
.tw-cands li { display: flex; gap: 8px; align-items: center; }
.tw-faktur { display: flex; flex-wrap: wrap; gap: 8px; align-items: end; }
.tw-faktur label { display: flex; flex-direction: column; font-size: 0.78rem; gap: 3px; }
.tw-grow { flex: 1; min-width: 220px; }
.tw-inline { display: inline-flex; align-items: center; gap: 8px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem; }

/* Tabel */
.table-wrap { overflow-x: auto; }
.tw-table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
.tw-table thead th {
  background: #f8fafc; color: #475569; font-weight: 600; font-size: 0.76rem; text-transform: uppercase; letter-spacing: 0.03em;
  text-align: left; padding: 10px 12px; border-bottom: 1px solid #e5e7eb; white-space: nowrap;
}
.tw-table tbody td { padding: 10px 12px; border-bottom: 1px solid #f1f5f9; vertical-align: top; }
.tw-table tbody tr:hover td { background: #f8fbff; }
.tw-table tbody tr:last-child td { border-bottom: none; }
.tw-table tfoot td { padding: 6px 12px; border-top: 1px solid #f1f5f9; }
.tw-table .num, .tw-table .money-col { text-align: right; white-space: nowrap; }

/* Dropdown mutasi */
.tw-picker { position: relative; display: flex; flex-direction: column; gap: 8px; }
.tw-picker-label { font-size: 0.78rem; color: #475569; font-weight: 600; }
.tw-picker-list {
  position: absolute; top: 58px; left: 0; right: 0; z-index: 20; list-style: none; margin: 0; padding: 4px;
  max-height: 260px; overflow-y: auto; background: #fff; border: 1px solid #e5e7eb; border-radius: 10px;
  box-shadow: 0 12px 28px rgba(15, 23, 42, 0.12);
}
.tw-picker-list li { display: grid; grid-template-columns: 150px 1fr auto; gap: 10px; align-items: center; padding: 8px 10px; border-radius: 8px; cursor: pointer; font-size: 0.82rem; }
.tw-picker-list li.tw-muted { display: block; cursor: default; }
.tw-picker-list li:hover, .tw-picker-list li[aria-selected='true'] { background: #eff6ff; }
.tw-picker-desc { color: #475569; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tw-picked { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px 16px; padding: 12px; border-radius: 10px; background: #f8fafc; }
.tw-picked > div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.tw-picked > div.wide { grid-column: 1 / -1; }
.tw-picked span { font-size: 0.74rem; color: #64748b; }
.tw-picked strong { font-size: 0.86rem; color: #0f172a; overflow-wrap: anywhere; }
.tw-picked strong.ok { color: #047857; }
.tw-picked strong.bad { color: #b91c1c; }
.tw-picker-actions { display: flex; justify-content: flex-end; gap: 8px; }
.tw-section { display: flex; flex-direction: column; gap: 8px; }
.tw-section h4 { margin: 4px 0 0; font-size: 13.5px; font-weight: 600; color: #0f172a; }
.tw-status-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.tw-result-pill { height: 26px; font-size: 13px; }
.tag-pill[data-s='BELUM_LENGKAP'] { background: #f1f5f9; color: #475569; }
.tw-checklist { display: flex; flex-wrap: wrap; gap: 6px; list-style: none; margin: 0; padding: 0; }
.tw-checklist li { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border-radius: 999px; font-size: 12.5px; background: #f8fafc; border: 1px solid #e2e8f0; color: #64748b; }
.tw-checklist li[data-state='ok'] { background: #ecfdf5; border-color: #a7f3d0; color: #047857; }
.tw-checklist li[data-state='bad'] { background: #fef2f2; border-color: #fecaca; color: #b91c1c; }
.tw-pick-row { display: flex; gap: 8px; align-items: center; }
.tw-pick-row .poital-pv-select { flex: 1; }
.tw-opt { display: flex; flex-direction: column; gap: 2px; width: 100%; min-width: 0; }
.tw-opt-top { display: flex; justify-content: space-between; gap: 12px; }
.tw-opt-sub { font-size: 12px; color: #64748b; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tw-foot { display: flex; justify-content: flex-end; align-items: center; gap: 8px; padding-top: 8px; border-top: 1px solid #f1f5f9; }
.tw-toast { margin-right: auto; padding: 6px 12px; border-radius: 8px; background: #ecfdf5; color: #047857; font-size: 13px; font-weight: 500; }
.tw-link-btn { display: inline-flex; align-items: center; text-decoration: none; }
.ok-btn { color: #047857; border-color: #a7f3d0; }
.bad-btn { color: #b91c1c; border-color: #fecaca; }
.muted { color: #64748b; }
.poital-pv-select { width: 100%; min-width: 0; height: 40px; display: flex; align-items: center; border-radius: 10px !important; border: 1px solid #cbd5e1 !important; background: #fff !important; font-size: 0.88rem; }
:deep(.poital-pv-select .p-select-label) { padding: 0 4px 0 12px; font-size: 0.88rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
:deep(.poital-pv-select .p-select-label.p-placeholder) { color: #6b7280; }
:deep(.poital-pv-select .p-select-dropdown) { width: 36px; color: #6b7280; }
.tw-bh { background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 12px; padding: 12px 14px; }
.tw-bh-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
.tw-bh-head h4 { display: inline-flex; align-items: center; gap: 8px; margin: 0; color: #034693; }
.tw-bh-grid { background: transparent; padding: 4px 0 0; }
.tw-sec-title { display: inline-flex; align-items: center; gap: 8px; }
.tw-state { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 999px; font-size: 12px; font-weight: 700; background: #f1f5f9; color: #94a3b8; }
.tw-state[data-state='ok'] { background: #d1fae5; color: #047857; }
.tw-state[data-state='bad'] { background: #fee2e2; color: #b91c1c; }
</style>
