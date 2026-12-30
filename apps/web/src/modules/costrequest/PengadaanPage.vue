<script setup lang="ts">
/**
 * FIN-26 Pengadaan.
 * Pengajuan Biaya yang sudah disetujui Manajer Unit diproses di sini:
 * Purchasing (penawaran minimal 3 vendor, vendor terpilih, harga final) → Cost Control → Manajer Keuangan → GM PMO.
 * Setelah disahkan GM, pengajuan lanjut ke Bendahara (FIN-27). Server tetap memeriksa izin dan urutan tahap.
 */
import { useRoute } from 'vue-router';
import { useSorot } from '../../composables/useSorot';
import { ref, computed, onMounted } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah, formatRupiahCompact, formatDateTime } from '../../utils/format';
import Drawer from 'primevue/drawer';
import AlertBanner from '../../components/AlertBanner.vue';
import SimilarRequestsNote from './SimilarRequestsNote.vue';
import SpecialRequestNote, { type Shift } from './SpecialRequestNote.vue';
import type { TaxInfo } from './pajak';
import StateBanner from '../../components/StateBanner.vue';
import CurrencyInput from '../../components/CurrencyInput.vue';

interface Row {
  isSpecial?: boolean;
  specialReason?: string | null;
  shifts?: Shift[];
  id: string;
  docNumber: string;
  title: string;
  status: string;
  totalAmount: number;
  estimatedAmount: number;
  returnNote: string | null;
  returnedTo: 'STAFF' | 'PURCHASING' | null;
  rejectReason: string | null;
  stage: number;
  createdByName: string;
  submittedAt: string | null;
  createdAt: string;
  updatedAt: string;
  businessUnit: { id: string; code: string; name: string };
  budget: { id: string; docNumber: string };
  notes: string | null;
  history?: { id: string; action: string; summary: string; actorName: string; createdAt: string }[];
  fundProblems?: string[];
}
interface Quote {
  vendorId: string;
  vendor?: { id: string; code: string; name: string; status: string; hasConflictOfInterest: boolean };
  quotationNumber: string | null;
  totalAmount: number;
  deliveryDays: number | null;
  notes: string | null;
  isLowest?: boolean;
  isSelected?: boolean;
}
interface Procurement {
  id: string;
  status: string;
  minVendors: number;
  totalAmount: number;
  estimatedAmount: number;
  selectedVendorId: string | null;
  selectedVendor: { id: string; code: string; name: string } | null;
  selectionReason: string | null;
  quotations: Quote[];
  items: { id: string; name: string; budgetLine: { id: string; description: string }; quantity: number; unit: string | null; unitPrice: number; totalAmount: number }[];
  tax: TaxInfo;
  paymentTermDays: number;
  problems: string[];
  actions: {
    canEditProcurement: boolean;
    canSubmitProcurement: boolean;
    canReturnToStaff: boolean;
    canControl: boolean;
    canFinanceApprove: boolean;
    canRatify: boolean;
  };
}
interface VendorOption { id: string; code: string; name: string; status: string; hasConflictOfInterest: boolean; category: string; isPkp?: boolean }

const STATUS: Record<string, { label: string; tone: string }> = {
  DISETUJUI_UNIT: { label: 'Di Purchasing', tone: 'info' },
  MENUNGGU_CC: { label: 'Menunggu Cost Control', tone: 'warn' },
  MENUNGGU_KEUANGAN: { label: 'Menunggu Manajer Keuangan', tone: 'warn' },
  MENUNGGU_GM: { label: 'Menunggu GM PMO', tone: 'warn' },
  MENUNGGU_BENDAHARA: { label: 'Menunggu Bendahara', tone: 'warn' },
  SELESAI: { label: 'Selesai', tone: 'ok' },
  DITOLAK: { label: 'Ditolak', tone: 'bad' },
};
// Urutan tahap, sama dengan STAGES di API (flow.ts).
const STAGES = [
  { label: 'Pengajuan', actor: 'Staf Unit' },
  { label: 'Persetujuan Unit', actor: 'Manajer Unit' },
  { label: 'Pengadaan', actor: 'Purchasing' },
  { label: 'Cost Control', actor: 'Cost Control' },
  { label: 'Persetujuan Keuangan', actor: 'Manajer Keuangan' },
  { label: 'Pengesahan', actor: 'GM PMO' },
  { label: 'Pembelian dan Pencatatan', actor: 'Bendahara' },
];
const PROCUREMENT_STATUSES = ['DISETUJUI_UNIT', 'MENUNGGU_CC', 'MENUNGGU_KEUANGAN', 'MENUNGGU_GM', 'MENUNGGU_BENDAHARA', 'SELESAI'];

const auth = useAuthStore();
/** Status yang menunggu tindakan user ini. Hanya untuk filter, server tetap memeriksa. */
const myStatuses = computed(() => {
  const s: string[] = [];
  if (auth.hasPermission('procurement:submit')) s.push('DISETUJUI_UNIT');
  if (auth.hasPermission('procurement:control')) s.push('MENUNGGU_CC');
  // SUPER_ADMIN boleh menjalankan semua tahap (sama dengan canActAsStageRole di server).
  if (auth.hasPermission('procurement:approve') && auth.hasAnyRole('FINANCE_MANAGER', 'SUPER_ADMIN')) s.push('MENUNGGU_KEUANGAN');
  if (auth.hasPermission('procurement:approve') && auth.hasAnyRole('GM_PMO', 'SUPER_ADMIN')) s.push('MENUNGGU_GM');
  return s;
});
const APPROVAL_STATUSES = ['MENUNGGU_CC', 'MENUNGGU_KEUANGAN', 'MENUNGGU_GM'];
const FILTERS = computed(() => [
  { key: 'mine', label: 'Perlu tindakan saya', dot: 'dot-mine', statuses: myStatuses.value },
  { key: 'pur', label: 'Di Purchasing', dot: 'dot-pur', statuses: ['DISETUJUI_UNIT'] },
  { key: 'approval', label: 'Dalam persetujuan', dot: 'dot-approval', statuses: APPROVAL_STATUSES },
  { key: 'bdh', label: 'Ke Bendahara', dot: 'dot-bdh', statuses: ['MENUNGGU_BENDAHARA'] },
  { key: 'done', label: 'Selesai', dot: 'dot-done', statuses: ['SELESAI'] },
  { key: 'all', label: 'Semua', dot: '', statuses: PROCUREMENT_STATUSES },
]);
/** Pihak yang sedang ditunggu di tiap status. */
const WAITING_FOR: Record<string, string> = {
  DISETUJUI_UNIT: 'Purchasing',
  MENUNGGU_CC: 'Cost Control',
  MENUNGGU_KEUANGAN: 'Manajer Keuangan',
  MENUNGGU_GM: 'GM PMO',
  MENUNGGU_BENDAHARA: 'Bendahara',
};

const loading = ref(true);
const errorMsg = ref('');
const notice = ref('');
const rows = ref<Row[]>([]);
const statusFilter = ref(myStatuses.value.length ? 'mine' : 'all');
const search = ref('');

const inFilter = (r: Row, key: string) => (FILTERS.value.find((f) => f.key === key)?.statuses ?? []).includes(r.status);
const matchesSearch = (r: Row) => {
  const q = search.value.trim().toLowerCase();
  return !q || [r.docNumber, r.title, r.businessUnit.name, r.businessUnit.code, r.createdByName].some((v) => v?.toLowerCase().includes(q));
};
const filtered = computed(() => rows.value.filter((r) => inFilter(r, statusFilter.value) && matchesSearch(r)));
const countFor = (k: string) => rows.value.filter((r) => inFilter(r, k)).length;
const sumOf = (statuses: string[]) => {
  const list = rows.value.filter((r) => statuses.includes(r.status));
  return { count: list.length, amount: list.reduce((s, r) => s + r.totalAmount, 0) };
};
const kpi = computed(() => ({
  purchasing: sumOf(['DISETUJUI_UNIT']),
  approval: sumOf(APPROVAL_STATUSES),
  bendahara: sumOf(['MENUNGGU_BENDAHARA']),
  done: sumOf(['SELESAI']),
}));
const isMine = (r: Row) => myStatuses.value.includes(r.status);
function unitBadgeClass(code?: string) {
  switch (code?.toUpperCase()) {
    case 'BU-ITS': return 'unit-its';
    case 'BU-MICE': return 'unit-mice';
    case 'BU-TCI': return 'unit-tci';
    case 'BU-KLINIK': return 'unit-klinik';
    default: return 'unit-default';
  }
}

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.get<Row[]>('/cost-requests');
    rows.value = (res.data ?? []).filter((r) => PROCUREMENT_STATUSES.includes(r.status));
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat pengadaan.';
  } finally {
    loading.value = false;
  }
}

function stepState(r: Row, idx: number) {
  if (r.status === 'SELESAI') return 'done';
  if (r.status === 'DITOLAK') return 'muted';
  if (idx < r.stage) return 'done';
  return idx === r.stage ? 'current' : 'todo';
}

// ---------------- Detail ----------------
const detailOpen = ref(false);
const detail = ref<Row | null>(null);
const proc = ref<Procurement | null>(null);
const detailError = ref('');
const note = ref('');
const busy = ref(false);
const vendors = ref<VendorOption[]>([]);

// Form Purchasing
const quotes = ref<{ vendorId: string; quotationNumber: string; totalAmount: number; deliveryDays: number | null; notes: string }[]>([]);
const selectedVendorId = ref<string | null>(null);
const selectionReason = ref('');
const prices = ref<Record<string, number>>({});
const noteOpen = ref(false);
// FIN-51: termin bayar vendor.
const termDays = ref(14);
// Kolom termin disembunyikan sampai Purchasing ingin mengubahnya. Terbuka sendiri kalau nilainya bukan bawaan.
const termOpen = ref(false);

const editing = computed(() => Boolean(proc.value?.actions.canEditProcurement));
const finalTotal = computed(() =>
  (proc.value?.items ?? []).reduce((s, i) => s + Math.round(i.quantity * (prices.value[i.id] ?? 0) * 100) / 100, 0)
);
const selectedQuote = computed(() => quotes.value.find((q) => q.vendorId === selectedVendorId.value) ?? null);
const lowestQuote = computed(() => (quotes.value.length ? Math.min(...quotes.value.map((q) => q.totalAmount || Infinity)) : 0));
/** Nama vendor terpilih untuk ringkasan di atas drawer. */
const selectedVendorLabel = computed(() => {
  const id = selectedVendorId.value;
  if (!id) return 'Belum dipilih';
  return (
    vendors.value.find((v) => v.id === id)?.name ??
    proc.value?.quotations.find((q) => q.vendorId === id)?.vendor?.name ??
    proc.value?.selectedVendor?.name ??
    'Belum dipilih'
  );
});
const isConflict = (id: string) => Boolean(vendors.value.find((v) => v.id === id)?.hasConflictOfInterest);
const availableVendors = (current: string) => vendors.value.filter((v) => v.id === current || !quotes.value.some((q) => q.vendorId === v.id));
/** Cek di layar sebelum disimpan. Server memeriksa hal yang sama. */
const formChecks = computed(() => {
  const list: string[] = [];
  const min = proc.value?.minVendors ?? 3;
  const filled = quotes.value.filter((q) => q.vendorId && q.totalAmount > 0);
  if (filled.length < min) list.push(`Isi penawaran minimal ${min} vendor berbeda (baru ${filled.length}).`);
  if (!selectedQuote.value) list.push('Pilih vendor dari daftar penawaran.');
  else {
    // Lebih rendah dari penawaran boleh (hasil negosiasi). Lebih tinggi tidak boleh.
    if (finalTotal.value - selectedQuote.value.totalAmount > 0.004) {
      list.push(`Total harga final ${formatRupiah(finalTotal.value)} melebihi penawaran vendor terpilih ${formatRupiah(selectedQuote.value.totalAmount)}. Turunkan harga final atau perbarui penawaran.`);
    }
    if (selectedQuote.value.totalAmount > lowestQuote.value && selectionReason.value.trim().length < 10) {
      list.push('Vendor terpilih bukan penawaran termurah. Tulis alasan memilihnya, minimal 10 karakter.');
    }
  }
  return list;
});

const money = (n: number) => String(Math.round((Number(n) || 0) * 100) / 100);

/**
 * Harga final mengikuti penawaran vendor yang dipilih. Total penawaran dibagi ke item sesuai porsi
 * estimasi pengajuan, dibulatkan ke bawah per sen supaya totalnya tidak melebihi penawaran.
 * Purchasing tetap bisa menurunkan harga per item setelahnya (hasil negosiasi).
 */
function syncPricesToQuote(total?: number) {
  const items = proc.value?.items ?? [];
  const quoteCents = Math.round((total ?? selectedQuote.value?.totalAmount ?? 0) * 100);
  if (!items.length || quoteCents <= 0) return;
  const weights = items.map((i) => Math.max(0, Number(i.totalAmount) || 0));
  const sum = weights.reduce((a, b) => a + b, 0);
  let left = quoteCents;
  const next: Record<string, number> = { ...prices.value };
  items.forEach((i, idx) => {
    const qty = Number(i.quantity) || 1;
    const last = idx === items.length - 1;
    const share = last ? left : Math.floor(sum > 0 ? (quoteCents * weights[idx]) / sum : quoteCents / items.length);
    const unitCents = Math.floor(share / qty);
    next[i.id] = unitCents / 100;
    left -= Math.round(unitCents * qty);
  });
  prices.value = next;
}

async function openDetail(id: string) {
  tandai(id);
  detailError.value = '';
  note.value = '';
  noteOpen.value = false;
  try {
    const [d, p] = await Promise.all([api.get<Row>(`/cost-requests/${id}`), api.get<Procurement>(`/cost-requests/${id}/pengadaan`)]);
    detail.value = d.data ?? null;
    setProcurement(p.data!);
    if (proc.value?.actions.canEditProcurement && vendors.value.length === 0) {
      const v = await api.get<VendorOption[]>('/procurement/vendors?status=ACTIVE');
      vendors.value = v.data ?? [];
    }
    detailOpen.value = true;
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal membuka pengadaan.';
  }
}

function setProcurement(p: Procurement) {
  proc.value = p;
  quotes.value = p.quotations.map((q) => ({
    vendorId: q.vendorId,
    quotationNumber: q.quotationNumber ?? '',
    totalAmount: q.totalAmount,
    deliveryDays: q.deliveryDays,
    notes: q.notes ?? '',
  }));
  while (p.actions.canEditProcurement && quotes.value.length < p.minVendors) {
    quotes.value.push({ vendorId: '', quotationNumber: '', totalAmount: 0, deliveryDays: null, notes: '' });
  }
  selectedVendorId.value = p.selectedVendorId;
  selectionReason.value = p.selectionReason ?? '';
  prices.value = Object.fromEntries(p.items.map((i) => [i.id, i.unitPrice]));
  termDays.value = p.paymentTermDays;
  termOpen.value = false;
}

function procurementBody() {
  const filled = quotes.value.filter((q) => q.vendorId);
  return {
    quotations: filled.map((q) => ({
      vendorId: q.vendorId,
      totalAmount: money(q.totalAmount),
      ...(q.quotationNumber.trim() ? { quotationNumber: q.quotationNumber.trim() } : {}),
      ...(q.deliveryDays !== null && q.deliveryDays !== undefined && String(q.deliveryDays) !== '' ? { deliveryDays: Number(q.deliveryDays) } : {}),
      ...(q.notes.trim() ? { notes: q.notes.trim() } : {}),
    })),
    selectedVendorId: filled.some((q) => q.vendorId === selectedVendorId.value) ? selectedVendorId.value : null,
    ...(selectionReason.value.trim() ? { selectionReason: selectionReason.value.trim() } : {}),
    items: (proc.value?.items ?? []).map((i) => ({ id: i.id, unitPrice: money(prices.value[i.id] ?? 0) })),
    paymentTermDays: Math.max(0, Math.min(180, Math.round(Number(termDays.value) || 0))),
  };
}

async function saveProcurement(andSubmit: boolean) {
  if (!detail.value) return;
  detailError.value = '';
  busy.value = true;
  try {
    const res = await api.put<Procurement>(`/cost-requests/${detail.value.id}/pengadaan`, procurementBody());
    setProcurement(res.data!);
    if (andSubmit) {
      await api.post(`/cost-requests/${detail.value.id}/pengadaan/submit`, note.value.trim() ? { note: note.value.trim() } : {});
      notice.value = `${detail.value.docNumber} diteruskan ke Cost Control.`;
      detailOpen.value = false;
      await load();
    } else {
      notice.value = `Data pengadaan ${detail.value.docNumber} tersimpan.`;
    }
  } catch (err) {
    detailError.value = err instanceof ApiClientError ? err.message : 'Gagal menyimpan pengadaan.';
  } finally {
    busy.value = false;
  }
}

const ACTION_MESSAGES: Record<string, string> = {
  'procure-return': 'dikembalikan ke pengaju.',
  'cc-accept': 'diterima dan diteruskan ke Manajer Keuangan.',
  'cc-return': 'dikembalikan ke Purchasing.',
  'finance-approve': 'disetujui dan diteruskan ke GM PMO.',
  'finance-return': 'dikembalikan ke Purchasing.',
  'finance-reject': 'ditolak.',
  'gm-ratify': 'disahkan dan diteruskan ke Bendahara.',
  'gm-return': 'dikembalikan ke Purchasing.',
  'gm-reject': 'ditolak.',
};

async function act(action: string) {
  if (!detail.value) return;
  detailError.value = '';
  const needsNote = action.endsWith('-return') || action.endsWith('-reject');
  if (needsNote && note.value.trim().length < 5) {
    noteOpen.value = true;
    detailError.value = action.endsWith('-reject') ? 'Tulis alasan penolakan, minimal 5 karakter.' : 'Tulis apa yang perlu diperbaiki, minimal 5 karakter.';
    return;
  }
  busy.value = true;
  try {
    await api.post(`/cost-requests/${detail.value.id}/${action}`, note.value.trim() ? { note: note.value.trim() } : {});
    notice.value = `${detail.value.docNumber} ${ACTION_MESSAGES[action]}`;
    detailOpen.value = false;
    await load();
  } catch (err) {
    detailError.value = err instanceof ApiClientError ? err.message : 'Aksi gagal.';
  } finally {
    busy.value = false;
  }
}

/** Penyetuju (Cost Control, Manajer Keuangan, GM) selalu melihat kolom catatan. Purchasing hanya saat mengembalikan ke pengaju. */
const isApproverStage = computed(() => {
  const a = proc.value?.actions;
  return Boolean(a && (a.canControl || a.canFinanceApprove || a.canRatify));
});
const showNote = computed(() => isApproverStage.value || noteOpen.value);
const selectedNotLowest = computed(() => Boolean(selectedQuote.value && selectedQuote.value.totalAmount > lowestQuote.value));
const priceDiff = computed(() => (selectedQuote.value ? Math.round((finalTotal.value - selectedQuote.value.totalAmount) * 100) / 100 : null));
const filledQuotes = computed(() => quotes.value.filter((q) => q.vendorId && q.totalAmount > 0).length);

// FIN-55: tautan dari Antrean Tugas membuka detail pengajuan langsung (?buka=<id>).
const route = useRoute();
// Antrean Tugas membuka halaman ini dengan ?buka=<id>: baris dokumennya ditandai di daftar.
const { sorotId, tandai, tampilkan } = useSorot();
const tampilkanSorot = () =>
  tampilkan({
    terlihat: () => filtered.value.some((r) => r.id === sorotId.value),
    tampilkanSemua: () => { statusFilter.value = 'all'; search.value = ''; },
  });
onMounted(async () => {
  await load();
  await tampilkanSorot();
  if (sorotId.value) openDetail(sorotId.value);
});
</script>

<template>
  <div class="pgd-page">
    <!-- Judul halaman: gaya sama dengan Dashboard -->
    <section class="overview-header">
      <div>
        <h1 class="page-title">Pengadaan Barang dan Jasa</h1>
        <p class="page-subtitle">
          Purchasing membandingkan minimal 3 vendor dan mengisi harga final, lalu Cost Control, Manajer Keuangan, dan GM PMO menyetujui berurutan.
        </p>
      </div>
      <button type="button" class="ghost-btn" :disabled="loading" @click="load">
        <i class="pi pi-refresh" :class="{ 'pi-spin': loading }"></i>
        Muat Ulang
      </button>
    </section>

    <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <!-- Ringkasan: kartu gradasi seperti Dashboard -->
    <section class="kpi-metric-row" aria-label="Ringkasan pengadaan">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Menunggu Purchasing</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-shopping-cart"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.purchasing.amount)">{{ formatRupiahCompact(kpi.purchasing.amount) }}</div>
        <span class="kpi-foot">{{ kpi.purchasing.count }} pengajuan</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Dalam Persetujuan</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-verified"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.approval.amount)">{{ formatRupiahCompact(kpi.approval.amount) }}</div>
        <span class="kpi-foot">{{ kpi.approval.count }} di Cost Control, Keuangan, GM</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Disahkan, Menunggu Bendahara</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-lock"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.bendahara.amount)">{{ formatRupiahCompact(kpi.bendahara.amount) }}</div>
        <span class="kpi-foot">{{ kpi.bendahara.count }} jadi komitmen DRAUK</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Selesai Dibeli</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-check-circle"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.done.amount)">{{ formatRupiahCompact(kpi.done.amount) }}</div>
        <span class="kpi-foot">{{ kpi.done.count }} pengajuan</span>
      </article>
    </section>

    <!-- Daftar -->
    <article class="poital-card">
      <div class="card-header-bar">
        <div class="card-title-wrap">
          <h2 class="card-title">Daftar Pengadaan</h2>
          <span class="count-chip">{{ filtered.length }} dari {{ rows.length }}</span>
        </div>
        <div class="search-wrap">
          <i class="pi pi-search search-ico"></i>
          <input v-model="search" type="search" class="search-input" maxlength="100" placeholder="Cari nomor, judul, atau unit" aria-label="Cari pengadaan" />
        </div>
      </div>

      <div class="range-pills" role="group" aria-label="Filter tahap">
        <button
          v-for="f in FILTERS"
          v-show="f.key !== 'mine' || myStatuses.length"
          :key="f.key"
          type="button"
          class="range-btn"
          :class="{ active: statusFilter === f.key }"
          @click="statusFilter = f.key"
        >
          {{ f.label }}
          <span class="range-count">{{ countFor(f.key) }}</span>
        </button>
      </div>

      <StateBanner v-if="loading" state="loading" title="Memuat Pengadaan" message="Mengambil pengajuan yang sudah disetujui Manajer Unit beserta tahapnya..." />
      <StateBanner
        v-else-if="filtered.length === 0"
        state="empty"
        :title="rows.length === 0 ? 'Belum Ada Pengadaan' : 'Tidak Ada yang Cocok'"
        :message="rows.length === 0 ? 'Pengajuan akan muncul di sini setelah disetujui Manajer Unit.' : 'Tidak ada pengadaan di tahap ini atau yang cocok dengan kata kunci. Coba pilih filter lain.'"
      />

      <div v-else class="table-wrap">
        <table class="clean-products-table">
          <thead>
            <tr>
              <th>Nomor</th>
              <th>Judul</th>
              <th>Unit</th>
              <th class="col-price">Estimasi Staff</th>
              <th class="col-price">Harga Final</th>
              <th>Tahap</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in filtered" :key="r.id" class="unit-row" :class="{ active: isMine(r), 'is-sorot': r.id === sorotId }" @click="openDetail(r.id)">
              <td class="doc-no">{{ r.docNumber }}</td>
              <td>
                <strong>{{ r.title }}</strong>
                <div class="cell-sub">{{ r.createdByName }} · {{ formatDateTime(r.submittedAt ?? r.createdAt) }}</div>
              </td>
              <td>{{ $unit(r.businessUnit) }}</td>
              <td class="col-price">{{ formatRupiah(r.estimatedAmount || r.totalAmount) }}</td>
              <td class="col-price">
                <strong>{{ formatRupiah(r.totalAmount) }}</strong>
                <div v-if="r.estimatedAmount && r.totalAmount !== r.estimatedAmount" class="cell-sub" :class="r.totalAmount > r.estimatedAmount ? 'text-rose' : 'text-emerald'">
                  {{ r.totalAmount > r.estimatedAmount ? '+' : '−' }} {{ formatRupiah(Math.abs(r.totalAmount - r.estimatedAmount)) }}
                </div>
              </td>
              <td>
                <span class="tag" :class="`tone-${STATUS[r.status]?.tone}`">{{ STATUS[r.status]?.label ?? r.status }}</span>
                <div class="cell-sub">
                  <span v-if="r.status === 'DISETUJUI_UNIT' && r.returnedTo === 'PURCHASING'" class="text-rose">Dikembalikan untuk diperbaiki</span>
                  <span v-else-if="isMine(r)" class="text-mine">Perlu tindakan Anda</span>
                  <span v-else-if="WAITING_FOR[r.status]">Menunggu {{ WAITING_FOR[r.status] }}</span>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </article>

    <!-- Detail: drawer dari kanan, pola sama dengan detail Anggaran (BudgetsView.vue) -->
    <Drawer
      v-model:visible="detailOpen"
      position="right"
      :style="{ width: '840px', maxWidth: '96vw' }"
      class="pgd-detail-drawer"
    >
      <template #header>
        <div v-if="detail" class="drawer-header-meta">
          <span class="doc-code-pill">{{ detail.docNumber }}</span>
          <span class="unit-badge-pill" :class="unitBadgeClass(detail.businessUnit.code)">
            {{ $unit(detail.businessUnit) }}
          </span>
          <span class="stage-badge" :class="`tone-${STATUS[detail.status]?.tone}`">
            <span class="stage-dot"></span>{{ STATUS[detail.status]?.label ?? detail.status }}
          </span>
        </div>
      </template>

      <div v-if="detail && proc" class="drawer-inner-content">
        <!-- Judul -->
        <div class="drawer-hero-card">
          <h2 class="drawer-title">{{ detail.title }}</h2>
          <div class="drawer-meta-list">
            <span class="meta-item"><i class="pi pi-user"></i> Diajukan oleh: <strong>{{ detail.createdByName }}</strong></span>
            <span class="meta-item"><i class="pi pi-database"></i> DRAUK: <strong>{{ detail.budget.docNumber }}</strong></span>
            <span class="meta-item"><i class="pi pi-calendar"></i> Dibuat: <strong>{{ formatDateTime(detail.createdAt) }}</strong></span>
          </div>
        </div>

        <!-- Alur persetujuan -->
        <div class="drawer-flow-card">
          <div class="section-title-wrap">
            <i class="pi pi-sitemap text-primary"></i>
            <strong>Alur Persetujuan</strong>
          </div>
          <ol class="stage-track" aria-label="Tahap pengajuan">
            <li v-for="(st, idx) in STAGES" :key="st.label" :class="`st-${stepState(detail, idx)}`">
              <span class="st-dot">
                <i v-if="stepState(detail, idx) === 'done'" class="pi pi-check"></i>
                <template v-else>{{ idx + 1 }}</template>
              </span>
              <span class="st-label">{{ st.label }}</span>
              <span class="st-actor">{{ st.actor }}</span>
            </li>
          </ol>
        </div>

        <!-- 4 angka utama -->
        <div class="drawer-kpi-grid">
          <div class="dropx-kpi-card mini kpi-grad-navy">
            <span class="kpi-label">Estimasi Staff</span>
            <div class="kpi-value">{{ formatRupiah(proc.estimatedAmount || proc.totalAmount) }}</div>
            <span class="kpi-foot">Diajukan {{ detail.createdByName }}</span>
          </div>
          <div class="dropx-kpi-card mini kpi-grad-ocean">
            <span class="kpi-label">Harga Final</span>
            <div class="kpi-value">{{ formatRupiah(editing ? finalTotal : proc.totalAmount) }}</div>
            <span class="kpi-foot">Dari harga per item di bawah</span>
          </div>
          <div class="dropx-kpi-card mini kpi-grad-emerald">
            <span class="kpi-label">Vendor Terpilih</span>
            <div class="kpi-value kpi-value-text">
              {{ selectedVendorLabel }}
            </div>
            <span class="kpi-foot">{{ selectedQuote ? `Penawaran ${formatRupiah(selectedQuote.totalAmount)}` : 'Pilih dari penawaran vendor' }}</span>
          </div>
          <div class="dropx-kpi-card mini kpi-grad-amber">
            <span class="kpi-label">Penawaran Masuk</span>
            <div class="kpi-value">{{ editing ? filledQuotes : proc.quotations.length }} / {{ proc.minVendors }} vendor</div>
            <span class="kpi-foot">{{ Number.isFinite(lowestQuote) && lowestQuote > 0 ? `Termurah ${formatRupiah(lowestQuote)}` : `Minimal ${proc.minVendors} vendor berbeda` }}</span>
          </div>
        </div>

        <p v-if="detail.returnNote && detail.returnedTo === 'PURCHASING' && detail.status === 'DISETUJUI_UNIT'" class="note-box info">
          <strong>Dikembalikan ke Purchasing:</strong> {{ detail.returnNote }}
        </p>
        <p v-if="detail.rejectReason" class="note-box bad"><strong>Alasan ditolak:</strong> {{ detail.rejectReason }}</p>
        <SpecialRequestNote v-if="detail.isSpecial" :reason="detail.specialReason ?? null" :shifts="detail.shifts ?? []" />
        <SimilarRequestsNote :cost-request-id="detail.id" />
        <div v-if="detail.fundProblems?.length" class="note-box bad">
          <strong>Dana belum cukup untuk diteruskan:</strong>
          <ul>
            <li v-for="p in detail.fundProblems" :key="p">{{ p }}</li>
          </ul>
        </div>

        <!-- 1. Penawaran vendor -->
        <div class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <span class="step-no">1</span>
              <div>
                <h3>Penawaran Vendor</h3>
                <p class="section-hint">Minimal {{ proc.minVendors }} vendor berbeda dari master vendor. Tandai vendor yang dipilih.</p>
              </div>
            </div>
            <span v-if="editing" class="count-badge" :class="filledQuotes >= proc.minVendors ? 'ok' : 'warn'">
              {{ filledQuotes }}/{{ proc.minVendors }} vendor
            </span>
          </div>

          <div v-if="editing" class="quote-list">
            <div class="quote-row quote-head" aria-hidden="true">
              <span>Pilih</span><span>Vendor</span><span>Total penawaran</span><span>No. penawaran</span><span>Hari kirim</span><span></span>
            </div>
            <div v-for="(q, idx) in quotes" :key="idx" class="quote-row" :class="{ picked: q.vendorId && selectedVendorId === q.vendorId }">
              <label class="pick">
                <input
                  type="radio"
                  name="pgd-selected"
                  :aria-label="`Pilih vendor baris ${idx + 1}`"
                  :checked="Boolean(q.vendorId) && selectedVendorId === q.vendorId"
                  :disabled="!q.vendorId || isConflict(q.vendorId)"
                  @change="selectedVendorId = q.vendorId; syncPricesToQuote(q.totalAmount)"
                />
              </label>
              <div class="vendor-cell">
                <select v-model="q.vendorId" class="form-input" :aria-label="`Vendor baris ${idx + 1}`">
                  <option value="">Pilih vendor</option>
                  <option v-for="v in availableVendors(q.vendorId)" :key="v.id" :value="v.id">
                    {{ v.name }}{{ v.hasConflictOfInterest ? ' (konflik kepentingan)' : '' }}
                  </option>
                </select>
                <span v-if="q.totalAmount > 0 && q.totalAmount === lowestQuote && filledQuotes > 1" class="tag tone-ok small">Termurah</span>
              </div>
              <div class="money-cell">
                <CurrencyInput
                  v-model="q.totalAmount"
                  :min="0"
                  :aria-label="`Total penawaran baris ${idx + 1}`"
                  @update:model-value="(v: number) => q.vendorId && q.vendorId === selectedVendorId && syncPricesToQuote(v)"
                />
              </div>
              <input v-model="q.quotationNumber" class="form-input" maxlength="60" placeholder="Opsional" :aria-label="`Nomor penawaran baris ${idx + 1}`" />
              <input v-model.number="q.deliveryDays" class="form-input" type="number" min="0" max="365" placeholder="-" :aria-label="`Lama kirim baris ${idx + 1}`" />
              <button type="button" class="icon-btn" :aria-label="`Hapus vendor baris ${idx + 1}`" @click="quotes.splice(idx, 1)">
                <i class="pi pi-times"></i>
              </button>
            </div>
            <button
              type="button"
              class="add-row"
              :disabled="quotes.length >= 10"
              @click="quotes.push({ vendorId: '', quotationNumber: '', totalAmount: 0, deliveryDays: null, notes: '' })"
            >
              <i class="pi pi-plus"></i> Tambah vendor
            </button>
          </div>

          <div v-else-if="proc.quotations.length" class="table-scroll-container">
            <table class="drawer-table">
              <thead>
                <tr>
                  <th>Vendor</th>
                  <th class="money-col">Total penawaran</th>
                  <th>No. penawaran</th>
                  <th class="money-col">Hari kirim</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="q in proc.quotations" :key="q.vendorId" :class="{ picked: q.isSelected }">
                  <td>
                    <span class="cell-main">{{ q.vendor?.name }}</span>
                    <span v-if="q.isSelected" class="tag tone-info small">Terpilih</span>
                    <span v-if="q.isLowest" class="tag tone-ok small">Termurah</span>
                  </td>
                  <td class="money-col">{{ formatRupiah(q.totalAmount) }}</td>
                  <td>{{ q.quotationNumber || '-' }}</td>
                  <td class="money-col">{{ q.deliveryDays ?? '-' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="hint-text">Purchasing belum mengisi penawaran vendor.</p>

          <div v-if="editing && (selectedNotLowest || selectionReason)" class="field">
            <label class="form-label" for="pgd-reason">Alasan memilih vendor yang bukan termurah</label>
            <textarea id="pgd-reason" v-model="selectionReason" class="form-input pg-notes" rows="2" maxlength="1000" placeholder="Contoh: garansi lebih panjang dan pengiriman lebih cepat" />
          </div>
          <p v-else-if="!editing && proc.selectionReason" class="hint-text"><strong>Alasan memilih vendor:</strong> {{ proc.selectionReason }}</p>
        </div>

        <!-- 2. Harga final -->
        <div class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <span class="step-no">2</span>
              <div>
                <h3>Harga Final per Item ({{ proc.items.length }} item)</h3>
                <p v-if="editing" class="section-hint">Terisi otomatis dari penawaran vendor yang dipilih. Boleh diturunkan, tidak boleh melebihi.</p>
              </div>
            </div>
          </div>
          <div class="table-scroll-container">
            <table class="drawer-table">
              <thead>
                <tr>
                  <th>Item &amp; pos DRAUK</th>
                  <th class="money-col">Jumlah</th>
                  <th class="money-col">Harga / satuan</th>
                  <th class="money-col">Total</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="i in proc.items" :key="i.id">
                  <td>
                    <div class="cell-main">{{ i.name }}</div>
                    <div class="cell-sub">{{ i.budgetLine.description }}</div>
                  </td>
                  <td class="money-col">{{ i.quantity.toLocaleString('id-ID') }} {{ i.unit }}</td>
                  <td class="money-col">
                    <div v-if="editing" class="money-cell end"><CurrencyInput v-model="prices[i.id]" :min="0" :aria-label="`Harga final ${i.name}`" /></div>
                    <template v-else>{{ formatRupiah(i.unitPrice) }}</template>
                  </td>
                  <td class="money-col strong">{{ formatRupiah(editing ? Math.round(i.quantity * (prices[i.id] ?? 0) * 100) / 100 : i.totalAmount) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-if="editing" class="compare-bar" :class="priceDiff === null ? 'warn' : priceDiff > 0.004 ? 'bad' : 'ok'">
            <div><span class="box-label">Penawaran vendor terpilih</span><strong>{{ selectedQuote ? formatRupiah(selectedQuote.totalAmount) : '-' }}</strong></div>
            <div><span class="box-label">Total harga final</span><strong>{{ formatRupiah(finalTotal) }}</strong></div>
            <div>
              <span class="box-label">Selisih</span>
              <strong>
                {{
                  priceDiff === null
                    ? 'Pilih vendor dulu'
                    : Math.abs(priceDiff) <= 0.004
                      ? 'Sama dengan penawaran ✓'
                      : priceDiff < 0
                        ? `Hemat ${formatRupiah(-priceDiff)} ✓`
                        : `Lebih mahal ${formatRupiah(priceDiff)}`
                }}
              </strong>
              <span v-if="priceDiff !== null && priceDiff > 0.004" class="compare-note">Harga final tidak boleh melebihi penawaran.</span>
            </div>
          </div>
          <div v-else class="total-line">
            <span>Total harga final</span><strong>{{ formatRupiah(proc.tax.price || proc.totalAmount) }}</strong>
          </div>
        </div>

        <!-- 3. Termin bayar. Pajak (PPN dan PPh) ditentukan Bendahara saat mencatat pembayaran. -->
        <div class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <span class="step-no">3</span>
              <div>
                <h3>Termin Bayar</h3>
                <p class="section-hint">Pajak tidak diisi di sini. Bendahara menentukan PPN dan PPh saat mencatat pembayaran.</p>
              </div>
            </div>
          </div>
          <p v-if="!editing" class="hint-text">Termin bayar vendor: <strong>{{ proc.paymentTermDays }} hari</strong> setelah disahkan GM.</p>
          <!-- Termin bayar = batas waktu bayar ke vendor sejak disahkan GM (bukan cicilan). Opsional, default 14 hari. -->
          <div v-if="editing" class="term-row">
            <i class="pi pi-calendar" aria-hidden="true"></i>
            <template v-if="!termOpen">
              <span>Dibayar ke vendor paling lambat <strong>{{ termDays }} hari</strong> setelah disahkan GM.</span>
              <button type="button" class="tax-link" @click="termOpen = true">Ubah</button>
            </template>
            <template v-else>
              <label class="form-label" for="pgd-term">Batas bayar</label>
              <div class="term-input">
                <input id="pgd-term" v-model.number="termDays" type="number" min="0" max="180" step="1" class="form-input" />
                <span>hari setelah disahkan GM</span>
              </div>
              <button type="button" class="tax-link" @click="termOpen = false">Selesai</button>
            </template>
          </div>
        </div>

        <!-- Riwayat -->
        <div v-if="detail.history?.length" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <i class="pi pi-history text-primary"></i>
              <h3>Riwayat ({{ detail.history.length }})</h3>
            </div>
          </div>
          <ol class="history-list">
            <li v-for="h in detail.history" :key="h.id">
              <span class="history-dot"></span>
              <div>
                <div class="history-summary">{{ h.summary }}</div>
                <div class="cell-sub">{{ formatDateTime(h.createdAt) }} · {{ h.actorName }}</div>
              </div>
            </li>
          </ol>
        </div>
      </div>

      <!-- Footer drawer selalu terlihat: cek, catatan, dan tombol -->
      <template v-if="detail && proc" #footer>
        <div class="drawer-foot">
          <div v-if="editing && formChecks.length" class="checks">
            <strong>Belum bisa diteruskan:</strong>
            <ul>
              <li v-for="c in formChecks" :key="c">{{ c }}</li>
            </ul>
          </div>
          <AlertBanner v-if="detailError" variant="danger" title="Gagal" :message="detailError" @dismiss="detailError = ''" />
          <div v-if="showNote" class="field">
            <label class="form-label" for="pgd-note">
              {{ isApproverStage ? 'Catatan (wajib kalau mengembalikan atau menolak)' : 'Catatan untuk pengaju (apa yang perlu diubah)' }}
            </label>
            <textarea id="pgd-note" v-model="note" class="form-input pg-notes" rows="2" maxlength="1000" />
          </div>

          <div class="drawer-actions-bar">
            <template v-if="proc.actions.canEditProcurement || proc.actions.canReturnToStaff">
              <button v-if="proc.actions.canReturnToStaff" type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="act('procure-return')">
                <i class="pi pi-replay"></i> Kembalikan ke Pengaju
              </button>
              <span class="spacer"></span>
              <button v-if="proc.actions.canEditProcurement" type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="saveProcurement(false)">
                <i class="pi pi-save"></i> Simpan
              </button>
              <button
                v-if="proc.actions.canEditProcurement && proc.actions.canSubmitProcurement"
                type="button"
                class="btn-drawer-action btn-drawer-primary"
                :disabled="busy || formChecks.length > 0"
                @click="saveProcurement(true)"
              >
                <i class="pi pi-send"></i> Teruskan ke Cost Control
              </button>
            </template>
            <template v-else-if="proc.actions.canControl">
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="act('cc-return')">
                <i class="pi pi-replay"></i> Kembalikan ke Purchasing
              </button>
              <button type="button" class="btn-drawer-action btn-drawer-primary" :disabled="busy" @click="act('cc-accept')">
                <i class="pi pi-check"></i> Terima
              </button>
            </template>
            <template v-else-if="proc.actions.canFinanceApprove">
              <button type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="act('finance-reject')">
                <i class="pi pi-times"></i> Tolak
              </button>
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="act('finance-return')">
                <i class="pi pi-replay"></i> Kembalikan ke Purchasing
              </button>
              <button type="button" class="btn-drawer-action btn-drawer-primary" :disabled="busy" @click="act('finance-approve')">
                <i class="pi pi-check"></i> Setujui
              </button>
            </template>
            <template v-else-if="proc.actions.canRatify">
              <button type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="act('gm-reject')">
                <i class="pi pi-times"></i> Tolak
              </button>
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="act('gm-return')">
                <i class="pi pi-replay"></i> Kembalikan ke Purchasing
              </button>
              <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="busy || (detail.fundProblems?.length ?? 0) > 0" @click="act('gm-ratify')">
                <i class="pi pi-verified"></i> Sahkan
              </button>
            </template>
            <template v-else>
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-ghost" @click="detailOpen = false">Tutup</button>
            </template>
          </div>
        </div>
      </template>
    </Drawer>
  </div>
</template>

<style scoped>
/* ---------- Halaman daftar: gaya sama dengan Dashboard (DashboardView.vue) ---------- */
.pgd-page { width: 100%; max-width: 1440px; margin: 0 auto; padding-bottom: 24px; display: flex; flex-direction: column; gap: 18px; }
.overview-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.page-title { font-size: 20px; line-height: 28px; font-weight: 600; letter-spacing: -0.025em; color: #111827; margin: 0; }
.page-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; max-width: 820px; }
.ghost-btn { display: inline-flex; align-items: center; gap: 8px; height: 36px; padding: 0 14px; background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; font-size: 13.5px; font-weight: 500; color: #111827; cursor: pointer; box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05); }
.ghost-btn:hover:not(:disabled) { background: #f9fafb; }

/* Kartu gradasi */
.kpi-metric-row { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
.dropx-kpi-card { position: relative; overflow: hidden; border-radius: 12px; padding: 20px; color: #fff; display: flex; flex-direction: column; gap: 4px; box-shadow: 0 4px 14px -4px rgba(17, 24, 39, 0.16); min-width: 0; }
.dropx-kpi-card::before, .dropx-kpi-card::after { content: ''; position: absolute; border-radius: 9999px; pointer-events: none; }
.dropx-kpi-card::before { width: 126px; height: 126px; right: -28px; top: -28px; background: rgba(255, 255, 255, 0.12); }
.dropx-kpi-card::after { width: 96px; height: 96px; right: 26px; bottom: -40px; background: rgba(255, 255, 255, 0.07); }
.kpi-grad-navy { background: linear-gradient(135deg, #0b2144 0%, #034693 100%); }
.kpi-grad-emerald { background: linear-gradient(135deg, #22c55e 0%, #10b981 55%, #059669 100%); }
.kpi-grad-ocean { background: linear-gradient(135deg, #38bdf8 0%, #0ea5e9 55%, #0284c7 100%); }
.kpi-grad-amber { background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%); }
.kpi-grad-rose { background: linear-gradient(135deg, #fb7185 0%, #e11d48 100%); }
.kpi-top-row { position: relative; z-index: 1; display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
.kpi-label { font-size: 13px; color: rgba(255, 255, 255, 0.9); }
.kpi-icon-box { width: 38px; height: 38px; border-radius: 8px; background: rgba(255, 255, 255, 0.18); color: #fff; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
.kpi-value { position: relative; z-index: 1; margin-top: 6px; font-size: clamp(1.25rem, 1.55vw, 1.5rem); line-height: 1.2; font-weight: 700; color: #fff; letter-spacing: -0.025em; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.kpi-foot { position: relative; z-index: 1; margin-top: 4px; font-size: 12px; color: rgba(255, 255, 255, 0.84); }

/* Kartu putih + tabel polos */
.poital-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 20px; box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05); min-width: 0; display: flex; flex-direction: column; gap: 14px; }
.card-header-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.card-title-wrap { display: flex; align-items: center; gap: 10px; }
.card-title { margin: 0; font-size: 14.5px; font-weight: 600; letter-spacing: -0.015em; color: #111827; }
.count-chip { font-size: 12px; font-weight: 500; padding: 2px 8px; border-radius: 9999px; background: #f3f4f6; color: #6b7280; }
.search-wrap { position: relative; display: flex; align-items: center; flex: 0 1 300px; }
.search-ico { position: absolute; left: 11px; font-size: 13px; color: #9ca3af; pointer-events: none; }
.search-input { width: 100%; height: 36px; padding: 0 12px 0 32px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; font-size: 13.5px; color: #111827; outline: none; }
.search-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.15); }

.range-pills { display: inline-flex; flex-wrap: wrap; gap: 2px; align-self: flex-start; padding: 3px; border-radius: 8px; background: #f3f4f6; border: 1px solid #e5e7eb; }
.range-btn { display: inline-flex; align-items: center; gap: 6px; border: none; background: transparent; color: #6b7280; font-size: 12.5px; font-weight: 500; padding: 5px 10px; border-radius: 6px; cursor: pointer; transition: background 140ms ease, color 140ms ease; }
.range-btn:hover { color: #111827; }
.range-btn.active { background: #0b2144; color: #fff; }
.range-count { font-size: 11px; font-weight: 600; padding: 0 6px; border-radius: 9999px; background: rgba(0, 0, 0, 0.06); }
.range-btn.active .range-count { background: rgba(255, 255, 255, 0.2); }

.table-wrap { width: 100%; overflow-x: auto; }
.clean-products-table { width: 100%; border-collapse: collapse; }
.clean-products-table th { text-align: left; font-size: 12px; font-weight: 500; color: #6b7280; background: transparent; padding: 10px 14px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.clean-products-table td { padding: 12px 14px; font-size: 13.5px; color: #111827; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
.clean-products-table td strong { font-weight: 500; }
.clean-products-table tbody tr:last-child td { border-bottom: none; }
.clean-products-table th.col-price, .col-price { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.doc-no { white-space: nowrap; font-variant-numeric: tabular-nums; color: #034693; font-weight: 500; }
.unit-row { cursor: pointer; transition: background 120ms ease; }
.unit-row:hover { background: #f9fafb; }
.unit-row.active { background: #eff6ff; }
.unit-row.active:hover { background: #e5effd; }
.cell-sub { font-size: 12px; color: #6b7280; margin-top: 2px; }
.text-rose { color: #be123c; }
.text-emerald { color: #047857; }
.text-blue { color: #034693; }
.text-mine { color: #034693; font-weight: 600; }

/* Pill di header drawer */
.doc-code-pill { font-family: monospace; font-size: 0.82rem; font-weight: 700; padding: 2px 7px; border-radius: 6px; background: #f1f5f9; color: #1e293b; border: 1px solid #e2e8f0; }
.unit-badge-pill { font-size: 0.68rem; font-weight: 700; padding: 1px 6px; border-radius: 5px; text-transform: uppercase; }
.unit-its { background: #eff6ff; color: #1d4ed8; }
.unit-mice { background: #fdf4ff; color: #a21caf; }
.unit-tci { background: #f0fdf4; color: #15803d; }
.unit-klinik { background: #fff1f2; color: #be123c; }
.unit-default { background: #f1f5f9; color: #64748b; }
.stage-badge { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; font-size: 12px; font-weight: 600; border-radius: 999px; white-space: nowrap; }
.stage-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }

@media (max-width: 1200px) {
  .kpi-metric-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 768px) {
  .kpi-metric-row { grid-template-columns: 1fr; gap: 12px; }
  .search-wrap { flex-basis: 100%; }
}

.tag { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.tag.small { height: 20px; font-size: 11px; margin-left: 6px; }
.tone-neutral { background: #f3f4f6; color: #374151; }
.tone-warn { background: #fef3c7; color: #92400e; }
.tone-info { background: #eff6ff; color: #1d4ed8; }
.tone-ok { background: #d1fae5; color: #065f46; }
.tone-bad { background: #fee2e2; color: #991b1b; }

/* ---------- Drawer detail: gaya sama dengan drawer Anggaran (BudgetsView.vue) ---------- */
.drawer-header-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-right: 12px; }
.drawer-inner-content { display: flex; flex-direction: column; gap: 20px; padding: 4px 4px 12px; }
.drawer-hero-card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 20px; padding: 18px 20px; display: flex; flex-direction: column; gap: 8px; }
.drawer-title { font-size: 1.35rem; font-weight: 800; color: #0f172a; margin: 0; line-height: 1.3; }
.drawer-meta-list { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; font-size: 0.82rem; color: #64748b; }
.drawer-meta-list strong { color: #334155; }
.meta-item { display: inline-flex; align-items: center; gap: 5px; }
.text-primary { color: #034693; }

.drawer-flow-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 20px; padding: 16px 20px; display: flex; flex-direction: column; gap: 14px; }
.drawer-flow-card .section-title-wrap { font-size: 0.9rem; color: #0f172a; }
.stage-track { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); position: relative; }
.stage-track li { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 4px; position: relative; min-width: 0; padding: 0 2px; }
/* garis penghubung antar tahap */
.stage-track li:not(:first-child)::before { content: ''; position: absolute; top: 13px; right: 50%; width: 100%; height: 2px; background: #e2e8f0; z-index: 0; }
.stage-track li.st-done::before, .stage-track li.st-current::before { background: #10b981; }
.st-dot { position: relative; z-index: 1; width: 28px; height: 28px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; font-size: 0.75rem; font-weight: 700; background: #f1f5f9; color: #64748b; border: 2px solid #fff; box-shadow: 0 0 0 1px #e2e8f0; }
.st-dot .pi { font-size: 0.72rem; }
.st-label { font-size: 0.72rem; font-weight: 700; color: #0f172a; line-height: 1.25; margin-top: 2px; }
.st-actor { font-size: 0.68rem; color: #94a3b8; line-height: 1.2; }
.st-done .st-dot { background: #10b981; color: #fff; box-shadow: 0 0 0 1px #10b981; }
.st-current .st-dot { background: #034693; color: #fff; box-shadow: 0 0 0 4px rgba(3, 70, 147, 0.2); }
.st-current .st-label { color: #1d4ed8; }
.st-muted { opacity: 0.6; }

.drawer-kpi-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
.dropx-kpi-card.mini { padding: 16px 18px; }
.dropx-kpi-card.mini .kpi-value { font-size: 1.2rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; overflow-wrap: normal; }
.dropx-kpi-card.mini .kpi-value-text { font-size: 1.05rem; }
.box-label { font-size: 12px; font-weight: 500; color: inherit; opacity: 0.85; }

.note-box { margin: 0; padding: 12px 14px; border-radius: 14px; font-size: 0.84rem; line-height: 1.5; }
.note-box ul { margin: 4px 0 0; padding-left: 18px; }
.note-box.info { background: #eff6ff; color: #1e3a8a; border: 1px solid #dbeafe; }
.note-box.bad { background: #fff1f2; color: #9f1239; border: 1px solid #ffe4e6; }

.drawer-section { display: flex; flex-direction: column; gap: 12px; }
.section-header-custom { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.section-title-wrap { display: flex; align-items: center; gap: 10px; }
.section-title-wrap h3 { font-size: 0.98rem; font-weight: 700; color: #0f172a; margin: 0; }
.section-hint { margin: 2px 0 0; font-size: 0.78rem; color: #64748b; }
.step-no { flex-shrink: 0; width: 26px; height: 26px; border-radius: 8px; background: #eff6ff; color: #034693; font-size: 0.8rem; font-weight: 800; display: inline-flex; align-items: center; justify-content: center; }
.count-badge { flex-shrink: 0; padding: 3px 10px; border-radius: 999px; font-size: 0.74rem; font-weight: 700; }
.count-badge.ok { background: #ecfdf5; color: #047857; }
.count-badge.warn { background: #fffbeb; color: #b45309; }

/* Tabel di drawer: sama dengan tabel Rincian Pos Anggaran */
.drawer-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.drawer-table th { text-align: left; font-size: 12px; font-weight: 500; color: #6b7280; background: transparent; padding: 10px 14px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.drawer-table td { padding: 12px 14px; border-bottom: 1px solid #f3f4f6; color: #111827; vertical-align: middle; }
.drawer-table tbody tr:last-child td { border-bottom: none; }
.drawer-table .money-col { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.drawer-table .strong { font-weight: 600; }
.drawer-table tr.picked td { background: #eff6ff; }
.cell-main { font-weight: 600; color: #0f172a; }
.cell-sub { font-size: 0.74rem; color: #64748b; margin-top: 2px; }


/* Baris penawaran vendor */
.quote-list { display: flex; flex-direction: column; gap: 6px; }
.quote-row { display: grid; grid-template-columns: 32px minmax(0, 1fr) 168px 112px 74px 30px; gap: 8px; align-items: center; padding: 6px 8px; border: 1px solid transparent; border-radius: 12px; }
.quote-row.picked { background: #f5f9ff; border-color: #bfdbfe; }
.quote-head { padding-top: 0; padding-bottom: 0; font-size: 12px; font-weight: 500; color: #6b7280; }
.pick { display: flex; justify-content: center; }
.pick input { width: 17px; height: 17px; accent-color: #034693; cursor: pointer; }
.pick input:disabled { cursor: not-allowed; }
.vendor-cell { display: flex; align-items: center; min-width: 0; }
.vendor-cell .form-input { flex: 1; }
.add-row { align-self: flex-start; display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 14px; margin: 4px 0 0 8px; border: 1px dashed #bfdbfe; border-radius: 10px; background: #fff; color: #034693; font-size: 0.8rem; font-weight: 700; cursor: pointer; }
.add-row .pi { font-size: 0.72rem; }
.add-row:hover:not(:disabled) { background: #eff6ff; }
.add-row:disabled { color: #94a3b8; border-color: #e2e8f0; cursor: not-allowed; }
.icon-btn { width: 30px; height: 30px; border: none; background: none; color: #94a3b8; cursor: pointer; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center; }
.icon-btn .pi { font-size: 0.75rem; }
.icon-btn:hover { background: #fff1f2; color: #e11d48; }

/* Input rupiah dibuat seukuran input lain */
.money-cell { display: flex; align-items: center; min-width: 0; }
.money-cell.end { justify-content: flex-end; margin-left: auto; max-width: 180px; }
.money-cell :deep(.currency-input-wrap) { min-height: 36px; border-radius: 10px; }
.money-cell :deep(.currency-prefix) { padding: 0 8px; font-size: 12px; font-weight: 600; }
.money-cell :deep(.currency-field) { min-height: 34px; padding: 4px 10px; font-size: 13px; font-weight: 600; text-align: right; font-variant-numeric: tabular-nums; }

.compare-bar { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; padding: 12px 16px; border-radius: 14px; border: 1px solid; }
.compare-bar > div { display: flex; flex-direction: column; gap: 3px; }
.compare-bar strong { font-size: 1rem; font-weight: 800; font-variant-numeric: tabular-nums; }
.compare-bar.ok { background: #ecfdf5; border-color: #d1fae5; color: #047857; }
.compare-bar.warn { background: #fffbeb; border-color: #fef3c7; color: #b45309; }
.compare-bar.bad { background: #fef2f2; border-color: #fecaca; color: #b91c1c; }
.compare-note { font-size: 0.74rem; font-weight: 500; }
.term-row { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; font-size: 0.82rem; color: #475569; }
.term-row .pi { color: #94a3b8; }
.term-row strong { color: #0f172a; }
.term-row .form-label { margin: 0; }
.term-input { display: inline-flex; align-items: center; gap: 8px; font-size: 0.82rem; color: #64748b; }
.term-input .form-input { width: 84px; }
.tax-link { margin-left: 4px; padding: 0; border: 0; background: none; color: #034693; font-size: 0.78rem; font-weight: 600; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
.link-btn { border: none; background: none; padding: 0; color: #034693; font-size: 0.8rem; font-weight: 600; cursor: pointer; white-space: nowrap; }
.link-btn:hover { text-decoration: underline; }
.total-line { display: flex; justify-content: flex-end; align-items: baseline; gap: 16px; padding: 4px 14px 0; font-size: 0.85rem; color: #64748b; }
.total-line strong { font-size: 1.05rem; font-weight: 800; color: #0f172a; }

.history-list { list-style: none; margin: 0; padding: 0 0 0 4px; display: flex; flex-direction: column; gap: 12px; }
.history-list li { display: flex; gap: 12px; align-items: flex-start; }
.history-dot { flex-shrink: 0; width: 10px; height: 10px; border-radius: 50%; margin-top: 5px; background: #034693; box-shadow: 0 0 0 3px #eff6ff; }
.history-summary { font-size: 0.85rem; color: #0f172a; font-weight: 500; }
.hint-text { margin: 0; font-size: 0.84rem; color: #475569; }

/* Footer drawer: cek, catatan, tombol */
.drawer-foot { display: flex; flex-direction: column; gap: 10px; width: 100%; }
.checks { font-size: 0.8rem; line-height: 1.5; color: #b45309; background: #fffbeb; border: 1px solid #fef3c7; border-radius: 12px; padding: 8px 12px; }
.checks ul { margin: 2px 0 0; padding-left: 18px; }
.drawer-actions-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.spacer { flex: 1; }
.btn-drawer-action { display: inline-flex; align-items: center; gap: 6px; padding: 9px 16px; border-radius: 10px; font-size: 0.82rem; font-weight: 700; border: 1px solid transparent; cursor: pointer; transition: all 140ms ease; white-space: nowrap; }
.btn-drawer-action .pi { font-size: 0.78rem; }
.btn-drawer-primary { background: #034693; color: #fff; }
.btn-drawer-primary:hover:not(:disabled) { background: #023470; }
.btn-drawer-success { background: #10b981; color: #fff; }
.btn-drawer-success:hover:not(:disabled) { background: #059669; }
.btn-drawer-ghost { background: #f8fafc; color: #1e293b; border-color: #e2e8f0; }
.btn-drawer-ghost:hover:not(:disabled) { background: #fff; border-color: #cbd5e1; }
.btn-drawer-danger { background: #fff; color: #e11d48; border-color: #fecdd3; }
.btn-drawer-danger:hover:not(:disabled) { background: #fff1f2; }
.btn-drawer-action:disabled { opacity: 0.5; cursor: not-allowed; }

.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.form-label { font-size: 0.8rem; font-weight: 600; color: #334155; }
.form-input { height: 36px; padding: 0 10px; border: 1px solid #e2e8f0; border-radius: 10px; font-size: 0.82rem; color: #0f172a; background: #fff; outline: none; width: 100%; min-width: 0; transition: all 140ms ease; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.15); }
.pg-notes { height: auto; padding: 8px 10px; resize: vertical; font-family: inherit; }

@media (max-width: 720px) {
  .drawer-kpi-grid { grid-template-columns: 1fr; }
  .stage-track { grid-template-columns: repeat(4, minmax(0, 1fr)); row-gap: 12px; }
  .stage-track li::before { display: none; }
  .quote-row { grid-template-columns: 32px 1fr 1fr; }
  .quote-head { display: none; }
  .compare-bar { grid-template-columns: 1fr; }
}
</style>

<style>
/* Footer drawer Pengadaan (drawer di-teleport ke body, jadi tidak bisa pakai scoped) */
.pgd-detail-drawer .p-drawer-footer { padding: 14px 24px 18px; border-top: 1px solid #e2e8f0; background: #fff; box-shadow: 0 -8px 20px -16px rgba(15, 23, 42, 0.3); }
</style>
