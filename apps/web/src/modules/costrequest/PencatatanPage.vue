<script setup lang="ts">
/**
 * FIN-27 Pencatatan Pengeluaran.
 * Bendahara mencatat pembayaran pengadaan yang sudah disahkan GM PMO: pajak (PPN dan PPh), rekening sumber
 * (penerima block grant), tanggal bayar, dan nomor bukti. Pajak ditentukan Bendahara di sini, bukan oleh Purchasing
 * (21 Des 2026). Saat dicatat, komitmen DRAUK menjadi realisasi dan jurnal diposting. Pembayaran bisa dibatalkan
 * dengan alasan. Server tetap memeriksa izin dan menghitung ulang pajaknya.
 */
import { useRoute } from 'vue-router';
import { useSorot } from '../../composables/useSorot';
import { ref, computed, onMounted } from 'vue';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah, formatRupiahCompact, formatDateTime, formatDate } from '../../utils/format';
import Drawer from 'primevue/drawer';
import AlertBanner from '../../components/AlertBanner.vue';
import StateBanner from '../../components/StateBanner.vue';
import { PPH_OPTIONS, PRICE_BASIS_OPTIONS, SPEND_OPTIONS, previewTax, spreadExtra, type TaxInfo } from './pajak';

interface Row {
  id: string;
  docNumber: string;
  title: string;
  status: string;
  totalAmount: number;
  returnNote: string | null;
  returnedTo: 'STAFF' | 'PURCHASING' | null;
  createdByName: string;
  createdAt: string;
  submittedAt: string | null;
  decidedAt: string | null;
  paidAt: string | null;
  completedRef: string | null;
  // FIN-51
  dueDate: string | null;
  overdueDays: number | null;
  aging: 'BELUM' | 'D1_30' | 'D31_60' | 'D60' | null;
  businessUnit: { id: string; code: string; name: string };
  budget: { id: string; docNumber: string };
  history?: { id: string; action: string; summary: string; actorName: string; createdAt: string }[];
}
interface BankOption { id: string; code: string; bankName: string; accountNumberMasked: string; accountHolder: string; glAccountCode: string }
interface Payment {
  /** Fixed cost dari Manajer Unit, tanpa Purchasing. Dikembalikan ke pengaju. */
  isFixedCost: boolean;
  id: string;
  docNumber: string;
  status: string;
  amount: number;
  today: string;
  lines: { lineId: string; accountCode: string; description: string; amount: number }[];
  // FIN-49
  tax: TaxInfo;
  /** Harga final sebelum pajak, per item untuk pratinjau beban per pos. */
  price: number;
  items: { lineId: string; base: number }[];
  /** Isian awal form pajak: tersimpan, tebakan dari item dan vendor, atau tanpa pajak (fixed cost). */
  taxForm: { spendType: string | null; priceBasis: string; pphType: string; pphRate: number; pphBorne: boolean; source: 'saved' | 'guess' | 'none'; guessFrom: string | null };
  pphLine: { accountCode: string; amount: number } | null;
  accounts: BankOption[];
  vendor: { id: string; code: string; name: string; bankName?: string | null; bankAccountNo?: string | null; bankAccountHolder?: string | null } | null;
  payment: {
    paidAt: string | null;
    paymentRef: string | null;
    recordedAt: string | null;
    bankAccount: BankOption | null;
    journal: { id: string; journalNumber: string; status: string; entryDate: string } | null;
  } | null;
  voidReason: string | null;
  problems: string[];
  actions: { canRecord: boolean; canReturn: boolean; canVoid: boolean };
}

const STATUSES = ['MENUNGGU_BENDAHARA', 'SELESAI'];
const FILTERS = [
  { key: 'todo', label: 'Belum dibayar', statuses: ['MENUNGGU_BENDAHARA'] },
  { key: 'overdue', label: 'Lewat jatuh tempo', statuses: ['MENUNGGU_BENDAHARA'] },
  { key: 'paid', label: 'Sudah dibayar', statuses: ['SELESAI'] },
  { key: 'all', label: 'Semua', statuses: STATUSES },
];

const loading = ref(true);
const errorMsg = ref('');
const notice = ref('');
const rows = ref<Row[]>([]);
const statusFilter = ref('todo');
const search = ref('');

const inFilter = (r: Row, key: string) =>
  (FILTERS.find((f) => f.key === key)?.statuses ?? []).includes(r.status) && (key !== 'overdue' || (r.overdueDays ?? 0) > 0);

// FIN-51: umur utang vendor yang belum dibayar.
const AGING = [
  { key: 'BELUM', label: 'Belum jatuh tempo', tone: 'ok' },
  { key: 'D1_30', label: 'Lewat 1 sampai 30 hari', tone: 'warn' },
  { key: 'D31_60', label: 'Lewat 31 sampai 60 hari', tone: 'bad' },
  { key: 'D60', label: 'Lewat lebih dari 60 hari', tone: 'bad' },
] as const;
const aging = computed(() =>
  AGING.map((a) => {
    const list = rows.value.filter((r) => r.aging === a.key);
    return { ...a, count: list.length, amount: list.reduce((s, r) => s + r.totalAmount, 0) };
  })
);
function dueText(r: Row) {
  if (!r.dueDate) return '-';
  if (r.status !== 'MENUNGGU_BENDAHARA' || r.overdueDays === null) return formatDate(r.dueDate);
  if (r.overdueDays > 0) return `Lewat ${r.overdueDays} hari`;
  if (r.overdueDays === 0) return 'Hari ini';
  return `${-r.overdueDays} hari lagi`;
}
const dueTone = (r: Row) => (r.overdueDays === null ? '' : r.overdueDays > 30 ? 'due-bad' : r.overdueDays > 0 ? 'due-warn' : r.overdueDays >= -3 ? 'due-soon' : '');
const matchesSearch = (r: Row) => {
  const q = search.value.trim().toLowerCase();
  return !q || [r.docNumber, r.title, r.businessUnit.name, r.businessUnit.code, r.createdByName, r.completedRef ?? ''].some((v) => v.toLowerCase().includes(q));
};
const filtered = computed(() => rows.value.filter((r) => inFilter(r, statusFilter.value) && matchesSearch(r)));
const countFor = (k: string) => rows.value.filter((r) => inFilter(r, k)).length;
/** Pembayaran yang dibatalkan dan perlu dicatat ulang. */
const isVoided = (r: Row) => r.status === 'MENUNGGU_BENDAHARA' && Boolean(r.returnNote) && !r.returnedTo;
const thisMonth = new Date().toISOString().slice(0, 7);
const kpi = computed(() => {
  const sum = (list: Row[]) => ({ count: list.length, amount: list.reduce((s, r) => s + r.totalAmount, 0) });
  const paid = rows.value.filter((r) => r.status === 'SELESAI');
  return {
    todo: sum(rows.value.filter((r) => r.status === 'MENUNGGU_BENDAHARA')),
    month: sum(paid.filter((r) => r.paidAt?.slice(0, 7) === thisMonth)),
    paid: sum(paid),
    voided: sum(rows.value.filter(isVoided)),
  };
});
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
    rows.value = (res.data ?? []).filter((r) => STATUSES.includes(r.status));
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat daftar pengeluaran.';
  } finally {
    loading.value = false;
  }
}

// ---------------- Detail ----------------
const detailOpen = ref(false);
const detail = ref<Row | null>(null);
const pay = ref<Payment | null>(null);
const detailError = ref('');
const busy = ref(false);
const form = ref({ bankAccountId: '', paidAt: '', paymentRef: '', note: '' });
/** Catatan untuk mengembalikan ke Purchasing atau alasan membatalkan pembayaran. */
const noteMode = ref<'' | 'return' | 'void'>('');
const noteText = ref('');

// Pajak pengadaan, ditentukan Bendahara sebelum mencatat pembayaran.
const tax = ref({ spendType: '' as string, priceBasis: 'NON_PKP', pphType: 'NONE', pphRate: 0, pphBorne: false });
function pickSpend(v: string) {
  tax.value.spendType = v;
  const pph = SPEND_OPTIONS.find((o) => o.value === v)?.pphType;
  if (pph) {
    tax.value.pphType = pph;
    tax.value.pphRate = PPH_OPTIONS.find((o) => o.value === pph)?.rate ?? 0;
  }
}
function onPphType() {
  tax.value.pphRate = PPH_OPTIONS.find((o) => o.value === tax.value.pphType)?.rate ?? 0;
  if (tax.value.pphType === 'NONE') tax.value.pphBorne = false;
}
const editingTax = computed(() => Boolean(pay.value?.actions.canRecord));
const preview = computed(() =>
  previewTax(pay.value?.price ?? 0, tax.value.priceBasis, tax.value.pphType, tax.value.pphType === 'NONE' ? 0 : Number(tax.value.pphRate) || 0, tax.value.pphBorne)
);
/** Tambahan beban di atas harga final (PPN di atas harga, PPh ditanggung PMO). Dibebankan ke pos DRAUK saat dicatat. */
const extraBeban = computed(() => Math.round((preview.value.beban - preview.value.price) * 100) / 100);
/** Nominal ke vendor: pratinjau selama Bendahara mengisi pajak, nilai tersimpan setelah dibayar. */
const netAmount = computed(() => (editingTax.value ? preview.value.net : pay.value?.amount ?? 0));
const pphLabelOf = (v: string) => (PPH_OPTIONS.find((o) => o.value === v)?.label ?? '').replace(/ \(.*\)$/, '');
/** Baris jurnal per pos DRAUK, dengan tambahan beban pajak dibagi sebanding harga item seperti di server. */
const linesView = computed(() => {
  const p = pay.value;
  if (!p) return [];
  if (!editingTax.value) return p.lines;
  const shares = spreadExtra(p.items.map((i) => i.base), extraBeban.value);
  const per = new Map<string, number>();
  p.items.forEach((i, k) => per.set(i.lineId, Math.round(((per.get(i.lineId) ?? 0) + i.base + shares[k]) * 100) / 100));
  return p.lines.map((l) => ({ ...l, amount: per.get(l.lineId) ?? l.amount }));
});
const pphLineView = computed(() => {
  const p = pay.value;
  if (!p) return null;
  if (!editingTax.value) return p.pphLine ? { ...p.pphLine, label: p.tax.pphLabel ?? '', rate: p.tax.pphRate, dpp: p.tax.dpp } : null;
  const code = PPH_OPTIONS.find((o) => o.value === tax.value.pphType)?.accountCode;
  return code && preview.value.pph > 0
    ? { accountCode: code, amount: preview.value.pph, label: pphLabelOf(tax.value.pphType), rate: Number(tax.value.pphRate) || 0, dpp: preview.value.dpp }
    : null;
});

const formChecks = computed(() => {
  const list: string[] = [];
  if (editingTax.value && tax.value.pphType !== 'NONE') {
    const r = Number(tax.value.pphRate);
    if (!(r > 0)) list.push('Isi tarif PPh lebih dari 0%.');
    else if (!/^\d{1,2}(\.\d{1,2})?$/.test(String(r))) list.push('Tarif PPh berupa persen di bawah 100, maksimal 2 angka di belakang koma.');
  }
  if (!form.value.bankAccountId) list.push('Pilih rekening sumber pembayaran.');
  if (!form.value.paidAt) list.push('Isi tanggal bayar.');
  else if (pay.value && form.value.paidAt > pay.value.today) list.push('Tanggal bayar tidak boleh setelah hari ini.');
  if (form.value.paymentRef.trim().length < 3) list.push('Isi nomor bukti bayar, minimal 3 karakter.');
  return list;
});
const selectedAccount = computed(() => pay.value?.accounts.find((a) => a.id === form.value.bankAccountId) ?? null);

async function openDetail(id: string) {
  tandai(id);
  detailError.value = '';
  noteMode.value = '';
  noteText.value = '';
  try {
    const [d, p] = await Promise.all([api.get<Row>(`/cost-requests/${id}`), api.get<Payment>(`/cost-requests/${id}/pembayaran`)]);
    detail.value = d.data ?? null;
    pay.value = p.data ?? null;
    form.value = {
      bankAccountId: pay.value?.accounts.length === 1 ? pay.value.accounts[0].id : '',
      paidAt: pay.value?.today ?? '',
      paymentRef: '',
      note: '',
    };
    const t = pay.value?.taxForm;
    if (t) tax.value = { spendType: t.spendType ?? '', priceBasis: t.priceBasis, pphType: t.pphType, pphRate: t.pphRate, pphBorne: t.pphBorne };
    detailOpen.value = true;
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal membuka pengeluaran.';
  }
}

async function record() {
  if (!pay.value || formChecks.value.length) return;
  busy.value = true;
  detailError.value = '';
  try {
    await api.post(`/cost-requests/${pay.value.id}/pembayaran`, {
      bankAccountId: form.value.bankAccountId,
      paidAt: form.value.paidAt,
      paymentRef: form.value.paymentRef.trim(),
      amount: String(Math.round(netAmount.value * 100) / 100),
      ...(form.value.note.trim() ? { note: form.value.note.trim() } : {}),
      tax: {
        spendType: tax.value.spendType || null,
        priceBasis: tax.value.priceBasis,
        pphType: tax.value.pphType,
        pphRate: tax.value.pphType === 'NONE' ? '0' : String(Math.round((Number(tax.value.pphRate) || 0) * 100) / 100),
        pphBorne: tax.value.pphType !== 'NONE' && tax.value.pphBorne,
      },
    });
    notice.value = `Pembayaran ${pay.value.docNumber} dicatat. Sisa anggaran unit sudah berkurang dan jurnal diposting.`;
    detailOpen.value = false;
    await load();
  } catch (err) {
    detailError.value = err instanceof ApiClientError ? err.message : 'Gagal mencatat pembayaran.';
  } finally {
    busy.value = false;
  }
}

/** Kembalikan ke Purchasing (fixed cost: ke pengaju) atau batalkan pembayaran. Klik pertama membuka kolom catatan. */
async function withNote(mode: 'return' | 'void') {
  if (!pay.value) return;
  if (noteMode.value !== mode) {
    noteMode.value = mode;
    noteText.value = '';
    detailError.value = '';
    return;
  }
  busy.value = true;
  detailError.value = '';
  try {
    if (mode === 'return') {
      await api.post(`/cost-requests/${pay.value.id}/bendahara-return`, { note: noteText.value.trim() });
      notice.value = `${pay.value.docNumber} dikembalikan ke ${pay.value.isFixedCost ? 'pengaju' : 'Purchasing'}. Komitmen anggarannya dilepas.`;
    } else {
      await api.post(`/cost-requests/${pay.value.id}/pembayaran/batal`, { reason: noteText.value.trim() });
      notice.value = `Pembayaran ${pay.value.docNumber} dibatalkan. Jurnal sudah dibalik dan pengajuan kembali ke antrean Bendahara.`;
    }
    detailOpen.value = false;
    await load();
  } catch (err) {
    detailError.value = err instanceof ApiClientError ? err.message : 'Gagal menyimpan.';
  } finally {
    busy.value = false;
  }
}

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
    <section class="overview-header">
      <div>
        <h1 class="page-title">Pembayaran</h1>
        <p class="page-subtitle">
          Bendahara menentukan pajak dan mencatat pembayaran pengadaan yang sudah disahkan GM PMO. Pembayaran mengurangi sisa anggaran unit dan langsung membuat jurnal.
        </p>
      </div>
      <button type="button" class="ghost-btn" :disabled="loading" @click="load">
        <i class="pi pi-refresh" :class="{ 'pi-spin': loading }"></i>
        Muat Ulang
      </button>
    </section>

    <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <section class="kpi-metric-row" aria-label="Ringkasan pengeluaran">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Siap Dibayar</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-wallet"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.todo.amount)">{{ formatRupiahCompact(kpi.todo.amount) }}</div>
        <span class="kpi-foot">{{ kpi.todo.count }} pengadaan disahkan GM</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Dibayar Bulan Ini</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-calendar"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.month.amount)">{{ formatRupiahCompact(kpi.month.amount) }}</div>
        <span class="kpi-foot">{{ kpi.month.count }} pembayaran</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Total Sudah Dibayar</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-check-circle"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.paid.amount)">{{ formatRupiahCompact(kpi.paid.amount) }}</div>
        <span class="kpi-foot">{{ kpi.paid.count }} pengadaan selesai</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Perlu Dicatat Ulang</span>
          <span class="kpi-icon-box" aria-hidden="true"><i class="pi pi-replay"></i></span>
        </div>
        <div class="kpi-value" :title="formatRupiah(kpi.voided.amount)">{{ formatRupiahCompact(kpi.voided.amount) }}</div>
        <span class="kpi-foot">{{ kpi.voided.count }} pembayaran dibatalkan</span>
      </article>
    </section>

    <article class="poital-card">
      <div class="card-header-bar">
        <div class="card-title-wrap">
          <h2 class="card-title">Daftar Pengeluaran</h2>
          <span class="count-chip">{{ filtered.length }} dari {{ rows.length }}</span>
        </div>
        <div class="search-wrap">
          <i class="pi pi-search search-ico"></i>
          <input v-model="search" type="search" class="search-input" maxlength="100" placeholder="Cari nomor, judul, unit, atau bukti" aria-label="Cari pengeluaran" />
        </div>
      </div>

      <div class="aging-strip" aria-label="Umur utang vendor yang belum dibayar">
        <div v-for="a in aging" :key="a.key" class="aging-box" :class="[`aging-${a.tone}`, { empty: a.count === 0 }]">
          <span class="aging-label">{{ a.label }}</span>
          <strong>{{ formatRupiah(a.amount) }}</strong>
          <span class="aging-count">{{ a.count }} pengadaan</span>
        </div>
      </div>

      <div class="range-pills" role="group" aria-label="Filter status bayar">
        <button v-for="f in FILTERS" :key="f.key" type="button" class="range-btn" :class="{ active: statusFilter === f.key }" @click="statusFilter = f.key">
          {{ f.label }}
          <span class="range-count">{{ countFor(f.key) }}</span>
        </button>
      </div>

      <StateBanner v-if="loading" state="loading" title="Memuat Pengeluaran" message="Mengambil pengadaan yang sudah disahkan GM PMO..." />
      <StateBanner
        v-else-if="filtered.length === 0"
        state="empty"
        :title="rows.length === 0 ? 'Belum Ada Pengeluaran' : 'Tidak Ada yang Cocok'"
        :message="rows.length === 0 ? 'Pengadaan akan muncul di sini setelah disahkan GM PMO.' : 'Coba pilih filter lain atau ubah kata kunci.'"
      />

      <div v-else class="table-wrap">
        <table class="clean-products-table">
          <thead>
            <tr>
              <th>Nomor</th>
              <th>Judul</th>
              <th>Unit</th>
              <th class="col-price">Nominal</th>
              <th>Jatuh tempo</th>
              <th>Tanggal bayar</th>
              <th>No. bukti</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in filtered" :key="r.id" class="unit-row" :class="{ active: r.status === 'MENUNGGU_BENDAHARA', 'is-sorot': r.id === sorotId }" @click="openDetail(r.id)">
              <td class="doc-no">{{ r.docNumber }}</td>
              <td>
                <strong>{{ r.title }}</strong>
                <div class="cell-sub">{{ r.createdByName }} · {{ formatDateTime(r.submittedAt ?? r.createdAt) }}</div>
              </td>
              <td>{{ $unit(r.businessUnit) }}</td>
              <td class="col-price"><strong>{{ formatRupiah(r.totalAmount) }}</strong></td>
              <td>
                <span :class="dueTone(r)">{{ dueText(r) }}</span>
                <div v-if="r.dueDate && r.status === 'MENUNGGU_BENDAHARA'" class="cell-sub">{{ formatDate(r.dueDate) }}</div>
              </td>
              <td>{{ r.paidAt ? formatDate(r.paidAt) : '-' }}</td>
              <td>{{ r.completedRef || '-' }}</td>
              <td>
                <span class="tag" :class="r.status === 'SELESAI' ? 'tone-ok' : 'tone-warn'">{{ r.status === 'SELESAI' ? 'Sudah dibayar' : 'Belum dibayar' }}</span>
                <div v-if="isVoided(r)" class="cell-sub text-rose">Pembayaran dibatalkan, catat ulang</div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </article>

    <Drawer v-model:visible="detailOpen" position="right" :style="{ width: '760px', maxWidth: '96vw' }" class="pct-detail-drawer">
      <template #header>
        <div v-if="detail" class="drawer-header-meta">
          <span class="doc-code-pill">{{ detail.docNumber }}</span>
          <span class="unit-badge-pill" :class="unitBadgeClass(detail.businessUnit.code)">{{ $unit(detail.businessUnit) }}</span>
          <span class="stage-badge" :class="detail.status === 'SELESAI' ? 'tone-ok' : 'tone-warn'">
            <span class="stage-dot"></span>{{ detail.status === 'SELESAI' ? 'Sudah dibayar' : 'Belum dibayar' }}
          </span>
        </div>
      </template>

      <div v-if="detail && pay" class="drawer-inner-content">
        <div class="drawer-hero-card">
          <h2 class="drawer-title">{{ detail.title }}</h2>
          <div class="drawer-meta-list">
            <span class="meta-item"><i class="pi pi-user"></i> Diajukan oleh: <strong>{{ detail.createdByName }}</strong></span>
            <span class="meta-item"><i class="pi pi-database"></i> DRAUK: <strong>{{ detail.budget.docNumber }}</strong></span>
          </div>
        </div>

        <div class="drawer-kpi-grid">
          <div class="dropx-kpi-card mini kpi-grad-navy">
            <span class="kpi-label">Nominal Dibayar</span>
            <div class="kpi-value">{{ formatRupiah(netAmount) }}</div>
            <span v-if="editingTax" class="kpi-foot">
              <template v-if="preview.pph > 0 && tax.pphBorne">Tagihan vendor penuh. {{ pphLabelOf(tax.pphType) }} {{ formatRupiah(preview.pph) }} ditanggung PMO</template>
              <template v-else-if="preview.pph > 0">Tagihan {{ formatRupiah(preview.total) }} dikurangi {{ pphLabelOf(tax.pphType) }} {{ formatRupiah(preview.pph) }}</template>
              <template v-else-if="preview.total !== preview.price">Harga final ditambah PPN {{ formatRupiah(preview.ppn) }}</template>
              <template v-else>Sama dengan harga final yang disahkan GM</template>
            </span>
            <span v-else class="kpi-foot">
              <template v-if="pay.tax.pph > 0 && pay.tax.pphBorne">Tagihan vendor penuh. {{ pay.tax.pphLabel }} {{ formatRupiah(pay.tax.pph) }} ditanggung PMO</template>
              <template v-else-if="pay.tax.pph > 0">Tagihan {{ formatRupiah(pay.tax.total) }} dikurangi {{ pay.tax.pphLabel }} {{ formatRupiah(pay.tax.pph) }}</template>
              <template v-else>Sama dengan tagihan vendor</template>
            </span>
          </div>
          <div class="dropx-kpi-card mini kpi-grad-emerald">
            <span class="kpi-label">Vendor</span>
            <div class="kpi-value kpi-value-text">{{ pay.vendor?.name ?? '-' }}</div>
            <span class="kpi-foot">
              {{ pay.vendor?.bankName ? `${pay.vendor.bankName} ${pay.vendor.bankAccountNo ?? ''} a.n. ${pay.vendor.bankAccountHolder ?? '-'}` : 'Rekening vendor belum diisi di master vendor' }}
            </span>
          </div>
        </div>

        <p v-if="pay.voidReason" class="note-box info"><strong>Pembayaran sebelumnya dibatalkan:</strong> {{ pay.voidReason }}</p>
        <div v-if="pay.problems.length" class="note-box bad">
          <strong>Belum bisa dicatat:</strong>
          <ul>
            <li v-for="p in pay.problems" :key="p">{{ p }}</li>
          </ul>
        </div>

        <!-- Pembayaran yang sudah tercatat -->
        <div v-if="pay.payment" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <i class="pi pi-check-circle text-primary"></i>
              <h3>Pembayaran Tercatat</h3>
            </div>
          </div>
          <dl class="info-grid">
            <div><dt>Tanggal bayar</dt><dd>{{ pay.payment.paidAt ? formatDate(pay.payment.paidAt) : '-' }}</dd></div>
            <div><dt>Nomor bukti</dt><dd>{{ pay.payment.paymentRef || '-' }}</dd></div>
            <div>
              <dt>Rekening sumber</dt>
              <dd>{{ pay.payment.bankAccount ? `${pay.payment.bankAccount.bankName} ${pay.payment.bankAccount.accountNumberMasked}` : '-' }}</dd>
            </div>
            <div><dt>Jurnal</dt><dd>{{ pay.payment.journal?.journalNumber ?? '-' }}</dd></div>
            <div>
              <dt>Pajak</dt>
              <dd>
                {{ pay.tax.basisLabel }} ·
                {{ pay.tax.pph > 0 ? `${pay.tax.pphLabel} ${pay.tax.pphRate.toLocaleString('id-ID')}%${pay.tax.pphBorne ? ' ditanggung PMO' : ''}` : 'Tanpa PPh' }}
              </dd>
            </div>
            <div><dt>Pajak ditentukan oleh</dt><dd>{{ pay.tax.checkedByName ?? '-' }}</dd></div>
            <div><dt>Dicatat pada</dt><dd>{{ pay.payment.recordedAt ? formatDateTime(pay.payment.recordedAt) : '-' }}</dd></div>
          </dl>
        </div>

        <!-- Pajak: ditentukan Bendahara, bukan Purchasing -->
        <div v-if="editingTax" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <span class="step-no">1</span>
              <div>
                <h3>Pajak</h3>
                <p class="section-hint">
                  Cocokkan dengan faktur dan dokumen pajak vendor. PPh dihitung dari DPP. Harga final dari Purchasing
                  {{ formatRupiah(pay.price) }}.
                </p>
              </div>
            </div>
          </div>
          <div class="tax-panel">
            <div class="tax-panel-head">
              <div class="tax-panel-sum">
                <strong>
                  {{ tax.priceBasis === 'NON_PKP' ? 'Tanpa PPN' : tax.priceBasis === 'EXCL_PPN' ? 'PPN 11% ditambah' : 'PPN 11% termasuk' }}
                  <span class="tax-dot">·</span>
                  <template v-if="tax.pphType !== 'NONE'">{{ pphLabelOf(tax.pphType) }} {{ (Number(tax.pphRate) || 0).toLocaleString('id-ID') }}%{{ tax.pphBorne ? ' ditanggung PMO' : ' dipotong' }}</template>
                  <template v-else>Tanpa PPh</template>
                </strong>
                <span class="tax-panel-why">
                  <template v-if="pay.taxForm.source === 'guess'">Saran sistem dari {{ pay.taxForm.guessFrom ?? 'item pengadaan' }} dan status PKP vendor. Ubah kalau tidak sesuai faktur.</template>
                  <template v-else-if="pay.taxForm.source === 'saved'">Terisi dari pajak yang tersimpan sebelumnya.</template>
                  <template v-else>Tanpa vendor, jadi awalnya tanpa pajak. Isi kalau tagihannya kena pajak.</template>
                </span>
              </div>
            </div>
            <div class="tax-opts">
              <div class="tax-opt-row">
                <span class="tax-opt-label">Jenis belanja</span>
                <div class="seg" role="radiogroup" aria-label="Jenis belanja">
                  <button
                    v-for="o in SPEND_OPTIONS"
                    :key="o.value"
                    type="button"
                    role="radio"
                    class="seg-btn"
                    :class="{ active: tax.spendType === o.value }"
                    :aria-checked="tax.spendType === o.value"
                    @click="pickSpend(o.value)"
                  >
                    {{ o.label }}
                  </button>
                </div>
              </div>
              <div class="tax-opt-row">
                <span class="tax-opt-label">Harga vendor</span>
                <div class="seg" role="radiogroup" aria-label="Dasar harga vendor">
                  <button
                    v-for="o in PRICE_BASIS_OPTIONS"
                    :key="o.value"
                    type="button"
                    role="radio"
                    class="seg-btn"
                    :class="{ active: tax.priceBasis === o.value }"
                    :aria-checked="tax.priceBasis === o.value"
                    :title="o.hint"
                    @click="tax.priceBasis = o.value"
                  >
                    {{ o.label }}
                  </button>
                </div>
              </div>
              <div class="tax-opt-row">
                <label class="tax-opt-label" for="pct-pph">Jenis PPh</label>
                <div class="tax-pph">
                  <select id="pct-pph" v-model="tax.pphType" class="form-input" @change="onPphType">
                    <option v-for="o in PPH_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
                  </select>
                  <template v-if="tax.pphType !== 'NONE'">
                    <input id="pct-pph-rate" v-model.number="tax.pphRate" type="number" min="0.01" max="99.99" step="0.01" class="form-input tax-rate" aria-label="Tarif PPh (%)" />
                    <span class="tax-pct">%</span>
                  </template>
                </div>
              </div>
              <div v-if="tax.pphType !== 'NONE'" class="tax-opt-row">
                <span class="tax-opt-label">PPh</span>
                <div class="seg" role="radiogroup" aria-label="Penanggung PPh">
                  <button type="button" role="radio" class="seg-btn" :class="{ active: !tax.pphBorne }" :aria-checked="!tax.pphBorne" @click="tax.pphBorne = false">Dipotong dari pembayaran</button>
                  <button type="button" role="radio" class="seg-btn" :class="{ active: tax.pphBorne }" :aria-checked="tax.pphBorne" @click="tax.pphBorne = true">Ditanggung PMO</button>
                </div>
              </div>
            </div>
            <p v-if="extraBeban > 0" class="tax-opt-note">
              <i class="pi pi-info-circle" aria-hidden="true"></i>
              Beban ke pagu jadi {{ formatRupiah(preview.beban) }}, lebih besar {{ formatRupiah(extraBeban) }} dari harga final karena
              {{ tax.priceBasis === 'EXCL_PPN' && tax.pphBorne && preview.pph > 0 ? 'PPN ditambah di atas harga dan PPh ditanggung PMO' : tax.priceBasis === 'EXCL_PPN' ? 'PPN ditambah di atas harga' : 'PPh ditanggung PMO' }}.
              Tambahannya dibebankan ke pos DRAUK saat pembayaran dicatat, jadi sisa dananya harus cukup.
            </p>
          </div>
          <div class="tax-grid">
            <div><span class="box-label">DPP</span><strong>{{ formatRupiah(preview.dpp) }}</strong></div>
            <div><span class="box-label">PPN {{ tax.priceBasis === 'NON_PKP' ? '(tidak ada)' : '11%' }}</span><strong>{{ formatRupiah(preview.ppn) }}</strong></div>
            <div><span class="box-label">{{ tax.pphType === 'NONE' ? 'PPh' : `${pphLabelOf(tax.pphType)} ${(Number(tax.pphRate) || 0).toLocaleString('id-ID')}%` }}</span><strong>{{ formatRupiah(preview.pph) }}</strong></div>
            <div class="net">
              <span class="box-label">Dibayar ke vendor</span><strong>{{ formatRupiah(preview.net) }}</strong>
              <span v-if="extraBeban > 0" class="net-sub">Beban PMO {{ formatRupiah(preview.beban) }}</span>
            </div>
          </div>
        </div>

        <!-- Form pencatatan -->
        <div v-if="pay.actions.canRecord" class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <span class="step-no">2</span>
              <div>
                <h3>Catat Pembayaran</h3>
                <p class="section-hint">Rekening sumber hanya rekening yang menerima dana block grant untuk DRAUK ini.</p>
              </div>
            </div>
          </div>
          <div class="form-grid">
            <div class="field span-2">
              <label class="form-label" for="pct-bank">Rekening sumber</label>
              <select id="pct-bank" v-model="form.bankAccountId" class="form-input">
                <option value="">Pilih rekening</option>
                <option v-for="a in pay.accounts" :key="a.id" :value="a.id">{{ a.bankName }} {{ a.accountNumberMasked }} · {{ a.accountHolder }}</option>
              </select>
              <span v-if="selectedAccount" class="field-hint">Dikredit ke akun {{ selectedAccount.glAccountCode }}</span>
            </div>
            <div class="field">
              <label class="form-label" for="pct-date">Tanggal bayar</label>
              <input id="pct-date" v-model="form.paidAt" type="date" class="form-input" :max="pay.today" />
            </div>
            <div class="field">
              <label class="form-label" for="pct-ref">Nomor bukti bayar</label>
              <input id="pct-ref" v-model="form.paymentRef" class="form-input" maxlength="60" placeholder="Contoh: BKK-2026-0012" />
            </div>
            <div class="field">
              <span class="form-label">Nominal</span>
              <div class="locked-amount"><i class="pi pi-lock"></i> {{ formatRupiah(netAmount) }}</div>
              <span class="field-hint">Dari harga final dan pajak di atas</span>
            </div>
            <div class="field">
              <label class="form-label" for="pct-note">Catatan (opsional)</label>
              <input id="pct-note" v-model="form.note" class="form-input" maxlength="1000" />
            </div>
          </div>
          <p class="hint-text"><i class="pi pi-paperclip"></i> Unggah file bukti bayar menyusul setelah fitur lampiran (FIN-41) tersambung.</p>
        </div>

        <!-- Pos DRAUK dan jurnal -->
        <div class="drawer-section">
          <div class="section-header-custom">
            <div class="section-title-wrap">
              <span class="step-no">{{ pay.actions.canRecord ? 3 : 1 }}</span>
              <div>
                <h3>Pos DRAUK yang Dibebani</h3>
                <p class="section-hint">Jurnal mendebit akun beban tiap pos, mengkredit rekening sumber, dan mencatat PPh yang dipotong sebagai utang pajak.</p>
              </div>
            </div>
          </div>
          <div class="table-wrap">
            <table class="drawer-table">
              <thead>
                <tr>
                  <th>Akun</th>
                  <th>Pos DRAUK</th>
                  <th class="money-col">Debit</th>
                  <th class="money-col">Kredit</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="l in linesView" :key="l.accountCode + l.description">
                  <td class="doc-no">{{ l.accountCode }}</td>
                  <td>{{ l.description }}</td>
                  <td class="money-col">{{ formatRupiah(l.amount) }}</td>
                  <td class="money-col">-</td>
                </tr>
                <tr>
                  <td class="doc-no">{{ (pay.payment?.bankAccount ?? selectedAccount)?.glAccountCode ?? '...' }}</td>
                  <td>Rekening sumber</td>
                  <td class="money-col">-</td>
                  <td class="money-col">{{ formatRupiah(netAmount) }}</td>
                </tr>
                <tr v-if="pphLineView">
                  <td class="doc-no">{{ pphLineView.accountCode }}</td>
                  <td>Utang {{ pphLineView.label }} ({{ pphLineView.rate.toLocaleString('id-ID') }}% dari DPP {{ formatRupiah(pphLineView.dpp) }})</td>
                  <td class="money-col">-</td>
                  <td class="money-col">{{ formatRupiah(pphLineView.amount) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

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

      <template v-if="detail && pay" #footer>
        <div class="drawer-foot">
          <div v-if="pay.actions.canRecord && formChecks.length && !noteMode" class="checks">
            <strong>Belum bisa dicatat:</strong>
            <ul>
              <li v-for="c in formChecks" :key="c">{{ c }}</li>
            </ul>
          </div>
          <AlertBanner v-if="detailError" variant="danger" title="Gagal" :message="detailError" @dismiss="detailError = ''" />
          <div v-if="noteMode" class="field">
            <label class="form-label" for="pct-reason">
              {{ noteMode === 'void' ? 'Alasan membatalkan pembayaran (wajib)' : `Catatan untuk ${pay.isFixedCost ? 'pengaju' : 'Purchasing'} (wajib)` }}
            </label>
            <textarea id="pct-reason" v-model="noteText" class="form-input pg-notes" rows="2" maxlength="1000" />
          </div>
          <div class="drawer-actions-bar">
            <template v-if="pay.actions.canRecord">
              <button v-if="pay.actions.canReturn" type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="withNote('return')">
                <i class="pi pi-replay"></i> {{ noteMode === 'return' ? 'Kirim' : 'Kembalikan' }} ke {{ pay.isFixedCost ? 'Pengaju' : 'Purchasing' }}
              </button>
              <span class="spacer"></span>
              <button v-if="noteMode" type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="busy" @click="noteMode = ''">Batal</button>
              <button
                v-else
                type="button"
                class="btn-drawer-action btn-drawer-success"
                :disabled="busy || formChecks.length > 0 || pay.problems.length > 0"
                @click="record"
              >
                <i class="pi pi-check"></i> Catat Pembayaran
              </button>
            </template>
            <template v-else-if="pay.actions.canVoid">
              <button type="button" class="btn-drawer-action btn-drawer-danger" :disabled="busy" @click="withNote('void')">
                <i class="pi pi-undo"></i> {{ noteMode === 'void' ? 'Ya, Batalkan Pembayaran' : 'Batalkan Pembayaran' }}
              </button>
              <span class="spacer"></span>
              <button type="button" class="btn-drawer-action btn-drawer-ghost" @click="noteMode ? (noteMode = '') : (detailOpen = false)">
                {{ noteMode ? 'Batal' : 'Tutup' }}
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

<style scoped src="../../assets/dropx-kit.css"></style>

<style scoped>
/* ---------- Gaya sama dengan halaman Pengadaan (PengadaanPage.vue), yang mengikuti Dashboard ---------- */
.pgd-page { width: 100%; max-width: 1440px; margin: 0 auto; padding-bottom: 24px; display: flex; flex-direction: column; gap: 18px; }
.overview-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.page-title { font-size: 20px; line-height: 28px; font-weight: 600; letter-spacing: -0.025em; color: #111827; margin: 0; }
.page-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; max-width: 820px; }
.ghost-btn { display: inline-flex; align-items: center; gap: 8px; height: 36px; padding: 0 14px; background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; font-size: 13.5px; font-weight: 500; color: #111827; cursor: pointer; box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05); }
.ghost-btn:hover:not(:disabled) { background: #f9fafb; }

/* Kartu gradasi dari dropx-kit.css. Di sini hanya penyesuaian khusus halaman ini. */
.dropx-kpi-card { min-width: 0; }
.kpi-value { overflow-wrap: anywhere; }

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
/* FIN-51 umur utang */
.aging-strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.aging-box { display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border-radius: 10px; border: 1px solid #e5e7eb; background: #fff; min-width: 0; }
.aging-box strong { font-size: 15px; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.aging-label { font-size: 12px; color: #6b7280; }
.aging-count { font-size: 11.5px; color: #6b7280; }
.aging-box.aging-ok { border-left: 3px solid #10b981; }
.aging-box.aging-warn { border-left: 3px solid #f59e0b; }
.aging-box.aging-bad { border-left: 3px solid #ef4444; }
.aging-box.empty { border-left-color: #e5e7eb; }
.aging-box.empty strong { color: #9ca3af; }
.due-soon { color: #b45309; font-weight: 500; }
.due-warn { color: #d97706; font-weight: 600; }
.due-bad { color: #dc2626; font-weight: 600; }
@media (max-width: 900px) { .aging-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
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

/* Pajak yang ditentukan Bendahara. Gaya sama dengan panel pajak lama di halaman Pengadaan. */
.tax-panel { display: flex; flex-direction: column; border-radius: 14px; border: 1px solid #bbf7d0; background: #fff; overflow: hidden; }
.tax-panel-head { display: flex; align-items: flex-start; gap: 12px; padding: 14px 16px; background: linear-gradient(135deg, #f0fdf4 0%, #f7fefa 100%); border-bottom: 1px solid #dcfce7; }
.tax-panel-sum { display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 0; }
.tax-panel-sum strong { font-size: 0.92rem; font-weight: 600; color: #064e3b; line-height: 1.4; }
.tax-panel-why { font-size: 0.78rem; color: #4b6b5c; line-height: 1.5; }
.tax-dot { margin: 0 4px; color: #6ee7b7; }
.tax-opts { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; }
.tax-opt-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.tax-opt-label { width: 104px; flex: none; font-size: 0.78rem; font-weight: 600; color: #475569; }
.tax-pph { display: flex; align-items: center; gap: 8px; flex: 1 1 280px; min-width: 0; }
.tax-pph select { flex: 1 1 220px; }
.tax-pph .tax-rate { width: 84px; flex: none; text-align: right; }
.tax-pct { font-size: 0.82rem; color: #64748b; }
.seg { display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 3px; border-radius: 10px; background: #e9eef5; }
.seg-btn { height: 30px; padding: 0 12px; border: 0; border-radius: 8px; background: transparent; color: #475569; font-size: 0.8rem; font-weight: 500; cursor: pointer; transition: background 0.15s, color 0.15s, box-shadow 0.15s; }
.seg-btn:hover:not(.active) { color: #0f172a; }
.seg-btn.active { background: #fff; color: #034693; font-weight: 600; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08), 0 2px 6px -2px rgba(15, 23, 42, 0.12); }
.tax-opt-note { display: flex; align-items: flex-start; gap: 6px; margin: 0; padding: 10px 16px; border-top: 1px dashed #fde68a; background: #fffbeb; font-size: 0.78rem; color: #92400e; line-height: 1.5; }
.tax-opt-note .pi { margin-top: 3px; font-size: 0.75rem; }
.tax-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; padding: 12px 16px; border-radius: 14px; background: #f8fafc; border: 1px solid #e2e8f0; color: #334155; }
.tax-grid > div { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.tax-grid strong { font-size: 0.95rem; font-weight: 700; color: #0f172a; font-variant-numeric: tabular-nums; }
.tax-grid .net strong { color: #034693; }
.net-sub { font-size: 0.72rem; color: #64748b; }
@media (max-width: 680px) { .tax-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }

/* Khusus pencatatan pembayaran */
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 14px; }
.span-2 { grid-column: span 2; }
.field-hint { font-size: 12px; color: #6b7280; }
.locked-amount { display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 12px; border-radius: 10px; background: #f8fafc; border: 1px solid #e2e8f0; font-size: 0.9rem; font-weight: 700; color: #0f172a; font-variant-numeric: tabular-nums; }
.locked-amount .pi { font-size: 0.75rem; color: #94a3b8; }
.info-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 18px; margin: 0; padding: 14px 16px; border: 1px solid #e5e7eb; border-radius: 12px; }
.info-grid dt { font-size: 12px; color: #6b7280; }
.info-grid dd { margin: 2px 0 0; font-size: 13.5px; font-weight: 600; color: #111827; }
.hint-text .pi { font-size: 0.8rem; margin-right: 4px; color: #94a3b8; }
@media (max-width: 720px) {
  .form-grid, .info-grid { grid-template-columns: 1fr; }
  .span-2 { grid-column: auto; }
}
</style>

<style>
/* Footer drawer Pencatatan (drawer di-teleport ke body, jadi tidak bisa pakai scoped) */
.pct-detail-drawer .p-drawer-footer { padding: 14px 24px 18px; border-top: 1px solid #e2e8f0; background: #fff; box-shadow: 0 -8px 20px -16px rgba(15, 23, 42, 0.3); }
</style>
