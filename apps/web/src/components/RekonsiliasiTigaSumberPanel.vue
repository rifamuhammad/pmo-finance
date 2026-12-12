<script setup lang="ts">
/**
 * FIN-32 Rekonsiliasi Tiga Sumber Data (Bendahara): mutasi rekening koran, invoice, dan faktur pajak.
 * Hasil per baris Cocok atau Selisih. Baris Selisih menjadi bahan pencatatan selisih (FIN-33).
 * Server tetap memeriksa permission dan status; tampilan ini hanya memudahkan.
 */
import { computed, ref, onMounted } from 'vue';
import { apiFetch, fetchApiBlob } from '../services/api';
import ModalDialog from './ModalDialog.vue';
import LampiranPanel from './LampiranPanel.vue';

type Status = 'COCOK' | 'SELISIH' | 'BELUM_ADA';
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
  result: 'COCOK' | 'SELISIH';
  reasons: string[];
  invoice: { status: Status; id?: string; docNumber?: string; customerName?: string | null; totalAmount?: string; balanceBefore?: string; expectedAmount?: string; paymentStage?: string; difference?: string };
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

const filters = ref({ from: monthStart(), to: today(), result: 'ALL' as 'ALL' | 'COCOK' | 'SELISIH' });
const rows = ref<Row[]>([]);
const summary = ref({ total: 0, cocok: 0, selisih: 0 });
const loading = ref(false);
const busy = ref(false);
const errorMsg = ref('');
const infoMsg = ref('');

const detail = ref<Row | null>(null);
const candidates = ref<Record<string, Candidate[]>>({});
const cashNote = ref('');
const fakturForm = ref({ nomorFaktur: '', tanggalFaktur: today(), dpp: '', ppn: '' });

const STATUS_LABEL: Record<Status, string> = { COCOK: 'Cocok', SELISIH: 'Selisih', BELUM_ADA: 'Belum ada' };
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

async function run<T>(fn: () => Promise<T>, okMsg?: string): Promise<T | null> {
  busy.value = true;
  errorMsg.value = '';
  infoMsg.value = '';
  try {
    const out = await fn();
    if (okMsg) infoMsg.value = okMsg;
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
  cashNote.value = '';
  discForm.value = { amount: '', cause: '' };
  fakturForm.value = {
    nomorFaktur: row.faktur.nomorFaktur || '',
    tanggalFaktur: row.faktur.tanggalFaktur || row.paymentDate,
    dpp: row.faktur.dpp || '',
    ppn: row.faktur.ppn || '',
  };
}

function applyRow(updated: Row | null) {
  if (!updated) return;
  detail.value = updated;
  rows.value = rows.value.map((r) => (r.paymentId === updated.paymentId ? updated : r));
}

async function loadCandidates(s: SourceRow) {
  const res = await run(() => apiFetch<Candidate[]>(`/reconciliation/three-way/source-lines/${s.id}/bank-candidates`));
  if (res) candidates.value = { ...candidates.value, [s.id]: res.data };
}

// Dropdown mutasi: semua mutasi masuk yang belum dicocokkan, bisa dicari kode, uraian, atau nominal.
const picker = ref<Record<string, { search: string; open: boolean; selectedId: string }>>({});
function pickerOf(s: SourceRow) {
  if (!picker.value[s.id]) picker.value = { ...picker.value, [s.id]: { search: '', open: false, selectedId: '' } };
  return picker.value[s.id];
}
async function openPicker(s: SourceRow) {
  const st = pickerOf(s);
  st.open = true;
  if (!candidates.value[s.id]) {
    const res = await run(() => apiFetch<Candidate[]>(`/reconciliation/three-way/source-lines/${s.id}/bank-candidates?all=1`));
    if (res) candidates.value = { ...candidates.value, [s.id]: res.data };
  }
}
function filteredCandidates(s: SourceRow): Candidate[] {
  const q = pickerOf(s).search.trim().toLowerCase();
  const list = candidates.value[s.id] || [];
  if (!q) return list;
  const digits = q.replace(/[^0-9]/g, '');
  return list.filter(
    (c) =>
      c.referenceNo.toLowerCase().includes(q) ||
      c.description.toLowerCase().includes(q) ||
      c.transactionDate.includes(q) ||
      (digits.length >= 3 && String(Math.round(Number(c.amount))).includes(digits))
  );
}
function selectedCandidate(s: SourceRow): Candidate | null {
  const id = pickerOf(s).selectedId;
  return (candidates.value[s.id] || []).find((c) => c.id === id) || null;
}
function chooseCandidate(s: SourceRow, c: Candidate) {
  const st = pickerOf(s);
  st.selectedId = c.id;
  st.open = false;
  st.search = '';
}
function closePickerLater(s: SourceRow) {
  setTimeout(() => {
    pickerOf(s).open = false;
  }, 150);
}
async function saveBankMatch(s: SourceRow) {
  const c = selectedCandidate(s);
  if (!c) return;
  await matchBank(s, c);
  picker.value = { ...picker.value, [s.id]: { search: '', open: false, selectedId: '' } };
}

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
        </select>
      </label>
      <button type="submit" class="pill-btn-soft" :disabled="loading">Tampilkan</button>
      <span class="tw-summary">
        {{ summary.total }} pendapatan · <strong class="ok">{{ summary.cocok }} Cocok</strong> ·
        <strong class="bad">{{ summary.selisih }} Selisih</strong>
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
                <span>{{ s.label }}</span>
                <span class="tag-pill" :data-s="s.status">{{ STATUS_LABEL[s.status] }}</span>
              </div>
            </td>
            <td>
              <div class="cell-main">{{ r.invoice.docNumber || '-' }}</div>
              <div v-if="isStaged(r.invoice)" class="cell-sub">{{ STAGE_LABEL[r.invoice.paymentStage || 'PELUNASAN'] }} dari {{ idr(r.invoice.totalAmount) }}</div>
              <span class="tag-pill" :data-s="r.invoice.status">{{ STATUS_LABEL[r.invoice.status] }}</span>
            </td>
            <td><span class="tag-pill" :data-s="r.faktur.status">{{ STATUS_LABEL[r.faktur.status] }}</span></td>
            <td>
              <span class="tag-pill strong" :data-s="r.result">{{ r.result === 'COCOK' ? 'Cocok' : 'Selisih' }}</span>
              <div v-if="r.discrepancy" class="cell-sub">{{ DISC_LABEL[r.discrepancy.status] || r.discrepancy.status }}</div>
            </td>
            <td class="col-num"><button type="button" class="mini-btn" @click="openDetail(r)">Periksa</button></td>
          </tr>
        </tbody>
      </table>
    </div>

    <ModalDialog
      :open="Boolean(detail)"
      :title="detail ? `Rekonsiliasi ${detail.receiptNumber}` : 'Rekonsiliasi'"
      maxWidth="860px"
      @close="detail = null"
    >
      <div v-if="detail" class="tw-detail">
        <div v-if="errorMsg" class="tw-alert" role="alert">{{ errorMsg }}</div>
        <div class="tw-head">
          <span>{{ detail.payerName }} · {{ detail.activityTitle }} · <strong>{{ idr(detail.grossAmount) }}</strong></span>
          <span class="tw-result" :data-r="detail.result">{{ detail.result === 'COCOK' ? 'Cocok' : 'Selisih' }}</span>
        </div>
        <ul v-if="detail.reasons.length" class="tw-reasons">
          <li v-for="(x, i) in detail.reasons" :key="i">{{ x }}</li>
        </ul>
        <p v-if="detail.locked" class="tw-muted">Pendapatan sudah Final. Rekonsiliasi terkunci.</p>

        <h4>1. Mutasi rekening koran dan Tunai</h4>
        <div v-for="s in detail.sources" :key="s.id" class="tw-block">
          <div class="tw-block-head">
            <strong>{{ s.label }} {{ idr(s.amount) }}</strong>
            <span class="tw-chip" :data-s="s.status">{{ STATUS_LABEL[s.status] }}</span>
          </div>
          <template v-if="s.kind === 'BANK'">
            <div v-if="s.bank" class="tw-line">
              {{ s.bank.transactionDate }} · {{ s.bank.referenceNo }} · {{ idr(s.bank.amount) }}
              <span v-if="Number(s.bank.difference) !== 0" class="bad">(selisih {{ idr(s.bank.difference) }})</span>
              <button v-if="canEditDetail" type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="unmatchBank(s)">Lepas</button>
            </div>
            <div v-if="s.bank && s.mdrFee" class="tw-line">
              Potongan MDR {{ idr(s.mdrFee) }} dicatat {{ s.mdrRecordedByName }}
              <button v-if="canEditDetail" type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="removeMdr(s)">Hapus MDR</button>
            </div>
            <div v-else-if="s.bank && canEditDetail && MDR_SOURCES.includes(s.source) && Number(s.bank.difference) < 0" class="tw-line">
              <button type="button" class="btn btn-sm" :disabled="busy" @click="recordMdr(s)">
                Catat {{ idr(-Number(s.bank.difference)) }} sebagai potongan MDR
              </button>
            </div>
            <template v-else-if="canEditDetail && !s.bank">
              <div class="tw-picker">
                <label class="tw-picker-label">Mutasi rekening koran</label>
                <input
                  v-model="pickerOf(s).search"
                  type="text"
                  class="input"
                  placeholder="Cari kode, uraian, tanggal, atau nominal mutasi..."
                  @focus="openPicker(s)"
                  @input="pickerOf(s).open = true"
                  @blur="closePickerLater(s)"
                />
                <ul v-if="pickerOf(s).open" class="tw-picker-list" role="listbox">
                  <li v-if="!candidates[s.id]" class="tw-muted">Memuat mutasi...</li>
                  <li v-else-if="!filteredCandidates(s).length" class="tw-muted">
                    Tidak ada mutasi yang belum dicocokkan. Upload dulu di Transaksi &gt; Mutasi Bank.
                  </li>
                  <li
                    v-for="c in filteredCandidates(s)"
                    :key="c.id"
                    role="option"
                    :aria-selected="pickerOf(s).selectedId === c.id"
                    @mousedown.prevent="chooseCandidate(s, c)"
                  >
                    <span class="mono">{{ c.referenceNo }}</span>
                    <span class="tw-picker-desc">{{ c.transactionDate }} · {{ c.description }}</span>
                    <strong>{{ idr(c.amount) }}</strong>
                  </li>
                </ul>

                <div v-if="selectedCandidate(s)" class="tw-picked">
                  <div><span>Kode</span><strong class="mono">{{ selectedCandidate(s)!.referenceNo }}</strong></div>
                  <div><span>Tanggal</span><strong>{{ selectedCandidate(s)!.transactionDate }}</strong></div>
                  <div class="wide"><span>Uraian</span><strong>{{ selectedCandidate(s)!.description }}</strong></div>
                  <div><span>Nominal mutasi</span><strong>{{ idr(selectedCandidate(s)!.amount) }}</strong></div>
                  <div>
                    <span>{{ isStaged(detail.invoice) ? `Tagihan tahap ini (${STAGE_LABEL[detail.invoice.paymentStage || 'PELUNASAN']})` : 'Nominal invoice' }}</span>
                    <strong>{{ detail.invoice.id ? idr(invoiceAmount(detail.invoice)) : '-' }}</strong>
                  </div>
                  <div>
                    <span>Selisih (tagihan − mutasi)</span>
                    <strong
                      :class="invoiceAmount(detail.invoice) - Number(selectedCandidate(s)!.amount) === 0 ? 'ok' : 'bad'"
                    >
                      {{ idr(invoiceAmount(detail.invoice) - Number(selectedCandidate(s)!.amount)) }}
                    </strong>
                  </div>
                </div>
                <div class="tw-picker-actions">
                  <button type="button" class="btn btn-sm btn-primary" :disabled="busy || !selectedCandidate(s)" @click="saveBankMatch(s)">
                    Simpan
                  </button>
                </div>
              </div>
            </template>
          </template>
          <template v-else>
            <div class="tw-line">
              <button v-if="s.hasProof" type="button" class="btn btn-sm btn-ghost" @click="viewCashProof(detail, s)">Lihat bukti Tunai</button>
              <span v-else class="bad">Bukti Tunai belum diunggah</span>
              <span v-if="s.cashCheckedByName" class="tw-muted">Diperiksa {{ s.cashCheckedByName }}{{ s.cashCheckNote ? `: ${s.cashCheckNote}` : '' }}</span>
            </div>
            <div v-if="canEditDetail" class="tw-line">
              <button type="button" class="btn btn-sm btn-success" :disabled="busy" @click="cashCheck(s, 'COCOK')">Cocok</button>
              <input v-model="cashNote" type="text" class="input" maxlength="500" placeholder="Alasan selisih (wajib untuk Selisih)" />
              <button type="button" class="btn btn-sm btn-danger" :disabled="busy || cashNote.trim().length < 5" @click="cashCheck(s, 'SELISIH')">Selisih</button>
            </div>
          </template>
        </div>

        <h4>2. Invoice</h4>
        <div class="tw-block">
          <template v-if="detail.invoice.id">
            <div class="tw-block-head">
              <div>
                <strong>{{ detail.invoice.docNumber }} · {{ detail.invoice.customerName || '-' }} · {{ idr(detail.invoice.totalAmount) }}</strong>
                <div v-if="isStaged(detail.invoice)" class="cell-sub">
                  Dibayar bertahap. Catatan ini {{ STAGE_LABEL[detail.invoice.paymentStage || 'PELUNASAN'] }} {{ idr(invoiceAmount(detail.invoice)) }},
                  sisa tagihan sebelum catatan ini {{ idr(detail.invoice.balanceBefore) }}.
                </div>
              </div>
              <span class="tw-inline">
                <button type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="openInvoiceDetail">Lihat detail</button>
                <span class="tw-chip" :data-s="detail.invoice.status">{{ STATUS_LABEL[detail.invoice.status] }}</span>
              </span>
            </div>
          </template>
          <p v-else class="bad">Invoice belum ditautkan. Kembalikan ke Staf Unit untuk memilih invoice.</p>
        </div>

        <h4>3. Faktur pajak</h4>
        <div class="tw-block">
          <p v-if="!detail.invoice.id" class="tw-muted">Faktur pajak diisi per invoice.</p>
          <template v-else>
            <div class="tw-block-head">
              <span>{{ detail.faktur.nomorFaktur || 'Belum diisi' }}</span>
              <span class="tw-chip" :data-s="detail.faktur.status">{{ STATUS_LABEL[detail.faktur.status] }}</span>
            </div>
            <form v-if="canEditDetail" class="tw-faktur" @submit.prevent="saveFaktur">
              <label>Nomor faktur <input v-model="fakturForm.nomorFaktur" type="text" class="input" maxlength="30" required /></label>
              <label>Tanggal <input v-model="fakturForm.tanggalFaktur" type="date" class="input" required /></label>
              <label>DPP <input v-model="fakturForm.dpp" type="text" inputmode="decimal" class="input" placeholder="0.00" required /></label>
              <label>PPN <input v-model="fakturForm.ppn" type="text" inputmode="decimal" class="input" placeholder="0.00" required /></label>
              <button type="submit" class="btn btn-sm btn-primary" :disabled="busy">Simpan faktur</button>
            </form>
            <LampiranPanel
              module="FAKTUR_PAJAK"
              :entity-id="detail.invoice.id"
              :document-types="[{ value: 'FAKTUR_PAJAK', label: 'File faktur pajak' }]"
              :can-upload="canEditDetail"
            />
          </template>
        </div>

        <h4>4. Selisih</h4>
        <div class="tw-block">
          <div v-if="detail.discrepancy" class="tw-line">
            <span class="doc-code">{{ detail.discrepancy.docNumber }}</span>
            <span>{{ DISC_LABEL[detail.discrepancy.status] || detail.discrepancy.status }}</span>
            <RouterLink :to="`/penerimaan/selisih?id=${detail.discrepancy.id}`" class="btn btn-sm btn-ghost">Buka</RouterLink>
          </div>
          <form v-if="canRecordDiscrepancy" class="tw-faktur" @submit.prevent="createDiscrepancy">
            <label>Nominal selisih <input v-model="discForm.amount" type="text" inputmode="decimal" class="input" placeholder="0.00" required /></label>
            <label class="tw-grow">Penyebab <input v-model="discForm.cause" type="text" class="input" maxlength="1000" required /></label>
            <button type="submit" class="btn btn-sm btn-danger" :disabled="busy || discForm.cause.trim().length < 5">Catat dan kirim ke Manajer Unit</button>
          </form>
          <p v-else-if="!detail.discrepancy" class="tw-muted">Tidak ada selisih tercatat.</p>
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
</style>
