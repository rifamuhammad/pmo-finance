<script setup lang="ts">
/**
 * FIN-71 (CR-13) City Ledger: pencatatan pemakaian layanan oleh Satker UT.
 * Staf Unit mencatat pemakaian (tanpa harus ada uang masuk) lalu Kirim. Bendahara Catat sebagai piutang internal
 * atau Kembalikan, lalu menyelesaikan per Satker lewat Transfer (mutasi bank) atau Potong Anggaran, atau menandai
 * Tidak Dibayar (tetap piutang internal). Rekap per Satker menampilkan saldo dan umurnya.
 */
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import Select from 'primevue/select';
import { apiFetch } from '../services/api';
import { useAuthStore } from '../stores/auth';
import ModalDialog from '../components/ModalDialog.vue';
import LampiranPanel from '../components/LampiranPanel.vue';
import AlertBanner from '../components/AlertBanner.vue';
import CurrencyInput from '../components/CurrencyInput.vue';
import SideAlert from '../components/SideAlert.vue';

interface Entry {
  id: string;
  docNumber: string;
  businessUnitId: string;
  businessUnit: { id: string; code: string; name: string } | null;
  customerId: string;
  customer: { id: string; code: string; name: string };
  usageDate: string;
  activityTitle: string;
  productServiceId: string | null;
  productService: { id: string; sku: string; name: string } | null;
  description: string;
  quantity: number;
  unitLabel: string | null;
  unitPrice: number;
  taxScheme: string;
  taxInclusive: boolean;
  nilaiJual: number;
  ppnAmount: number;
  pb1Amount: number;
  pph42Amount: number;
  pph23Rate15Amount: number;
  pph21Amount: number;
  totalAmount: number;
  notes: string | null;
  status: 'DRAFT' | 'DIKIRIM' | 'TERCATAT';
  returnReason: string | null;
  recordedByName: string | null;
  recordedAt: string | null;
  settlementStatus: 'BELUM' | 'TIDAK_DIBAYAR' | 'DISELESAIKAN';
  settlement: { id: string; docNumber: string; method: string; methodLabel: string; settlementDate: string; referenceNo: string | null; amount: number } | null;
  unpaidNote: string | null;
  unpaidMarkedByName: string | null;
  createdByName: string;
  createdAt: string;
  documentCount: number;
}
interface Service {
  id: string;
  sku: string;
  name: string;
  unit: string;
  unitPrice: number;
  taxScheme: string;
  taxInclusive: boolean;
}
interface BankCandidate {
  id: string;
  transactionDate: string;
  description: string;
  referenceNo: string;
  amount: number;
  bankAccountCode: string;
}
interface SatkerRow {
  customerId: string;
  code: string;
  name: string;
  count: number;
  recorded: string;
  transfer: string;
  budgetCut: string;
  unpaid: string;
  balance: string;
  aging: Record<'d0_30' | 'd31_60' | 'd61_90' | 'd90', string>;
}

const auth = useAuthStore();
const route = useRoute();
const isStaff = computed(() => auth.hasPermission('revenue:create'));
const isTreasurer = computed(() => auth.hasPermission('revenue:finalize'));
const unitScoped = computed(() => Boolean(auth.user?.businessUnitId) && ['STAFF_UNIT', 'UNIT_MANAGER'].includes(auth.user?.roleCode || ''));

const idr = (v: string | number) => new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(Number(v || 0));
const dateId = (iso: string | null) => (iso ? new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' }) : '-');
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const unitShort = (code?: string | null) => String(code || '').replace(/^BU-/, '');

const view = ref<'catatan' | 'rekap'>('catatan');
const items = ref<Entry[]>([]);
const loading = ref(false);
const busy = ref(false);
const errorMsg = ref('');
const infoMsg = ref('');
const sideAlert = ref<{ open: boolean; title: string; items: string[] }>({ open: false, title: '', items: [] });
function warn(title: string, list: string[]) {
  sideAlert.value = { open: true, title, items: list };
}

// ---------------------------------------------------------------------------
// Daftar
// ---------------------------------------------------------------------------
type Tab = '' | 'DRAFT' | 'DIKIRIM' | 'BELUM' | 'TIDAK_DIBAYAR' | 'DISELESAIKAN';
const tab = ref<Tab>('');
const searchQuery = ref('');
const unitFilter = ref('');
const satkerFilter = ref('');

function tabOf(e: Entry): Tab {
  if (e.status === 'DRAFT') return 'DRAFT';
  if (e.status === 'DIKIRIM') return 'DIKIRIM';
  return e.settlementStatus;
}
const TABS = computed(() =>
  [
    { key: 'DRAFT' as Tab, label: 'Draft', dot: 'dot-gray', show: unitScoped.value },
    { key: 'DIKIRIM' as Tab, label: 'Menunggu Bendahara', dot: 'dot-amber', show: true },
    { key: 'BELUM' as Tab, label: 'Belum Diselesaikan', dot: 'dot-blue', show: true },
    { key: 'TIDAK_DIBAYAR' as Tab, label: 'Tidak Dibayar', dot: 'dot-red', show: true },
    { key: 'DISELESAIKAN' as Tab, label: 'Diselesaikan', dot: 'dot-green', show: true },
  ].filter((t) => t.show)
);
const STATUS_LABEL: Record<Tab, string> = {
  '': 'Semua',
  DRAFT: 'Draft',
  DIKIRIM: 'Menunggu Bendahara',
  BELUM: 'Belum Diselesaikan',
  TIDAK_DIBAYAR: 'Tidak Dibayar',
  DISELESAIKAN: 'Diselesaikan',
};

const filtered = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return items.value.filter((e) => {
    if (unitFilter.value && e.businessUnitId !== unitFilter.value) return false;
    if (satkerFilter.value && e.customerId !== satkerFilter.value) return false;
    if (!q) return true;
    return [e.docNumber, e.customer.name, e.activityTitle, e.description, e.productService?.name || '', e.settlement?.docNumber || '']
      .join(' ')
      .toLowerCase()
      .includes(q);
  });
});
const visible = computed(() => (tab.value ? filtered.value.filter((e) => tabOf(e) === tab.value) : filtered.value));
const tabCounts = computed(() => {
  const c: Record<string, number> = { all: filtered.value.length };
  for (const e of filtered.value) c[tabOf(e)] = (c[tabOf(e)] ?? 0) + 1;
  return c;
});
const kpi = computed(() => {
  let waitN = 0, waitAmt = 0, openN = 0, openAmt = 0, unpaidN = 0, unpaidAmt = 0, doneN = 0, doneAmt = 0;
  for (const e of items.value) {
    const t = tabOf(e);
    if (t === 'DIKIRIM') { waitN++; waitAmt += e.totalAmount; }
    if (t === 'BELUM' || t === 'TIDAK_DIBAYAR') { openN++; openAmt += e.totalAmount; }
    if (t === 'TIDAK_DIBAYAR') { unpaidN++; unpaidAmt += e.totalAmount; }
    if (t === 'DISELESAIKAN') { doneN++; doneAmt += e.totalAmount; }
  }
  return { waitN, waitAmt, openN, openAmt, unpaidN, unpaidAmt, doneN, doneAmt };
});
const unitOptions = computed(() => {
  const m = new Map<string, string>();
  for (const e of items.value) if (e.businessUnit) m.set(e.businessUnit.id, e.businessUnit.code);
  return [...m.entries()].map(([id, code]) => ({ id, code }));
});
const satkerOptions = computed(() => {
  const m = new Map<string, string>();
  for (const e of items.value) m.set(e.customerId, e.customer.name);
  return [...m.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
});

async function load() {
  loading.value = true;
  try {
    items.value = (await apiFetch<Entry[]>('/revenue/city-ledger')).data;
  } catch (err: any) {
    items.value = [];
    errorMsg.value = err.message || 'Gagal memuat City Ledger.';
  } finally {
    loading.value = false;
  }
}

// ---------------------------------------------------------------------------
// Rekap per Satker
// ---------------------------------------------------------------------------
const summary = ref<{ satkers: SatkerRow[]; totals: Record<string, string> } | null>(null);
async function loadSummary() {
  try {
    const qs = unitFilter.value ? `?businessUnitId=${unitFilter.value}` : '';
    summary.value = (await apiFetch<{ satkers: SatkerRow[]; totals: Record<string, string> }>(`/revenue/city-ledger/summary${qs}`)).data;
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal memuat rekap per Satker.';
  }
}
watch([view, unitFilter], () => {
  if (view.value === 'rekap') loadSummary();
});
function openSatker(row: SatkerRow) {
  satkerFilter.value = row.customerId;
  tab.value = '';
  view.value = 'catatan';
}

// ---------------------------------------------------------------------------
// Form catat pemakaian (Staf Unit)
// ---------------------------------------------------------------------------
const formOpen = ref(false);
const editingId = ref<string | null>(null);
const satkers = ref<Array<{ id: string; code: string; name: string }>>([]);
const services = ref<Service[]>([]);
const emptyForm = () => ({
  satkerMode: 'MASTER' as 'MASTER' | 'BARU',
  customerId: '',
  newSatkerName: '',
  usageDate: today(),
  activityTitle: '',
  productServiceId: '',
  description: '',
  quantity: 1,
  unitLabel: '',
  unitPrice: 0 as number | null,
  notes: '',
});
const form = ref(emptyForm());

async function loadOptions() {
  const res = await apiFetch<{ satkers: typeof satkers.value; services: Service[] }>('/revenue/city-ledger/options');
  satkers.value = res.data.satkers;
  services.value = res.data.services;
}
const selectedService = computed(() => services.value.find((s) => s.id === form.value.productServiceId) || null);
function onServiceChange() {
  const s = selectedService.value;
  if (!s) return;
  if (!form.value.unitPrice) form.value.unitPrice = s.unitPrice;
  if (!form.value.description.trim()) form.value.description = s.name;
  if (!form.value.unitLabel) form.value.unitLabel = String(s.unit || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
}

/** Pratinjau pajak sama dengan mesin pajak server untuk profil INTERNAL_UT (tidak ada potongan pelanggan). */
function taxPreview(amount: number, scheme: string, incl: boolean) {
  const r = Math.round;
  let bruto = 0, nilaiJual = 0, ppn = 0, pb1 = 0, pph = 0;
  if (scheme === 'BEBAS_PAJAK') {
    bruto = r(amount);
    nilaiJual = bruto;
  } else if (scheme === 'PPH21_5') {
    bruto = r(amount);
    nilaiJual = bruto;
    pph = r(0.05 * bruto);
  } else if (scheme === 'PB1_10') {
    if (incl) {
      bruto = r(amount);
      nilaiJual = r((10 / 11) * bruto);
      pb1 = r(0.1 * nilaiJual);
    } else {
      nilaiJual = r(amount);
      pb1 = r(0.1 * nilaiJual);
      bruto = nilaiJual + pb1;
    }
  } else {
    if (incl) {
      bruto = r(amount);
      nilaiJual = r((100 / 111) * bruto);
      ppn = r(0.12 * r((11 / 12) * nilaiJual));
    } else {
      nilaiJual = r(amount);
      ppn = r(0.12 * r((11 / 12) * nilaiJual));
      bruto = nilaiJual + ppn;
    }
    if (scheme === 'PPN12_PPH4_2') pph = r(0.1 * nilaiJual);
    if (scheme === 'PPN12_PPH23_15') pph = r(0.15 * nilaiJual);
  }
  return { bruto, nilaiJual, ppn, pb1, pph };
}
const formPreview = computed(() => {
  const s = selectedService.value;
  const amount = Number(form.value.quantity || 0) * Number(form.value.unitPrice || 0);
  if (!s || amount <= 0) return null;
  return taxPreview(amount, s.taxScheme, s.taxInclusive !== false);
});

async function openCreate() {
  editingId.value = null;
  form.value = emptyForm();
  formOpen.value = true;
  try {
    await loadOptions();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal memuat pilihan Satker dan layanan.';
  }
}
async function openEdit(e: Entry) {
  detail.value = null;
  editingId.value = e.id;
  form.value = {
    satkerMode: 'MASTER',
    customerId: e.customerId,
    newSatkerName: '',
    usageDate: e.usageDate,
    activityTitle: e.activityTitle,
    productServiceId: e.productServiceId || '',
    description: e.description,
    quantity: e.quantity,
    unitLabel: e.unitLabel || '',
    unitPrice: e.unitPrice,
    notes: e.notes || '',
  };
  formOpen.value = true;
  await loadOptions();
}

function formProblems(): string[] {
  const f = form.value;
  const out: string[] = [];
  if (f.satkerMode === 'MASTER' && !f.customerId) out.push('Pilih Satker UT dari master, atau pilih Satker baru.');
  if (f.satkerMode === 'BARU' && f.newSatkerName.trim().length < 3) out.push('Nama Satker baru minimal 3 huruf.');
  if (!f.usageDate) out.push('Isi tanggal pemakaian.');
  if (f.activityTitle.trim().length < 3) out.push('Nama kegiatan minimal 3 huruf.');
  if (!f.productServiceId) out.push('Pilih layanan dari Master Tarif.');
  if (f.description.trim().length < 2) out.push('Uraian minimal 2 huruf.');
  if (!Number.isInteger(Number(f.quantity)) || Number(f.quantity) < 1) out.push('Jumlah harus bilangan bulat minimal 1.');
  if (f.unitLabel && !/^[A-Za-z]{1,3}$/.test(f.unitLabel.trim())) out.push('Satuan diisi 1 sampai 3 huruf, mis. PAX atau JAM.');
  if (!(Number(f.unitPrice) > 0)) out.push('Harga satuan belum diisi.');
  return out;
}

async function saveForm() {
  const problems = formProblems();
  if (problems.length) return warn('Catatan belum bisa disimpan', problems);
  sideAlert.value.open = false;
  const f = form.value;
  const body = {
    ...(f.satkerMode === 'MASTER' ? { customerId: f.customerId } : { newSatkerName: f.newSatkerName.trim() }),
    usageDate: f.usageDate,
    activityTitle: f.activityTitle.trim(),
    productServiceId: f.productServiceId,
    description: f.description.trim(),
    quantity: Number(f.quantity),
    ...(f.unitLabel.trim() ? { unitLabel: f.unitLabel.trim().toUpperCase() } : {}),
    unitPrice: Number(f.unitPrice),
    notes: f.notes.trim() || null,
  };
  busy.value = true;
  try {
    const res = editingId.value
      ? await apiFetch<Entry>(`/revenue/city-ledger/${editingId.value}`, { method: 'PUT', body: JSON.stringify(body) })
      : await apiFetch<Entry>('/revenue/city-ledger', { method: 'POST', body: JSON.stringify(body) });
    formOpen.value = false;
    infoMsg.value = `${res.data.docNumber} tersimpan sebagai Draft. Lampirkan dokumen dasar bila ada, lalu Kirim ke Bendahara.`;
    await load();
    detail.value = items.value.find((x) => x.id === res.data.id) || res.data;
  } catch (err: any) {
    warn('Catatan gagal disimpan', [err.message || 'Terjadi kesalahan.']);
  } finally {
    busy.value = false;
  }
}

// ---------------------------------------------------------------------------
// Detail dan aksi
// ---------------------------------------------------------------------------
const detail = ref<Entry | null>(null);
const returnReason = ref('');
const unpaidNote = ref('');
const actionMode = ref<'' | 'return' | 'unpaid'>('');
watch(detail, () => {
  returnReason.value = '';
  unpaidNote.value = '';
  actionMode.value = '';
});

async function act(path: string, body: Record<string, unknown> | null, okMsg: string) {
  if (!detail.value) return;
  busy.value = true;
  try {
    const res = await apiFetch<Entry>(`/revenue/city-ledger/${detail.value.id}/${path}`, { method: 'POST', body: body ? JSON.stringify(body) : undefined });
    infoMsg.value = okMsg.replace('{no}', res.data.docNumber);
    await load();
    detail.value = null;
  } catch (err: any) {
    warn('Aksi gagal', [err.message || 'Terjadi kesalahan.']);
  } finally {
    busy.value = false;
  }
}
const submitEntry = () => act('submit', null, '{no} terkirim ke Bendahara.');
const recordEntry = () => act('record', null, '{no} dicatat sebagai piutang internal Satker.');
function returnEntry() {
  if (returnReason.value.trim().length < 5) return warn('Belum bisa dikembalikan', ['Isi alasan dikembalikan minimal 5 huruf.']);
  act('return', { reason: returnReason.value.trim() }, '{no} dikembalikan ke Staf Unit.');
}
function markUnpaid() {
  if (unpaidNote.value.trim().length < 5) return warn('Belum bisa ditandai Tidak Dibayar', ['Isi keterangan minimal 5 huruf, mis. Satker tidak menganggarkan kegiatan ini.']);
  act('unpaid', { note: unpaidNote.value.trim() }, '{no} ditandai Tidak Dibayar dan tetap tercatat sebagai piutang internal.');
}
async function deleteEntry() {
  if (!detail.value || !window.confirm(`Hapus Draft ${detail.value.docNumber}?`)) return;
  busy.value = true;
  try {
    await apiFetch(`/revenue/city-ledger/${detail.value.id}`, { method: 'DELETE' });
    infoMsg.value = `Draft ${detail.value.docNumber} dihapus.`;
    detail.value = null;
    await load();
  } catch (err: any) {
    warn('Gagal menghapus', [err.message || 'Terjadi kesalahan.']);
  } finally {
    busy.value = false;
  }
}
const canEditDocs = computed(() => {
  const e = detail.value;
  if (!e) return false;
  if (isStaff.value) return e.status === 'DRAFT';
  if (isTreasurer.value) return e.settlementStatus !== 'DISELESAIKAN';
  return false;
});

// ---------------------------------------------------------------------------
// Penyelesaian (Bendahara)
// ---------------------------------------------------------------------------
const selected = ref<string[]>([]);
const settleable = (e: Entry) => e.status === 'TERCATAT' && e.settlementStatus !== 'DISELESAIKAN';
const selectedEntries = computed(() => items.value.filter((e) => selected.value.includes(e.id)));
const selectedTotal = computed(() => selectedEntries.value.reduce((s, e) => s + e.totalAmount, 0));
function toggleSelect(e: Entry) {
  selected.value = selected.value.includes(e.id) ? selected.value.filter((x) => x !== e.id) : [...selected.value, e.id];
}

const settleOpen = ref(false);
const bankCandidates = ref<BankCandidate[]>([]);
const settleForm = ref({ method: 'TRANSFER' as 'TRANSFER' | 'POTONG_ANGGARAN', settlementDate: today(), bankStatementLineId: '', referenceNo: '', notes: '' });
const bankOptions = computed(() =>
  [...bankCandidates.value]
    .sort((a, b) => Number(b.amount === selectedTotal.value) - Number(a.amount === selectedTotal.value))
    .map((c) => ({
      ...c,
      optionLabel: `${c.referenceNo} · ${idr(c.amount)}`,
      searchText: `${c.referenceNo} ${c.description} ${c.transactionDate} ${Math.round(c.amount)}`,
      exact: c.amount === selectedTotal.value,
    }))
);
const pickedBank = computed(() => bankCandidates.value.find((c) => c.id === settleForm.value.bankStatementLineId) || null);

async function openSettle(entries?: Entry[]) {
  if (entries) selected.value = entries.map((e) => e.id);
  const list = selectedEntries.value;
  const problems: string[] = [];
  if (!list.length) problems.push('Centang catatan yang mau diselesaikan.');
  if (new Set(list.map((e) => e.customerId)).size > 1) problems.push('Satu penyelesaian hanya untuk catatan dari Satker yang sama.');
  if (list.some((e) => !settleable(e))) problems.push('Hanya catatan yang sudah dicatat dan belum diselesaikan yang bisa dipilih.');
  if (problems.length) return warn('Belum bisa diselesaikan', problems);
  detail.value = null;
  settleForm.value = { method: 'TRANSFER', settlementDate: today(), bankStatementLineId: '', referenceNo: '', notes: '' };
  settleOpen.value = true;
  try {
    bankCandidates.value = (await apiFetch<BankCandidate[]>('/revenue/city-ledger/bank-candidates')).data;
  } catch {
    bankCandidates.value = [];
  }
}

async function saveSettle() {
  const f = settleForm.value;
  const problems: string[] = [];
  if (!f.settlementDate) problems.push('Isi tanggal penyelesaian.');
  if (f.method === 'TRANSFER') {
    if (!bankCandidates.value.length) problems.push('Belum ada mutasi bank masuk yang bisa dipakai. Upload dulu rekening koran di menu Mutasi Bank.');
    else if (!pickedBank.value) problems.push('Pilih mutasi bank transfer dari Satker.');
    else if (pickedBank.value.amount !== selectedTotal.value)
      problems.push(`Nominal mutasi ${idr(pickedBank.value.amount)} harus sama dengan total catatan terpilih ${idr(selectedTotal.value)}.`);
  } else if (f.referenceNo.trim().length < 3) {
    problems.push('Isi nomor dokumen Potong Anggaran (SPM / nota dinas), minimal 3 karakter.');
  }
  if (problems.length) return warn('Penyelesaian belum bisa disimpan', problems);
  busy.value = true;
  try {
    const res = await apiFetch<{ docNumber: string }>('/revenue/city-ledger/settlements', {
      method: 'POST',
      body: JSON.stringify({
        entryIds: selected.value,
        method: f.method,
        settlementDate: f.settlementDate,
        ...(f.method === 'TRANSFER' ? { bankStatementLineId: f.bankStatementLineId } : { referenceNo: f.referenceNo.trim() }),
        ...(f.notes.trim() ? { notes: f.notes.trim() } : {}),
      }),
    });
    settleOpen.value = false;
    infoMsg.value = `Penyelesaian ${res.data.docNumber} tersimpan untuk ${selected.value.length} catatan (${idr(selectedTotal.value)}).`;
    selected.value = [];
    await load();
  } catch (err: any) {
    warn('Penyelesaian gagal', [err.message || 'Terjadi kesalahan.']);
  } finally {
    busy.value = false;
  }
}

function applyQuery() {
  const no = String(route.query.no || '');
  if (no) {
    searchQuery.value = no;
    tab.value = '';
    view.value = 'catatan';
  }
}
watch(() => route.query.no, applyQuery);
onMounted(async () => {
  applyQuery();
  await load();
});
</script>

<template>
  <div class="cl-page">
    <header class="cl-head">
      <div>
        <h1>City Ledger Internal UT</h1>
        <p>
          Pemakaian layanan oleh Satker UT yang dibayar belakangan. Staf Unit mencatat pemakaian, Bendahara mencatatnya sebagai piutang internal,
          lalu menyelesaikannya lewat Transfer atau Potong Anggaran. Yang tidak dibayar tetap tercatat sebagai piutang internal.
        </p>
      </div>
      <button v-if="isStaff" type="button" class="cl-btn-navy" @click="openCreate">+ Catat Pemakaian</button>
    </header>

    <AlertBanner v-if="errorMsg" variant="danger" title="Perhatian" :message="errorMsg" @dismiss="errorMsg = ''" />
    <AlertBanner v-if="infoMsg" variant="success" title="Berhasil" :message="infoMsg" @dismiss="infoMsg = ''" />

    <section class="cl-kpis">
      <article class="cl-kpi kpi-amber">
        <span class="cl-kpi-label">Menunggu Bendahara</span>
        <strong>{{ kpi.waitN }}</strong>
        <span class="cl-kpi-foot">{{ idr(kpi.waitAmt) }}</span>
      </article>
      <article class="cl-kpi kpi-blue">
        <span class="cl-kpi-label">Saldo piutang internal</span>
        <strong>{{ idr(kpi.openAmt) }}</strong>
        <span class="cl-kpi-foot">{{ kpi.openN }} catatan belum diselesaikan</span>
      </article>
      <article class="cl-kpi kpi-red">
        <span class="cl-kpi-label">Tidak Dibayar</span>
        <strong>{{ idr(kpi.unpaidAmt) }}</strong>
        <span class="cl-kpi-foot">{{ kpi.unpaidN }} catatan, tetap piutang</span>
      </article>
      <article class="cl-kpi kpi-green">
        <span class="cl-kpi-label">Diselesaikan</span>
        <strong>{{ idr(kpi.doneAmt) }}</strong>
        <span class="cl-kpi-foot">{{ kpi.doneN }} catatan, masuk realisasi</span>
      </article>
    </section>

    <section class="cl-card">
      <div class="cl-card-head">
        <div class="cl-views" role="group" aria-label="Tampilan">
          <button type="button" :class="{ on: view === 'catatan' }" @click="view = 'catatan'">Catatan</button>
          <button type="button" :class="{ on: view === 'rekap' }" @click="view = 'rekap'">Rekap per Satker</button>
        </div>
        <div class="cl-toolbar">
          <div v-if="view === 'catatan'" class="cl-search">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8" /><path d="m21 21-4.35-4.35" /></svg>
            <input v-model="searchQuery" type="search" placeholder="Cari nomor, Satker, kegiatan, layanan..." />
          </div>
          <select v-if="!unitScoped && unitOptions.length > 1" v-model="unitFilter" class="cl-select" aria-label="Filter unit">
            <option value="">Semua Unit</option>
            <option v-for="u in unitOptions" :key="u.id" :value="u.id">Unit {{ unitShort(u.code) }}</option>
          </select>
          <select v-if="view === 'catatan' && satkerOptions.length > 1" v-model="satkerFilter" class="cl-select" aria-label="Filter Satker">
            <option value="">Semua Satker</option>
            <option v-for="s in satkerOptions" :key="s.id" :value="s.id">{{ s.name }}</option>
          </select>
        </div>
        <div v-if="view === 'catatan'" class="cl-tabs" role="group" aria-label="Filter status">
          <button type="button" class="cl-tab" :class="{ active: !tab }" @click="tab = ''">Semua <span class="cl-count">{{ tabCounts.all }}</span></button>
          <button v-for="t in TABS" :key="t.key" type="button" class="cl-tab" :class="{ active: tab === t.key }" @click="tab = t.key">
            <span class="cl-dot" :class="t.dot"></span>{{ t.label }} <span class="cl-count">{{ tabCounts[t.key] || 0 }}</span>
          </button>
        </div>
      </div>

      <template v-if="view === 'catatan'">
        <div v-if="isTreasurer && selected.length" class="cl-selbar">
          <span>
            <strong>{{ selected.length }}</strong> catatan dipilih · {{ idr(selectedTotal) }}
            <template v-if="new Set(selectedEntries.map((e) => e.customerId)).size === 1"> · {{ selectedEntries[0]?.customer.name }}</template>
          </span>
          <div>
            <button type="button" class="cl-btn-soft" @click="selected = []">Batal pilih</button>
            <button type="button" class="cl-btn-navy" @click="openSettle()">Selesaikan</button>
          </div>
        </div>
        <div class="cl-table-wrap">
          <table class="cl-table">
            <thead>
              <tr>
                <th v-if="isTreasurer" class="cl-chk"></th>
                <th>No. Catatan</th>
                <th>Satker</th>
                <th>Kegiatan / Layanan</th>
                <th>Unit</th>
                <th>Tgl Pakai</th>
                <th class="num">Tagihan</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="loading"><td :colspan="isTreasurer ? 8 : 7" class="cl-empty">Memuat City Ledger...</td></tr>
              <tr v-else-if="!visible.length">
                <td :colspan="isTreasurer ? 8 : 7" class="cl-empty">
                  {{ items.length ? 'Tidak ada catatan yang cocok dengan filter.' : 'Belum ada pemakaian internal yang dicatat.' }}
                </td>
              </tr>
              <tr v-for="e in visible" v-else :key="e.id" :class="{ picked: selected.includes(e.id) }">
                <td v-if="isTreasurer" class="cl-chk">
                  <input v-if="settleable(e)" type="checkbox" :checked="selected.includes(e.id)" :aria-label="`Pilih ${e.docNumber}`" @change="toggleSelect(e)" />
                </td>
                <td><button type="button" class="cl-doc-link" @click="detail = e">{{ e.docNumber }}</button></td>
                <td>
                  <div class="cl-strong">{{ e.customer.name }}</div>
                  <div class="cl-sub">{{ e.customer.code }}</div>
                </td>
                <td>
                  <div class="cl-strong">{{ e.activityTitle }}</div>
                  <div class="cl-sub">{{ e.productService?.name || e.description }} · {{ e.quantity }} {{ e.unitLabel || '' }}</div>
                </td>
                <td><span class="cl-unit">{{ unitShort(e.businessUnit?.code) }}</span></td>
                <td class="nowrap">{{ dateId(e.usageDate) }}</td>
                <td class="num"><strong>{{ idr(e.totalAmount) }}</strong></td>
                <td>
                  <span class="cl-status" :data-s="tabOf(e)"><span class="cl-status-dot"></span>{{ STATUS_LABEL[tabOf(e)] }}</span>
                  <div v-if="e.settlement" class="cl-sub">{{ e.settlement.methodLabel }} · {{ dateId(e.settlement.settlementDate) }}</div>
                  <div v-else-if="e.status === 'DRAFT' && e.returnReason" class="cl-sub cl-warn-text">Dikembalikan Bendahara</div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>

      <div v-else class="cl-table-wrap">
        <table class="cl-table">
          <thead>
            <tr>
              <th>Satker</th>
              <th class="num">Catatan</th>
              <th class="num">Tercatat</th>
              <th class="num">Transfer</th>
              <th class="num">Potong Anggaran</th>
              <th class="num">Tidak Dibayar</th>
              <th class="num">Saldo</th>
              <th class="num">0-30 hr</th>
              <th class="num">31-60 hr</th>
              <th class="num">61-90 hr</th>
              <th class="num">&gt; 90 hr</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!summary"><td colspan="11" class="cl-empty">Memuat rekap...</td></tr>
            <tr v-else-if="!summary.satkers.length"><td colspan="11" class="cl-empty">Belum ada catatan yang dicatat Bendahara.</td></tr>
            <template v-else>
              <tr v-for="s in summary.satkers" :key="s.customerId">
                <td><button type="button" class="cl-doc-link plain" @click="openSatker(s)">{{ s.name }}</button><div class="cl-sub">{{ s.code }}</div></td>
                <td class="num">{{ s.count }}</td>
                <td class="num">{{ idr(s.recorded) }}</td>
                <td class="num">{{ idr(s.transfer) }}</td>
                <td class="num">{{ idr(s.budgetCut) }}</td>
                <td class="num" :class="{ 'cl-bad': Number(s.unpaid) > 0 }">{{ idr(s.unpaid) }}</td>
                <td class="num"><strong>{{ idr(s.balance) }}</strong></td>
                <td class="num">{{ idr(s.aging.d0_30) }}</td>
                <td class="num">{{ idr(s.aging.d31_60) }}</td>
                <td class="num">{{ idr(s.aging.d61_90) }}</td>
                <td class="num" :class="{ 'cl-bad': Number(s.aging.d90) > 0 }">{{ idr(s.aging.d90) }}</td>
              </tr>
              <tr class="cl-total">
                <td>Total</td>
                <td class="num">{{ summary.satkers.reduce((n, s) => n + s.count, 0) }}</td>
                <td class="num">{{ idr(summary.totals.recorded) }}</td>
                <td class="num">{{ idr(summary.totals.transfer) }}</td>
                <td class="num">{{ idr(summary.totals.budgetCut) }}</td>
                <td class="num">{{ idr(summary.totals.unpaid) }}</td>
                <td class="num">{{ idr(summary.totals.balance) }}</td>
                <td colspan="4"></td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </section>

    <!-- Form catat pemakaian -->
    <ModalDialog :open="formOpen" :title="editingId ? 'Ubah Catatan Pemakaian' : 'Catat Pemakaian Internal UT'" maxWidth="760px" @close="formOpen = false">
      <form class="cl-form" novalidate @submit.prevent="saveForm">
        <div class="cl-grid">
          <div class="cl-field span2">
            <label>
              Satker UT <span class="req">*</span>
              <button type="button" class="cl-link-mini" @click="form.satkerMode = form.satkerMode === 'MASTER' ? 'BARU' : 'MASTER'">
                {{ form.satkerMode === 'MASTER' ? 'Satker baru' : 'Pilih dari master' }}
              </button>
            </label>
            <Select
              v-if="form.satkerMode === 'MASTER'"
              v-model="form.customerId"
              :options="satkers"
              optionLabel="name"
              optionValue="id"
              filter
              filterPlaceholder="Cari Satker..."
              emptyMessage="Belum ada Satker Internal UT di master. Pilih Satker baru."
              placeholder="Pilih Satker UT..."
              class="poital-pv-select"
            />
            <input v-else v-model="form.newSatkerName" type="text" class="input" maxlength="200" placeholder="Nama Satker, mis. Biro Umum UT" />
          </div>
          <div class="cl-field">
            <label>Tanggal Pemakaian <span class="req">*</span></label>
            <input v-model="form.usageDate" type="date" class="input" />
          </div>
          <div class="cl-field span3">
            <label>Nama Kegiatan <span class="req">*</span></label>
            <input v-model="form.activityTitle" type="text" class="input" maxlength="200" placeholder="Contoh: Konsumsi Rapat Kerja Biro Umum" />
          </div>
          <div class="cl-field span2">
            <label>Layanan <span class="req">*</span></label>
            <Select
              v-model="form.productServiceId"
              :options="services"
              optionLabel="name"
              optionValue="id"
              filter
              filterPlaceholder="Cari layanan..."
              emptyMessage="Belum ada layanan aktif di Master Tarif unit ini."
              placeholder="Pilih layanan dari Master Tarif..."
              class="poital-pv-select"
              @change="onServiceChange"
            />
          </div>
          <div class="cl-field">
            <label>Uraian <span class="req">*</span></label>
            <input v-model="form.description" type="text" class="input" maxlength="300" placeholder="Uraian pemakaian" />
          </div>
          <div class="cl-field">
            <label>Jumlah <span class="req">*</span></label>
            <input v-model.number="form.quantity" type="number" min="1" step="1" class="input" />
          </div>
          <div class="cl-field">
            <label>Satuan</label>
            <input v-model="form.unitLabel" type="text" maxlength="3" class="input" placeholder="PAX" @input="form.unitLabel = form.unitLabel.toUpperCase()" />
          </div>
          <div class="cl-field">
            <label>Harga Satuan <span class="req">*</span></label>
            <CurrencyInput v-model="form.unitPrice" :min="0" placeholder="0" />
          </div>
          <div class="cl-field span3">
            <label>Catatan</label>
            <input v-model="form.notes" type="text" class="input" maxlength="500" placeholder="Opsional, mis. nomor memo permintaan" />
          </div>
        </div>

        <div v-if="formPreview" class="cl-preview">
          <div><span>Nilai Jual</span><strong>{{ idr(formPreview.nilaiJual) }}</strong></div>
          <div v-if="formPreview.ppn"><span>PPN 12% (DPP 11/12)</span><strong>{{ idr(formPreview.ppn) }}</strong></div>
          <div v-if="formPreview.pb1"><span>PB1 10%</span><strong>{{ idr(formPreview.pb1) }}</strong></div>
          <div v-if="formPreview.pph"><span>PPh disetor UT</span><strong>{{ idr(formPreview.pph) }}</strong></div>
          <div class="grand"><span>Tagihan ke Satker</span><strong>{{ idr(formPreview.bruto) }}</strong></div>
          <small>Skema pajak mengikuti layanan ({{ selectedService?.taxScheme }}, {{ selectedService?.taxInclusive !== false ? 'harga termasuk pajak' : 'harga belum termasuk pajak' }}).</small>
        </div>

        <div class="cl-foot">
          <button type="button" class="cl-btn-soft" @click="formOpen = false">Batal</button>
          <button type="submit" class="cl-btn-navy" :disabled="busy">Simpan Draft</button>
        </div>
      </form>
    </ModalDialog>

    <!-- Detail -->
    <ModalDialog :open="Boolean(detail)" :title="detail ? `City Ledger ${detail.docNumber}` : 'City Ledger'" maxWidth="760px" @close="detail = null">
      <div v-if="detail" class="cl-detail">
        <div class="cl-summary">
          <div class="cl-summary-main">
            <span class="cl-status" :data-s="tabOf(detail)"><span class="cl-status-dot"></span>{{ STATUS_LABEL[tabOf(detail)] }}</span>
            <div class="cl-summary-title">{{ detail.activityTitle }}</div>
            <div class="cl-sub">{{ detail.customer.name }} · Unit {{ unitShort(detail.businessUnit?.code) }} · dipakai {{ dateId(detail.usageDate) }}</div>
          </div>
          <div class="cl-summary-amount"><span>Tagihan ke Satker</span><strong>{{ idr(detail.totalAmount) }}</strong></div>
        </div>

        <div v-if="detail.status === 'DRAFT' && detail.returnReason" class="cl-note warn">
          <strong>Dikembalikan Bendahara:</strong> {{ detail.returnReason }}
        </div>

        <table class="cl-kv">
          <tbody>
            <tr><th>Layanan</th><td>{{ detail.productService?.name || '-' }}</td></tr>
            <tr><th>Uraian</th><td>{{ detail.description }} · {{ detail.quantity }} {{ detail.unitLabel || '' }} × {{ idr(detail.unitPrice) }}</td></tr>
            <tr><th>Nilai Jual</th><td>{{ idr(detail.nilaiJual) }}</td></tr>
            <tr v-if="detail.ppnAmount"><th>PPN</th><td>{{ idr(detail.ppnAmount) }}</td></tr>
            <tr v-if="detail.pb1Amount"><th>PB1</th><td>{{ idr(detail.pb1Amount) }}</td></tr>
            <tr v-if="detail.pph42Amount + detail.pph23Rate15Amount + detail.pph21Amount"><th>PPh disetor UT</th><td>{{ idr(detail.pph42Amount + detail.pph23Rate15Amount + detail.pph21Amount) }}</td></tr>
            <tr v-if="detail.notes"><th>Catatan</th><td>{{ detail.notes }}</td></tr>
            <tr><th>Dicatat Staf</th><td>{{ detail.createdByName }}</td></tr>
            <tr v-if="detail.recordedByName"><th>Dicatat Bendahara</th><td>{{ detail.recordedByName }} · {{ dateId(detail.recordedAt) }}</td></tr>
            <tr v-if="detail.settlement">
              <th>Penyelesaian</th>
              <td>
                {{ detail.settlement.methodLabel }} · {{ dateId(detail.settlement.settlementDate) }} · {{ detail.settlement.docNumber }}
                <template v-if="detail.settlement.referenceNo"> · Ref {{ detail.settlement.referenceNo }}</template>
              </td>
            </tr>
            <tr v-if="detail.unpaidNote && detail.settlementStatus === 'TIDAK_DIBAYAR'"><th>Tidak Dibayar</th><td>{{ detail.unpaidNote }} ({{ detail.unpaidMarkedByName }})</td></tr>
          </tbody>
        </table>

        <div class="cl-docs">
          <h4>Dokumen dasar</h4>
          <LampiranPanel module="CITY_LEDGER" :entity-id="detail.id" :can-upload="canEditDocs" :document-types="[{ value: 'SUPPORTING_DOC', label: 'Memo / SPK / Nota Dinas' }]" />
        </div>

        <div v-if="actionMode === 'return'" class="cl-inline-form">
          <label>Alasan dikembalikan</label>
          <textarea v-model="returnReason" rows="2" maxlength="500" placeholder="Contoh: jumlah peserta tidak sesuai memo" />
          <div><button type="button" class="cl-btn-soft" @click="actionMode = ''">Batal</button><button type="button" class="cl-btn-danger" :disabled="busy" @click="returnEntry">Kembalikan ke Staf Unit</button></div>
        </div>
        <div v-if="actionMode === 'unpaid'" class="cl-inline-form">
          <label>Keterangan Tidak Dibayar</label>
          <textarea v-model="unpaidNote" rows="2" maxlength="500" placeholder="Contoh: Satker tidak menganggarkan kegiatan ini" />
          <div><button type="button" class="cl-btn-soft" @click="actionMode = ''">Batal</button><button type="button" class="cl-btn-danger" :disabled="busy" @click="markUnpaid">Tandai Tidak Dibayar</button></div>
        </div>

        <div v-if="!actionMode" class="cl-foot">
          <template v-if="isStaff && detail.status === 'DRAFT'">
            <button type="button" class="cl-btn-soft danger" :disabled="busy" @click="deleteEntry">Hapus</button>
            <button type="button" class="cl-btn-soft" :disabled="busy" @click="openEdit(detail)">Ubah</button>
            <button type="button" class="cl-btn-navy" :disabled="busy" @click="submitEntry">Kirim ke Bendahara</button>
          </template>
          <template v-if="isTreasurer && detail.status === 'DIKIRIM'">
            <button type="button" class="cl-btn-soft" :disabled="busy" @click="actionMode = 'return'">Kembalikan</button>
            <button type="button" class="cl-btn-navy" :disabled="busy" @click="recordEntry">Catat sebagai Piutang Internal</button>
          </template>
          <template v-if="isTreasurer && settleable(detail)">
            <button v-if="detail.settlementStatus === 'BELUM'" type="button" class="cl-btn-soft" :disabled="busy" @click="actionMode = 'unpaid'">Tandai Tidak Dibayar</button>
            <button type="button" class="cl-btn-navy" :disabled="busy" @click="openSettle([detail])">Selesaikan</button>
          </template>
        </div>
      </div>
    </ModalDialog>

    <!-- Penyelesaian -->
    <ModalDialog :open="settleOpen" title="Selesaikan Piutang Internal" maxWidth="720px" @close="settleOpen = false">
      <form class="cl-form" novalidate @submit.prevent="saveSettle">
        <div class="cl-summary">
          <div class="cl-summary-main">
            <div class="cl-summary-title">{{ selectedEntries[0]?.customer.name }}</div>
            <div class="cl-sub">{{ selectedEntries.map((e) => e.docNumber).join(', ') }}</div>
          </div>
          <div class="cl-summary-amount"><span>Total {{ selectedEntries.length }} catatan</span><strong>{{ idr(selectedTotal) }}</strong></div>
        </div>
        <div class="cl-methods" role="radiogroup" aria-label="Cara penyelesaian">
          <label :class="{ on: settleForm.method === 'TRANSFER' }">
            <input v-model="settleForm.method" type="radio" value="TRANSFER" />
            <strong>Transfer</strong><small>Dicocokkan ke mutasi bank masuk dengan nominal sama.</small>
          </label>
          <label :class="{ on: settleForm.method === 'POTONG_ANGGARAN' }">
            <input v-model="settleForm.method" type="radio" value="POTONG_ANGGARAN" />
            <strong>Potong Anggaran</strong><small>Dipotong dari anggaran Satker dengan dokumen SPM / nota dinas.</small>
          </label>
        </div>
        <div class="cl-grid">
          <div class="cl-field">
            <label>Tanggal Penyelesaian <span class="req">*</span></label>
            <input v-model="settleForm.settlementDate" type="date" class="input" />
          </div>
          <div v-if="settleForm.method === 'TRANSFER'" class="cl-field span2">
            <label>Mutasi Bank <span class="req">*</span></label>
            <Select
              v-model="settleForm.bankStatementLineId"
              :options="bankOptions"
              optionLabel="optionLabel"
              optionValue="id"
              :filterFields="['searchText']"
              filter
              filterPlaceholder="Cari kode, uraian, tanggal, atau nominal..."
              emptyMessage="Belum ada mutasi masuk yang belum dipakai. Upload dulu di Mutasi Bank."
              placeholder="Pilih mutasi bank..."
              class="poital-pv-select"
            >
              <template #option="{ option }">
                <div class="cl-opt">
                  <div class="cl-opt-top">
                    <span class="mono">{{ option.referenceNo }}</span>
                    <strong :class="{ exact: option.exact }">{{ idr(option.amount) }}</strong>
                  </div>
                  <div class="cl-sub">{{ option.transactionDate }} · {{ option.description }}<template v-if="option.exact"> · nominal sama</template></div>
                </div>
              </template>
            </Select>
          </div>
          <div v-else class="cl-field span2">
            <label>Nomor Dokumen <span class="req">*</span></label>
            <input v-model="settleForm.referenceNo" type="text" class="input" maxlength="120" placeholder="Nomor SPM / nota dinas potong anggaran" />
          </div>
          <div class="cl-field span3">
            <label>Catatan</label>
            <input v-model="settleForm.notes" type="text" class="input" maxlength="500" placeholder="Opsional" />
          </div>
        </div>
        <p v-if="settleForm.method === 'TRANSFER' && pickedBank && pickedBank.amount !== selectedTotal" class="cl-note warn">
          Nominal mutasi {{ idr(pickedBank.amount) }} berbeda dengan total catatan {{ idr(selectedTotal) }}.
        </p>
        <div class="cl-foot">
          <button type="button" class="cl-btn-soft" @click="settleOpen = false">Batal</button>
          <button type="submit" class="cl-btn-navy" :disabled="busy">Simpan Penyelesaian</button>
        </div>
      </form>
    </ModalDialog>

    <SideAlert :open="sideAlert.open" :title="sideAlert.title" :items="sideAlert.items" @close="sideAlert.open = false" />
  </div>
</template>

<style scoped>
.cl-page { display: flex; flex-direction: column; gap: 16px; }
.cl-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.cl-head h1 { margin: 0; font-size: 1.5rem; font-weight: 700; color: #0b2144; }
.cl-head p { margin: 4px 0 0; color: #64748b; font-size: 0.9rem; max-width: 820px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.nowrap { white-space: nowrap; }

.cl-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
.cl-kpi { display: flex; flex-direction: column; gap: 2px; padding: 14px 16px; border-radius: 12px; background: #fff; border: 1px solid #e5e7eb; border-left: 4px solid var(--k); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.cl-kpi strong { font-size: 1.25rem; color: #0f172a; }
.cl-kpi-label { font-size: 0.78rem; color: #64748b; font-weight: 600; }
.cl-kpi-foot { font-size: 0.74rem; color: #94a3b8; }
.kpi-amber { --k: #f59e0b; }
.kpi-blue { --k: #3b82f6; }
.kpi-red { --k: #ef4444; }
.kpi-green { --k: #10b981; }

.cl-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05); }
.cl-card-head { padding: 14px 18px 12px; display: flex; flex-direction: column; gap: 10px; border-bottom: 1px solid #f1f5f9; }
.cl-views { display: inline-flex; gap: 4px; padding: 4px; background: #eef1f6; border-radius: 10px; align-self: flex-start; }
.cl-views button { height: 32px; padding: 0 14px; border: none; border-radius: 7px; background: transparent; color: #4b5563; font-size: 13px; font-weight: 500; cursor: pointer; }
.cl-views button.on { background: #034693; color: #fff; }
.cl-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.cl-search { position: relative; display: flex; align-items: center; width: 320px; max-width: 100%; }
.cl-search svg { position: absolute; left: 11px; color: #6b7280; pointer-events: none; }
.cl-search input { width: 100%; height: 36px; padding: 0 12px 0 34px; border-radius: 8px; border: 1px solid #e5e7eb; font-size: 13.5px; outline: none; }
.cl-search input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.cl-select { height: 36px; min-height: 36px; border-radius: 8px; border: 1px solid #e5e7eb; padding: 0 10px; font-size: 13px; max-width: 240px; }
.cl-tabs { display: flex; flex-wrap: wrap; gap: 6px; }
.cl-tab { height: 32px; padding: 0 12px; border: none; border-radius: 6px; background: transparent; color: #6b7280; font-size: 13px; font-weight: 500; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
.cl-tab:hover:not(.active) { background: #f3f4f6; color: #111827; }
.cl-tab.active { background: #034693; color: #fff; }
.cl-count { font-size: 11.5px; padding: 1px 6px; border-radius: 9999px; background: #f3f4f6; color: #6b7280; }
.cl-tab.active .cl-count { background: rgba(255, 255, 255, 0.22); color: #fff; }
.cl-dot { width: 6px; height: 6px; border-radius: 9999px; }
.cl-tab.active .cl-dot { background: #fff; }
.dot-gray { background: #9ca3af; }
.dot-amber { background: #f59e0b; }
.dot-blue { background: #3b82f6; }
.dot-red { background: #ef4444; }
.dot-green { background: #10b981; }

.cl-selbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 18px; background: #eff6ff; border-bottom: 1px solid #dbeafe; font-size: 13px; color: #1e3a8a; flex-wrap: wrap; }
.cl-selbar > div { display: flex; gap: 8px; }
.cl-table-wrap { overflow-x: auto; }
.cl-table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
.cl-table thead th { background: #f8fafc; color: #475569; font-weight: 600; font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.03em; text-align: left; padding: 10px 14px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.cl-table tbody td { padding: 11px 14px; border-bottom: 1px solid #f1f5f9; vertical-align: middle; }
.cl-table tbody tr:hover td { background: #f8fbff; }
.cl-table tbody tr.picked td { background: #eff6ff; }
.cl-table .num { text-align: right; white-space: nowrap; }
.cl-chk { width: 36px; text-align: center; }
.cl-total td { font-weight: 700; background: #f8fafc; }
.cl-empty { text-align: center; color: #94a3b8; padding: 36px 14px !important; }
.cl-doc-link { border: none; background: transparent; padding: 0; cursor: pointer; color: #034693; font-weight: 600; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82rem; white-space: nowrap; text-align: left; }
.cl-doc-link.plain { font-family: inherit; font-size: 0.86rem; white-space: normal; }
.cl-doc-link:hover { text-decoration: underline; text-underline-offset: 3px; }
.cl-strong { font-weight: 600; color: #0f172a; font-size: 0.84rem; }
.cl-sub { color: #64748b; font-size: 0.77rem; margin-top: 2px; }
.cl-warn-text { color: #b45309; }
.cl-bad { color: #b91c1c; }
.cl-unit { display: inline-block; padding: 2px 8px; border-radius: 6px; background: #f1f5f9; color: #334155; font-size: 0.76rem; font-weight: 600; }
.cl-status { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font-size: 0.74rem; font-weight: 650; white-space: nowrap; background: #f1f5f9; color: #475569; }
.cl-status-dot { width: 7px; height: 7px; border-radius: 9999px; background: currentColor; }
.cl-status[data-s='DIKIRIM'] { background: #fef3c7; color: #92400e; }
.cl-status[data-s='BELUM'] { background: #dbeafe; color: #1d4ed8; }
.cl-status[data-s='TIDAK_DIBAYAR'] { background: #fee2e2; color: #b91c1c; }
.cl-status[data-s='DISELESAIKAN'] { background: #d1fae5; color: #047857; }

.cl-btn-navy, .cl-btn-soft, .cl-btn-danger { height: 36px; padding: 0 14px; border-radius: 8px; font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap; }
.cl-btn-navy { border: 1px solid #034693; background: #034693; color: #fff; }
.cl-btn-navy:hover:not(:disabled) { background: #02386f; }
.cl-btn-soft { border: 1px solid #d1d5db; background: #fff; color: #374151; }
.cl-btn-soft.danger { color: #b91c1c; border-color: #fecaca; }
.cl-btn-danger { border: 1px solid #b91c1c; background: #b91c1c; color: #fff; }
button:disabled { opacity: 0.6; cursor: not-allowed; }

.cl-form, .cl-detail { display: flex; flex-direction: column; gap: 14px; }
.cl-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.cl-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.cl-field label { font-size: 0.8rem; font-weight: 600; color: #374151; display: flex; align-items: center; gap: 8px; }
.cl-field.span2 { grid-column: span 2; }
.cl-field.span3 { grid-column: span 3; }
.req { color: #dc2626; }
.cl-link-mini { margin-left: auto; border: none; background: transparent; color: #034693; font-size: 0.76rem; font-weight: 600; cursor: pointer; padding: 0; }
.cl-preview { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px 16px; padding: 12px 14px; border-radius: 10px; background: #f8fafc; border: 1px solid #e2e8f0; }
.cl-preview > div { display: flex; flex-direction: column; gap: 2px; }
.cl-preview span { font-size: 0.74rem; color: #64748b; }
.cl-preview strong { font-size: 0.92rem; color: #0f172a; }
.cl-preview .grand strong { color: #034693; font-size: 1.05rem; }
.cl-preview small { grid-column: 1 / -1; color: #94a3b8; font-size: 0.74rem; }
.cl-foot { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; padding-top: 4px; }

.cl-summary { display: flex; justify-content: space-between; gap: 16px; padding: 14px 16px; border-radius: 12px; background: linear-gradient(135deg, #f8fafc, #eff6ff); border: 1px solid #e2e8f0; flex-wrap: wrap; }
.cl-summary-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; align-items: flex-start; }
.cl-summary-title { font-size: 1rem; font-weight: 700; color: #0f172a; }
.cl-summary-amount { display: flex; flex-direction: column; text-align: right; gap: 2px; }
.cl-summary-amount span { font-size: 0.74rem; color: #64748b; }
.cl-summary-amount strong { font-size: 1.15rem; color: #034693; }
.cl-note { margin: 0; padding: 10px 12px; border-radius: 8px; font-size: 0.84rem; background: #f1f5f9; color: #334155; }
.cl-note.warn { background: #fffbeb; color: #92400e; border: 1px solid #fde68a; }
.cl-kv { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
.cl-kv th { text-align: left; width: 170px; color: #64748b; font-weight: 500; padding: 6px 0; vertical-align: top; }
.cl-kv td { color: #0f172a; padding: 6px 0; }
.cl-docs h4 { margin: 0 0 8px; font-size: 0.85rem; color: #0f172a; }
.cl-inline-form { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: 10px; border: 1px solid #fecaca; background: #fff7f7; }
.cl-inline-form label { font-size: 0.8rem; font-weight: 600; color: #374151; }
.cl-inline-form textarea { border: 1px solid #e5e7eb; border-radius: 8px; padding: 8px 10px; font: inherit; font-size: 0.85rem; resize: vertical; }
.cl-inline-form > div { display: flex; justify-content: flex-end; gap: 8px; }
.cl-methods { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.cl-methods label { display: grid; grid-template-columns: auto 1fr; gap: 2px 8px; padding: 12px; border: 1px solid #e5e7eb; border-radius: 10px; cursor: pointer; }
.cl-methods label.on { border-color: #034693; background: #eff6ff; }
.cl-methods input { grid-row: span 2; margin-top: 3px; }
.cl-methods strong { font-size: 0.88rem; color: #0f172a; }
.cl-methods small { font-size: 0.76rem; color: #64748b; }
.cl-opt { display: flex; flex-direction: column; gap: 2px; }
.cl-opt-top { display: flex; justify-content: space-between; gap: 12px; }
.cl-opt-top .exact { color: #047857; }
@media (max-width: 720px) {
  .cl-grid { grid-template-columns: 1fr; }
  .cl-field.span2, .cl-field.span3 { grid-column: auto; }
  .cl-methods { grid-template-columns: 1fr; }
}
</style>
