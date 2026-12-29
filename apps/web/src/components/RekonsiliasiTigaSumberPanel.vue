<script setup lang="ts">
/**
 * FIN-32 Rekonsiliasi Tiga Sumber Data (Bendahara): mutasi rekening koran, invoice, dan faktur pajak.
 * Hasil per baris Cocok atau Selisih. Baris Selisih menjadi bahan pencatatan selisih (FIN-33).
 * Server tetap memeriksa permission dan status; tampilan ini hanya memudahkan.
 */
import { computed, ref, onMounted, watch } from 'vue';
import { apiFetch, fetchApiBlob } from '../services/api';
import { useAuthStore } from '../stores/auth';
import Select from 'primevue/select';
import ModalDialog from './ModalDialog.vue';
import LampiranPanel from './LampiranPanel.vue';
import SideAlert from './SideAlert.vue';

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
  // Jadwal pembayaran invoice; `mine` = item yang dibayar catatan ini.
  schedule?: Array<{ id: string | null; seq: number; stage: string; label: string; amount: string; dueDate: string; state: string; mine?: boolean }>;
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
  isAdhoc?: boolean;
  revenueAccountCode?: string | null;
  taxScheme?: string | null;
  receivedByName?: string | null;
  paymentStage?: string;
  businessUnitName?: string | null;
  invoice: { status: Status; id?: string; docNumber?: string; customerName?: string | null; totalAmount?: string; dppPpn?: string; ppnAmount?: string; balanceBefore?: string; expectedAmount?: string; paymentStage?: string; installmentId?: string | null; installmentLabel?: string | null; installmentDueDate?: string | null; difference?: string };
  faktur: { status: Status; invoiceId?: string; nomorFaktur?: string; tanggalFaktur?: string; dpp?: string; ppn?: string };
  // FIN-70: bukti potong/pungut pajak dari pelanggan, wajib kalau invoice punya PPN/PPh yang dipotong pelanggan.
  buktiPotong?: { status: Status; required: boolean; withheldPpn: string; withheldPph: string; withheldTotal: string; fileCount: number };
  sources: SourceRow[];
  discrepancy: {
    id: string;
    docNumber: string;
    status: string;
    amount?: string;
    cause?: string;
    createdByName?: string | null;
    createdAt?: string;
  } | null;
  // Nominal selisih resmi otomatis dari server: selisih invoice, total selisih mutasi, dan yang dipakai.
  discrepancyAmount?: { invoice: string; bank: string; total: string };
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

const filters = ref({ from: monthStart(), to: today() });
const rows = ref<Row[]>([]);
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
  Boolean(inv.installmentLabel && inv.installmentLabel !== 'Pelunasan') ||
  Boolean(inv.paymentStage && inv.paymentStage !== 'PELUNASAN') ||
  (inv.balanceBefore !== undefined && inv.balanceBefore !== inv.totalAmount);
/** Tahap yang dibayar catatan ini: item jadwal invoice (mis. "Termin 2"), atau jenis pembayarannya. */
const stageText = (inv: Row['invoice']) => inv.installmentLabel || STAGE_LABEL[inv.paymentStage || 'PELUNASAN'];
const invoiceAmount = (inv: Row['invoice']) => Number(inv.expectedAmount ?? inv.totalAmount ?? 0);
// Tab status ala Buku Harian. Final dipisah dari Cocok supaya yang tersisa jelas: Cocok = siap difinalisasi.
type StatusTab = '' | 'BELUM_LENGKAP' | 'SELISIH' | 'COCOK' | 'FINAL';
const statusTab = ref<StatusTab>('');
const searchQuery = ref('');
const unitFilter = ref('');
const isUnitScopedUser = computed(() => ['STAFF_UNIT', 'UNIT_MANAGER'].includes(auth.user?.roleCode || ''));
const tabOf = (r: Row): StatusTab => (r.locked ? 'FINAL' : r.result);
const unitOptions = computed(() => [...new Set(rows.value.map((r) => r.businessUnitCode).filter(Boolean) as string[])].sort());
const scopedRows = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return rows.value.filter((r) => {
    if (unitFilter.value && r.businessUnitCode !== unitFilter.value) return false;
    if (!q) return true;
    return [r.receiptNumber, r.payerName, r.activityTitle, r.invoice.docNumber, r.faktur.nomorFaktur, ...r.sources.map((s) => s.bank?.referenceNo)]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(q));
  });
});
const tabCounts = computed(() => {
  const c = { all: scopedRows.value.length, BELUM_LENGKAP: 0, SELISIH: 0, COCOK: 0, FINAL: 0 };
  for (const r of scopedRows.value) c[tabOf(r) as Exclude<StatusTab, ''>]++;
  return c;
});
const visibleRows = computed(() => (statusTab.value ? scopedRows.value.filter((r) => tabOf(r) === statusTab.value) : scopedRows.value));
const pickTab = (t: StatusTab) => (statusTab.value = statusTab.value === t ? '' : t);
const STATUS_PILL: Record<Exclude<StatusTab, ''>, { cls: string; label: string }> = {
  BELUM_LENGKAP: { cls: 'warn-soft', label: 'Belum Lengkap' },
  SELISIH: { cls: 'danger', label: 'Selisih' },
  COCOK: { cls: 'ok', label: 'Cocok' },
  FINAL: { cls: 'info', label: 'Final' },
};
function statusSub(r: Row): string {
  if (r.discrepancy) return DISC_LABEL[r.discrepancy.status] || r.discrepancy.status;
  if (r.locked) return 'Pendapatan sudah Final';
  if (r.result === 'COCOK') return 'Siap difinalisasi';
  if (r.result === 'SELISIH') return 'Ada beda nominal';
  const missing = [
    r.sources.some((s) => s.status === 'BELUM_ADA') ? 'mutasi' : '',
    r.invoice.status === 'BELUM_ADA' ? 'invoice' : '',
    r.faktur.status === 'BELUM_ADA' ? 'faktur' : '',
  ].filter(Boolean);
  return missing.length ? `Belum ada ${missing.join(', ')}` : 'Perlu diperiksa';
}
const idr = (v: string | number | undefined) =>
  new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 2 }).format(Number(v || 0));

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const qs = new URLSearchParams({ from: filters.value.from, to: filters.value.to, result: 'ALL' });
    const res = await apiFetch<{ rows: Row[] }>(`/reconciliation/three-way?${qs.toString()}`);
    rows.value = res.data.rows;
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
    dpp: toIdNumber(row.faktur.dpp || row.invoice.dppPpn),
    ppn: toIdNumber(row.faktur.ppn || row.invoice.ppnAmount),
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
  if (busy.value) return;
  const c = selectedCandidate(s);
  if (!c) {
    const noCandidate = candidates.value[s.id] && candidates.value[s.id].length === 0;
    sideAlert.value = {
      open: true,
      title: 'Mutasi bank belum bisa disimpan',
      items: noCandidate
        ? ['Belum ada mutasi bank. Upload dulu rekening koran di menu Mutasi Bank.']
        : ['Pilih mutasi bank yang sesuai dengan sumber pembayaran.'],
    };
    return;
  }
  sideAlert.value.open = false;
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
// Item jadwal yang dibayar: DP, Termin ke-n, atau Pelunasan (sisa). Bendahara boleh memilih jenis lain.
const installmentSel = ref('');
const instKey = (it: { id: string | null; seq: number }) => it.id || `seq-${it.seq}`;
const installmentOptions = computed(() => (selectedInvoiceCand.value?.schedule || []).filter((it) => it.state === 'BELUM' || it.mine));
const installmentSelectOptions = computed(() =>
  installmentOptions.value.map((it) => ({
    ...it,
    key: instKey(it),
    optionLabel: `${it.label} · ${idr(it.amount)} · jatuh tempo ${it.dueDate}${it.mine ? ' · dibayar catatan ini' : ''}`,
  }))
);
watch(invoiceSel, () => {
  const opts = installmentOptions.value;
  const mine = opts.find((it) => it.mine);
  const stage = detail.value?.invoice.paymentStage || 'PELUNASAN';
  const pick = mine || opts.find((it) => it.stage === stage) || opts[0];
  installmentSel.value = pick ? instKey(pick) : '';
});
watch(invoiceCands, () => {
  // Daftar kandidat termuat setelah Periksa dibuka: pilih item yang sedang dibayar catatan ini.
  const mine = installmentOptions.value.find((it) => it.mine);
  if (mine) installmentSel.value = instKey(mine);
});
const currentInstallmentKey = computed(() => {
  const mine = (selectedInvoiceCand.value?.schedule || []).find((it) => it.mine);
  return mine ? instKey(mine) : '';
});
const invoicePickChanged = computed(
  () => Boolean(invoiceSel.value) && (invoiceSel.value !== detail.value?.invoice.id || (installmentSel.value && installmentSel.value !== currentInstallmentKey.value))
);
/**
 * Angka invoice di Periksa. Saat Bendahara memilih invoice atau tahap lain, angka langsung mengikuti pilihan itu
 * (pratinjau sebelum Simpan). Sisa sebelum catatan ini = total invoice dikurangi Buku Harian Final yang sudah masuk.
 */
const invoiceView = computed(() => {
  const d = detail.value;
  if (!d) return null;
  const gross = Number(d.grossAmount || 0);
  const cand = canEditDetail.value ? selectedInvoiceCand.value : null;
  const item = cand ? installmentOptions.value.find((it) => instKey(it) === installmentSel.value) || null : null;
  const changed = Boolean(cand && (cand.id !== d.invoice.id || (item && instKey(item) !== currentInstallmentKey.value)));
  if (cand && changed) {
    const before = Number(cand.balanceDue);
    const tagihan = item ? Number(item.amount) : before;
    return {
      id: cand.id,
      docNumber: cand.docNumber,
      customerName: cand.customerName,
      total: Number(cand.totalAmount),
      stage: item?.label || 'Pelunasan',
      dueDate: item?.dueDate || null,
      tagihan,
      before,
      gross,
      diff: gross - tagihan,
      preview: true,
    };
  }
  if (!d.invoice.id) return null;
  const before = Number(d.invoice.balanceBefore ?? d.invoice.totalAmount ?? 0);
  return {
    id: d.invoice.id,
    docNumber: d.invoice.docNumber || '',
    customerName: d.invoice.customerName || null,
    total: Number(d.invoice.totalAmount || 0),
    stage: stageText(d.invoice),
    dueDate: d.invoice.installmentDueDate || null,
    tagihan: invoiceAmount(d.invoice),
    before,
    gross,
    diff: Number(d.invoice.difference || 0),
    preview: false,
  };
});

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
  if (!detail.value || !invoicePickChanged.value) return;
  const item = installmentOptions.value.find((it) => instKey(it) === installmentSel.value);
  const res = await run(() =>
    apiFetch<Row>(`/reconciliation/three-way/payments/${detail.value!.paymentId}/invoice`, {
      method: 'PUT',
      body: JSON.stringify({ customerInvoiceId: invoiceSel.value, ...(item?.id ? { invoiceInstallmentId: item.id } : {}) }),
    })
  );
  if (res) {
    applyRow(res.data);
    await load();
    void loadDetailOptions(res.data);
  }
}

// Finalisasi langsung dari Periksa kalau hasilnya sudah Cocok. Status invoice ikut (Lunas atau Belum Lunas).
async function finalizeDetail() {
  if (!detail.value) return;
  const no = detail.value.receiptNumber;
  const res = await run(() =>
    apiFetch<{ kwitansiNumber?: string | null }>(`/revenue/daily-revenues/${detail.value!.paymentId}/finalize`, { method: 'POST', body: JSON.stringify({}) })
  );
  if (res) {
    // Kwitansi terbit otomatis saat Final dan langsung masuk ke menu Kwitansi.
    const msg = res.data.kwitansiNumber ? `${no} Final. Kwitansi ${res.data.kwitansiNumber} terbit di menu Kwitansi.` : `${no} difinalisasi.`;
    infoMsg.value = msg;
    showToast(msg);
    await load();
  }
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
    ...(d.buktiPotong?.required
      ? [{ key: 'bupot', label: 'Bukti Potong', state: d.buktiPotong.status === 'COCOK' ? 'ok' : 'todo' }]
      : []),
  ];
});

// FIN-70: unggah/hapus bukti potong mengubah hasil rekonsiliasi; muat ulang kalau jumlah file berubah.
function onBuktiPotongChange(count: number) {
  if (detail.value?.buktiPotong && count !== detail.value.buktiPotong.fileCount) void load();
}

// Detail invoice untuk pengecekan sebelum mencocokkan.
const invDetail = ref<any | null>(null);
const SCHEDULE_STATE: Record<string, { label: string; cls: string }> = {
  LUNAS: { label: 'Lunas', cls: 'is-paid' },
  DIPROSES: { label: 'Diproses', cls: 'is-process' },
  BELUM: { label: 'Belum dibayar', cls: 'is-open' },
};
const invDetailSchedule = computed<any[]>(() => invDetail.value?.schedule || []);
const invDetailPaid = computed(() => invDetailSchedule.value.filter((it) => it.state === 'LUNAS').reduce((sum, it) => sum + Number(it.amount), 0));
const invDetailScheme = computed(() => {
  const s = invDetailSchedule.value;
  if (s.length <= 1) return 'Pelunasan sekali bayar';
  const dp = s.some((it) => it.stage === 'UANG_MUKA') ? ['DP'] : [];
  const termin = s.filter((it) => it.stage === 'TERMIN').length;
  return [...dp, ...(termin ? [`${termin} Termin`] : []), 'Pelunasan'].join(' + ');
});
async function openInvoiceDetail() {
  const view = invoiceView.value;
  if (!view?.docNumber) return;
  const res = await run(() => apiFetch<any[]>(`/revenue/customer-invoices?search=${encodeURIComponent(view.docNumber)}`));
  if (res) invDetail.value = res.data.find((x) => x.id === view.id) || res.data[0] || null;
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
    await load();
  }
}

async function unmatchBank(s: SourceRow) {
  const res = await run(() => apiFetch<Row>(`/reconciliation/three-way/source-lines/${s.id}/bank-match`, { method: 'DELETE' }));
  if (res) {
    applyRow(res.data);
    // Daftar mutasi dimuat ulang supaya mutasi yang baru dilepas (dan mutasi lain) bisa dipilih lagi.
    const { [s.id]: _old, ...rest } = candidates.value;
    candidates.value = rest;
    bankSel.value = { ...bankSel.value, [s.id]: '' };
    await Promise.all([load(), loadBankCandidates(s)]);
  }
}

async function cashCheck(s: SourceRow, result: 'COCOK' | 'SELISIH') {
  if (busy.value) return;
  if (result === 'SELISIH' && cashNote.value.trim().length < 5) {
    sideAlert.value = {
      open: true,
      title: 'Tunai Selisih belum bisa disimpan',
      items: ['Isi catatan selisih tunai minimal 5 huruf, mis. uang kurang Rp50.000 saat dihitung ulang.'],
    };
    return;
  }
  sideAlert.value.open = false;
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

/** Isian nominal format Indonesia: titik ribuan, koma desimal. "2.477.477,48" -> "2477477.48". */
function moneyString(v: string): string {
  const n = Number(String(v).replace(/[^\d,]/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n.toFixed(2) : v;
}
/** Angka dari API ("2477477.48") ke tampilan isian ("2.477.477,48"). */
function toIdNumber(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  return Number.isFinite(n) ? new Intl.NumberFormat('id-ID', { maximumFractionDigits: 2 }).format(n) : String(v);
}
/** Rapikan isian saat diketik: hanya angka dan satu koma, ribuan diberi titik. */
function formatMoneyInput(raw: string): string {
  const cleaned = raw.replace(/[^\d,]/g, '');
  const [intPart, ...rest] = cleaned.split(',');
  const intDigits = intPart.replace(/^0+(?=\d)/, '');
  const grouped = intDigits ? new Intl.NumberFormat('id-ID').format(Number(intDigits)) : '';
  if (!rest.length) return grouped;
  return `${grouped || '0'},${rest.join('').slice(0, 2)}`;
}

// Bantuan isian faktur: jumlah digit nomor faktur dan beda DPP/PPN terhadap invoice.
const fakturDigits = computed(() => fakturForm.value.nomorFaktur.replace(/\D/g, '').length);
const fakturCompare = computed(() => {
  const inv = detail.value?.invoice;
  const diff = (form: string, ref?: string) => Math.round((Number(moneyString(form || '0')) - Number(ref || 0)) * 100) / 100;
  return { dpp: diff(fakturForm.value.dpp, inv?.dppPpn), ppn: diff(fakturForm.value.ppn, inv?.ppnAmount) };
});

const fakturFileCount = ref(0);
// Alert dari kanan: daftar isian yang perlu diperbaiki sebelum Simpan.
const sideAlert = ref<{ open: boolean; title: string; items: string[] }>({ open: false, title: '', items: [] });
function fakturProblems(): string[] {
  const f = fakturForm.value;
  const out: string[] = [];
  if (!f.nomorFaktur.trim()) out.push('Nomor faktur belum diisi.');
  else if (fakturDigits.value !== 17) out.push(`Nomor faktur harus 17 digit (sekarang ${fakturDigits.value} digit).`);
  if (!f.tanggalFaktur) out.push('Tanggal faktur belum diisi.');
  if (!f.dpp.trim()) out.push('DPP belum diisi.');
  if (!f.ppn.trim()) out.push('PPN belum diisi.');
  if (fakturFileCount.value === 0) out.push('File faktur pajak belum diunggah.');
  return out;
}

async function saveFaktur() {
  if (!detail.value?.invoice.id || busy.value) return;
  const problems = fakturProblems();
  if (problems.length) {
    sideAlert.value = { open: true, title: 'Faktur pajak belum bisa disimpan', items: problems };
    return;
  }
  sideAlert.value.open = false;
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
        body: JSON.stringify({
          paymentId: detail.value!.paymentId,
          ...(autoDiscAmount.value > 0 ? {} : { amount: moneyString(discForm.value.amount) }),
          cause: discForm.value.cause.trim(),
        }),
      }),
    'Selisih dicatat dan dikirim ke Manajer Unit. Lampirkan bukti di menu Selisih Rekonsiliasi.'
  );
  if (res) await load();
}

// Nominal selisih resmi terisi otomatis dari selisih invoice atau mutasi; isi manual hanya kalau selisihnya tanpa angka.
const autoDiscAmount = computed(() => Number(detail.value?.discrepancyAmount?.total || 0));

// Status kartu Catat Selisih Resmi: selesai kalau sudah dikoreksi, selain itu masih perlu perhatian.
const discState = computed(() => (detail.value?.discrepancy?.status === 'DIKOREKSI' ? 'ok' : 'bad'));
function discDate(iso?: string): string {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
}

const canRecordDiscrepancy = computed(
  () => canEditDetail.value && detail.value?.result === 'SELISIH' && detail.value?.discrepancy?.status !== 'SELISIH'
);

const canFinalize = computed(() => Boolean(canEditDetail.value && detail.value?.result === 'COCOK' && auth.hasPermission('revenue:finalize')));
const canEditDetail = computed(() => Boolean(detail.value && !detail.value.locked && ['UNIT_VERIFIED', 'PENDING_APPROVAL'].includes(detail.value.status)));

// Dibuka dari alert finalisasi Buku Harian: nomor bukti dikirim lewat history state (bukan query URL),
// tabel tetap menampilkan semua baris dan detail bukti itu langsung dibuka.
onMounted(async () => {
  await load();
  const no = typeof window.history.state?.openReceipt === 'string' ? window.history.state.openReceipt : '';
  if (!no) return;
  const { openReceipt: _omit, ...rest } = window.history.state;
  window.history.replaceState(rest, '');
  const row = rows.value.find((r) => r.receiptNumber === no);
  if (row) openDetail(row);
});
</script>

<template>
  <section class="tw-card">
    <div class="dropx-card-head">
      <form class="dropx-filter-row" @submit.prevent="load">
        <div class="dropx-toolbar-left">
          <div class="dropx-search-box">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
            <input v-model="searchQuery" type="search" class="dropx-search-input" placeholder="Cari no. bukti, pembayar, invoice, mutasi..." />
          </div>
          <select v-if="!isUnitScopedUser" v-model="unitFilter" class="pill-select compact" aria-label="Filter Unit Bisnis">
            <option value="">Semua Unit</option>
            <option v-for="u in unitOptions" :key="u" :value="u">{{ $unit(u) }}</option>
          </select>
          <input v-model="filters.from" type="date" class="pill-select" aria-label="Dari tanggal" required @change="load" />
          <span class="tw-range-sep">s.d.</span>
          <input v-model="filters.to" type="date" class="pill-select" aria-label="Sampai tanggal" required @change="load" />
        </div>
      </form>

      <div class="dropx-pill-row" role="group" aria-label="Filter Status Rekonsiliasi">
        <button type="button" class="dx-filter-tab" :class="{ active: !statusTab }" @click="statusTab = ''">
          Semua <span class="dx-count">{{ tabCounts.all }}</span>
        </button>
        <button type="button" class="dx-filter-tab" :class="{ active: statusTab === 'BELUM_LENGKAP' }" @click="pickTab('BELUM_LENGKAP')">
          <span class="dx-dot dot-amber"></span> Belum Lengkap <span class="dx-count">{{ tabCounts.BELUM_LENGKAP }}</span>
        </button>
        <button type="button" class="dx-filter-tab" :class="{ active: statusTab === 'SELISIH' }" @click="pickTab('SELISIH')">
          <span class="dx-dot dot-red"></span> Selisih <span class="dx-count">{{ tabCounts.SELISIH }}</span>
        </button>
        <button type="button" class="dx-filter-tab" :class="{ active: statusTab === 'COCOK' }" @click="pickTab('COCOK')">
          <span class="dx-dot dot-emerald"></span> Cocok <span class="dx-count">{{ tabCounts.COCOK }}</span>
        </button>
        <button type="button" class="dx-filter-tab" :class="{ active: statusTab === 'FINAL' }" @click="pickTab('FINAL')">
          <span class="dx-dot dot-blue"></span> Final <span class="dx-count">{{ tabCounts.FINAL }}</span>
        </button>
      </div>
    </div>

    <div v-if="errorMsg && !detail" class="tw-alert tw-pad" role="alert">{{ errorMsg }}</div>
    <div v-if="infoMsg" class="tw-info tw-pad" role="status">{{ infoMsg }}</div>

    <div class="table-wrap">
      <table class="clean-table">
        <thead>
          <tr>
            <th>No. Bukti</th>
            <th>Pembayar</th>
            <th class="col-num">Nominal</th>
            <th>Dokumen</th>
            <th>Status</th>
            <th class="col-num">Aksi</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="loading"><td colspan="6" class="empty-cell">Memuat...</td></tr>
          <tr v-else-if="!visibleRows.length">
            <td colspan="6" class="empty-cell">
              {{ rows.length ? 'Tidak ada pendapatan yang cocok dengan filter saat ini.' : 'Belum ada pendapatan di Bendahara pada rentang ini.' }}
            </td>
          </tr>
          <tr v-for="r in visibleRows" v-else :key="r.paymentId">
            <td class="nowrap">
              <button type="button" class="doc-link-btn mono-code" title="Periksa rekonsiliasi" @click="openDetail(r)">{{ r.receiptNumber }}</button>
              <div class="cell-sub">{{ r.paymentDate }}<template v-if="r.receivedByName"> · {{ r.receivedByName }}</template></div>
            </td>
            <td>
              <div class="payer-line">
                <strong class="payer-name-trim" :title="r.payerName || ''">{{ r.payerName || '-' }}</strong>
                <span v-if="r.businessUnitCode" class="unit-mini-tag">{{ $unit(r.businessUnitCode) }}</span>
                <span v-if="r.isAdhoc" class="adhoc-mini-tag" title="Layanan di luar DRAUK/RAB: cek skema pajak sesuai COA">Adhoc</span>
              </div>
              <div class="cell-sub desc-single" :title="r.activityTitle || ''">{{ r.activityTitle || '-' }}<template v-if="r.rincianLabel"> · {{ r.rincianLabel }}</template></div>
            </td>
            <td class="col-num">
              <strong class="money" :class="{ 'text-pos': r.locked }">{{ idr(r.grossAmount) }}</strong>
              <div v-if="r.invoice.docNumber && isStaged(r.invoice)" class="cell-sub">
                {{ stageText(r.invoice) }} dari {{ idr(r.invoice.totalAmount) }}
              </div>
            </td>
            <td>
              <!-- Mutasi, invoice, dan faktur dalam satu kolom supaya tabel tidak bergulir ke samping. -->
              <div class="doc-stack">
                <div v-for="s in r.sources" :key="s.id" class="doc-row">
                  <template v-if="s.kind === 'BANK' && s.bank">
                    <span class="doc-key">Mutasi</span><span class="mono-code doc-val" :title="s.bank.referenceNo">{{ s.bank.referenceNo }}</span>
                  </template>
                  <template v-else-if="s.kind === 'MANUAL' && s.status !== 'BELUM_ADA'">
                    <span class="doc-key">Mutasi</span><span class="doc-val">Tunai diperiksa</span>
                  </template>
                </div>
                <div v-if="r.invoice.docNumber" class="doc-row">
                  <span class="doc-key">Invoice</span><span class="mono-code doc-val" :title="r.invoice.docNumber">{{ r.invoice.docNumber }}</span>
                </div>
                <div v-if="r.faktur.nomorFaktur" class="doc-row">
                  <span class="doc-key">Faktur</span><span class="mono-code doc-val" :title="r.faktur.nomorFaktur">{{ r.faktur.nomorFaktur }}</span>
                </div>
              </div>
            </td>
            <td>
              <span class="tag-pill" :class="STATUS_PILL[tabOf(r) as Exclude<StatusTab, ''>].cls">{{ STATUS_PILL[tabOf(r) as Exclude<StatusTab, ''>].label }}</span>
              <div class="cell-sub status-sub" :title="statusSub(r)">{{ statusSub(r) }}</div>
            </td>
            <td class="col-num">
              <button type="button" class="mini-action-btn" :class="r.locked ? '' : 'navy'" @click="openDetail(r)">{{ r.locked ? 'Lihat' : 'Periksa' }}</button>
            </td>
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
            <div><span>Unit</span><strong>{{ detail.businessUnitCode ? $unit({ code: detail.businessUnitCode, name: detail.businessUnitName }) : detail.businessUnitName || '-' }}</strong></div>
            <div><span>Pembayar</span><strong>{{ detail.payerName || '-' }}</strong></div>
            <div><span>Operator</span><strong>{{ detail.receivedByName || '-' }}</strong></div>
            <div><span>Nominal</span><strong>{{ idr(detail.grossAmount) }}</strong></div>
            <div class="wide"><span>Kegiatan &amp; Rincian</span><strong>{{ detail.activityTitle || '-' }}<template v-if="detail.rincianLabel"> · {{ detail.rincianLabel }}</template></strong></div>
            <div v-if="detail.isAdhoc" class="wide tw-adhoc-note">
              <span>Layanan adhoc (di luar DRAUK)</span>
              <strong>COA {{ detail.revenueAccountCode || '-' }} · Skema pajak {{ detail.taxScheme || '-' }}</strong>
              <small>Cek skema pajak sesuai akun COA. Kalau tidak sesuai, kembalikan ke Staf Unit untuk memperbaiki invoice.</small>
            </div>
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
                  <button type="button" class="pill-btn-navy" :disabled="busy" @click="saveBankMatch(s)">Simpan</button>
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
                <button type="button" class="pill-btn-soft bad-btn" :disabled="busy" @click="cashCheck(s, 'SELISIH')">Tunai Selisih</button>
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
              <!-- Invoice yang sudah tertaut dari Buku Harian tidak perlu disimpan lagi; tombol muncul hanya saat pilihan diganti. -->
              <button v-if="invoicePickChanged" type="button" class="pill-btn-navy" :disabled="busy" @click="saveInvoice">
                Simpan
              </button>
            </div>
            <div v-if="canEditDetail && installmentOptions.length" class="tw-pick-row">
              <Select
                v-model="installmentSel"
                :options="installmentSelectOptions"
                optionLabel="optionLabel"
                optionValue="key"
                placeholder="Pilih tahap yang dibayar..."
                aria-label="Tahap yang dibayar"
                class="poital-pv-select"
              >
                <template #option="{ option }">
                  <div class="tw-opt">
                    <div class="tw-opt-top">
                      <span class="tw-inst-label">
                        {{ option.label }}
                        <span v-if="option.mine" class="tw-inst-mine">Dibayar catatan ini</span>
                      </span>
                      <strong>{{ idr(option.amount) }}</strong>
                    </div>
                    <div class="tw-opt-sub">Jatuh tempo {{ option.dueDate }}</div>
                  </div>
                </template>
              </Select>
            </div>
            <template v-if="invoiceView">
              <p v-if="invoiceView.preview" class="tw-preview-note">Pratinjau pilihan, klik Simpan untuk menautkan invoice dan tahap ini.</p>
              <div class="tw-inv-grid">
                <div class="tw-picked tw-inv-info">
                  <div><span>No. Invoice</span><strong class="mono">{{ invoiceView.docNumber }}</strong></div>
                  <div><span>Pelanggan</span><strong>{{ invoiceView.customerName || '-' }}</strong></div>
                  <div><span>Total invoice</span><strong>{{ idr(invoiceView.total) }}</strong></div>
                  <div><span>Sudah masuk (Buku Harian Final)</span><strong>{{ idr(invoiceView.total - invoiceView.before) }}</strong></div>
                </div>
                <div class="tw-calc">
                  <div class="tw-calc-row">
                    <span>Tagihan tahap ini ({{ invoiceView.stage }})<small v-if="invoiceView.dueDate">jatuh tempo {{ invoiceView.dueDate }}</small></span>
                    <strong>{{ idr(invoiceView.tagihan) }}</strong>
                  </div>
                  <div class="tw-calc-row">
                    <span>Nominal Buku Harian</span>
                    <strong>{{ idr(invoiceView.gross) }}</strong>
                  </div>
                  <div class="tw-calc-row tw-calc-total">
                    <span>Selisih (Buku Harian − tagihan)</span>
                    <strong :class="invoiceView.diff === 0 ? 'ok' : 'bad'">{{ idr(invoiceView.diff) }}</strong>
                  </div>
                  <div class="tw-calc-sep" />
                  <div class="tw-calc-row">
                    <span>Sisa tagihan sebelum catatan ini</span>
                    <strong>{{ idr(invoiceView.before) }}</strong>
                  </div>
                  <div class="tw-calc-row">
                    <span>Dibayar catatan ini</span>
                    <strong>− {{ idr(invoiceView.gross) }}</strong>
                  </div>
                  <div class="tw-calc-row tw-calc-total">
                    <span>Sisa tagihan setelah catatan ini</span>
                    <strong :class="{ bad: invoiceView.before - invoiceView.gross < 0 }">{{ idr(invoiceView.before - invoiceView.gross) }}</strong>
                  </div>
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
          <div class="tw-fp">
            <div v-if="!detail.invoice.id" class="tw-fp-empty">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /></svg>
              <span>Pilih invoice dulu. Faktur pajak diisi per invoice.</span>
            </div>
            <template v-else>
              <div v-if="canEditDetail" class="tw-disc-note">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" /></svg>
                <p>
                  Salin dari faktur pajak keluaran yang terbit di <strong>Coretax</strong> untuk invoice ini. DPP dan PPN sudah terisi dari invoice, ubah kalau di faktur berbeda.
                </p>
              </div>

              <form v-if="canEditDetail" class="tw-fp-card" novalidate @submit.prevent="saveFaktur">
                <div class="tw-fp-grid">
                  <label class="tw-fp-field">
                    <span class="tw-fp-label">Nomor faktur</span>
                    <input v-model="fakturForm.nomorFaktur" type="text" class="input mono" maxlength="30" placeholder="04002600000012345" required />
                    <small class="tw-fp-hint" :class="{ ok: fakturDigits === 17, warn: fakturDigits > 0 && fakturDigits !== 17 }">
                      {{ fakturDigits }}/17 digit<template v-if="fakturDigits === 17"> · format sesuai</template>
                    </small>
                  </label>
                  <label class="tw-fp-field">
                    <span class="tw-fp-label">Tanggal faktur</span>
                    <input v-model="fakturForm.tanggalFaktur" type="date" class="input" required />
                  </label>
                  <label class="tw-fp-field">
                    <span class="tw-fp-label">DPP</span>
                    <span class="tw-money"><span>Rp</span><input :value="fakturForm.dpp" type="text" inputmode="decimal" class="input" placeholder="2.477.477,48" required @input="fakturForm.dpp = formatMoneyInput(($event.target as HTMLInputElement).value); ($event.target as HTMLInputElement).value = fakturForm.dpp" /></span>
                    <small class="tw-fp-hint" :class="fakturCompare.dpp === 0 ? 'ok' : 'warn'">
                      Invoice {{ idr(detail.invoice.dppPpn) }}<template v-if="fakturCompare.dpp === 0"> · sesuai</template><template v-else> · beda {{ idr(fakturCompare.dpp) }}</template>
                    </small>
                  </label>
                  <label class="tw-fp-field">
                    <span class="tw-fp-label">PPN</span>
                    <span class="tw-money"><span>Rp</span><input :value="fakturForm.ppn" type="text" inputmode="decimal" class="input" placeholder="272.522,52" required @input="fakturForm.ppn = formatMoneyInput(($event.target as HTMLInputElement).value); ($event.target as HTMLInputElement).value = fakturForm.ppn" /></span>
                    <small class="tw-fp-hint" :class="fakturCompare.ppn === 0 ? 'ok' : 'warn'">
                      Invoice {{ idr(detail.invoice.ppnAmount) }}<template v-if="fakturCompare.ppn === 0"> · sesuai</template><template v-else> · beda {{ idr(fakturCompare.ppn) }}</template>
                    </small>
                  </label>
                  <div class="tw-fp-field tw-fp-span">
                    <span class="tw-fp-label">File faktur pajak <em class="tw-fp-req" :class="{ done: fakturFileCount > 0 }">wajib</em></span>
                    <LampiranPanel
                      module="FAKTUR_PAJAK"
                      :entity-id="detail.invoice.id"
                      :document-types="[{ value: 'FAKTUR_PAJAK', label: 'File faktur pajak' }]"
                      :can-upload="true"
                      compact
                      @change="fakturFileCount = $event"
                    />
                  </div>
                </div>
                <div class="tw-fp-foot">
                  <span v-if="detail.faktur.nomorFaktur" class="tw-fp-saved">
                    Tersimpan: <span class="mono">{{ detail.faktur.nomorFaktur }}</span>
                  </span>
                  <button type="submit" class="pill-btn-navy">Simpan faktur</button>
                </div>
              </form>

              <div v-else class="tw-fp-card">
                <div v-if="detail.faktur.nomorFaktur" class="tw-fp-view">
                  <div><span>Nomor faktur</span><strong class="mono">{{ detail.faktur.nomorFaktur }}</strong></div>
                  <div><span>Tanggal</span><strong>{{ detail.faktur.tanggalFaktur }}</strong></div>
                  <div><span>DPP</span><strong>{{ idr(detail.faktur.dpp) }}</strong></div>
                  <div><span>PPN</span><strong>{{ idr(detail.faktur.ppn) }}</strong></div>
                </div>
                <p v-else class="tw-muted">Faktur pajak belum diisi.</p>
                <div class="tw-fp-field">
                  <span class="tw-fp-label">File faktur pajak</span>
                  <LampiranPanel
                    module="FAKTUR_PAJAK"
                    :entity-id="detail.invoice.id"
                    :document-types="[{ value: 'FAKTUR_PAJAK', label: 'File faktur pajak' }]"
                    :can-upload="false"
                    compact
                  />
                </div>
              </div>
            </template>
          </div>
        </section>

        <!-- FIN-70: bukti potong pajak, hanya kalau pelanggan memotong/memungut pajak invoice ini -->
        <section v-if="detail.buktiPotong?.required" class="tw-section">
          <h4 class="tw-sec-title"><span class="tw-state" :data-state="stateOf('bupot')" aria-hidden="true">{{ stateIcon('bupot') }}</span>Bukti Potong Pajak</h4>
          <div class="tw-fp-card">
            <p class="tw-bp-note">
              Pelanggan memotong
              <template v-if="Number(detail.buktiPotong.withheldPph) > 0">PPh {{ idr(detail.buktiPotong.withheldPph) }}</template>
              <template v-if="Number(detail.buktiPotong.withheldPph) > 0 && Number(detail.buktiPotong.withheldPpn) > 0"> dan </template>
              <template v-if="Number(detail.buktiPotong.withheldPpn) > 0">memungut PPN {{ idr(detail.buktiPotong.withheldPpn) }}</template>
              dari invoice ini, jadi uang yang masuk lebih kecil dari nilai bruto. Unggah bukti potong/pungut dari pelanggan sebelum finalisasi.
            </p>
            <div class="tw-fp-field">
              <span class="tw-fp-label">File bukti potong <em class="tw-fp-req" :class="{ done: detail.buktiPotong.fileCount > 0 }">wajib</em></span>
              <LampiranPanel
                module="BUKTI_POTONG"
                :entity-id="detail.paymentId"
                :document-types="[{ value: 'BUKTI_POTONG', label: 'Bukti potong pajak' }]"
                :can-upload="canEditDetail"
                compact
                @change="onBuktiPotongChange"
              />
            </div>
          </div>
        </section>

        <!-- 5. Catat Selisih Resmi: hanya kalau memang ada beda angka -->
        <section v-if="detail.result === 'SELISIH' || detail.discrepancy" class="tw-section">
          <h4 class="tw-sec-title"><span class="tw-state" :data-state="discState" aria-hidden="true">{{ discState === 'ok' ? '✓' : '!' }}</span>Catat Selisih Resmi</h4>
          <div class="tw-disc">
            <div class="tw-disc-note danger">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" /></svg>
              <p>
                DP dan termin tidak dihitung selisih selama nominalnya tidak melebihi sisa tagihan. Selisih di sini berarti angka memang tidak sama,
                misalnya mutasi lebih kecil dari Buku Harian atau pelunasan tidak sama dengan sisa tagihan.
              </p>
            </div>

            <div v-if="detail.discrepancy" class="tw-disc-card" :data-s="detail.discrepancy.status">
              <div class="tw-disc-icon" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="9" y1="13" x2="15" y2="13" /><line x1="9" y1="17" x2="13" y2="17" /></svg>
              </div>
              <div class="tw-disc-main">
                <div class="tw-disc-top">
                  <span class="mono tw-disc-no">{{ detail.discrepancy.docNumber }}</span>
                  <span class="tw-disc-badge" :data-s="detail.discrepancy.status">{{ DISC_LABEL[detail.discrepancy.status] || detail.discrepancy.status }}</span>
                </div>
                <p v-if="detail.discrepancy.cause" class="tw-disc-cause">{{ detail.discrepancy.cause }}</p>
                <span v-if="detail.discrepancy.createdByName" class="tw-disc-meta">
                  Dicatat {{ detail.discrepancy.createdByName }}<template v-if="detail.discrepancy.createdAt"> · {{ discDate(detail.discrepancy.createdAt) }}</template>
                </span>
              </div>
              <div v-if="detail.discrepancy.amount" class="tw-disc-amount">
                <span>Nominal selisih</span>
                <strong>{{ idr(detail.discrepancy.amount) }}</strong>
              </div>
              <RouterLink :to="{ path: '/penerimaan/selisih', query: { no: detail.discrepancy.docNumber } }" class="pill-btn-soft tw-link-btn tw-disc-open">
                Buka
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12" /><polyline points="12 5 19 12 12 19" /></svg>
              </RouterLink>
            </div>

            <form v-if="canRecordDiscrepancy" class="tw-disc-form" @submit.prevent="createDiscrepancy">
              <div v-if="autoDiscAmount > 0" class="tw-disc-calc">
                <div class="tw-disc-tile" :class="{ 'has-diff': Number(detail.discrepancyAmount!.invoice) > 0 }">
                  <span>Selisih invoice</span>
                  <strong>{{ idr(detail.discrepancyAmount!.invoice) }}</strong>
                </div>
                <div class="tw-disc-tile" :class="{ 'has-diff': Number(detail.discrepancyAmount!.bank) > 0 }">
                  <span>Selisih mutasi</span>
                  <strong>{{ idr(detail.discrepancyAmount!.bank) }}</strong>
                </div>
                <div class="tw-disc-tile tw-disc-tile-total">
                  <span>Nominal selisih resmi</span>
                  <strong>{{ idr(detail.discrepancyAmount!.total) }}</strong>
                  <small>Otomatis, diambil yang terbesar</small>
                </div>
              </div>
              <label v-else class="tw-disc-field">Nominal selisih
                <span class="tw-money"><span>Rp</span><input :value="discForm.amount" type="text" inputmode="decimal" class="input" placeholder="0" required @input="discForm.amount = formatMoneyInput(($event.target as HTMLInputElement).value); ($event.target as HTMLInputElement).value = discForm.amount" /></span>
                <small class="tw-muted">Selisih ini tidak punya angka pembanding (Tunai atau faktur), isi nominalnya manual.</small>
              </label>
              <div class="tw-disc-send">
                <label class="tw-disc-field tw-grow">Penyebab
                  <input v-model="discForm.cause" type="text" class="input" maxlength="1000" placeholder="Contoh: transfer masuk 600.000, tercatat 650.000" required />
                </label>
                <button type="submit" class="pill-btn-danger" :disabled="busy || discForm.cause.trim().length < 5">Kirim ke Manajer Unit</button>
              </div>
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
          <div><span>Skema pembayaran</span><strong>{{ invDetailScheme }}</strong></div>
          <div><span>Skema pajak</span><strong>{{ invDetail.taxScheme || '-' }}</strong></div>
          <div class="wide"><span>Uraian kegiatan</span><strong>{{ invDetail.activityTitle || '-' }}</strong></div>
        </div>
        <table class="tw-table">
          <thead>
            <tr><th>Layanan</th><th class="num">Jumlah</th><th class="num">Satuan</th><th class="num">Harga satuan</th><th class="num">Total</th></tr>
          </thead>
          <tbody>
            <tr v-for="l in invDetail.lines || []" :key="l.id">
              <td>{{ l.description }}</td>
              <td class="num">{{ Number(l.quantity) }}</td>
              <td class="num">
                <template v-if="l.quantityUnit">
                  {{ l.quantityUnit }}<template v-if="Number(l.duration || 1) !== 1 || l.durationUnit"> &times; {{ Number(l.duration || 1) }} {{ l.durationUnit || '' }}</template>
                </template>
                <template v-else>
                  {{ Number(l.duration || 1) !== 1 ? `${Number(l.duration)} × ` : '' }}{{ l.durationUnit || '-' }}
                </template>
              </td>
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
        <div v-if="invDetailSchedule.length" class="tw-sched">
          <h4>Jadwal Pembayaran</h4>
          <table class="tw-table">
            <thead>
              <tr><th>Tahap</th><th>Jatuh tempo</th><th class="num">Nominal</th><th>Status</th></tr>
            </thead>
            <tbody>
              <tr v-for="it in invDetailSchedule" :key="it.id || it.seq">
                <td><strong>{{ it.label }}</strong></td>
                <td>{{ it.dueDate }}</td>
                <td class="num">{{ idr(it.amount) }}</td>
                <td>
                  <span class="tw-sched-state" :class="SCHEDULE_STATE[it.state]?.cls">{{ SCHEDULE_STATE[it.state]?.label || it.state }}</span>
                  <span v-if="it.receiptNumber" class="tw-sched-receipt mono">{{ it.receiptNumber }}</span>
                </td>
              </tr>
            </tbody>
            <tfoot>
              <tr><td colspan="2" class="num">Sudah dibayar</td><td class="num">{{ idr(invDetailPaid) }}</td><td></td></tr>
              <tr><td colspan="2" class="num"><strong>Sisa tagihan</strong></td><td class="num"><strong>{{ idr(Number(invDetail.totalAmount) - invDetailPaid) }}</strong></td><td></td></tr>
            </tfoot>
          </table>
        </div>
        <div class="tw-picker-actions">
          <button v-if="invDetail.invoiceProof || invDetail.proofFileName" type="button" class="btn btn-sm" @click="openInvoiceFile">Lihat file invoice</button>
          <button type="button" class="btn btn-sm btn-ghost" @click="invDetail = null">Tutup</button>
        </div>
      </div>
    </ModalDialog>
    <SideAlert :open="sideAlert.open" :title="sideAlert.title" :items="sideAlert.items" @close="sideAlert.open = false" />
  </section>
</template>

<style scoped>
.tw-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05); }
.tw-pad { margin: 0 20px 12px; }
.clean-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.clean-table th { text-align: left; padding: 10px 12px; color: #6b7280; background: #fafafa; font-size: 12px; font-weight: 500; border-top: 1px solid #e5e7eb; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.clean-table td { padding: 10px 12px; color: #111827; border-bottom: 1px solid #f3f4f6; vertical-align: middle; }
.clean-table tbody tr:hover td { background: rgba(249, 250, 251, 0.85); }
.col-num { text-align: right !important; white-space: nowrap; }
.nowrap { white-space: nowrap; }
.doc-stack { display: flex; flex-direction: column; gap: 2px; }
.doc-row { display: flex; align-items: baseline; gap: 6px; min-width: 0; font-size: 12.5px; }
.doc-row:empty { display: none; }
.doc-key { flex: 0 0 44px; font-size: 11px; color: #94a3b8; }
.doc-val { max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.status-sub { max-width: 170px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
.tag-pill[data-s='BELUM_LENGKAP'] { background: rgba(245, 158, 11, 0.14); color: #b45309; }
.tag-pill.ok { background: rgba(16, 185, 129, 0.12); color: #059669; }
.tag-pill.info { background: rgba(59, 130, 246, 0.12); color: #2563eb; }
.tag-pill.danger { background: rgba(239, 68, 68, 0.12); color: #dc2626; }
.tag-pill.warn-soft { background: rgba(245, 158, 11, 0.14); color: #d97706; }

.dropx-card-head { padding: 14px 18px 12px; display: flex; flex-direction: column; gap: 10px; }
.dropx-filter-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin: 0; }
.dropx-toolbar-left, .dropx-toolbar-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dropx-search-box { position: relative; display: flex; align-items: center; width: 290px; max-width: 100%; }
.dropx-search-box svg { position: absolute; left: 11px; color: #6b7280; pointer-events: none; }
.dropx-search-input { width: 100%; height: 36px; padding: 0 12px 0 34px; border-radius: 8px; border: 1px solid #e5e7eb; background: #fff; color: #111827; font-size: 13.5px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); outline: none; }
.dropx-search-input:focus, .pill-select:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.pill-select { height: 36px; background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 0 12px; font-size: 13.5px; color: #111827; outline: none; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.pill-select.compact { padding: 0 30px 0 11px; font-size: 13px; appearance: none; -webkit-appearance: none; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%236b7280' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E"); background-repeat: no-repeat; background-position: right 10px center; background-size: 14px 14px; cursor: pointer; }
.tw-money { position: relative; display: flex; align-items: center; }
.tw-money > span { position: absolute; left: 10px; font-size: 13px; color: #6b7280; pointer-events: none; }
.tw-money > .input { padding-left: 32px; width: 100%; font-variant-numeric: tabular-nums; }
.tw-range-sep { font-size: 12.5px; color: #6b7280; }
.dropx-pill-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.dx-filter-tab { height: 32px; padding: 0 12px; border: none; border-radius: 6px; background: transparent; color: #6b7280; font-size: 13px; font-weight: 500; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; transition: background 140ms ease, color 140ms ease; }
.dx-filter-tab:hover:not(.active) { background: #f3f4f6; color: #111827; }
.dx-filter-tab.active { background: #034693; color: #fff; }
.dx-count { font-size: 11.5px; font-weight: 500; padding: 1px 6px; border-radius: 9999px; background: #f3f4f6; color: #6b7280; }
.dx-filter-tab.active .dx-count { background: rgba(255, 255, 255, 0.22); color: #fff; }
.dx-dot { width: 6px; height: 6px; border-radius: 9999px; flex-shrink: 0; }
.dx-filter-tab.active .dx-dot { background: #fff; }
.dot-emerald { background: #10b981; }
.dot-blue { background: #3b82f6; }
.dot-amber { background: #f59e0b; }
.dot-red { background: #ef4444; }
.doc-link-btn { border: none; background: transparent; padding: 0; text-align: left; cursor: pointer; white-space: nowrap; color: #034693; font-size: 13.5px; text-underline-offset: 3px; }
.doc-link-btn:hover { color: #023470; text-decoration: underline; text-decoration-color: rgba(3, 70, 147, 0.38); }
.payer-line { display: flex; align-items: center; gap: 5px; min-width: 0; }
.payer-line strong { font-weight: 500; color: #111827; }
.payer-name-trim { max-width: 150px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.desc-single { max-width: 200px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.unit-mini-tag { display: inline-block; padding: 1px 7px; border-radius: 9999px; background: #f3f4f6; color: #4b5563; font-size: 11px; font-weight: 500; }
.adhoc-mini-tag { display: inline-block; padding: 1px 7px; border-radius: 9999px; background: #fef3c7; color: #92400e; font-size: 11px; font-weight: 600; }
.money { font-variant-numeric: tabular-nums; font-weight: 600; }
.text-pos { color: #059669; }
.mini-action-btn { border: 1px solid #e5e7eb; border-radius: 6px; padding: 3px 10px; height: 27px; font-size: 12px; font-weight: 500; background: #fff; color: #374151; cursor: pointer; white-space: nowrap; }
.mini-action-btn:hover { background: #f3f4f6; color: #111827; }
.mini-action-btn.navy { background: #034693; border-color: #034693; color: #fff; }
.mini-action-btn.navy:hover { background: #023470; }
.pill-btn-navy { height: 36px; padding: 0 14px; border: none; border-radius: 8px; background: #0b2144; color: #fff; font-size: 13.5px; font-weight: 500; cursor: pointer; white-space: nowrap; }
.pill-btn-navy:disabled, .pill-btn-soft:disabled { opacity: 0.6; cursor: not-allowed; }
.pill-btn-soft { height: 36px; padding: 0 14px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; color: #111827; font-size: 13.5px; font-weight: 500; cursor: pointer; }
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
.tw-picked > div.tw-adhoc-note { background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 8px 10px; }
.tw-adhoc-note small { font-size: 0.74rem; color: #92400e; }
.tw-picker-actions { display: flex; justify-content: flex-end; gap: 8px; }
.tw-preview-note { margin: 0; padding: 6px 10px; border-radius: 8px; background: #fffbeb; border: 1px solid #fde68a; color: #92400e; font-size: 0.78rem; }
.tw-inv-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); gap: 10px; }
.tw-inv-info { grid-template-columns: 1fr; align-content: start; }
.tw-calc { display: flex; flex-direction: column; gap: 6px; padding: 12px; border-radius: 10px; border: 1px solid #e2e8f0; background: #fff; }
.tw-calc-row { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; font-size: 0.82rem; color: #475569; }
.tw-calc-row span { display: flex; flex-direction: column; }
.tw-calc-row small { font-size: 0.7rem; color: #94a3b8; }
.tw-calc-row strong { font-size: 0.86rem; color: #0f172a; white-space: nowrap; }
.tw-calc-row strong.ok { color: #047857; }
.tw-calc-row strong.bad { color: #b91c1c; }
.tw-calc-total { padding-top: 6px; border-top: 1px dashed #e2e8f0; color: #0f172a; font-weight: 600; }
.tw-calc-sep { height: 4px; }
.tw-sched h4 { margin: 4px 0 6px; }
.tw-sched-state { display: inline-block; padding: 2px 8px; border-radius: 9999px; font-size: 0.72rem; font-weight: 650; }
.tw-sched-state.is-paid { background: #dcfce7; color: #166534; }
.tw-sched-state.is-process { background: #dbeafe; color: #1d4ed8; }
.tw-sched-state.is-open { background: #fef3c7; color: #92400e; }
.tw-sched-receipt { margin-left: 6px; font-size: 0.72rem; color: #64748b; }
@media (max-width: 720px) { .tw-inv-grid { grid-template-columns: 1fr; } }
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
.tw-inst-label { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; }
.tw-inst-mine { padding: 1px 8px; border-radius: 9999px; background: #dcfce7; color: #166534; font-size: 11px; font-weight: 650; }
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

/* Catat Selisih Resmi */
.tw-disc { display: flex; flex-direction: column; gap: 10px; }
.tw-disc-note { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border-radius: 10px; background: #f0f6ff; border: 1px solid #dbe7fb; color: #034693; }
.tw-disc-note svg { flex: none; margin-top: 2px; }
.tw-disc-note p { margin: 0; font-size: 0.8rem; line-height: 1.5; color: #334155; }
.tw-disc-note.danger { background: #fef2f2; border-color: #fecaca; color: #dc2626; }
.tw-disc-note.danger p { color: #7f1d1d; }
.tw-disc-card {
  --disc-accent: #d97706;
  --disc-soft: #fffbeb;
  display: flex; align-items: center; gap: 14px; padding: 14px 16px; border-radius: 12px;
  background: linear-gradient(90deg, var(--disc-soft) 0%, #ffffff 55%);
  border: 1px solid #e5e7eb; border-left: 4px solid var(--disc-accent);
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 4px 12px rgba(15, 23, 42, 0.04);
}
.tw-disc-card[data-s='DIKONFIRMASI_MU'] { --disc-accent: #034693; --disc-soft: #eff6ff; }
.tw-disc-card[data-s='DIKOREKSI'] { --disc-accent: #059669; --disc-soft: #ecfdf5; }
.tw-disc-card[data-s='BELUM_TERVERIFIKASI'] { --disc-accent: #dc2626; --disc-soft: #fef2f2; }
.tw-disc-icon { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 38px; height: 38px; border-radius: 10px; background: #fff; color: var(--disc-accent); border: 1px solid #e5e7eb; }
.tw-disc-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.tw-disc-top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.tw-disc-no { font-size: 0.84rem; font-weight: 500; color: #111827; }
.tw-disc-badge { display: inline-flex; align-items: center; gap: 5px; padding: 2px 9px; border-radius: 999px; font-size: 0.72rem; font-weight: 500; background: #fef3c7; color: #92400e; }
.tw-disc-badge::before { content: ''; width: 6px; height: 6px; border-radius: 999px; background: currentColor; }
.tw-disc-badge[data-s='DIKONFIRMASI_MU'] { background: #dbeafe; color: #1e40af; }
.tw-disc-badge[data-s='DIKOREKSI'] { background: #d1fae5; color: #065f46; }
.tw-disc-badge[data-s='BELUM_TERVERIFIKASI'] { background: #fee2e2; color: #991b1b; }
.tw-disc-cause { margin: 0; font-size: 0.82rem; color: #374151; overflow-wrap: anywhere; }
.tw-disc-meta { font-size: 0.74rem; color: #6b7280; }
.tw-disc-amount { flex: none; display: flex; flex-direction: column; align-items: flex-end; gap: 2px; padding: 0 6px; }
.tw-disc-amount span { font-size: 0.72rem; color: #6b7280; }
.tw-disc-amount strong { font-size: 1.05rem; font-weight: 700; letter-spacing: -0.02em; color: var(--disc-accent); font-variant-numeric: tabular-nums; white-space: nowrap; }
.tw-disc-open { flex: none; gap: 6px; }
.tw-disc-form { display: flex; flex-direction: column; gap: 12px; padding: 14px; border-radius: 12px; border: 1px solid #fecaca; border-left: 4px solid #dc2626; background: linear-gradient(90deg, #fef2f2 0%, #ffffff 45%); box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04); }
.tw-disc-calc { display: grid; grid-template-columns: 1fr 1fr 1.3fr; gap: 10px; }
.tw-disc-tile { display: flex; flex-direction: column; gap: 3px; padding: 10px 12px; border-radius: 10px; background: #fff; border: 1px solid #fee2e2; }
.tw-disc-tile.has-diff strong { color: #b91c1c; }
.tw-disc-tile span { font-size: 0.74rem; color: #6b7280; }
.tw-disc-tile strong { font-size: 0.95rem; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.tw-disc-tile small { font-size: 0.7rem; color: rgba(255, 255, 255, 0.75); }
.tw-disc-tile-total { background: linear-gradient(135deg, #991b1b 0%, #dc2626 100%); border-color: transparent; box-shadow: 0 6px 16px rgba(220, 38, 38, 0.25); }
.tw-disc-tile-total span { color: rgba(255, 255, 255, 0.8); }
.tw-disc-tile-total strong { color: #fff; font-size: 1.1rem; font-weight: 700; letter-spacing: -0.02em; }
.tw-disc-field { display: flex; flex-direction: column; gap: 4px; font-size: 0.78rem; color: #374151; }
.tw-disc-send { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px; }
@media (max-width: 680px) {
  .tw-disc-card { flex-wrap: wrap; }
  .tw-disc-amount { align-items: flex-start; padding: 0; }
  .tw-disc-calc { grid-template-columns: 1fr; }
}

/* Faktur Pajak */
.tw-fp { display: flex; flex-direction: column; gap: 10px; }
.tw-fp-empty { display: flex; align-items: center; gap: 10px; padding: 14px; border-radius: 12px; border: 1px dashed #cbd5e1; background: #f8fafc; color: #64748b; font-size: 0.82rem; }
.tw-fp-card { display: flex; flex-direction: column; gap: 14px; padding: 16px; border-radius: 12px; border: 1px solid #e5e7eb; background: #fff; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 4px 12px rgba(15, 23, 42, 0.03); }
.tw-fp-grid { display: grid; grid-template-columns: 1.4fr 1fr; gap: 14px 16px; }
.tw-fp-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.tw-fp-field .input { width: 100%; }
.tw-fp-label { font-size: 0.78rem; font-weight: 500; color: #374151; }
.tw-fp-hint { display: inline-flex; align-items: center; gap: 4px; font-size: 0.72rem; color: #94a3b8; }
.tw-fp-hint.ok { color: #047857; }
.tw-fp-hint.ok::before { content: '✓'; font-weight: 700; }
.tw-fp-hint.warn { color: #b45309; }
.tw-fp-req { font-style: normal; font-size: 0.68rem; font-weight: 600; padding: 1px 7px; border-radius: 999px; background: #fee2e2; color: #b91c1c; }
.tw-fp-req.done { background: #d1fae5; color: #047857; }
.tw-fp-span { grid-column: 1 / -1; }
.tw-fp-field > .tw-fp-label { display: flex; align-items: center; gap: 8px; }
.tw-fp-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-top: 12px; border-top: 1px solid #f1f5f9; }
.tw-fp-foot .pill-btn-navy { margin-left: auto; }
.tw-fp-saved { font-size: 0.76rem; color: #047857; background: #ecfdf5; border: 1px solid #a7f3d0; padding: 3px 10px; border-radius: 999px; }
.tw-fp-view { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px 16px; }
.tw-fp-view > div { display: flex; flex-direction: column; gap: 2px; }
.tw-fp-view span { font-size: 0.74rem; color: #64748b; }
.tw-fp-view strong { font-size: 0.86rem; color: #0f172a; }
.pill-btn-danger { height: 36px; padding: 0 14px; border: none; border-radius: 8px; background: #dc2626; color: #fff; font-size: 13.5px; font-weight: 500; cursor: pointer; white-space: nowrap; }
.pill-btn-danger:hover:not(:disabled) { background: #b91c1c; }
.pill-btn-danger:disabled { opacity: 0.55; cursor: not-allowed; }
@media (max-width: 680px) {
  .tw-fp-grid, .tw-fp-view { grid-template-columns: 1fr; }
}
.tw-bp-note { margin: 0; font-size: 0.82rem; line-height: 1.5; color: #334155; }
</style>
