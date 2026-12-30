<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import CustomerKindSelect from '../components/CustomerKindSelect.vue';
import ScheduleTable from '../components/ScheduleTable.vue';
import ScheduleEditor from '../components/ScheduleEditor.vue';
import {
  emptyScheduleForm,
  scheduleError,
  scheduleFormFromItems,
  scheduleFormFromStage,
  schedulePayload,
  type ScheduleForm,
} from '../utils/invoiceSchedule';
import { customerKindPayload, customerKindProfile, type CustomerKind } from '../utils/customerKind';
import Select from 'primevue/select';
import { useAuthStore } from '../stores/auth';
import { apiFetch, downloadApiBlob, fetchApiBlob } from '../services/api';
import { formatRupiah, formatRupiahCompact, formatDate } from '../utils/format';
import StatusBadge from '../components/StatusBadge.vue';
import StateBanner from '../components/StateBanner.vue';
import ModalDialog from '../components/ModalDialog.vue';
import AlertBanner from '../components/AlertBanner.vue';
import CurrencyInput from '../components/CurrencyInput.vue';
import SideAlert from '../components/SideAlert.vue';
import TablePagination from '../components/TablePagination.vue';
import PenerimaanPrintModal, { type PrintDocMode } from '../components/PenerimaanPrintModal.vue';
import PendapatanHarianModal from '../components/PendapatanHarianModal.vue';
import { unitName } from '../utils/unitName';

function getLocalTodayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getLocalMonthIso(): string {
  return getLocalTodayIso().slice(0, 7);
}

const auth = useAuthStore();
const route = useRoute();
const router = useRouter();

type MainTab = 'buku_harian' | 'invoices' | 'kwitansi';

const activeTab = ref<MainTab>('buku_harian');
const loading = ref(true);
const errorMsg = ref('');
const feedbackMsg = ref('');

// Global filters
const selectedUnitId = ref('');
const selectedMonth = ref(getLocalMonthIso()); // YYYY-MM (local WIB)
const searchQuery = ref('');
const stageFilter = ref('');
const bhDocFilter = ref<'all' | 'KU' | 'TT' | 'DIRECT'>('all');
// WAIT_INVOICE (Staf Unit melengkapi invoice) dan WAIT_TREASURER memisahkan antrean menurut siapa yang harus bertindak.
const bhApprovalFilter = ref<
  '' | 'DRAFT' | 'RETURNED' | 'PENDING_APPROVAL' | 'UNIT_VERIFIED' | 'WAIT_INVOICE' | 'WAIT_CUSTOMER' | 'WAIT_TREASURER' | 'APPROVED' | 'REJECTED' | 'VOID'
>('');
const bhReconFilter = ref<'' | 'RECONCILED' | 'UNRECONCILED'>('');
const bhProofFilter = ref<'' | 'HAS_PROOF' | 'NO_PROOF'>('');
const bhSortBy = ref<'newest' | 'date_desc' | 'date_asc' | 'amount_desc' | 'amount_asc'>('newest');
const invoiceStatusFilter = ref('');
const invSortBy = ref<'newest' | 'due_asc' | 'amount_desc' | 'balance_desc'>('newest');
const activeAgingBucket = ref<'' | 'current' | 'days31to60' | 'days61to90' | 'over90'>('');
const showBhAdvFilters = ref(false);
const catalogSection = ref<'services' | 'customers'>('services');

// Approval / Reminder / Reject / Resubmit / Void Payment Modals
const approvalBusyId = ref('');
const rejectModalOpen = ref(false);
// FIN-34: 'DAILY' = kembalikan catatan pendapatan harian ke Draft.
const rejectTargetType = ref<'PAYMENT' | 'INVOICE' | 'DAILY'>('PAYMENT');
const rejectTargetRow = ref<any>(null);
const rejectReason = ref('');

const resubmitModalOpen = ref(false);
const resubmitTargetType = ref<'PAYMENT' | 'INVOICE'>('PAYMENT');
const resubmitTargetRow = ref<any>(null);
const resubmitForm = ref({
  payerName: '',
  activityTitle: '',
  rincianLabel: '',
  revenueAccountCode: '',
  grossAmount: 0,
  notes: '',
});

const voidPayModalOpen = ref(false);
const selectedPaymentForVoid = ref<any>(null);
const voidPayReason = ref('');

// Review Detail Modal (lets Finance Manager inspect full tax/COA/lines/submitter before approving)
const reviewModalOpen = ref(false);
const reviewTargetType = ref<'PAYMENT' | 'INVOICE'>('PAYMENT');
const reviewTargetRow = ref<any>(null);

function openReviewModal(targetType: 'PAYMENT' | 'INVOICE', row: any) {
  reviewTargetType.value = targetType;
  reviewTargetRow.value = row;
  reviewModalOpen.value = true;
}

const pageTitle = computed(() => {
  if (activeTab.value === 'invoices') return 'Daftar Invoice';
  if (activeTab.value === 'kwitansi') return 'Daftar Kuitansi';
  return 'Buku Harian Pendapatan';
});

const pageSubtitle = computed(() => {
  if (activeTab.value === 'invoices') {
    return 'Kelola tagihan klien, persetujuan, cetak Invoice KU-003, dan pelunasan piutang.';
  }
  if (activeTab.value === 'kwitansi') {
    return 'Daftar Kuitansi resmi (Pelunasan KU-001 dan Uang Muka DP) siap cetak.';
  }
  return 'Pantau dana masuk dan status verifikasi, invoice, serta kuitansi setiap transaksi.';
});

function applyRouteQueryFilters() {
  const qTab = typeof route.query.tab === 'string' ? route.query.tab : '';
  const qStatus = typeof route.query.status === 'string' ? route.query.status : '';
  if (qTab === 'layanan') {
    router.replace('/penerimaan/master/layanan');
    return;
  }
  if (qTab === 'invoices') {
    activeTab.value = 'invoices';
    invoiceStatusFilter.value = qStatus || '';
    invPage.value = 1;
  } else if (qTab === 'kwitansi') {
    activeTab.value = 'kwitansi';
    kwStatusFilter.value = ['PENDING_APPROVAL', 'WAIT_CUSTOMER', 'APPROVED', 'REJECTED'].includes(qStatus) ? (qStatus as any) : '';
    kwPage.value = 1;
  } else if (qTab === 'buku_harian' || qTab === 'buku-harian') {
    activeTab.value = 'buku_harian';
    bhApprovalFilter.value = ['DRAFT', 'RETURNED', 'PENDING_APPROVAL', 'UNIT_VERIFIED', 'WAIT_INVOICE', 'WAIT_CUSTOMER', 'WAIT_TREASURER', 'APPROVED', 'REJECTED', 'VOID'].includes(qStatus) ? (qStatus as any) : '';
    bhPage.value = 1;
  }
}

watch(
  () => [route.query.tab, route.query.status],
  () => {
    applyRouteQueryFilters();
  }
);

// Pagination state (shared page size, independent page index per table)
const pageSize = ref(15);
const bhPage = ref(1);
const invPage = ref(1);
const kwPage = ref(1);
const soPage = ref(1);
const prodPage = ref(1);
const kwCategoryFilter = ref<'' | 'PELUNASAN' | 'UANG_MUKA' | 'TERMIN'>('');
const kwStatusFilter = ref<'' | 'APPROVED' | 'PENDING_APPROVAL' | 'WAIT_CUSTOMER' | 'REJECTED'>('');

// Core Datasets
const businessUnits = ref<any[]>([]);
const revenueCoaList = ref<any[]>([]);
const customers = ref<any[]>([]);
const products = ref<any[]>([]);
const bankAccounts = ref<any[]>([]);
const salesOrders = ref<any[]>([]);
const customerInvoices = ref<any[]>([]);
const cashierData = ref<any>({ registers: [], sessions: [], deposits: [] });
const bukuHarianData = ref<any>(null);
const agingData = ref<any>(null);

// Print Modal
const printOpen = ref(false);
const printMode = ref<PrintDocMode>('INVOICE');
// FIN-34 Verifikasi Pendapatan: Manajer Unit verifikasi, Bendahara finalisasi.
/** Nomor bukti yang gagal difinalisasi karena rekonsiliasi belum Cocok: alert menampilkan tautan ke menu rekon. */
const reconLinkReceipt = ref('');
watch(errorMsg, (v) => {
  if (!v) reconLinkReceipt.value = '';
});
async function advanceDailyRevenue(row: any, action: 'verify' | 'finalize') {
  approvalBusyId.value = row.id;
  errorMsg.value = '';
  reconLinkReceipt.value = '';
  feedbackMsg.value = '';
  try {
    const res = await apiFetch<{ kwitansiNumber?: string | null }>(`/revenue/daily-revenues/${row.id}/${action}`, { method: 'POST', body: JSON.stringify({}) });
    feedbackMsg.value =
      action === 'verify'
        ? `${row.receiptNumber} terverifikasi. Menunggu finalisasi Bendahara.`
        : `${row.receiptNumber} Final. Kuitansi ${res.data.kwitansiNumber || ''} terbit di menu Kuitansi.`;
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } catch (err: any) {
    // FIN-32: tampilkan alasan rekonsiliasi belum Cocok, dengan tautan ke menu Rekonsiliasi Pendapatan.
    const reasons: string[] = err?.details?.reasons ?? [];
    errorMsg.value = (err.message || 'Gagal memproses verifikasi.') + (reasons.length ? ` ${reasons.join(' ')}` : '');
    if (err?.code === 'RECONCILIATION_NOT_MATCHED') reconLinkReceipt.value = row.receiptNumber || '';
  } finally {
    approvalBusyId.value = '';
  }
}

/** Nama unit untuk keterangan status, misalnya "PMO TCI". */
function unitShort(item: any): string {
  const code = item?.unitCode || item?.raw?.businessUnitCode || item?.raw?.businessUnit?.code || '';
  return code ? unitName(String(code)) : '';
}

const printPayload = ref<any>(null);

// Modals
type BukuHarianEntryMode = 'BUKU_HARIAN' | 'KWITANSI' | 'INVOICE';
const entryModalOpen = ref(false);
// FIN-30: Input Pendapatan Harian (rincian per sumber bayar, Draft lalu Kirim)
const dailyModalOpen = ref(false);
const dailyEntryId = ref<string | null>(null);
function openDailyRevenueModal(entryId: string | null = null) {
  errorMsg.value = '';
  feedbackMsg.value = '';
  dailyEntryId.value = entryId;
  dailyModalOpen.value = true;
}
// Staf Unit hanya menginput pendapatan: tanpa kartu ringkasan pendapatan.
const isStaffUnit = computed(() => auth.user?.roleCode === 'STAFF_UNIT');
// Role unit (Staf Unit, Manajer Unit) hanya melihat unitnya sendiri: filter unit disembunyikan.
const isUnitScopedUser = computed(() => ['STAFF_UNIT', 'UNIT_MANAGER'].includes(auth.user?.roleCode || ''));

/** Lengkapi Invoice: catatan harian (FIN-30) yang belum tertaut invoice dan belum Final. */
function needsInvoice(raw: any): boolean {
  return Boolean(raw?.revenueType) && !raw?.customerInvoiceId && raw?.status !== 'VOID' && raw?.approvalStatus === 'PENDING_APPROVAL';
}
/** COA belum pasti selama invoice belum dilengkapi (Draft maupun sudah dikirim). */
function coaMissing(raw: any): boolean {
  return Boolean(raw?.revenueType) && !raw?.customerInvoiceId && raw?.status !== 'VOID' && raw?.approvalStatus !== 'APPROVED';
}
/** Siap difinalisasi Bendahara: sudah berinvoice, atau catatan lama yang sudah Terverifikasi. */
function readyForTreasurer(raw: any): boolean {
  return (
    raw?.approvalStatus === 'UNIT_VERIFIED' ||
    (raw?.approvalStatus === 'PENDING_APPROVAL' && Boolean(raw?.customerInvoiceId) && !raw?.customerDataPending)
  );
}
/** Lengkapi Data Pelanggan: invoice ke pelanggan Bisnis baru yang datanya belum lengkap, belum terkirim ke Bendahara. */
function needsCustomerData(raw: any): boolean {
  return Boolean(raw?.revenueType) && raw?.status !== 'VOID' && raw?.approvalStatus === 'PENDING_APPROVAL' && Boolean(raw?.customerDataPending);
}
/** Invoice dengan pelanggan baru yang datanya belum lengkap: belum diserahkan ke Bendahara. */
function invoiceNeedsCustomerData(inv: any): boolean {
  return inv?.status !== 'VOID' && inv?.approvalStatus === 'PENDING_APPROVAL' && (inv?.customerDataPending === true || inv?.customer?.dataComplete === false);
}
/** Kuitansi dengan pelanggan baru yang datanya belum lengkap: belum diserahkan ke Bendahara. */
function kwitansiNeedsCustomerData(raw: any): boolean {
  return raw?.status !== 'VOID' && raw?.approvalStatus === 'PENDING_APPROVAL' && Boolean(raw?.customerDataPending);
}
function openLengkapiPelanggan(raw: any, fromTab: 'buku_harian' | 'invoices' | 'kwitansi' = 'buku_harian') {
  const customerId = raw?.invoiceCustomerId || raw?.customerId || raw?.customer?.id;
  if (!customerId) return;
  router.push({ path: '/penerimaan/master/pelanggan', query: { edit: customerId, from: fromTab } });
}
// Id catatan harian yang sedang dilengkapi invoicenya. Setelah invoice tersimpan, invoice ditautkan ke catatan ini.
const linkDailyRevenueId = ref<string | null>(null);
// Lengkapi Invoice punya dua jalan: tautkan ke invoice yang sudah ada (DP, termin, pelunasan piutang)
// atau buat invoice baru (pembayaran langsung lunas). Satu invoice boleh dibayar beberapa kali.
const lengkapi = ref<{ raw: any; selectedId: string; installmentKey: string; busyId: string; error: string } | null>(null);
/** Nominal catatan harian: baris Buku Harian membawa bankReceivedAmount, bukan grossAmount. */
function dailyAmount(raw: any): number {
  return Number(raw?.grossAmount ?? raw?.bankReceivedAmount ?? 0);
}
function openLengkapiInvoice(raw: any) {
  lengkapi.value = { raw, selectedId: '', installmentKey: '', busyId: '', error: '' };
}
/** Jenis pembayaran Buku Harian (dipilih saat input): DP, Termin, atau Pelunasan. */
function bhStage(raw: any): string {
  return raw?.paymentStage || 'PELUNASAN';
}
/** Kunci item jadwal: id item, atau urutannya untuk jadwal virtual invoice lama (dibuat server saat ditautkan). */
const installmentKey = (it: any) => it.id || `seq-${it.seq}`;
/** Item jadwal invoice yang belum dibayar dan jenisnya sama dengan jenis pembayaran Buku Harian. */
function openItemsFor(inv: any, stage: string): any[] {
  return (inv?.schedule || []).filter((it: any) => it.state === 'BELUM' && it.stage === stage);
}
function lengkapiCreateNew() {
  const raw = lengkapi.value?.raw;
  lengkapi.value = null;
  if (!raw) return;
  openCreateInvoiceFromBukuHarian(raw);
  linkDailyRevenueId.value = raw.id;
  linkRevenueType.value = raw.revenueType === 'INTERNAL_UT' ? 'INTERNAL_UT' : 'EKSTERNAL';
}
/** Jenis pendapatan Buku Harian yang sedang dilengkapi invoicenya: invoice baru harus berjenis sama. */
const linkRevenueType = ref<'EKSTERNAL' | 'INTERNAL_UT' | null>(null);
/** Invoice dari Buku Harian adhoc (layanan di luar DRAUK): baris tanpa layanan Tarif Layanan, COA dari Buku Harian. */
const invoiceAdhoc = ref(false);
watch(
  () => entryModalOpen.value,
  (open) => {
    if (!open) invoiceAdhoc.value = false;
  }
);
// Invoice yang sudah ada dan belum lunas (untuk DP, termin, pelunasan), termasuk yang belum disetujui Bendahara.
const LINKABLE_INVOICE_STATUSES = ['ISSUED', 'PARTIALLY_PAID', 'OVERDUE', 'SENT', 'PENDING_APPROVAL'];
const linkableInvoices = computed(() => {
  const st = lengkapi.value;
  if (!st) return [];
  const payer = String(st.raw.payerName || '').trim().toLowerCase();
  return customerInvoices.value
    .filter(
      (inv) =>
        inv.businessUnitId === st.raw.businessUnitId &&
        // Jenis sama: Buku Harian Internal UT hanya ke invoice Satker Internal UT, Eksternal ke invoice Eksternal.
        (inv.taxCollectorProfile === 'INTERNAL_UT') === (st.raw.revenueType === 'INTERNAL_UT') &&
        ['APPROVED', 'PENDING_APPROVAL'].includes(inv.approvalStatus) &&
        LINKABLE_INVOICE_STATUSES.includes(inv.status) &&
        Number(inv.balanceDue) > 0 &&
        // Masih ada item jadwal yang belum dibayar dengan jenis yang sama (DP / Termin / Pelunasan).
        openItemsFor(inv, bhStage(st.raw)).length > 0
    )
    .map((inv) => ({
      inv,
      openItems: openItemsFor(inv, bhStage(st.raw)),
      samePayer:
        (Boolean(st.raw.customerId) && inv.customerId === st.raw.customerId) ||
        (Boolean(payer) && String(inv.customer?.name || '').trim().toLowerCase() === payer),
      overBalance: dailyAmount(st.raw) > Number(inv.balanceDue || 0),
      remainingAfter: Math.max(0, Number(inv.balanceDue || 0) - dailyAmount(st.raw)),
      id: inv.id,
      optionLabel: `${inv.docNumber} · ${inv.customer?.name || '-'}`,
      searchText: `${inv.docNumber} ${inv.customer?.name || ''} ${inv.activityTitle || ''}`,
    }))
    .sort((a, b) => Number(b.samePayer) - Number(a.samePayer) || String(b.inv.issueDate).localeCompare(String(a.inv.issueDate)));
});
const lengkapiSelected = computed(() => linkableInvoices.value.find((r) => r.id === lengkapi.value?.selectedId) || null);
const lengkapiItem = computed(() => {
  const sel = lengkapiSelected.value;
  if (!sel) return null;
  return sel.openItems.find((it: any) => installmentKey(it) === lengkapi.value?.installmentKey) || sel.openItems[0] || null;
});
// Ganti invoice: item jadwal default = item pertama yang belum dibayar dengan jenis yang sama.
watch(
  () => lengkapi.value?.selectedId,
  () => {
    if (lengkapi.value) lengkapi.value.installmentKey = lengkapiSelected.value?.openItems[0] ? installmentKey(lengkapiSelected.value.openItems[0]) : '';
  }
);
async function lengkapiLink(inv: any) {
  const st = lengkapi.value;
  if (!st || st.busyId || !inv) return;
  st.busyId = inv.id;
  st.error = '';
  try {
    const linked = await apiFetch<any>(`/revenue/daily-revenues/${encodeURIComponent(st.raw.id)}/link-invoice`, {
      method: 'POST',
      body: JSON.stringify({ customerInvoiceId: inv.id, ...(lengkapiItem.value?.id ? { invoiceInstallmentId: lengkapiItem.value.id } : {}) }),
    });
    lengkapi.value = null;
    feedbackMsg.value = linked.data.customerDataPending
      ? `${linked.data.receiptNumber} ditautkan ke invoice ${inv.docNumber}. Lengkapi data pelanggan ${inv.customer?.name || ''} supaya terkirim ke Bendahara.`
      : linked.data.status === 'PENDING_APPROVAL'
        ? `${linked.data.receiptNumber} ditautkan ke invoice ${inv.docNumber} dan terkirim ke Bendahara.`
        : `${linked.data.receiptNumber} ditautkan ke invoice ${inv.docNumber}.`;
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } catch (err: any) {
    if (lengkapi.value) {
      lengkapi.value.error = err.message || 'Gagal menautkan invoice.';
      lengkapi.value.busyId = '';
    }
  }
}

// Jadwal pembayaran invoice: lihat status tiap item, ubah item yang belum dibayar.
const scheduleModal = ref<{ inv: any; form: ScheduleForm; editing: boolean; busy: boolean; error: string } | null>(null);
const scheduleEditable = computed(() => {
  const inv = scheduleModal.value?.inv;
  return Boolean(
    inv && auth.hasPermission('revenue:create') && !['VOID', 'PAID', 'REJECTED'].includes(inv.status) && Number(inv.balanceDue) > 0
  );
});
function openScheduleModal(inv: any) {
  scheduleModal.value = {
    inv,
    form: scheduleFormFromItems(inv.schedule || [], toIsoDateOrEmpty(inv.dueDate) || addDaysIso(14)),
    editing: false,
    busy: false,
    error: '',
  };
}
async function saveSchedule() {
  const st = scheduleModal.value;
  if (!st || st.busy) return;
  st.error = scheduleError(st.form, Number(st.inv.totalAmount));
  if (st.error) return;
  st.busy = true;
  try {
    await apiFetch(`/revenue/customer-invoices/${encodeURIComponent(st.inv.id)}/installments`, {
      method: 'PUT',
      body: JSON.stringify({ installments: schedulePayload(st.form) }),
    });
    feedbackMsg.value = `Jadwal pembayaran ${st.inv.docNumber} diperbarui.`;
    scheduleModal.value = null;
    await loadAll();
  } catch (err: any) {
    if (scheduleModal.value) {
      scheduleModal.value.error = err.message || 'Gagal menyimpan jadwal.';
      scheduleModal.value.busy = false;
    }
  }
}

// Cek Bukti catatan harian: bukti bayar per sumber dan dokumen pendukung.
const dailyDocsOpen = ref(false);
const dailyDocsLoading = ref(false);
const dailyDocsError = ref('');
const dailyDocsEntries = ref<any[]>([]);
const dailyDocsInvoice = ref<any>(null);
const DAILY_SOURCE_LABEL: Record<string, string> = { TRANSFER: 'Transfer', QRIS: 'QRIS', DEBIT: 'Kartu Debit', KREDIT: 'Kartu Kredit', TUNAI: 'Tunai' };
async function openDailyDocs(raw: any) {
  dailyDocsOpen.value = true;
  dailyDocsLoading.value = true;
  dailyDocsError.value = '';
  dailyDocsEntries.value = [];
  dailyDocsInvoice.value = null;
  try {
    dailyDocsEntries.value = [(await apiFetch<any>(`/revenue/daily-revenues/${encodeURIComponent(raw.id)}`)).data];
  } catch (err: any) {
    dailyDocsError.value = err.message || 'Gagal memuat dokumen.';
  } finally {
    dailyDocsLoading.value = false;
  }
}
/** Cek Bukti dari invoice: bukti invoice dan semua bukti dari input harian yang tertaut. */
async function openInvoiceDocs(inv: any) {
  dailyDocsOpen.value = true;
  dailyDocsLoading.value = true;
  dailyDocsError.value = '';
  dailyDocsEntries.value = [];
  dailyDocsInvoice.value = inv;
  try {
    dailyDocsEntries.value = (
      await apiFetch<any[]>(`/revenue/daily-revenues?customerInvoiceId=${encodeURIComponent(inv.id)}&pageSize=100`)
    ).data;
  } catch (err: any) {
    dailyDocsError.value = err.message || 'Gagal memuat dokumen.';
  } finally {
    dailyDocsLoading.value = false;
  }
}
// Cek Bukti: pratinjau di dalam popup (expand ke bawah) atau buka di tab baru.
const docPreview = ref<{ key: string; url: string; mime: string } | null>(null);
const docPreviewLoading = ref('');
function closeDocPreview() {
  if (docPreview.value) URL.revokeObjectURL(docPreview.value.url);
  docPreview.value = null;
}
async function toggleDocPreview(key: string, path: string) {
  if (docPreview.value?.key === key) {
    closeDocPreview();
    return;
  }
  closeDocPreview();
  docPreviewLoading.value = key;
  try {
    const { blob, contentType } = await fetchApiBlob(path);
    docPreview.value = { key, url: URL.createObjectURL(blob), mime: contentType || blob.type };
  } catch (err: any) {
    dailyDocsError.value = err.message || 'Gagal memuat bukti.';
  } finally {
    docPreviewLoading.value = '';
  }
}
watch(dailyDocsOpen, (open) => {
  if (!open) closeDocPreview();
});

async function openDailyFile(path: string) {
  try {
    const { blob } = await fetchApiBlob(path);
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err: any) {
    dailyDocsError.value = err.message || 'Gagal membuka file.';
  }
}

/** Kuitansi pendapatan harian bisa dibuat begitu catatan Final, termasuk DP dan termin. */
function isSettledForReceipt(raw: any): boolean {
  if (!raw?.revenueType) return true;
  return raw.approvalStatus === 'APPROVED';
}
/** Pendapatan harian: jenis Kuitansi mengikuti tahap bayar (DP dan Termin = Uang Muka). Selain itu bebas dipilih. */
function lockedReceiptTypeFor(raw: any): 'KUITANSI' | 'KUITANSI_UM' | null {
  if (!raw?.revenueType) return null;
  return ['UANG_MUKA', 'TERMIN'].includes(raw.paymentStage) ? 'KUITANSI_UM' : 'KUITANSI';
}

/** Draft yang belum dilengkapi invoice boleh dihapus. */
function canDeleteDaily(raw: any): boolean {
  return (
    Boolean(raw?.revenueType) &&
    ['DRAFT', 'PENDING_APPROVAL'].includes(raw.approvalStatus) &&
    !raw.customerInvoiceId &&
    auth.hasPermission('revenue:create')
  );
}
async function deleteDailyRevenue(raw: any) {
  if (!window.confirm(`Hapus ${raw.receiptNumber}? Bukti dan dokumen pendukungnya ikut terhapus.`)) return;
  errorMsg.value = '';
  feedbackMsg.value = '';
  approvalBusyId.value = raw.id;
  try {
    await apiFetch(`/revenue/daily-revenues/${encodeURIComponent(raw.id)}`, { method: 'DELETE' });
    feedbackMsg.value = `${raw.receiptNumber} dihapus.`;
    await loadAll();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal menghapus catatan.';
  } finally {
    approvalBusyId.value = '';
  }
}

/** Kirim catatan harian yang sudah dilengkapi invoice. */
async function submitDailyRevenue(id: string, receiptNumber: string) {
  try {
    await apiFetch(`/revenue/daily-revenues/${encodeURIComponent(id)}/submit`, { method: 'POST', body: '{}' });
    feedbackMsg.value = `Pendapatan harian ${receiptNumber} terkirim ke Bendahara.`;
    return true;
  } catch (err: any) {
    errorMsg.value = `${receiptNumber} belum terkirim: ${err.message || 'coba lagi'}.`;
    return false;
  }
}
async function sendDailyRevenue(raw: any) {
  errorMsg.value = '';
  feedbackMsg.value = '';
  approvalBusyId.value = raw.id;
  try {
    await submitDailyRevenue(raw.id, raw.receiptNumber);
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } finally {
    approvalBusyId.value = '';
  }
}

async function onDailyRevenueSaved(payload: { receiptNumber: string; submitted: boolean }) {
  feedbackMsg.value = payload.submitted
    ? `Pendapatan harian ${payload.receiptNumber} terkirim. Klik Lengkapi Invoice supaya masuk ke Bendahara.`
    : `Draft pendapatan harian ${payload.receiptNumber} tersimpan.`;
  await Promise.all([loadAll(), auth.refreshCounters()]);
}
const entryMode = ref<BukuHarianEntryMode>('BUKU_HARIAN');
const directPayerSelection = ref<string>('__WALKIN__');
const issueReceiptModalOpen = ref(false);
const issueReceiptSelectedId = ref('');
const issueReceiptType = ref<'KUITANSI' | 'KUITANSI_UM'>('KUITANSI');
const issueReceiptBusy = ref(false);
// Cegah simpan dobel: selama satu form sedang dikirim, klik atau Enter berikutnya diabaikan.
const formBusy = ref(false);
function once<A extends any[]>(fn: (...args: A) => Promise<unknown> | unknown) {
  return async (...args: A) => {
    if (formBusy.value) return;
    formBusy.value = true;
    try {
      await fn(...args);
    } finally {
      formBusy.value = false;
    }
  };
}
const issueReceiptError = ref('');
const issueReceiptLockedRow = ref<any>(null);
const importCsvModalOpen = ref(false);
const paymentModalOpen = ref(false);
const showPaymentExtraDetails = ref(false);
const voidModalOpen = ref(false);
const editProdModalOpen = ref(false);
const addProdModalOpen = ref(false);
const addCustModalOpen = ref(false);
const slipModalOpen = ref(false);
const openSessionModalOpen = ref(false);
const closeSessionModalOpen = ref(false);
const depositModalOpen = ref(false);

const TAX_SCHEMES = [
  { value: 'PB1_10', label: 'PB1 10% (Kamar Wisma)' },
  { value: 'PPN12_PPH4_2', label: 'PPN 12% + PPh 4(2) 10% (Gedung / UTCC)' },
  { value: 'PPN12_PMK131', label: 'PPN 12% Nilai Lain (Alat, F&B, Laundry)' },
  { value: 'PPN12_PPH23', label: 'PPN 12% + PPh 23 2% (Jasa TI / Pelatihan)' },
  { value: 'PPN12_PPH23_15', label: 'PPN 12% + PPh 23 15% (Khusus / Royalti)' },
  { value: 'PPH21_5', label: 'PPh Pasal 21 (5%)' },
  { value: 'BEBAS_PAJAK', label: 'Bebas Pajak (Klinik, BPJS, Inhealth)' },
];

const COLLECTOR_PROFILES = [
  { value: 'FP_040_UMUM', label: 'FP 040 - Umum / Pribadi (UT Setor Pajak)' },
  { value: 'FP_020_INSTANSI', label: 'FP 020 - Instansi Pemerintah / PTN (Klien Potong)' },
  { value: 'FP_030_BUMN', label: 'FP 030 - BUMN / Pemungut (Klien Potong)' },
  { value: 'BADAN_POTONG_PPH', label: 'FP 040 - Badan Hukum (Klien Potong PPh)' },
  { value: 'INTERNAL_UT', label: 'Internal Satker UT / PPK (Non-Faktur Pajak)' },
];

function formatOrgTypeLabel(orgType?: string): string {
  if (orgType === 'CORPORATE') return 'Korporasi / Swasta';
  if (orgType === 'GOVERNMENT') return 'Instansi Pemerintah / PTN';
  if (orgType === 'SOE_BUMN') return 'BUMN';
  if (orgType === 'INDIVIDUAL') return 'Perorangan / Umum';
  if (orgType === 'INTERNAL_UT') return 'Internal Satker UT';
  return orgType || 'Umum';
}

function defaultCollectorForOrgType(orgType?: string): string {
  if (orgType === 'GOVERNMENT') return 'FP_020_INSTANSI';
  if (orgType === 'SOE_BUMN') return 'FP_030_BUMN';
  if (orgType === 'CORPORATE') return 'BADAN_POTONG_PPH';
  if (orgType === 'INTERNAL_UT') return 'INTERNAL_UT';
  return 'FP_040_UMUM';
}

/** Tanggal ISO (lokal) beberapa hari dari hari ini. */
function addDaysIso(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
// Jadwal pembayaran invoice baru. Jenisnya mengikuti Buku Harian kalau dibuat dari Lengkapi Invoice.
const invoiceSchedule = ref<ScheduleForm>(emptyScheduleForm(''));
const invoiceScheduleStage = ref('');
const invoiceScheduleBhAmount = ref(0);

const INVOICE_TYPES = [
  { value: 'PELUNASAN', label: 'Pelunasan' },
  { value: 'UANG_MUKA', label: 'Uang Muka (DP / UM)' },
  { value: 'TERMIN', label: 'Termin Proyek / Kontrak' },
  { value: 'SEWA_TAMBAHAN', label: 'Sewa Tambahan' },
  { value: 'SERVICE_CHARGE', label: 'Service Charge' },
  { value: 'BERKALA', label: 'Tagihan Berkala (Sewa/Hosting/Kapitasi)' },
];
// DP dan Termin sekarang diatur lewat Jadwal Pembayaran; invoice selalu bernilai total.

const UNIT_MEASURE_OPTIONS = [
  { value: 'Paket', label: 'Paket (borongan proyek / acara)' },
  { value: 'Hari', label: 'Hari (sewa ruang / gedung per hari)' },
  { value: 'Malam', label: 'Malam (kamar Wisma per malam)' },
  { value: 'Jam', label: 'Jam (overtime / sewa per jam)' },
  { value: 'Pax / Peserta', label: 'Pax / Peserta (pelatihan / katering / MCU)' },
  { value: 'Bulan', label: 'Bulan (kapitasi / tenant / hosting rutin)' },
  { value: 'Kunjungan', label: 'Kunjungan (layanan klinik rawat jalan)' },
  { value: 'Tindakan', label: 'Tindakan (medis / lab / gigi)' },
  { value: 'Unit / Alat', label: 'Unit / Alat (sewa perlengkapan)' },
  { value: 'Termin', label: 'Termin (pembayaran bertahap kontrak)' },
];

const UNIT_CATALOG_DEFAULTS: Record<string, { coa: string; taxScheme: string; categories: string[] }> = {
  'BU-MICE': {
    coa: '420301070200',
    taxScheme: 'PPN12_PPH4_2',
    categories: ['Sewa Gedung & Ruang', 'Kamar Wisma', 'F&B & Katering', 'Laundry', 'Sewa Alat & Fasilitas'],
  },
  'BU-KLINIK': {
    coa: '420301060100',
    taxScheme: 'BEBAS_PAJAK',
    categories: ['Rawat Jalan', 'Tindakan & Lab', 'Kapitasi & Asuransi', 'MCU & Vaksinasi'],
  },
  'BU-ITS': {
    coa: '420301040200',
    taxScheme: 'PPN12_PPH23',
    categories: ['Pengembangan & Lisensi', 'Hosting & Cloud', 'Maintenance & Support', 'Konsultansi TI'],
  },
  'BU-TCI': {
    coa: '420301010200',
    taxScheme: 'PPN12_PPH23',
    categories: ['Pelatihan & Workshop', 'Sertifikasi & Uji Kompetensi', 'Modul & Bahan Ajar'],
  },
};

// 10 COA Pendapatan Aktif RAB 2027 per Unit (sesuai COA PMO per Unit v7.xlsx)
const V7_UNIT_REVENUE_COAS: Record<string, string[]> = {
  'BU-MICE': ['420301070200', '420301070300', '420301090100'],
  'BU-KLINIK': ['420301060100', '420301060200', '420301069900'],
  'BU-ITS': ['420301040200'],
  'BU-TCI': ['420301010200', '420301030100', '420301030200'],
};

const PAYMENT_METHODS = [
  { value: 'BANK_TRANSFER', label: 'Transfer Bank' },
  { value: 'CASH', label: 'Tunai / Loket' },
  { value: 'QRIS_SIMULATED', label: 'QRIS' },
  { value: 'VIRTUAL_ACCOUNT_SIMULATED', label: 'Virtual Account' },
  { value: 'EDC_CARD', label: 'Kartu EDC' },
];

const modalErrorMsg = ref('');
const addCustTargetInvoice = ref(false);
const directQty = ref(1);
const directDuration = ref(1);
const directUnitPrice = ref(0);
const directDurationUnit = ref('');

const addProdNewCategory = ref('');
const addProdCustomUnit = ref('');
const editProdNewCategory = ref('');
const editProdCustomUnit = ref('');

// Payment Proof Upload & Preview State
const directProofDataUrl = ref('');
const directProofFileName = ref('');
const payProofDataUrl = ref('');
const payProofFileName = ref('');

const proofModalOpen = ref(false);
const proofModalTargetType = ref<'PAYMENT' | 'INVOICE'>('PAYMENT');
const proofModalRow = ref<any>(null);
const proofPreviewUrl = ref('');
const proofPreviewMime = ref('');
const proofPreviewFileName = ref('');
const proofLoading = ref(false);
const proofUploading = ref(false);
const standaloneProofDataUrl = ref('');
const standaloneProofFileName = ref('');

const UNIT_ORDER = ['BU-MICE', 'BU-KLINIK', 'BU-ITS', 'BU-TCI'];

// FIN-38: pilihan form hanya unit pendapatan yang aktif; unit pendapatan baru ikut muncul setelah 4 unit utama.
const operationalUnits = computed(() =>
  businessUnits.value
    .filter((u) => u.isActive !== false && (UNIT_ORDER.includes(u.code) || u.type === 'REVENUE_CENTER'))
    .sort((a, b) => {
      const ia = UNIT_ORDER.indexOf(a.code);
      const ib = UNIT_ORDER.indexOf(b.code);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || String(a.code).localeCompare(String(b.code));
    })
);

function getCoaUnitCode(coaCode: string): string {
  if (coaCode.startsWith('42030101') || coaCode.startsWith('42030103')) return 'BU-TCI';
  if (coaCode.startsWith('42030102') || coaCode.startsWith('42030104') || coaCode.startsWith('42030105')) return 'BU-ITS';
  if (coaCode.startsWith('42030106')) return 'BU-KLINIK';
  if (coaCode.startsWith('42030107') || coaCode.startsWith('42030109')) return 'BU-MICE';
  return 'OTHER';
}

function getGroupedRevenueCoas(unitIdOrCode?: string, currentCode?: string) {
  const u = businessUnits.value.find((x) => x.id === unitIdOrCode || x.code === unitIdOrCode);
  const targetCode = u?.code || (unitIdOrCode && V7_UNIT_REVENUE_COAS[unitIdOrCode] ? unitIdOrCode : '');
  const shortName = targetCode ? unitName(targetCode) : 'Semua Unit';
  const v7Codes = targetCode
    ? V7_UNIT_REVENUE_COAS[targetCode] || []
    : Object.values(V7_UNIT_REVENUE_COAS).flat();

  const primary = revenueCoaList.value
    .filter((c) => v7Codes.includes(String(c.code || '')))
    .sort((a, b) => String(a.code || '').localeCompare(String(b.code || '')));

  const primaryCodes = new Set(primary.map((c) => String(c.code || '')));
  const trimmedCurrent = String(currentCode || '').trim();
  const others: any[] = [];
  if (trimmedCurrent && !primaryCodes.has(trimmedCurrent)) {
    const legacyMatch = revenueCoaList.value.find((c) => String(c.code || '') === trimmedCurrent);
    others.push(legacyMatch || { code: trimmedCurrent, name: 'COA Eksisting Dokumen' });
  }

  return {
    unitGroupLabel: targetCode
      ? `COA Pendapatan ${shortName} (Aktif TA 2027 · v7)`
      : 'COA Pendapatan PMO (Aktif TA 2027 · v7)',
    othersGroupLabel: 'COA Eksisting Dokumen (Non-v7)',
    primary,
    others,
  };
}

const invoiceGroupedCoas = computed(() => getGroupedRevenueCoas(invoiceForm.value.businessUnitId));
const directGroupedCoas = computed(() => getGroupedRevenueCoas(directForm.value.businessUnitId));
const addProdGroupedCoas = computed(() => getGroupedRevenueCoas(addProdForm.value.businessUnitId));
const editProdGroupedCoas = computed(() =>
  getGroupedRevenueCoas(selectedProdForEdit.value?.businessUnitId, editProdForm.value.revenueAccountCode)
);
const csvGroupedCoas = computed(() => getGroupedRevenueCoas(csvForm.value.businessUnitId));
const resubmitGroupedCoas = computed(() =>
  getGroupedRevenueCoas(
    resubmitTargetRow.value?.businessUnitId || resubmitTargetRow.value?.unitCode || resubmitTargetRow.value?.businessUnit?.code,
    resubmitForm.value.revenueAccountCode
  )
);

function readFileAsProof(file: File, onLoaded: (dataUrl: string, fileName: string) => void) {
  const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf'];
  if (!allowed.includes(file.type)) {
    errorMsg.value = 'Format file tidak didukung. Gunakan gambar JPG, PNG, WebP, atau PDF.';
    return;
  }
  if (file.size > 4 * 1024 * 1024) {
    errorMsg.value = 'Ukuran file bukti pembayaran maksimal 4 MB.';
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result === 'string') {
      errorMsg.value = '';
      onLoaded(reader.result, file.name);
    }
  };
  reader.readAsDataURL(file);
}

function handleDirectProofChange(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  readFileAsProof(file, (dataUrl, name) => {
    directProofDataUrl.value = dataUrl;
    directProofFileName.value = name;
  });
}

// Bukti invoice di form Buat Invoice / Lengkapi Invoice.
const invoiceProofDataUrl = ref('');
const invoiceProofFileName = ref('');
function handleInvoiceProofChange(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  readFileAsProof(file, (dataUrl, name) => {
    invoiceProofDataUrl.value = dataUrl;
    invoiceProofFileName.value = name;
  });
}

function handlePayProofChange(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  readFileAsProof(file, (dataUrl, name) => {
    payProofDataUrl.value = dataUrl;
    payProofFileName.value = name;
  });
}

function handleStandaloneProofChange(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  readFileAsProof(file, (dataUrl, name) => {
    standaloneProofDataUrl.value = dataUrl;
    standaloneProofFileName.value = name;
  });
}

function clearProofPreviewUrl() {
  if (proofPreviewUrl.value) {
    URL.revokeObjectURL(proofPreviewUrl.value);
    proofPreviewUrl.value = '';
  }
}

async function openProofModal(row: any, targetType: 'PAYMENT' | 'INVOICE' = 'PAYMENT') {
  clearProofPreviewUrl();
  proofModalTargetType.value = targetType;
  proofModalRow.value = row;
  standaloneProofDataUrl.value = '';
  standaloneProofFileName.value = '';
  proofPreviewMime.value = '';
  proofPreviewFileName.value = '';
  proofModalOpen.value = true;

  const hasProofObj = targetType === 'INVOICE' ? row?.invoiceProof : row?.paymentProof;
  if (hasProofObj) {
    proofLoading.value = true;
    try {
      const endpoint =
        targetType === 'INVOICE'
          ? `/revenue/customer-invoices/${row.id}/proof`
          : `/revenue/payments/${row.id}/proof`;
      const { blob, contentType, fileName } = await fetchApiBlob(endpoint);
      proofPreviewUrl.value = URL.createObjectURL(blob);
      proofPreviewMime.value = contentType;
      proofPreviewFileName.value = fileName;
    } catch (err: any) {
      errorMsg.value = err.message || 'Gagal memuat file bukti dokumen.';
    } finally {
      proofLoading.value = false;
    }
  }
}

function closeProofModal() {
  proofModalOpen.value = false;
  clearProofPreviewUrl();
}

async function submitStandaloneProofUpload() {
  if (!proofModalRow.value || !standaloneProofDataUrl.value) return;
  proofUploading.value = true;
  errorMsg.value = '';
  try {
    const isInv = proofModalTargetType.value === 'INVOICE';
    const endpoint = isInv
      ? `/revenue/customer-invoices/${proofModalRow.value.id}/proof`
      : `/revenue/payments/${proofModalRow.value.id}/proof`;
    await apiFetch(endpoint, {
      method: 'POST',
      body: JSON.stringify({
        dataUrl: standaloneProofDataUrl.value,
        fileName: standaloneProofFileName.value,
      }),
    });
    const docCode = isInv ? proofModalRow.value.docNumber : proofModalRow.value.receiptNumber;
    feedbackMsg.value = `Bukti dokumen untuk ${docCode} berhasil disimpan.`;
    standaloneProofDataUrl.value = '';
    standaloneProofFileName.value = '';
    await loadAll();
    if (isInv) {
      const refreshed = customerInvoices.value.find((x: any) => x.id === proofModalRow.value.id);
      await openProofModal(refreshed || { ...proofModalRow.value, invoiceProof: { id: 'ok' } }, 'INVOICE');
    } else {
      const refreshed = (bukuHarianData.value?.rows || []).find((r: any) => r.id === proofModalRow.value.id);
      await openProofModal(refreshed || { ...proofModalRow.value, paymentProof: { id: 'ok' } }, 'PAYMENT');
    }
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengunggah bukti dokumen.';
  } finally {
    proofUploading.value = false;
  }
}

function downloadActiveProof() {
  if (!proofPreviewUrl.value) return;
  const link = document.createElement('a');
  link.href = proofPreviewUrl.value;
  link.download = proofPreviewFileName.value || 'bukti-pembayaran';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

const isDirectUnitKlinik = computed(() => {
  const u = businessUnits.value.find((x) => x.id === directForm.value.businessUnitId);
  return u?.code === 'BU-KLINIK';
});

const autoDocNumberHint = computed(() => {
  const now = new Date();
  const romawi = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'][now.getMonth()] || 'XI';
  const yr = now.getFullYear();
  if (entryMode.value === 'INVOICE') {
    return { label: 'Nomor Invoice Resmi', sample: `Otomatis oleh sistem (cth: 001/INV/PMO-UT/${romawi}/${yr})` };
  }
  const kind = directForm.value.paymentStage === 'UANG_MUKA' ? 'KU-UM' : 'KU';
  return { label: 'Nomor Bukti / Kuitansi', sample: `Otomatis oleh sistem (cth: 001/${kind}/PMO-UT/${romawi}/${yr})` };
});

const mandiriBankAccount = computed(
  () =>
    bankAccounts.value.find(
      (b) => b.domain === 'PENERIMAAN' || b.glAccountCode === '110102010100' || b.glAccountCode === '110101020100' || String(b.code || '').includes('MDR')
    ) || bankAccounts.value[0]
);

const penerimaanBankAccounts = computed(() => {
  const mandiris = bankAccounts.value.filter(
    (b) => b.domain === 'PENERIMAAN' || b.glAccountCode === '110102010100' || b.glAccountCode === '110101020100' || String(b.code || '').startsWith('BNK-MDR')
  );
  return mandiris.length ? mandiris : bankAccounts.value;
});

function pickAutoBankAccountId(_unitId: string, _hintText = ''): string {
  const found = bankAccounts.value.find((b) => b.code === 'BNK-MDR-01');
  return found?.id || mandiriBankAccount.value?.id || '';
}

const activePrintBankAccount = computed(() => {
  const payload = printPayload.value;
  if (payload?.bankAccountId) {
    const found = bankAccounts.value.find((b) => b.id === payload.bankAccountId);
    if (found) return found;
  }
  if (payload?.bankAccountCode) {
    const found = bankAccounts.value.find((b) => b.code === payload.bankAccountCode);
    if (found) return found;
  }
  return mandiriBankAccount.value;
});

// Collapsible progressive disclosure toggles (keeps main form clean & fast)
const showDirectExtraDetails = ref(false);
const showInvoiceExtraDetails = ref(false);

// Local real-time mirror of PTNBH tax engine for instant form preview
function previewTax(
  subtotal: number,
  discountPct: number,
  taxScheme: string,
  taxInclusive: boolean,
  collector: string,
  dpPercent = 0
) {
  const disc = Math.round((Math.max(0, subtotal) * Math.min(100, Math.max(0, discountPct))) / 100);
  const afterDisc = Math.max(0, Math.round(subtotal) - disc);
  const base = dpPercent > 0 && dpPercent < 100 ? Math.round((afterDisc * dpPercent) / 100) : afterDisc;
  let bruto = base;
  let nilaiJual = base;
  let dppPb1 = 0;
  let dppPpn = 0;
  let ppn = 0;
  let pph42 = 0;
  let pph23 = 0;
  let pph23Rate15 = 0;
  let pph21 = 0;
  let pb1 = 0;

  if (taxScheme === 'PPH21_5') {
    pph21 = Math.round(0.05 * base);
  } else if (taxScheme === 'PB1_10') {
    if (taxInclusive) {
      dppPb1 = Math.round((10 / 11) * base);
      pb1 = Math.round(0.1 * dppPb1);
    } else {
      dppPb1 = base;
      pb1 = Math.round(0.1 * dppPb1);
      bruto = dppPb1 + pb1;
    }
    nilaiJual = dppPb1;
  } else if (taxScheme !== 'BEBAS_PAJAK') {
    if (taxInclusive) {
      nilaiJual = Math.round((100 / 111) * base);
      dppPpn = Math.round((11 / 12) * nilaiJual);
      ppn = Math.round(0.12 * dppPpn);
    } else {
      nilaiJual = base;
      dppPpn = Math.round((11 / 12) * nilaiJual);
      ppn = Math.round(0.12 * dppPpn);
      bruto = nilaiJual + ppn;
    }
    if (taxScheme === 'PPN12_PPH4_2') pph42 = Math.round(0.1 * nilaiJual);
    if (taxScheme === 'PPN12_PPH23' && ['FP_020_INSTANSI', 'FP_030_BUMN', 'BADAN_POTONG_PPH'].includes(collector)) {
      pph23 = Math.round(0.02 * nilaiJual);
    }
    if (taxScheme === 'PPN12_PPH23_15') pph23Rate15 = Math.round(0.15 * nilaiJual);
  }

  const ppnWithheld =
    taxScheme !== 'BEBAS_PAJAK' && taxScheme !== 'PB1_10' && taxScheme !== 'PPH21_5' && ['FP_020_INSTANSI', 'FP_030_BUMN'].includes(collector);
  const pphWithheld =
    taxScheme !== 'BEBAS_PAJAK' &&
    taxScheme !== 'PB1_10' &&
    taxScheme !== 'PPH21_5' &&
    ['FP_020_INSTANSI', 'FP_030_BUMN', 'BADAN_POTONG_PPH'].includes(collector);
  const netReceivable = Math.max(0, bruto - (ppnWithheld ? ppn : 0) - (pphWithheld ? pph42 + pph23 + pph23Rate15 : 0));
  return { disc, bruto, nilaiJual, dppPb1, dppPpn, ppn, pph42, pph23, pph23Rate15, pph21, pb1, netReceivable, ppnWithheld, pphWithheld };
}

/**
 * FIN-70 cermin solvePtnbhAmountForNet di server: cari harga supaya tagihan neto sama dengan nominal diterima.
 * Kalau tidak bisa persis (pembulatan per langkah), harga dengan neto terdekat dipakai dan sisanya jadi pembulatan.
 */
function solveReceived(target: number, taxScheme: string, taxInclusive: boolean, collector: string) {
  const goal = Math.max(0, Math.round(Number(target) || 0));
  const netOf = (amount: number) => previewTax(amount, 0, taxScheme, taxInclusive, collector).netReceivable;
  if (goal === 0) return { amount: 0, rounding: 0 };
  let lo = 0;
  let hi = Math.max(1, goal);
  while (netOf(hi) < goal) hi *= 2;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (netOf(mid) >= goal) hi = mid;
    else lo = mid + 1;
  }
  let best = { amount: lo, rounding: goal - netOf(lo) };
  for (let amount = Math.max(0, lo - 3); amount <= lo + 3; amount += 1) {
    const rounding = goal - netOf(amount);
    if (Math.abs(rounding) < Math.abs(best.rounding) || (Math.abs(rounding) === Math.abs(best.rounding) && rounding > best.rounding)) {
      best = { amount, rounding };
    }
    if (rounding === 0) break;
  }
  return best;
}

// ==================== FORMS ====================
interface InvoiceLineForm {
  productServiceId: string;
  description: string;
  quantity: number;
  quantityUnit: string;
  duration: number | null;
  durationUnit: string;
  unitPrice: number;
}
function emptyInvoiceLine(): InvoiceLineForm {
  return { productServiceId: '', description: '', quantity: 1, quantityUnit: '', duration: null, durationUnit: '', unitPrice: 0 };
}

const invoiceForm = ref({
  salesOrderId: '',
  businessUnitId: '',
  customerId: '',
  // Pelanggan yang belum tercatat bisa diketik manual.
  customerMode: 'MASTER' as 'MASTER' | 'MANUAL',
  newCustomerName: '',
  // Kategori pelanggan manual wajib dipilih: Perorangan atau Bisnis (beserta jenisnya), satu dropdown.
  newCustomerKind: '' as CustomerKind | '',
  invoiceType: 'PELUNASAN',
  activityTitle: '',
  activityDate: '',
  rincianLabel: '',
  revenueAccountCode: '',
  taxScheme: 'PPN12_PPH4_2',
  taxInclusive: true,
  taxCollectorProfile: 'FP_040_UMUM',
  discountPercent: 0,
  dpPercent: 0,
  picName: '',
  subCategory: 'Umum',
  dueInDays: 14,
  bankAccountId: '',
  notes: '',
  lines: [emptyInvoiceLine()] as InvoiceLineForm[],
});

// FIN-70: Lengkapi Invoice dari Buku Harian Pelunasan. Nominal Buku Harian adalah uang bersih, jadi harga satuan
// diisi otomatis dari hitung mundur supaya tagihan neto sama dengan uang yang masuk. 0 = bukan Lengkapi Pelunasan.
const invoiceReceivedTarget = ref(0);
const invoiceReceivedSolve = computed(() =>
  invoiceReceivedTarget.value > 0
    ? solveReceived(invoiceReceivedTarget.value, invoiceForm.value.taxScheme, invoiceForm.value.taxInclusive, invoiceForm.value.taxCollectorProfile)
    : null
);
// Harga satuan masih hasil hitung mundur (satu baris, jumlah 1, tanpa diskon): pembulatan Rp1 ikut dikirim ke server.
const invoiceAutoReceived = computed(() => {
  const solved = invoiceReceivedSolve.value;
  const f = invoiceForm.value;
  return Boolean(
    solved &&
      f.lines.length === 1 &&
      Number(f.lines[0].quantity) === 1 &&
      Number(f.lines[0].duration || 1) === 1 &&
      !Number(f.discountPercent || 0) &&
      Math.round(Number(f.lines[0].unitPrice)) === solved.amount
  );
});
function applyReceivedPrice() {
  const solved = invoiceReceivedSolve.value;
  const f = invoiceForm.value;
  if (!solved || f.lines.length !== 1 || Number(f.lines[0].quantity) !== 1 || Number(f.lines[0].duration || 1) !== 1) return;
  f.lines[0].unitPrice = solved.amount;
}
// Skema pajak atau profil pelanggan berubah: harga hasil hitung mundur ikut berubah
// hanya jika harga baris 1 masih mengikuti hitung mundur sebelumnya (tidak menimpa pilihan layanan master / edit manual).
watch(
  () => invoiceReceivedSolve.value?.amount,
  (nextAmount, prevAmount) => {
    const f = invoiceForm.value;
    if (!nextAmount || f.lines.length !== 1 || Number(f.lines[0].quantity) !== 1 || Number(f.lines[0].duration || 1) !== 1) return;
    if (prevAmount && Math.round(Number(f.lines[0].unitPrice)) !== prevAmount) return;
    f.lines[0].unitPrice = nextAmount;
  }
);
const invoiceTaxPreview = computed(() => {
  const solved = invoiceAutoReceived.value ? invoiceReceivedSolve.value : null;
  if (solved) {
    const r = previewTax(solved.amount, 0, invoiceForm.value.taxScheme, invoiceForm.value.taxInclusive, invoiceForm.value.taxCollectorProfile);
    return { ...r, bruto: r.bruto + solved.rounding, netReceivable: r.netReceivable + solved.rounding, rounding: solved.rounding };
  }
  const sub = invoiceForm.value.lines.reduce(
    (s, l) => s + Number(l.quantity || 0) * Number(l.duration || 1) * Number(l.unitPrice || 0),
    0
  );
  const dpPct = invoiceForm.value.invoiceType === 'UANG_MUKA' ? Number(invoiceForm.value.dpPercent || 0) : 0;
  return {
    ...previewTax(
      sub,
      Number(invoiceForm.value.discountPercent || 0),
      invoiceForm.value.taxScheme,
      invoiceForm.value.taxInclusive,
      invoiceForm.value.taxCollectorProfile,
      dpPct
    ),
    rounding: 0,
  };
});
// Lengkapi Invoice Pelunasan: tagihan neto harus sama dengan nominal Buku Harian supaya rekonsiliasi Cocok.
const invoiceBhMismatch = computed(
  () =>
    invoiceReceivedTarget.value > 0 &&
    Math.round(invoiceTaxPreview.value.netReceivable) !== Math.round(invoiceReceivedTarget.value)
);

const directForm = ref({
  businessUnitId: '',
  productServiceId: '',
  customerId: '',
  bankAccountId: '',
  receiptType: 'LANGSUNG',
  paymentStage: 'PELUNASAN',
  paymentDate: getLocalTodayIso(),
  depositDate: getLocalTodayIso(),
  method: 'BANK_TRANSFER',
  payerName: '',
  payerTaxId: '',
  payerAddress: '',
  picName: '',
  subCategory: 'Umum',
  activityTitle: '',
  activityDate: '',
  rincianLabel: '',
  revenueAccountCode: '',
  externalInvoiceNo: '',
  taxScheme: 'PB1_10',
  taxInclusive: true,
  taxCollectorProfile: 'FP_040_UMUM',
  grossAmount: 0,
  feeAmount: 0,
  overpaymentAmount: 0,
  refundBankName: '',
  refundAccountNumber: '',
  refundAccountHolder: '',
  taxAlreadyProcessed: false,
  referenceNo: '',
  notes: '',
});

const directTaxPreview = computed(() => {
  const basis = Math.max(0, Number(directForm.value.grossAmount || 0) - Number(directForm.value.overpaymentAmount || 0));
  return previewTax(basis, 0, directForm.value.taxScheme, directForm.value.taxInclusive, directForm.value.taxCollectorProfile);
});

const directNetPmoAmount = computed(() => {
  const t = directTaxPreview.value;
  return Math.max(
    0,
    t.netReceivable -
      (t.ppnWithheld ? 0 : t.ppn) -
      t.pb1 -
      (t.pphWithheld ? 0 : t.pph42 + t.pph23Rate15) -
      t.pph21
  );
});

const directExtraFilledCount = computed(() => {
  let count = 0;
  if (directForm.value.payerTaxId?.trim()) count++;
  if (directForm.value.payerAddress?.trim()) count++;
  if (directForm.value.activityDate?.trim()) count++;
  if (directForm.value.picName?.trim()) count++;
  if (Number(directForm.value.overpaymentAmount || 0) > 0) count++;
  return count;
});

function inferTaxSchemeForCoa(coaCode?: string | null, unitCode?: string | null): string {
  const code = String(coaCode || '').trim();
  if (code.startsWith('42030106') || unitCode === 'BU-KLINIK') return 'BEBAS_PAJAK';
  if (code === '420301070400') return 'PB1_10';
  if (code === '420301070100' || code === '420301070200') return 'PPN12_PPH4_2';
  if (code === '420301070300' || code === '420301090100') return 'PPN12_PMK131';
  if (
    code.startsWith('42030101') ||
    code.startsWith('42030102') ||
    code.startsWith('42030103') ||
    code.startsWith('42030104') ||
    code.startsWith('42030105') ||
    unitCode === 'BU-ITS' ||
    unitCode === 'BU-TCI'
  ) {
    return 'PPN12_PPH23';
  }
  return 'PPN12_PMK131';
}

function formatShortUnitLabel(u: { code?: string; name?: string }): string {
  const code = String(u?.code || '').trim();
  if (code === 'BU-MICE') return 'MICE (Wisma, Gedung, UTCC)';
  if (code === 'BU-KLINIK') return 'Klinik Pratama';
  if (code === 'BU-ITS') return 'IT Solution';
  if (code === 'BU-TCI') return 'TCI (Pelatihan)';
  return u?.name || code;
}

function formatCollectorShort(profile?: string | null): string {
  if (profile === 'FP_020_INSTANSI') return 'FP 020 · Instansi Pemerintah';
  if (profile === 'FP_030_BUMN') return 'FP 030 · BUMN / WAPU';
  if (profile === 'BADAN_POTONG_PPH') return 'FP 040 · Badan Potong PPh';
  if (profile === 'INTERNAL_UT') return 'Internal Satker UT';
  return 'FP 040 · Umum / Perorangan';
}

function formatTaxFootNote(taxScheme?: string | null, collector?: string | null): string {
  if (taxScheme === 'PB1_10') return 'Pajak Daerah PB1';
  if (taxScheme === 'BEBAS_PAJAK') return 'Non-Objek Pajak';
  if (taxScheme === 'PPH21_5') return 'PPh Pasal 21';
  return formatCollectorShort(collector);
}

// Skema pajak sudah pasti: dari layanan Tarif Layanan, atau dari COA Buku Harian adhoc.
const invoiceHasCatalogProduct = computed(() =>
  invoiceAdhoc.value || invoiceForm.value.lines.some((l) => Boolean(l.productServiceId))
);

const invoiceCustomerOptions = computed(() =>
  customers.value.map((c) => ({
    id: c.id,
    optionLabel: `${c.name} · ${formatOrgTypeLabel(c.organizationType)}`,
  }))
);

const directCustomerOptions = computed(() => [
  { id: '__WALKIN__', optionLabel: 'Tamu / Pembayar Umum (Ketik Nama Manual)' },
  ...customers.value.map((c) => ({
    id: c.id,
    optionLabel: `${c.name} · ${formatOrgTypeLabel(c.organizationType)}`,
  })),
]);

const invoiceAutoTaxSummary = computed(() => {
  const firstProdId = invoiceForm.value.lines.find((l) => l.productServiceId)?.productServiceId;
  const prod = firstProdId ? products.value.find((p) => p.id === firstProdId) : null;
  const cust = customers.value.find((c) => c.id === invoiceForm.value.customerId);
  return {
    coaCode: invoiceForm.value.revenueAccountCode || '-',
    bankLabel: 'Bank Mandiri (164-00-2022-999-5)',
    schemeLabel: getTaxSchemeShort(invoiceForm.value.taxScheme),
    inclusiveLabel: invoiceForm.value.taxInclusive ? 'Include Pajak' : 'Exclude Pajak',
    collectorLabel: formatCollectorShort(invoiceForm.value.taxCollectorProfile),
    sourceHint: prod
      ? `Otomatis terkunci dari Master Layanan (${prod.sku}) & Master Pelanggan (${cust?.name || 'Terdaftar'})`
      : `Otomatis terkunci dari COA ${invoiceForm.value.revenueAccountCode} & Master Pelanggan (${cust?.name || 'Terdaftar'})`,
  };
});

const directAutoTaxSummary = computed(() => {
  const prod = directForm.value.productServiceId
    ? products.value.find((p) => p.id === directForm.value.productServiceId)
    : null;
  const cust = directForm.value.customerId
    ? customers.value.find((c) => c.id === directForm.value.customerId)
    : null;
  const payerSource = cust ? `Master Pelanggan (${cust.code})` : 'Tamu / Pembayar Umum';
  return {
    docLabel: directForm.value.paymentStage === 'UANG_MUKA' ? 'Kuitansi Uang Muka (KU-UM)' : 'Kuitansi (KU-001)',
    coaCode: directForm.value.revenueAccountCode || '-',
    bankLabel: directForm.value.method === 'CASH' ? 'Kas Tunai Loket' : 'Bank Mandiri (164-00-2022-999-5)',
    schemeLabel: getTaxSchemeShort(directForm.value.taxScheme),
    inclusiveLabel: directForm.value.taxInclusive ? 'Include Pajak' : 'Exclude Pajak',
    collectorLabel: formatCollectorShort(directForm.value.taxCollectorProfile),
    sourceHint: prod
      ? `Otomatis terkunci dari Master Layanan (${prod.sku}) & ${payerSource}`
      : `Otomatis terkunci dari COA ${directForm.value.revenueAccountCode} & ${payerSource}`,
  };
});

function handleInvoiceCoaChange() {
  const hasProd = invoiceForm.value.lines.some((l) => Boolean(l.productServiceId));
  if (hasProd) return;
  const u = businessUnits.value.find((x) => x.id === invoiceForm.value.businessUnitId);
  invoiceForm.value.taxScheme = inferTaxSchemeForCoa(invoiceForm.value.revenueAccountCode, u?.code);
  invoiceForm.value.taxInclusive = true;
}

function handleDirectCoaChange() {
  if (directForm.value.productServiceId) return;
  const u = businessUnits.value.find((x) => x.id === directForm.value.businessUnitId);
  directForm.value.taxScheme = inferTaxSchemeForCoa(directForm.value.revenueAccountCode, u?.code);
  directForm.value.taxInclusive = true;
}

const csvForm = ref({
  businessUnitId: '',
  defaultTaxScheme: 'PB1_10',
  defaultRevenueAccountCode: '420301070200',
  rawContent: '',
});

const selectedInvoiceForPay = ref<any>(null);
const paymentForm = ref({
  method: 'BANK_TRANSFER',
  grossAmount: 0,
  feeAmount: 0,
  allowOverpayment: false,
  refundBankName: '',
  refundAccountNumber: '',
  refundAccountHolder: '',
  receiptType: 'KUITANSI',
  withholdingSlipNo: '',
  paymentDate: getLocalTodayIso(),
  referenceNo: '',
  idempotencyKey: '',
  bankAccountId: '',
  taxAlreadyProcessed: false,
  notes: '',
});

const selectedInvoiceForVoid = ref<any>(null);
const voidReason = ref('');

const selectedProdForEdit = ref<any>(null);
const editProdForm = ref({
  name: '',
  category: '',
  location: '',
  unit: '',
  unitPrice: 0,
  taxScheme: 'PPN12_PMK131',
  taxInclusive: true,
  revenueAccountCode: '420301070200',
  reason: '',
});

const addProdForm = ref({
  sku: '',
  name: '',
  category: '',
  location: '',
  businessUnitId: '',
  unitPrice: 0,
  unit: 'Paket',
  taxScheme: 'PPN12_PMK131',
  taxInclusive: true,
  revenueAccountCode: '420301070200',
});

const addCustForm = ref({
  name: '',
  organizationType: 'CORPORATE',
  taxCollectorProfile: 'BADAN_POTONG_PPH',
  taxIdNpwp: '',
  contactPerson: '',
  email: '',
  phone: '',
  address: '',
});

function handleAddCustOrgTypeChange() {
  addCustForm.value.taxCollectorProfile = defaultCollectorForOrgType(addCustForm.value.organizationType);
}

const selectedRowForSlip = ref<any>(null);
const slipForm = ref({
  withholdingSlipNo: '',
  taxAlreadyProcessed: false,
  depositDate: '',
});

const sessionOpenForm = ref({ cashRegisterId: '', openingFloat: 1000000 });
const selectedSessionForClose = ref<any>(null);
const sessionCloseForm = ref({ actualCountedCash: 0, discrepancyReason: '' });
const depositForm = ref({ cashierSessionId: '', bankAccountId: '', amount: 0, referenceNo: '', notes: '' });

// ==================== DATA LOADERS ====================
async function loadAll() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const unitQs = selectedUnitId.value ? `&businessUnitId=${encodeURIComponent(selectedUnitId.value)}` : '';
    const bhQs = `?month=${encodeURIComponent(selectedMonth.value)}${unitQs}${stageFilter.value ? `&paymentStage=${encodeURIComponent(stageFilter.value)}` : ''}`;
    const agingQs = `?${selectedUnitId.value ? `businessUnitId=${encodeURIComponent(selectedUnitId.value)}` : ''}`;

    const [masterRes, custRes, prodRes, bnkRes, invRes, soRes, cshRes, bhRes, agingRes] = await Promise.all([
      apiFetch('/master/overview'),
      apiFetch('/revenue/customers'),
      apiFetch('/revenue/products'),
      auth.hasPermission('reconciliation:view')
        ? apiFetch('/reconciliation/bank-accounts').catch(() => ({ data: [] }))
        : Promise.resolve({ data: [] }),
      apiFetch(`/revenue/customer-invoices${selectedUnitId.value ? `?businessUnitId=${encodeURIComponent(selectedUnitId.value)}` : ''}`),
      apiFetch('/revenue/sales-orders'),
      auth.hasPermission('cashier:view')
        ? apiFetch('/revenue/cashier/sessions').catch(() => ({ data: { registers: [], sessions: [], deposits: [] } }))
        : Promise.resolve({ data: { registers: [], sessions: [], deposits: [] } }),
      apiFetch(`/revenue/buku-harian${bhQs}`),
      // FIN-35: piutang hanya untuk Manajer Keuangan.
      auth.hasPermission('receivable:view') ? apiFetch(`/revenue/aging${agingQs}`) : Promise.resolve({ data: null }),
    ]);

    businessUnits.value = masterRes.data.businessUnits || [];
    revenueCoaList.value = (masterRes.data.chartOfAccounts || []).filter((c: any) => String(c.code || '').startsWith('4'));
    customers.value = custRes.data || [];
    products.value = prodRes.data || [];
    bankAccounts.value = bnkRes.data?.length ? bnkRes.data : (masterRes.data.bankAccounts || []);
    customerInvoices.value = invRes.data || [];
    salesOrders.value = soRes.data || [];
    cashierData.value = cshRes.data || { registers: [], sessions: [], deposits: [] };
    bukuHarianData.value = bhRes.data;
    agingData.value = agingRes.data;
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal memuat data modul Pendapatan.';
  } finally {
    loading.value = false;
  }
}

watch([selectedUnitId, selectedMonth, stageFilter], () => {
  loadAll();
});

// ==================== COMPUTED FILTERS ====================
const filteredBukuHarian = computed(() => {
  const rows = bukuHarianData.value?.rows || [];
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((r: any) =>
    `${r.receiptNumber} ${r.invoiceDocNumber} ${r.payerName} ${r.activityTitle} ${r.rincianLabel} ${r.revenueAccountCode}`
      .toLowerCase()
      .includes(q)
  );
});

const kwitansiRows = computed(() =>
  filteredBukuHarian.value.filter((r: any) => r.receiptType === 'KUITANSI' || r.receiptType === 'KUITANSI_UM' || !r.receiptType)
);

const tandaTerimaRows = computed(() =>
  filteredBukuHarian.value.filter((r: any) => r.receiptType === 'TANDA_TERIMA')
);

const cashInRows = computed(() =>
  filteredBukuHarian.value.map((r: any) => ({
    uid: `REC-${r.id}`,
    sortDate: r.paymentDate || '',
    createdAtMs: new Date(r.createdAt || r.paymentDate || 0).getTime(),
    dateDisplay: r.paymentDate,
    primaryDocNo: r.receiptNumber,
    invoiceDocNo: r.invoiceDocNumber || '',
    stageLabel: r.paymentStage || 'PELUNASAN',
    // Item jadwal invoice yang dibayar (mis. "Termin 2"); kosong sebelum invoice dilengkapi.
    installmentLabel: r.installmentLabel || '',
    payerName: r.payerName,
    unitCode: r.businessUnitCode,
    activityTitle: r.activityTitle,
    rincianLabel: r.rincianLabel,
    coaCode: r.revenueAccountCode,
    amount: Number(r.bankReceivedAmount || 0),
    overpaymentAmount: Number(r.overpaymentAmount || 0),
    isReconciled: Boolean(r.isReconciled),
    reconciledImportNumber: r.reconciledImportNumber,
    taxScheme: r.taxScheme,
    receiptType: r.receiptType || 'KUITANSI',
    customerInvoiceId: r.customerInvoiceId,
    method: r.method,
    status: r.status || 'CONFIRMED',
    approvalStatus: r.approvalStatus || 'APPROVED',
    approvedByName: r.approvedByName || null,
    approvedAt: r.approvedAt || null,
    rejectionReason: r.rejectionReason || null,
    lastRemindedAt: r.lastRemindedAt || null,
    reminderCount: Number(r.reminderCount || 0),
    voidReason: r.voidReason || null,
    hasProof: Boolean(r.paymentProof),
    raw: r,
  }))
);

/** Catatan pendapatan harian yang menunggu verifikasi Manajer Unit (FIN-34). */
/** Dikirim Staf Unit tetapi invoice belum dilengkapi: belum masuk antrean Bendahara. */
function isWaitingInvoice(e: any): boolean {
  return e.status !== 'VOID' && e.approvalStatus === 'PENDING_APPROVAL' && Boolean(e.raw?.revenueType) && !e.raw?.customerInvoiceId;
}
function isWaitingCustomer(e: any): boolean {
  return e.status !== 'VOID' && needsCustomerData(e.raw);
}
/** Menunggu Bendahara: pendapatan harian yang sudah diverifikasi, atau Kuitansi/TT lama yang diajukan. */
function isWaitingTreasurer(e: any): boolean {
  if (e.status === 'VOID') return false;
  if (e.approvalStatus === 'UNIT_VERIFIED') return true;
  if (needsCustomerData(e.raw)) return false;
  // Pendapatan harian yang sudah dilengkapi invoice langsung ke Bendahara (tanpa Manajer Unit).
  return e.approvalStatus === 'PENDING_APPROVAL' && (!e.raw?.revenueType || Boolean(e.raw?.customerInvoiceId));
}

const cashInCounts = computed(() => {
  const all = cashInRows.value.length;
  const kwitansi = cashInRows.value.filter((e: any) => e.receiptType === 'KUITANSI' || e.receiptType === 'KUITANSI_UM' || e.raw?.kwitansiNumber).length;
  const tandaTerima = cashInRows.value.filter((e: any) => e.receiptType === 'TANDA_TERIMA').length;
  const langsung = cashInRows.value.filter((e: any) => e.receiptType === 'LANGSUNG').length;
  const pendingApproval = cashInRows.value.filter((e: any) => e.status !== 'VOID' && e.approvalStatus === 'PENDING_APPROVAL').length;
  const waitInvoice = cashInRows.value.filter((e: any) => isWaitingInvoice(e)).length;
  const waitCustomer = cashInRows.value.filter((e: any) => isWaitingCustomer(e)).length;
  const waitTreasurer = cashInRows.value.filter((e: any) => isWaitingTreasurer(e)).length;
  const rejected = cashInRows.value.filter((e: any) => e.status !== 'VOID' && e.approvalStatus === 'REJECTED').length;
  const approved = cashInRows.value.filter((e: any) => e.status === 'CONFIRMED' && e.approvalStatus === 'APPROVED').length;
  const draft = cashInRows.value.filter((e: any) => e.status !== 'VOID' && e.approvalStatus === 'DRAFT').length;
  const returned = cashInRows.value.filter((e: any) => e.status !== 'VOID' && e.approvalStatus === 'DRAFT' && Boolean(e.raw?.rejectionReason)).length;
  return { all, kwitansi, tandaTerima, langsung, pendingApproval, waitInvoice, waitCustomer, waitTreasurer, rejected, approved, draft, returned };
});

const invPendingApprovalCount = computed(
  () => customerInvoices.value.filter((inv) => inv.status !== 'VOID' && inv.approvalStatus === 'PENDING_APPROVAL' && !invoiceNeedsCustomerData(inv)).length
);
const invWaitCustomerCount = computed(
  () => customerInvoices.value.filter((inv) => invoiceNeedsCustomerData(inv)).length
);
const invRejectedCount = computed(
  () => customerInvoices.value.filter((inv) => inv.status !== 'VOID' && inv.approvalStatus === 'REJECTED').length
);
const invOpenCount = computed(
  () => customerInvoices.value.filter((inv) => ['ISSUED', 'PARTIALLY_PAID', 'OVERDUE', 'SENT'].includes(inv.status)).length
);
const invPaidCount = computed(
  () => customerInvoices.value.filter((inv) => inv.status === 'PAID').length
);
const invVoidCount = computed(
  () => customerInvoices.value.filter((inv) => inv.status === 'VOID').length
);
const invApprovedCount = computed(
  () => customerInvoices.value.filter((inv) => inv.status !== 'VOID' && inv.approvalStatus === 'APPROVED').length
);
// Internal UT hanya dicatat, tidak ditagih, jadi tidak dihitung sebagai tagihan jatuh tempo.
const isCollectibleInvoice = (inv: any) =>
  inv.status !== 'VOID' && inv.status !== 'PAID' && inv.approvalStatus === 'APPROVED' && inv.taxCollectorProfile !== 'INTERNAL_UT';
const invOverdueCount = computed(
  () => customerInvoices.value.filter((inv) => isCollectibleInvoice(inv) && getDaysOverdue(inv) > 0).length
);
const invOverdueAmount = computed(
  () =>
    customerInvoices.value
      .filter((inv) => isCollectibleInvoice(inv) && getDaysOverdue(inv) > 0)
      .reduce((sum, inv) => sum + Number(inv.balanceDue || 0), 0)
);
const bhAdvFilterCount = computed(() => {
  let c = 0;
  if (bhReconFilter.value) c++;
  if (stageFilter.value) c++;
  if (bhProofFilter.value) c++;
  if (bhSortBy.value !== 'newest') c++;
  return c;
});
const filteredCustomers = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return customers.value;
  return customers.value.filter((c: any) =>
    [c.code, c.name, c.address, c.contactPerson, c.email, c.phone, c.organizationType, c.taxCollectorProfile]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(q)
  );
});

const visibleBukuHarian = computed(() => {
  let list = cashInRows.value;
  if (bhDocFilter.value === 'KU') {
    list = list.filter((e: any) => e.receiptType === 'KUITANSI' || e.receiptType === 'KUITANSI_UM');
  } else if (bhDocFilter.value === 'TT') {
    list = list.filter((e: any) => e.receiptType === 'TANDA_TERIMA');
  } else if (bhDocFilter.value === 'DIRECT') {
    list = list.filter((e: any) => e.receiptType === 'LANGSUNG');
  }

  if (bhApprovalFilter.value === 'VOID') {
    list = list.filter((e: any) => e.status === 'VOID');
  } else if (bhApprovalFilter.value === 'RETURNED') {
    // Draft yang dikembalikan Bendahara (ada alasan pengembalian).
    list = list.filter((e: any) => e.status !== 'VOID' && e.approvalStatus === 'DRAFT' && Boolean(e.raw?.rejectionReason));
  } else if (bhApprovalFilter.value === 'WAIT_INVOICE') {
    list = list.filter(isWaitingInvoice);
  } else if (bhApprovalFilter.value === 'WAIT_CUSTOMER') {
    list = list.filter(isWaitingCustomer);
  } else if (bhApprovalFilter.value === 'WAIT_TREASURER') {
    list = list.filter(isWaitingTreasurer);
  } else if (bhApprovalFilter.value) {
    list = list.filter((e: any) => e.status !== 'VOID' && e.approvalStatus === bhApprovalFilter.value);
  }

  if (bhReconFilter.value === 'RECONCILED') {
    list = list.filter((e: any) => e.isReconciled);
  } else if (bhReconFilter.value === 'UNRECONCILED') {
    list = list.filter((e: any) => !e.isReconciled);
  }

  if (bhProofFilter.value === 'HAS_PROOF') {
    list = list.filter((e: any) => e.hasProof);
  } else if (bhProofFilter.value === 'NO_PROOF') {
    list = list.filter((e: any) => !e.hasProof);
  }

  const sorted = [...list];
  if (bhSortBy.value === 'newest') {
    sorted.sort((a: any, b: any) => b.createdAtMs - a.createdAtMs || (b.sortDate || '').localeCompare(a.sortDate || ''));
  } else if (bhSortBy.value === 'date_desc') {
    sorted.sort((a: any, b: any) => (b.sortDate || '').localeCompare(a.sortDate || '') || b.createdAtMs - a.createdAtMs);
  } else if (bhSortBy.value === 'date_asc') {
    sorted.sort((a: any, b: any) => (a.sortDate || '').localeCompare(b.sortDate || '') || a.createdAtMs - b.createdAtMs);
  } else if (bhSortBy.value === 'amount_desc') {
    sorted.sort((a: any, b: any) => b.amount - a.amount || b.createdAtMs - a.createdAtMs);
  } else if (bhSortBy.value === 'amount_asc') {
    sorted.sort((a: any, b: any) => a.amount - b.amount || b.createdAtMs - a.createdAtMs);
  }
  return sorted;
});

const bhFilteredSummary = computed(() => {
  let cashIn = 0;
  for (const e of visibleBukuHarian.value) {
    if (e.status === 'CONFIRMED' && e.approvalStatus === 'APPROVED') {
      cashIn += Number(e.amount || 0);
    }
  }
  return { count: visibleBukuHarian.value.length, cashIn };
});

const hasActiveBhFilters = computed(
  () =>
    bhDocFilter.value !== 'all' ||
    bhApprovalFilter.value !== '' ||
    bhReconFilter.value !== '' ||
    bhProofFilter.value !== '' ||
    stageFilter.value !== '' ||
    searchQuery.value.trim() !== '' ||
    bhSortBy.value !== 'newest'
);

function resetBhFilters() {
  bhDocFilter.value = 'all';
  bhApprovalFilter.value = '';
  bhReconFilter.value = '';
  bhProofFilter.value = '';
  stageFilter.value = '';
  searchQuery.value = '';
  bhSortBy.value = 'newest';
  bhPage.value = 1;
}

const filteredInvoices = computed(() => {
  const nowMs = Date.now();
  const q = searchQuery.value.trim().toLowerCase();
  const list = customerInvoices.value.filter((inv) => {
    if (invoiceStatusFilter.value === 'PENDING_APPROVAL' && (inv.status === 'VOID' || inv.approvalStatus !== 'PENDING_APPROVAL' || invoiceNeedsCustomerData(inv))) return false;
    if (invoiceStatusFilter.value === 'WAIT_CUSTOMER' && !invoiceNeedsCustomerData(inv)) return false;
    if (invoiceStatusFilter.value === 'REJECTED' && (inv.status === 'VOID' || inv.approvalStatus !== 'REJECTED')) return false;
    if (invoiceStatusFilter.value === 'OPEN' && !['ISSUED', 'PARTIALLY_PAID', 'OVERDUE', 'SENT'].includes(inv.status)) return false;
    if (invoiceStatusFilter.value === 'ISSUED' && inv.status !== 'ISSUED') return false;
    if (invoiceStatusFilter.value === 'PARTIALLY_PAID' && inv.status !== 'PARTIALLY_PAID') return false;
    if (invoiceStatusFilter.value === 'PAID' && inv.status !== 'PAID') return false;
    if (invoiceStatusFilter.value === 'VOID' && inv.status !== 'VOID') return false;

    if (activeAgingBucket.value) {
      if (!['ISSUED', 'PARTIALLY_PAID'].includes(inv.status) || Number(inv.balanceDue) <= 0) return false;
      const days = Math.floor((nowMs - new Date(inv.dueDate).getTime()) / 86400000);
      if (activeAgingBucket.value === 'current' && days > 30) return false;
      if (activeAgingBucket.value === 'days31to60' && (days <= 30 || days > 60)) return false;
      if (activeAgingBucket.value === 'days61to90' && (days <= 60 || days > 90)) return false;
      if (activeAgingBucket.value === 'over90' && days <= 90) return false;
    }

    if (q) {
      const hay = `${inv.docNumber} ${inv.customer?.name || ''} ${inv.activityTitle || ''} ${inv.rincianLabel || ''} ${inv.businessUnit?.code || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sorted = [...list];
  if (invSortBy.value === 'newest') {
    sorted.sort((a, b) => new Date(b.createdAt || b.issueDate || 0).getTime() - new Date(a.createdAt || a.issueDate || 0).getTime());
  } else if (invSortBy.value === 'due_asc') {
    sorted.sort((a, b) => new Date(a.dueDate || 0).getTime() - new Date(b.dueDate || 0).getTime());
  } else if (invSortBy.value === 'amount_desc') {
    sorted.sort((a, b) => Number(b.totalAmount || 0) - Number(a.totalAmount || 0));
  } else if (invSortBy.value === 'balance_desc') {
    sorted.sort((a, b) => Number(b.balanceDue || 0) - Number(a.balanceDue || 0));
  }
  return sorted;
});

const invFilteredSummary = computed(() => {
  let totalNet = 0;
  let totalOpen = 0;
  for (const inv of filteredInvoices.value) {
    if (inv.status !== 'VOID') {
      totalNet += Number(inv.totalAmount || 0);
      if (['ISSUED', 'PARTIALLY_PAID'].includes(inv.status)) {
        totalOpen += Number(inv.balanceDue || 0);
      }
    }
  }
  return { count: filteredInvoices.value.length, totalNet, totalOpen };
});

const hasActiveInvFilters = computed(
  () =>
    invoiceStatusFilter.value !== '' ||
    activeAgingBucket.value !== '' ||
    searchQuery.value.trim() !== '' ||
    invSortBy.value !== 'newest'
);

function resetInvFilters() {
  invoiceStatusFilter.value = '';
  activeAgingBucket.value = '';
  searchQuery.value = '';
  invSortBy.value = 'newest';
  invPage.value = 1;
}

const filteredSalesOrders = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return salesOrders.value.filter((so) => {
    if (selectedUnitId.value && so.businessUnitId !== selectedUnitId.value) return false;
    if (!q) return true;
    return `${so.docNumber} ${so.customer?.name || ''} ${so.businessUnit?.code || ''}`.toLowerCase().includes(q);
  });
});

// Paginated Slices
const paginatedBukuHarian = computed(() => {
  const start = (bhPage.value - 1) * pageSize.value;
  return visibleBukuHarian.value.slice(start, start + pageSize.value);
});

// Official Kuitansi Tab Dataset (ONLY KU-001 & KU-UM; excludes plain Buku Harian BH records)
// Pendapatan harian Final punya Kuitansi dengan nomor sendiri (kwitansiNumber); nomor BH tetap di Buku Harian.
const officialKwitansiRows = computed(() =>
  cashInRows.value
    .filter((e: any) => e.receiptType === 'KUITANSI' || e.receiptType === 'KUITANSI_UM' || e.raw?.kwitansiNumber)
    .map((e: any) =>
      e.raw?.kwitansiNumber
        ? {
            ...e,
            uid: `KW-${e.raw.id}`,
            primaryDocNo: e.raw.kwitansiNumber,
            receiptType: e.raw.kwitansiType,
            bhNumber: e.primaryDocNo,
            raw: { ...e.raw, receiptNumber: e.raw.kwitansiNumber, receiptType: e.raw.kwitansiType, bukuHarianNumber: e.raw.receiptNumber },
          }
        : e
    )
);

const unreceiptedBukuHarianOptions = computed(() =>
  cashInRows.value
    .filter((e: any) => e.status !== 'VOID' && e.receiptType === 'LANGSUNG' && !e.raw?.kwitansiNumber && isSettledForReceipt(e.raw))
    .map((e: any) => ({
      id: e.raw.id,
      optionLabel: `${e.primaryDocNo} · ${e.payerName} · ${formatRupiah(e.amount)} (${formatDate(e.dateDisplay)})`,
      item: e,
    }))
);

function kwitansiKind(e: any): 'PELUNASAN' | 'UANG_MUKA' | 'TERMIN' {
  const inst = String(e.installmentLabel || '').trim().toLowerCase();
  if (e.stageLabel === 'TERMIN' || inst.startsWith('termin')) return 'TERMIN';
  if (e.stageLabel === 'UANG_MUKA' || e.receiptType === 'KUITANSI_UM' || inst === 'dp') return 'UANG_MUKA';
  return 'PELUNASAN';
}

function kwitansiKindLabel(e: any): string {
  const k = kwitansiKind(e);
  if (k === 'UANG_MUKA') return 'DP';
  if (k === 'TERMIN') return 'Termin';
  return 'Pelunasan';
}

function kwitansiKindClass(e: any): string {
  const k = kwitansiKind(e);
  if (k === 'UANG_MUKA') return 'warn-soft';
  if (k === 'TERMIN') return 'info';
  return 'ok';
}

const kwitansiStats = computed(() => {
  const rows = officialKwitansiRows.value;
  const activeRows = rows.filter((e: any) => e.status !== 'VOID');
  const pelunasan = activeRows.filter((e: any) => kwitansiKind(e) === 'PELUNASAN').length;
  const dp = activeRows.filter((e: any) => kwitansiKind(e) === 'UANG_MUKA').length;
  const termin = activeRows.filter((e: any) => kwitansiKind(e) === 'TERMIN').length;
  const approvedRows = activeRows.filter((e: any) => e.status === 'CONFIRMED' && e.approvalStatus === 'APPROVED');
  const waitCustomer = activeRows.filter((e: any) => kwitansiNeedsCustomerData(e.raw)).length;
  const pending = activeRows.filter((e: any) => e.approvalStatus === 'PENDING_APPROVAL' && !kwitansiNeedsCustomerData(e.raw)).length;
  const rejected = activeRows.filter((e: any) => e.approvalStatus === 'REJECTED').length;
  const totalAmount = approvedRows.reduce((s: number, e: any) => s + Number(e.amount || 0), 0);
  return {
    all: rows.length,
    pelunasan,
    dp,
    termin,
    approved: approvedRows.length,
    pending,
    waitCustomer,
    rejected,
    totalAmount,
  };
});

const visibleKwitansiRows = computed(() => {
  let list = officialKwitansiRows.value;
  if (kwCategoryFilter.value) {
    list = list.filter((e: any) => kwitansiKind(e) === kwCategoryFilter.value);
  }
  if (kwStatusFilter.value === 'WAIT_CUSTOMER') {
    list = list.filter((e: any) => kwitansiNeedsCustomerData(e.raw));
  } else if (kwStatusFilter.value === 'PENDING_APPROVAL') {
    list = list.filter((e: any) => e.status !== 'VOID' && e.approvalStatus === 'PENDING_APPROVAL' && !kwitansiNeedsCustomerData(e.raw));
  } else if (kwStatusFilter.value) {
    list = list.filter((e: any) => e.status !== 'VOID' && e.approvalStatus === kwStatusFilter.value);
  }
  return [...list].sort((a: any, b: any) => b.createdAtMs - a.createdAtMs || b.dateMs - a.dateMs);
});

const paginatedKwitansiRows = computed(() => {
  const start = (kwPage.value - 1) * pageSize.value;
  return visibleKwitansiRows.value.slice(start, start + pageSize.value);
});

const paginatedInvoices = computed(() => {
  const start = (invPage.value - 1) * pageSize.value;
  return filteredInvoices.value.slice(start, start + pageSize.value);
});

const paginatedSalesOrders = computed(() => {
  const start = (soPage.value - 1) * pageSize.value;
  return filteredSalesOrders.value.slice(start, start + pageSize.value);
});

const paginatedProducts = computed(() => {
  const start = (prodPage.value - 1) * pageSize.value;
  return filteredProducts.value.slice(start, start + pageSize.value);
});

watch(
  [selectedUnitId, selectedMonth, searchQuery, stageFilter, bhDocFilter, bhReconFilter, bhProofFilter, bhSortBy, pageSize],
  () => {
    bhPage.value = 1;
    prodPage.value = 1;
  }
);

watch([kwCategoryFilter, kwStatusFilter, searchQuery, selectedUnitId, selectedMonth, pageSize], () => {
  kwPage.value = 1;
});

watch([invoiceStatusFilter, invSortBy, activeAgingBucket, searchQuery, selectedUnitId, pageSize], () => {
  invPage.value = 1;
  soPage.value = 1;
});

const filteredProducts = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return products.value.filter((p) => {
    if (selectedUnitId.value && p.businessUnitId !== selectedUnitId.value) return false;
    if (!q) return true;
    return `${p.sku} ${p.name} ${p.category} ${p.location || ''} ${p.revenueAccountCode}`.toLowerCase().includes(q);
  });
});

const invoiceCatalogOptions = computed(() =>
  products.value
    .filter((p) => !invoiceForm.value.businessUnitId || p.businessUnitId === invoiceForm.value.businessUnitId)
    .map((p) => ({
      ...p,
      optionLabel: p.name,
    }))
);

const directCatalogOptions = computed(() =>
  products.value
    .filter((p) => !directForm.value.businessUnitId || p.businessUnitId === directForm.value.businessUnitId)
    .map((p) => ({
      ...p,
      optionLabel: p.name,
    }))
);

function handleDirectUnitChange() {
  directForm.value.productServiceId = '';
  directQty.value = 1;
  directDuration.value = 1;
  directUnitPrice.value = 0;
  directDurationUnit.value = '';
  const u = businessUnits.value.find((x) => x.id === directForm.value.businessUnitId);
  const def = UNIT_CATALOG_DEFAULTS[u?.code || ''];
  if (def) {
    directForm.value.revenueAccountCode = def.coa;
    directForm.value.taxScheme = def.taxScheme;
  }
  directForm.value.bankAccountId = pickAutoBankAccountId(directForm.value.businessUnitId, directForm.value.rincianLabel);
  if (u?.code !== 'BU-KLINIK') {
    directForm.value.externalInvoiceNo = '';
  }
}

function handleInvoiceUnitChange() {
  const u = businessUnits.value.find((x) => x.id === invoiceForm.value.businessUnitId);
  const def = UNIT_CATALOG_DEFAULTS[u?.code || ''];
  if (def) {
    invoiceForm.value.revenueAccountCode = def.coa;
    invoiceForm.value.taxScheme = def.taxScheme;
  }
  // Clear catalog selections belonging to another unit
  for (const line of invoiceForm.value.lines) {
    if (line.productServiceId) {
      const p = products.value.find((x) => x.id === line.productServiceId);
      if (p && p.businessUnitId !== invoiceForm.value.businessUnitId) {
        line.productServiceId = '';
      }
    }
  }
  invoiceForm.value.bankAccountId = pickAutoBankAccountId(invoiceForm.value.businessUnitId, invoiceForm.value.rincianLabel);
}

function handleDirectReceiptTypeChange() {
  if (directForm.value.receiptType === 'KUITANSI_UM') {
    directForm.value.paymentStage = 'UANG_MUKA';
  } else if (directForm.value.receiptType === 'KUITANSI' && directForm.value.paymentStage === 'UANG_MUKA') {
    directForm.value.paymentStage = 'PELUNASAN';
  }
}

function applyDirectQtyCalc() {
  if (Number(directUnitPrice.value) > 0) {
    const qty = Math.max(0.5, Number(directQty.value) || 1);
    const dur = Math.max(0.5, Number(directDuration.value) || 1);
    directForm.value.grossAmount = Math.round(qty * dur * Number(directUnitPrice.value));
  }
}

function handleDirectCustomerSelect(selectedId?: string | null) {
  const val = selectedId || '__WALKIN__';
  directPayerSelection.value = val;
  if (val === '__WALKIN__') {
    const prevWasCustomer = Boolean(directForm.value.customerId);
    directForm.value.customerId = '';
    if (prevWasCustomer) {
      directForm.value.payerName = '';
      directForm.value.payerTaxId = '';
      directForm.value.payerAddress = '';
    }
    directForm.value.taxCollectorProfile = 'FP_040_UMUM';
    directForm.value.subCategory = 'Umum';
    return;
  }
  const matched = customers.value.find((c) => c.id === val);
  if (matched) {
    directForm.value.customerId = matched.id;
    directForm.value.payerName = matched.name;
    directForm.value.payerTaxId = matched.taxIdNpwp || '';
    directForm.value.payerAddress = matched.address || '';
    directForm.value.taxCollectorProfile = matched.taxCollectorProfile || 'FP_040_UMUM';
    directForm.value.subCategory = matched.taxCollectorProfile === 'INTERNAL_UT' ? 'Internal UT' : 'Umum';
  }
}

function handleDirectStageChange() {
  directForm.value.receiptType = directForm.value.paymentStage === 'UANG_MUKA' ? 'KUITANSI_UM' : 'KUITANSI';
}

function openQuickAddCustomerForInvoice() {
  addCustTargetInvoice.value = true;
  addCustModalOpen.value = true;
}

function getDaysOverdue(inv: any): number {
  if (!['ISSUED', 'PARTIALLY_PAID'].includes(inv.status) || Number(inv.balanceDue) <= 0) return 0;
  return Math.floor((Date.now() - new Date(inv.dueDate).getTime()) / 86400000);
}

// ==================== ACTION HANDLERS ====================
/** Tanggal kegiatan disimpan YYYY-MM-DD. Isian lama berupa teks bebas dikosongkan supaya input date tidak rusak. */
function toIsoDateOrEmpty(v: unknown): string {
  const str = String(v || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(str) ? str : '';
}
/** Satuan invoice: maksimal 5 kata (maks 80 karakter). Diambil dari satuan layanan kalau ada. */
function normalizeSatuan(v: unknown): string {
  return String(v || '').trim().replace(/\s+/g, ' ').slice(0, 80);
}
function satuanWordCount(v: unknown): number {
  const s = normalizeSatuan(v);
  return s ? s.split(' ').filter(Boolean).length : 0;
}
function clampSatuanFromMaster(v: unknown): string {
  const words = normalizeSatuan(v).split(' ').filter(Boolean).slice(0, 5);
  return words.join(' ').slice(0, 80);
}
// Staf Unit (dan invoice dari Buku Harian) tidak memilih unit: unit langsung terbaca.
const invoiceUnitLocked = computed(() => isUnitScopedUser.value || Boolean(linkDailyRevenueId.value));
const invoiceUnitLabel = computed(() => {
  const u = businessUnits.value.find((x) => x.id === invoiceForm.value.businessUnitId);
  return u ? formatShortUnitLabel(u) : '-';
});

function resetInvoiceForm(fromOrder?: any) {
  const defaultUnitId =
    (isUnitScopedUser.value ? auth.user?.businessUnitId : '') ||
    fromOrder?.businessUnitId ||
    selectedUnitId.value ||
    operationalUnits.value[0]?.id ||
    '';
  const unitObj = businessUnits.value.find((u) => u.id === defaultUnitId);
  const unitDef = UNIT_CATALOG_DEFAULTS[unitObj?.code || ''] || UNIT_CATALOG_DEFAULTS['BU-MICE'];
  const defaultCustId = fromOrder?.customerId || '';
  const cust = defaultCustId ? customers.value.find((c) => c.id === defaultCustId) : null;
  showInvoiceExtraDetails.value = false;
  invoiceForm.value = {
    salesOrderId: fromOrder?.id || '',
    businessUnitId: defaultUnitId,
    customerId: defaultCustId,
    customerMode: 'MASTER',
    newCustomerName: '',
    newCustomerKind: '',
    invoiceType: 'PELUNASAN',
    activityTitle: fromOrder?.activityTitle || fromOrder?.notes || '',
    activityDate: toIsoDateOrEmpty(fromOrder?.activityDate),
    rincianLabel: '',
    revenueAccountCode: unitDef.coa,
    taxScheme: unitDef.taxScheme,
    taxInclusive: true,
    taxCollectorProfile: cust?.taxCollectorProfile || 'FP_040_UMUM',
    discountPercent: 0,
    dpPercent: 0,
    picName: '',
    subCategory: cust?.taxCollectorProfile === 'INTERNAL_UT' ? 'Internal UT' : 'Umum',
    dueInDays: 14,
    bankAccountId: pickAutoBankAccountId(defaultUnitId, fromOrder?.activityTitle || ''),
    notes: '',
    lines: [emptyInvoiceLine()],
  };
  invoiceSchedule.value = emptyScheduleForm(addDaysIso(14));
  invoiceScheduleStage.value = '';
  invoiceScheduleBhAmount.value = 0;
  invoiceReceivedTarget.value = 0;
}

function resetDirectForm(
  presetType: 'LANGSUNG' | 'KUITANSI' | 'KUITANSI_UM' = 'KUITANSI',
  presetStage: 'PELUNASAN' | 'UANG_MUKA' | 'TERMIN' = 'PELUNASAN'
) {
  const defaultUnitId = selectedUnitId.value || operationalUnits.value[0]?.id || '';
  const unitObj = businessUnits.value.find((u) => u.id === defaultUnitId);
  const unitDef = UNIT_CATALOG_DEFAULTS[unitObj?.code || ''] || UNIT_CATALOG_DEFAULTS['BU-MICE'];
  showDirectExtraDetails.value = false;
  directPayerSelection.value = '__WALKIN__';
  directQty.value = 1;
  directDuration.value = 1;
  directUnitPrice.value = 0;
  directDurationUnit.value = '';
  directForm.value = {
    businessUnitId: defaultUnitId,
    productServiceId: '',
    customerId: '',
    bankAccountId: pickAutoBankAccountId(defaultUnitId),
    receiptType: presetType === 'KUITANSI_UM' ? 'KUITANSI_UM' : 'KUITANSI',
    paymentStage: presetType === 'KUITANSI_UM' ? 'UANG_MUKA' : presetStage,
    paymentDate: getLocalTodayIso(),
    depositDate: getLocalTodayIso(),
    method: 'BANK_TRANSFER',
    payerName: '',
    payerTaxId: '',
    payerAddress: '',
    picName: '',
    subCategory: 'Umum',
    activityTitle: '',
    activityDate: '',
    rincianLabel: '',
    revenueAccountCode: unitDef.coa,
    externalInvoiceNo: '',
    taxScheme: unitDef.taxScheme,
    taxInclusive: true,
    taxCollectorProfile: 'FP_040_UMUM',
    grossAmount: 0,
    feeAmount: 0,
    overpaymentAmount: 0,
    refundBankName: '',
    refundAccountNumber: '',
    refundAccountHolder: '',
    taxAlreadyProcessed: false,
    referenceNo: `TRF-${Date.now().toString().slice(-6)}`,
    notes: '',
  };
}

function openBukuHarianModal(
  mode: BukuHarianEntryMode = 'BUKU_HARIAN',
  opts?: { fromOrder?: any; receiptType?: 'LANGSUNG' | 'KUITANSI' | 'KUITANSI_UM'; stage?: 'PELUNASAN' | 'UANG_MUKA' | 'TERMIN' }
) {
  modalErrorMsg.value = '';
  entryMode.value = mode;
  resetInvoiceForm(opts?.fromOrder);
  const recType =
    mode === 'BUKU_HARIAN'
      ? 'LANGSUNG'
      : opts?.receiptType === 'KUITANSI_UM'
        ? 'KUITANSI_UM'
        : 'KUITANSI';
  resetDirectForm(recType, opts?.stage || (recType === 'KUITANSI_UM' ? 'UANG_MUKA' : 'PELUNASAN'));
  directProofDataUrl.value = '';
  directProofFileName.value = '';
  entryModalOpen.value = true;
}

function openCreateInvoice(fromOrder?: any) {
  invoiceProofDataUrl.value = '';
  invoiceProofFileName.value = '';
  linkDailyRevenueId.value = null;
  linkRevenueType.value = null;
  invoiceAdhoc.value = false;
  openBukuHarianModal('INVOICE', { fromOrder });
}

function openCreateInvoiceFromBukuHarian(bhRaw: any) {
  invoiceProofDataUrl.value = '';
  invoiceProofFileName.value = '';
  linkDailyRevenueId.value = null;
  linkRevenueType.value = null;
  modalErrorMsg.value = '';
  entryMode.value = 'INVOICE';
  resetInvoiceForm();
  invoiceAdhoc.value = Boolean(bhRaw.isAdhoc);

  const unitId = bhRaw.businessUnitId || operationalUnits.value[0]?.id || '';
  invoiceForm.value.businessUnitId = unitId;

  // Match Master Customer by ID or name
  const matchedCust =
    (bhRaw.customerId && customers.value.find((c) => c.id === bhRaw.customerId)) ||
    customers.value.find((c) => String(c.name || '').trim().toLowerCase() === String(bhRaw.payerName || '').trim().toLowerCase());
  // Pelanggan invoice mengikuti nama pembayar di Buku Harian (pembayar tersimpan di Master Pelanggan).
  if (matchedCust) {
    invoiceForm.value.customerMode = 'MASTER';
    invoiceForm.value.customerId = matchedCust.id;
    invoiceForm.value.taxCollectorProfile = matchedCust.taxCollectorProfile || 'FP_040_UMUM';
    invoiceForm.value.subCategory = matchedCust.taxCollectorProfile === 'INTERNAL_UT' ? 'Internal UT' : 'Umum';
  } else if (String(bhRaw.payerName || '').trim()) {
    // Catatan lama yang pembayarnya belum ada di master: nama terisi, kategori dipilih Staf Unit.
    invoiceForm.value.customerMode = 'MANUAL';
    invoiceForm.value.customerId = '';
    invoiceForm.value.newCustomerName = String(bhRaw.payerName).trim();
  }

  invoiceForm.value.activityTitle = bhRaw.activityTitle || bhRaw.rincianLabel || '';
  invoiceForm.value.activityDate = toIsoDateOrEmpty(bhRaw.activityDate) || toIsoDateOrEmpty(bhRaw.paymentDate);
  invoiceForm.value.picName = bhRaw.picName || '';
  invoiceForm.value.rincianLabel = bhRaw.rincianLabel || '';
  if (bhRaw.revenueAccountCode) invoiceForm.value.revenueAccountCode = bhRaw.revenueAccountCode;
  if (bhRaw.taxScheme) invoiceForm.value.taxScheme = bhRaw.taxScheme;
  // Invoice selalu bernilai total; DP/Termin Buku Harian menjadi item jadwal pembayaran.
  invoiceForm.value.invoiceType = 'PELUNASAN';
  const stage = bhStage(bhRaw);
  invoiceScheduleStage.value = stage;
  invoiceScheduleBhAmount.value = dailyAmount(bhRaw);
  invoiceSchedule.value = scheduleFormFromStage(
    stage,
    dailyAmount(bhRaw),
    toIsoDateOrEmpty(bhRaw.paymentDate) || getLocalTodayIso(),
    addDaysIso(invoiceForm.value.dueInDays || 14)
  );

  // Best-match Master Service for Line 1. Buku Harian adhoc tidak dicocokkan ke layanan mana pun.
  const unitProds = invoiceAdhoc.value ? [] : products.value.filter((p) => p.isActive !== false && p.businessUnitId === unitId);
  const titleLow = String(bhRaw.activityTitle || '').trim().toLowerCase();
  const matchedProd =
    unitProds.find((p) => String(p.name || '').trim().toLowerCase() === titleLow) ||
    unitProds.find((p) => p.revenueAccountCode === bhRaw.revenueAccountCode && titleLow && String(p.name || '').toLowerCase().includes(titleLow.slice(0, 12))) ||
    unitProds.find((p) => p.revenueAccountCode === bhRaw.revenueAccountCode) ||
    unitProds[0];

  invoiceForm.value.lines = [
    {
      productServiceId: matchedProd?.id || '',
      description: invoiceAdhoc.value
        ? bhRaw.rincianLabel || bhRaw.activityTitle || 'Layanan Adhoc'
        : bhRaw.activityTitle || matchedProd?.name || bhRaw.rincianLabel || 'Layanan Unit',
      quantity: 1,
      quantityUnit: clampSatuanFromMaster(matchedProd?.unit),
      duration: null,
      durationUnit: '',
      // Pelunasan: nominal invoice = nominal Buku Harian. DP/Termin: invoice bernilai total kontrak,
      // diisi dari tarif layanan dan disesuaikan Staf Unit.
      unitPrice:
        stage === 'PELUNASAN'
          ? dailyAmount(bhRaw) || Number(matchedProd?.unitPrice || 0)
          : Number(matchedProd?.unitPrice || 0) || dailyAmount(bhRaw),
    },
  ];
  if (matchedProd) {
    invoiceForm.value.revenueAccountCode = matchedProd.revenueAccountCode;
    invoiceForm.value.taxScheme = matchedProd.taxScheme || invoiceForm.value.taxScheme;
    invoiceForm.value.taxInclusive = matchedProd.taxInclusive !== false;
  } else if (invoiceAdhoc.value) {
    // Adhoc: skema pajak mengikuti COA yang dipilih di Buku Harian (sama dengan server), dicek Bendahara saat rekonsiliasi.
    handleInvoiceCoaChange();
    invoiceForm.value.lines[0].quantityUnit = 'Paket';
  }
  // FIN-70: nominal Buku Harian adalah uang bersih. Pelunasan: harga satuan dihitung mundur dari nominal itu.
  if (stage === 'PELUNASAN') {
    invoiceReceivedTarget.value = dailyAmount(bhRaw);
    applyReceivedPrice();
  }
  invoiceForm.value.bankAccountId = pickAutoBankAccountId(unitId, invoiceForm.value.activityTitle);
  entryModalOpen.value = true;
}

function openIssueReceiptModal(fromBhRaw?: any) {
  if (!fromBhRaw && unreceiptedBukuHarianOptions.value.length === 0) {
    if (isStaffUnit.value) {
      errorMsg.value = 'Belum ada pendapatan yang Final. Kuitansi baru bisa dibuat setelah pendapatan difinalisasi Bendahara.';
      return;
    }
    openBukuHarianModal('KWITANSI');
    return;
  }
  issueReceiptError.value = '';
  issueReceiptType.value = lockedReceiptTypeFor(fromBhRaw) || 'KUITANSI';
  if (fromBhRaw) {
    issueReceiptLockedRow.value = fromBhRaw;
    issueReceiptSelectedId.value = fromBhRaw.id;
  } else {
    issueReceiptLockedRow.value = null;
    issueReceiptSelectedId.value = unreceiptedBukuHarianOptions.value[0]?.id || '';
  }
  issueReceiptModalOpen.value = true;
}

// Jenis Kuitansi pendapatan harian dikunci sesuai tahap bayar catatan yang dipilih.
const issueReceiptForcedType = computed(() => {
  const raw = issueReceiptLockedRow.value || cashInRows.value.find((e: any) => e.raw?.id === issueReceiptSelectedId.value)?.raw;
  return lockedReceiptTypeFor(raw);
});
watch(issueReceiptForcedType, (t) => {
  if (t) issueReceiptType.value = t;
});

function switchIssueToNewKwitansi() {
  issueReceiptModalOpen.value = false;
  openBukuHarianModal('KWITANSI');
}

async function submitIssueReceiptFromBh() {
  issueReceiptError.value = '';
  if (!issueReceiptSelectedId.value) {
    issueReceiptError.value = 'Silakan pilih transaksi Buku Harian yang akan diterbitkan Kuitansi.';
    return;
  }
  issueReceiptBusy.value = true;
  try {
    const res = await apiFetch(`/revenue/payments/${issueReceiptSelectedId.value}/issue-receipt`, {
      method: 'POST',
      body: JSON.stringify({ receiptType: issueReceiptType.value }),
    });
    issueReceiptModalOpen.value = false;
    activeTab.value = 'kwitansi';
    kwPage.value = 1;
    const isApproved = res.data?.approvalStatus === 'APPROVED';
    feedbackMsg.value = isApproved
      ? `Kuitansi resmi ${res.data.receiptNumber} berhasil diterbitkan dari Buku Harian dan langsung siap dicetak.`
      : `Kuitansi resmi ${res.data.receiptNumber} berhasil diterbitkan. Tombol Cetak aktif setelah disetujui Bendahara.`;
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } catch (err: any) {
    issueReceiptError.value = err.message || 'Gagal menerbitkan Kuitansi dari Buku Harian.';
  } finally {
    issueReceiptBusy.value = false;
  }
}

function handleManualCustomerTypeChange() {
  const profile = customerKindProfile(invoiceForm.value.newCustomerKind);
  invoiceForm.value.taxCollectorProfile = profile;
  invoiceForm.value.subCategory = profile === 'INTERNAL_UT' ? 'Internal UT' : 'Umum';
}
function setInvoiceCustomerMode(mode: 'MASTER' | 'MANUAL') {
  invoiceForm.value.customerMode = mode;
  if (mode === 'MANUAL') {
    invoiceForm.value.customerId = '';
    handleManualCustomerTypeChange();
  } else {
    invoiceForm.value.newCustomerName = '';
  }
}

function handleInvoiceCustomerChange(selectedId?: string | null) {
  const targetId = selectedId !== undefined ? selectedId : invoiceForm.value.customerId;
  const c = customers.value.find((x) => x.id === targetId);
  if (c?.taxCollectorProfile) {
    invoiceForm.value.taxCollectorProfile = c.taxCollectorProfile;
    invoiceForm.value.subCategory = c.taxCollectorProfile === 'INTERNAL_UT' ? 'Internal UT' : 'Umum';
  }
}

function handleDirectCollectorChange() {
  directForm.value.subCategory = directForm.value.taxCollectorProfile === 'INTERNAL_UT' ? 'Internal UT' : 'Umum';
}

function handleInvoiceCollectorChange() {
  invoiceForm.value.subCategory = invoiceForm.value.taxCollectorProfile === 'INTERNAL_UT' ? 'Internal UT' : 'Umum';
}

function handleInvoiceLineProductChange(idx: number, selectedId?: string | null) {
  const line = invoiceForm.value.lines[idx];
  const targetId = selectedId !== undefined ? selectedId : line.productServiceId;
  const p = products.value.find((x) => x.id === targetId);
  if (!p) return;
  // Saat memilih layanan dari master, uraian, satuan utama, dan harga satuan langsung terisi sesuai master data (masih bisa diedit).
  line.description = p.name;
  line.quantityUnit = clampSatuanFromMaster(p.unit);
  line.unitPrice = Number(p.unitPrice) || 0;
  if (idx === 0) {
    invoiceForm.value.rincianLabel = p.location || p.category;
    invoiceForm.value.revenueAccountCode = p.revenueAccountCode;
    invoiceForm.value.taxScheme = p.taxScheme || 'PPN12_PMK131';
    invoiceForm.value.taxInclusive = p.taxInclusive !== false;
    invoiceForm.value.bankAccountId = pickAutoBankAccountId(invoiceForm.value.businessUnitId, `${p.name} ${p.category} ${p.location || ''}`);
    if (!invoiceForm.value.activityTitle) {
      invoiceForm.value.activityTitle = p.name;
    }
  }
}

function lineEffectiveDuration(line: InvoiceLineForm): number {
  const n = Number(line.duration);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function formatSavedInvoiceLineVol(l: any): string {
  const qty = Number(l.quantity || 0);
  const qUnit = String(l.quantityUnit || '').trim();
  const dur = Number(l.duration || 1);
  const dUnit = String(l.durationUnit || '').trim();
  if (qUnit) {
    const p1 = `${qty} ${qUnit}`;
    if (dur !== 1 || dUnit) return `${p1} × ${dur}${dUnit ? ` ${dUnit}` : ''}`;
    return p1;
  }
  if (dur !== 1) return `${qty} × ${dur}${dUnit ? ` ${dUnit}` : ''}`;
  return dUnit ? `${qty} ${dUnit}` : String(qty);
}

function addInvoiceLine() {
  invoiceForm.value.lines.push(emptyInvoiceLine());
}

function removeInvoiceLine(idx: number) {
  if (invoiceForm.value.lines.length > 1) invoiceForm.value.lines.splice(idx, 1);
}

// Alert dari kanan: daftar syarat form yang belum terpenuhi saat Simpan.
const formSideAlert = ref<{ open: boolean; title: string; items: string[] }>({ open: false, title: '', items: [] });

watch(entryModalOpen, (open) => {
  if (!open) formSideAlert.value.open = false;
});

/** Semua syarat form invoice yang belum terpenuhi, ditampilkan sekaligus. */
function invoiceFormProblems(): string[] {
  const f = invoiceForm.value;
  const out: string[] = [];
  if (!f.businessUnitId) out.push('Pilih unit bisnis.');
  if (f.customerMode === 'MANUAL') {
    if (f.newCustomerName.trim().length < 3) out.push('Nama pelanggan baru minimal 3 huruf.');
    if (!f.newCustomerKind) out.push('Pilih kategori pelanggan baru: Bisnis atau Perorangan.');
  } else if (!f.customerId) {
    out.push('Pilih pelanggan dari master, atau pilih Ketik manual untuk pelanggan yang belum tercatat.');
  }
  if (f.activityTitle.trim().length < 3) out.push('Nama Kegiatan / Kontrak minimal 3 huruf.');
  const many = f.lines.length > 1;
  f.lines.forEach((l, i) => {
    const at = many ? `Baris ${i + 1}: ` : '';
    if (!l.productServiceId && !invoiceAdhoc.value) out.push(`${at}pilih Layanan dari Master Tarif.`);
    if (String(l.description || '').trim().length < 2) out.push(`${at}isi Uraian Item minimal 2 huruf.`);
    if (!Number.isInteger(Number(l.quantity)) || Number(l.quantity) < 1) out.push(`${at}Jumlah harus bilangan bulat minimal 1.`);
    const unit1 = normalizeSatuan(l.quantityUnit);
    if (!unit1) out.push(`${at}Satuan pertama wajib diisi (maksimal 5 kata).`);
    else if (satuanWordCount(unit1) > 5) out.push(`${at}Satuan pertama maksimal 5 kata.`);
    const hasDur = l.duration !== null && String(l.duration).trim() !== '';
    if (hasDur && (!Number.isInteger(Number(l.duration)) || Number(l.duration) < 1)) {
      out.push(`${at}Jumlah kedua harus bilangan bulat minimal 1.`);
    }
    const unit2 = normalizeSatuan(l.durationUnit);
    if (unit2 && satuanWordCount(unit2) > 5) out.push(`${at}Satuan kedua maksimal 5 kata.`);
    if (hasDur && Number(l.duration) > 1 && !unit2) out.push(`${at}Isi Satuan kedua jika Jumlah kedua lebih dari 1.`);
    if (!(Number(l.unitPrice) > 0)) out.push(`${at}Harga Satuan belum diisi.`);
  });
  if (linkDailyRevenueId.value && linkRevenueType.value) {
    const invInternal = f.taxCollectorProfile === 'INTERNAL_UT';
    if (linkRevenueType.value === 'INTERNAL_UT' && !invInternal) out.push('Buku Harian ini Internal UT: pilih pelanggan Satker Internal UT.');
    if (linkRevenueType.value === 'EKSTERNAL' && invInternal) out.push('Buku Harian ini Eksternal: pelanggan Satker Internal UT tidak bisa dipakai.');
  }
  if (linkDailyRevenueId.value && !invoiceProofDataUrl.value) {
    out.push('Unggah Bukti Invoice.');
  }
  const schedErr = invoiceScheduleStage.value === 'PELUNASAN' ? '' : scheduleError(invoiceSchedule.value, invoiceTaxPreview.value.netReceivable);
  if (schedErr) out.push(`Jadwal Pembayaran: ${schedErr}`);
  return out;
}

async function submitCreateInvoice() {
  modalErrorMsg.value = '';
  errorMsg.value = '';
  feedbackMsg.value = '';
  const problems = invoiceFormProblems();
  if (problems.length) {
    formSideAlert.value = { open: true, title: 'Invoice belum bisa disimpan', items: problems };
    return;
  }
  formSideAlert.value.open = false;
  const manualCustomer = invoiceForm.value.customerMode === 'MANUAL';
  try {
    const res = await apiFetch('/revenue/invoices', {
      method: 'POST',
      body: JSON.stringify({
        ...invoiceForm.value,
        customerMode: undefined,
        newCustomerName: undefined,
        newCustomerKind: undefined,
        customerId: manualCustomer ? null : invoiceForm.value.customerId,
        newCustomer: manualCustomer
          ? {
              name: invoiceForm.value.newCustomerName.trim(),
              ...customerKindPayload(invoiceForm.value.newCustomerKind as CustomerKind),
            }
          : null,
        autoFitTax: true,
        dpPercent: 0,
        amountBasis: invoiceAutoReceived.value ? 'DITERIMA' : 'HARGA',
        receivedAmount: invoiceAutoReceived.value ? invoiceReceivedTarget.value : null,
        // Jadwal pembayaran: DP, Termin, Pelunasan (sisa dihitung server). Pelunasan langsung: satu item.
        installments: invoiceScheduleStage.value === 'PELUNASAN' ? null : schedulePayload(invoiceSchedule.value),
        salesOrderId: invoiceForm.value.salesOrderId || null,
        bankAccountId: invoiceForm.value.bankAccountId || null,
        lines: invoiceForm.value.lines.map((l) => ({
          productServiceId: l.productServiceId || null,
          description: l.description,
          quantity: Number(l.quantity),
          quantityUnit: normalizeSatuan(l.quantityUnit),
          duration: l.duration ? Number(l.duration) : 1,
          durationUnit: normalizeSatuan(l.durationUnit) || null,
          unitPrice: Number(l.unitPrice),
        })),
      }),
    });
    entryModalOpen.value = false;
    // Bukti invoice langsung disimpan sebagai dokumen invoice.
    let proofFailed = '';
    if (invoiceProofDataUrl.value) {
      try {
        await apiFetch(`/revenue/customer-invoices/${encodeURIComponent(res.data.id)}/proof`, {
          method: 'POST',
          body: JSON.stringify({ dataUrl: invoiceProofDataUrl.value, fileName: invoiceProofFileName.value }),
        });
      } catch (proofErr: any) {
        proofFailed = ` Bukti invoice gagal diunggah (${proofErr.message || 'coba lagi'}), unggah ulang lewat ikon dokumen di menu Invoice.`;
      }
      invoiceProofDataUrl.value = '';
      invoiceProofFileName.value = '';
    }
    const linkId = linkDailyRevenueId.value;
    linkDailyRevenueId.value = null;
    linkRevenueType.value = null;
    invoiceAdhoc.value = false;
    if (linkId) {
      // Lengkapi Invoice: tautkan invoice ke catatan harian, COA catatan ikut invoice.
      try {
        const linked = await apiFetch<any>(`/revenue/daily-revenues/${encodeURIComponent(linkId)}/link-invoice`, {
          method: 'POST',
          body: JSON.stringify({ customerInvoiceId: res.data.id }),
        });
        feedbackMsg.value = `Invoice ${res.data.docNumber} dilengkapi untuk ${linked.data.receiptNumber}. COA pendapatan sekarang ${linked.data.revenueAccountCode}.`;
        if (linked.data.customerDataPending) {
          feedbackMsg.value = `Invoice ${res.data.docNumber} dilengkapi. Pelanggan Bisnis baru: klik Lengkapi Data Pelanggan di ${linked.data.receiptNumber} supaya terkirim ke Bendahara.`;
        } else if (linked.data.status === 'PENDING_APPROVAL') {
          feedbackMsg.value = `Invoice ${res.data.docNumber} dilengkapi. ${linked.data.receiptNumber} terkirim ke Bendahara.`;
        }
        if (proofFailed) errorMsg.value = proofFailed.trim();
      } catch (linkErr: any) {
        errorMsg.value = `Invoice ${res.data.docNumber} tersimpan, tetapi gagal ditautkan ke catatan harian: ${linkErr.message || 'coba lagi'}.`;
      }
      await Promise.all([loadAll(), auth.refreshCounters()]);
      return;
    }
    activeTab.value = 'invoices';
    invoiceStatusFilter.value = '';
    activeAgingBucket.value = '';
    invSortBy.value = 'newest';
    invPage.value = 1;
    feedbackMsg.value =
      res.data?.customerDataPending || res.data?.customer?.dataComplete === false
        ? `Invoice ${res.data.docNumber} tersimpan. Lengkapi data pelanggan ${res.data.customer?.name || ''} dulu supaya invoice diserahkan ke Bendahara.`
        : `Invoice ${res.data.docNumber} diajukan & notifikasi terkirim ke Bendahara. Tombol Cetak aktif setelah disetujui.`;
    if (proofFailed) errorMsg.value = proofFailed.trim();
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } catch (err: any) {
    modalErrorMsg.value = err.message || 'Gagal menerbitkan invoice.';
  }
}

function openDirectReceiptModal(
  presetType: 'LANGSUNG' | 'KUITANSI' | 'KUITANSI_UM' = 'KUITANSI',
  presetStage: 'PELUNASAN' | 'UANG_MUKA' | 'TERMIN' = 'PELUNASAN'
) {
  openBukuHarianModal('KWITANSI', {
    receiptType: presetType,
    stage: presetStage,
  });
}

function handleDirectProductChange(selectedId?: string | null) {
  const targetId = selectedId !== undefined ? selectedId : directForm.value.productServiceId;
  const p = products.value.find((x) => x.id === targetId);
  if (!p) {
    directUnitPrice.value = 0;
    directDurationUnit.value = '';
    return;
  }
  directForm.value.rincianLabel = p.location || p.category;
  directForm.value.revenueAccountCode = p.revenueAccountCode;
  directForm.value.taxScheme = p.taxScheme || 'PPN12_PMK131';
  directForm.value.taxInclusive = p.taxInclusive !== false;
  directForm.value.bankAccountId = pickAutoBankAccountId(directForm.value.businessUnitId, `${p.name} ${p.category} ${p.location || ''}`);
  directQty.value = 1;
  directDuration.value = 1;
  directUnitPrice.value = Number(p.unitPrice) || 0;
  directDurationUnit.value = p.unit || '';
  if (directUnitPrice.value > 0) {
    directForm.value.grossAmount = directUnitPrice.value;
  }
  directForm.value.activityTitle = p.name;
}

async function submitDirectReceipt() {
  modalErrorMsg.value = '';
  errorMsg.value = '';
  feedbackMsg.value = '';
  if (!directForm.value.productServiceId) {
    modalErrorMsg.value = 'Silakan pilih Layanan dari Master Tarif terlebih dahulu.';
    return;
  }
  try {
    const isPlainBh = entryMode.value === 'BUKU_HARIAN';
    const stageFinal = isPlainBh ? 'PELUNASAN' : directForm.value.paymentStage || 'PELUNASAN';
    const receiptTypeFinal = isPlainBh ? 'LANGSUNG' : stageFinal === 'UANG_MUKA' ? 'KUITANSI_UM' : 'KUITANSI';
    const effectiveRincian =
      directForm.value.rincianLabel?.trim() ||
      directForm.value.activityTitle?.trim() ||
      'Pendapatan Unit';
    const res = await apiFetch('/revenue/direct-receipts', {
      method: 'POST',
      body: JSON.stringify({
        ...directForm.value,
        rincianLabel: effectiveRincian,
        autoFitTax: true,
        customerId: directForm.value.customerId || null,
        referenceNo: directForm.value.referenceNo?.trim() || `TRF-${Date.now().toString().slice(-6)}`,
        receiptType: receiptTypeFinal,
        paymentStage: stageFinal,
        bankAccountId: directForm.value.method === 'CASH' ? null : directForm.value.bankAccountId || pickAutoBankAccountId(directForm.value.businessUnitId) || null,
        productServiceId: directForm.value.productServiceId || null,
        grossAmount: Number(directForm.value.grossAmount),
        feeAmount: Number(directForm.value.feeAmount || 0),
        overpaymentAmount: Number(directForm.value.overpaymentAmount || 0),
        proofImageDataUrl: directProofDataUrl.value || null,
        proofFileName: directProofFileName.value || null,
      }),
    });
    const savedMonth = String(directForm.value.paymentDate || '').slice(0, 7);
    entryModalOpen.value = false;
    directProofDataUrl.value = '';
    directProofFileName.value = '';
    activeTab.value = isPlainBh ? 'buku_harian' : 'kwitansi';
    bhDocFilter.value = 'all';
    bhReconFilter.value = '';
    bhProofFilter.value = '';
    bhSortBy.value = 'newest';
    bhPage.value = 1;
    kwPage.value = 1;
    if (savedMonth && /^\d{4}-\d{2}$/.test(savedMonth) && savedMonth !== selectedMonth.value) {
      selectedMonth.value = savedMonth;
    }
    feedbackMsg.value = res.data?.customerDataPending
      ? `${isPlainBh ? 'Catatan Buku Harian' : 'Kuitansi'} ${res.data.receiptNumber} tersimpan. Lengkapi data pelanggan dulu supaya diserahkan ke Bendahara.`
      : isPlainBh
        ? `Catatan Buku Harian ${res.data.receiptNumber} tersimpan & menunggu persetujuan Bendahara.`
        : `Kuitansi ${res.data.receiptNumber} tersimpan & menunggu persetujuan Bendahara sebelum dicetak.`;
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } catch (err: any) {
    modalErrorMsg.value = err.message || 'Gagal mencatat penerimaan buku harian.';
  }
}

function handleCsvUnitChange() {
  const u = businessUnits.value.find((x) => x.id === csvForm.value.businessUnitId);
  const defs = u ? UNIT_CATALOG_DEFAULTS[u.code] : null;
  if (defs) {
    csvForm.value.defaultRevenueAccountCode = defs.coa;
    csvForm.value.defaultTaxScheme = defs.taxScheme;
  }
}

function openImportCsvModal() {
  const defaultUnitId = selectedUnitId.value || operationalUnits.value[0]?.id || '';
  const u = businessUnits.value.find((x) => x.id === defaultUnitId);
  const defs = (u && UNIT_CATALOG_DEFAULTS[u.code]) || UNIT_CATALOG_DEFAULTS['BU-MICE'];
  csvForm.value = {
    // FIN-30: Staf Unit selalu mengimpor ke unitnya sendiri (server memakai unit dari akun).
    businessUnitId: auth.user?.businessUnitId || defaultUnitId,
    defaultTaxScheme: defs.taxScheme,
    defaultRevenueAccountCode: defs.coa,
    rawContent: '',
  };
  importCsvModalOpen.value = true;
}

function loadSampleDirectCsv() {
  const today = getLocalTodayIso();
  const u = businessUnits.value.find((x) => x.id === csvForm.value.businessUnitId);
  const unitCode = u?.code || 'BU-MICE';
  const header = 'Tanggal,Nama,Kegiatan,Rincian,Nominal,COA,SkemaPajak,NoInvEksternal,Ref,Sumber,Jenis';
  if (unitCode === 'BU-KLINIK') {
    csvForm.value.rawContent = `${header}
${today},Pasien Rawat Jalan (Budi Santoso),Pemeriksaan Poli Umum Harian,Poli Umum,150000,420301060100,BEBAS_PAJAK,INV-KL-001,,TUNAI,EKSTERNAL
${today},Mandiri Inhealth,Kapitasi Klinik Inhouse Mandiri Inhealth,Kapitasi Inhealth,22500000,420301069900,BEBAS_PAJAK,,,TRANSFER,EKSTERNAL`;
  } else if (unitCode === 'BU-ITS') {
    csvForm.value.rawContent = `${header}
${today},PT Mitra Solusi Nusantara,Pemeliharaan Sistem Informasi Bulanan,Maintenance & Support,7500000,420301040200,PPN12_PPH23,,,TRANSFER,EKSTERNAL`;
  } else if (unitCode === 'BU-TCI') {
    csvForm.value.rawContent = `${header}
${today},BPSDM Daerah,Workshop Pengembangan Kompetensi Batch 1,Pelatihan & Workshop,12000000,420301010200,PPN12_PPH23,,,TRANSFER,EKSTERNAL
${today},Peserta Sertifikasi Umum,Uji Kompetensi Nasional,Sertifikasi,2500000,420301030100,PPN12_PPH23,,,TRANSFER,EKSTERNAL`;
  } else {
    csvForm.value.rawContent = `${header}
${today},Tamu Wisma (Dodi Permadi),Kegiatan Tamu Umum Wisma,Kamar Wisma,550000,420301070200,PB1_10,,,QRIS,EKSTERNAL
${today},Ibu Della - Rektorat,Kegiatan Green Laundry Umum,Green Laundry,45000,420301090100,PPN12_PMK131,,,TRANSFER,INTERNAL_UT`;
  }
}

async function handleCsvFileUpload(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  csvForm.value.rawContent = await file.text();
}

async function submitImportCsv() {
  errorMsg.value = '';
  feedbackMsg.value = '';
  try {
    // FIN-30: unit diisi server dari akun Staf Unit. Setiap baris menjadi Draft, bukti dilengkapi sebelum dikirim.
    const res = await apiFetch('/revenue/daily-revenues/import-csv', {
      method: 'POST',
      body: JSON.stringify({
        rawContent: csvForm.value.rawContent,
        defaultTaxScheme: csvForm.value.defaultTaxScheme,
        ...(csvForm.value.defaultRevenueAccountCode ? { defaultRevenueAccountCode: csvForm.value.defaultRevenueAccountCode } : {}),
      }),
    });
    importCsvModalOpen.value = false;
    feedbackMsg.value = `${res.data.importedCount} baris diimpor sebagai Draft. Lengkapi bukti bayar tiap catatan lalu kirim.`;
    await loadAll();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengimpor CSV Buku Harian.';
  }
}

function openPayModal(inv: any) {
  selectedInvoiceForPay.value = inv;
  showPaymentExtraDetails.value = false;
  const inferredReceipt = inv.invoiceType === 'UANG_MUKA' ? 'KUITANSI_UM' : 'KUITANSI';
  paymentForm.value = {
    method: 'BANK_TRANSFER',
    grossAmount: Number(inv.balanceDue),
    feeAmount: 0,
    allowOverpayment: false,
    refundBankName: '',
    refundAccountNumber: '',
    refundAccountHolder: '',
    receiptType: inferredReceipt,
    withholdingSlipNo: '',
    paymentDate: getLocalTodayIso(),
    referenceNo: `TRF-${Date.now().toString().slice(-6)}`,
    idempotencyKey: `PAY-${inv.docNumber}-${Date.now()}`,
    bankAccountId: inv.bankAccountId || pickAutoBankAccountId(inv.businessUnitId, inv.rincianLabel || inv.activityTitle || ''),
    taxAlreadyProcessed: false,
    notes: '',
  };
  payProofDataUrl.value = '';
  payProofFileName.value = '';
  paymentModalOpen.value = true;
}

async function submitPayment() {
  if (!selectedInvoiceForPay.value) return;
  errorMsg.value = '';
  feedbackMsg.value = '';
  try {
    const res = await apiFetch('/revenue/payments', {
      method: 'POST',
      body: JSON.stringify({
        customerInvoiceId: selectedInvoiceForPay.value.id,
        ...paymentForm.value,
        grossAmount: Number(paymentForm.value.grossAmount),
        feeAmount: Number(paymentForm.value.feeAmount || 0),
        bankAccountId: paymentForm.value.bankAccountId || undefined,
        proofImageDataUrl: payProofDataUrl.value || null,
        proofFileName: payProofFileName.value || null,
      }),
    });
    const savedMonth = String(paymentForm.value.paymentDate || '').slice(0, 7);
    paymentModalOpen.value = false;
    payProofDataUrl.value = '';
    payProofFileName.value = '';
    bhPage.value = 1;
    bhSortBy.value = 'newest';
    if (savedMonth && /^\d{4}-\d{2}$/.test(savedMonth) && savedMonth !== selectedMonth.value) {
      selectedMonth.value = savedMonth;
    }
    feedbackMsg.value = res.data?.payment?.customerDataPending
      ? `Kuitansi pembayaran ${res.data.payment.receiptNumber} tersimpan. Lengkapi data pelanggan dulu supaya diserahkan ke Bendahara.`
      : `Kuitansi pembayaran ${res.data.payment.receiptNumber} diajukan & menunggu persetujuan Bendahara sebelum dicetak.`;
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mencatat pembayaran invoice.';
  }
}

function openVoidModal(inv: any) {
  selectedInvoiceForVoid.value = inv;
  voidReason.value = '';
  voidModalOpen.value = true;
}

async function submitVoidInvoice() {
  if (!selectedInvoiceForVoid.value) return;
  errorMsg.value = '';
  feedbackMsg.value = '';
  try {
    await apiFetch(`/revenue/customer-invoices/${selectedInvoiceForVoid.value.id}/void`, {
      method: 'POST',
      body: JSON.stringify({ reason: voidReason.value }),
    });
    voidModalOpen.value = false;
    feedbackMsg.value = `Invoice ${selectedInvoiceForVoid.value.docNumber} ditandai HANGUS beserta jurnal pembalik.`;
    await loadAll();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal membatalkan invoice.';
  }
}

async function reissueInvoice(inv: any) {
  errorMsg.value = '';
  feedbackMsg.value = '';
  try {
    const res = await apiFetch(`/revenue/customer-invoices/${inv.id}/reissue`, { method: 'POST' });
    feedbackMsg.value = `Invoice baru ${res.data.docNumber} diajukan ulang & menunggu persetujuan Bendahara.`;
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal menerbitkan ulang invoice.';
  }
}

// ============================================================================
// APPROVAL, REMINDER, REJECT, RESUBMIT & VOID HANDLERS (KWITANSI / TT / INVOICE)
// ============================================================================
function formatTimeShort(iso?: string | null): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

async function approveDocument(targetType: 'PAYMENT' | 'INVOICE', row: any) {
  approvalBusyId.value = row.id;
  errorMsg.value = '';
  feedbackMsg.value = '';
  try {
    const endpoint =
      targetType === 'INVOICE'
        ? `/revenue/customer-invoices/${row.id}/approve`
        : `/revenue/payments/${row.id}/approve`;
    await apiFetch(endpoint, { method: 'POST' });
    const docCode = targetType === 'INVOICE' ? row.docNumber : row.receiptNumber;
    feedbackMsg.value = `${docCode} disetujui Bendahara. Jurnal telah diposting & tombol Cetak kini aktif.`;
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal menyetujui dokumen.';
  } finally {
    approvalBusyId.value = '';
  }
}

async function remindManager(targetType: 'PAYMENT' | 'INVOICE', row: any) {
  approvalBusyId.value = row.id;
  errorMsg.value = '';
  feedbackMsg.value = '';
  try {
    const endpoint =
      targetType === 'INVOICE'
        ? `/revenue/customer-invoices/${row.id}/remind`
        : `/revenue/payments/${row.id}/remind`;
    const res = await apiFetch(endpoint, { method: 'POST', body: JSON.stringify({}) });
    const docCode = targetType === 'INVOICE' ? row.docNumber : row.receiptNumber;
    const cnt = res.data?.reminderCount || 1;
    feedbackMsg.value = `Pengingat approval ke-${cnt} untuk ${docCode} berhasil dikirim ke notifikasi Bendahara.`;
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengirim pengingat approval.';
  } finally {
    approvalBusyId.value = '';
  }
}

function openRejectModal(targetType: 'PAYMENT' | 'INVOICE' | 'DAILY', row: any) {
  rejectTargetType.value = targetType;
  rejectTargetRow.value = row;
  rejectReason.value = '';
  rejectModalOpen.value = true;
}

async function submitRejectDocument() {
  if (!rejectTargetRow.value) return;
  approvalBusyId.value = rejectTargetRow.value.id;
  errorMsg.value = '';
  feedbackMsg.value = '';
  try {
    const endpoint =
      rejectTargetType.value === 'INVOICE'
        ? `/revenue/customer-invoices/${rejectTargetRow.value.id}/reject`
        : rejectTargetType.value === 'DAILY'
          ? `/revenue/daily-revenues/${rejectTargetRow.value.id}/${auth.hasPermission('revenue:finalize') ? 'return-by-treasurer' : 'return-by-unit'}`
          : `/revenue/payments/${rejectTargetRow.value.id}/reject`;
    await apiFetch(endpoint, {
      method: 'POST',
      body: JSON.stringify({ reason: rejectReason.value }),
    });
    const docCode = rejectTargetType.value === 'INVOICE' ? rejectTargetRow.value.docNumber : rejectTargetRow.value.receiptNumber;
    rejectModalOpen.value = false;
    feedbackMsg.value =
      rejectTargetType.value === 'DAILY'
        ? `${docCode} dikembalikan ke Draft. Staf Unit sudah diberi tahu alasannya.`
        : `Permintaan revisi untuk ${docCode} telah dikirim ke PIC pembuat.`;
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengirim permintaan revisi.';
  } finally {
    approvalBusyId.value = '';
  }
}

function openResubmitModal(targetType: 'PAYMENT' | 'INVOICE', row: any) {
  resubmitTargetType.value = targetType;
  resubmitTargetRow.value = row;
  resubmitForm.value = {
    payerName: row.payerName || row.customer?.name || '',
    activityTitle: row.activityTitle || '',
    rincianLabel: row.rincianLabel || '',
    revenueAccountCode: row.revenueAccountCode || '',
    grossAmount: Number(row.bankReceivedAmount || row.grossAmount || row.totalAmount || 0),
    notes: row.notes || '',
  };
  resubmitModalOpen.value = true;
}

async function submitResubmitDocument() {
  if (!resubmitTargetRow.value) return;
  approvalBusyId.value = resubmitTargetRow.value.id;
  errorMsg.value = '';
  feedbackMsg.value = '';
  try {
    const isInv = resubmitTargetType.value === 'INVOICE';
    const endpoint = isInv
      ? `/revenue/customer-invoices/${resubmitTargetRow.value.id}/resubmit`
      : `/revenue/payments/${resubmitTargetRow.value.id}/resubmit`;
    const payload = isInv
      ? {
          activityTitle: resubmitForm.value.activityTitle,
          rincianLabel: resubmitForm.value.rincianLabel,
          revenueAccountCode: resubmitForm.value.revenueAccountCode,
          notes: resubmitForm.value.notes,
        }
      : {
          payerName: resubmitForm.value.payerName,
          activityTitle: resubmitForm.value.activityTitle,
          rincianLabel: resubmitForm.value.rincianLabel,
          revenueAccountCode: resubmitForm.value.revenueAccountCode,
          grossAmount: Number(resubmitForm.value.grossAmount),
          notes: resubmitForm.value.notes,
        };
    await apiFetch(endpoint, { method: 'POST', body: JSON.stringify(payload) });
    const docCode = isInv ? resubmitTargetRow.value.docNumber : resubmitTargetRow.value.receiptNumber;
    resubmitModalOpen.value = false;
    feedbackMsg.value = `${docCode} berhasil direvisi & diajukan ulang ke Bendahara.`;
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengajukan ulang dokumen.';
  } finally {
    approvalBusyId.value = '';
  }
}

function openVoidPaymentModal(row: any) {
  selectedPaymentForVoid.value = row;
  voidPayReason.value = '';
  voidPayModalOpen.value = true;
}

async function submitVoidPayment() {
  if (!selectedPaymentForVoid.value) return;
  approvalBusyId.value = selectedPaymentForVoid.value.id;
  errorMsg.value = '';
  feedbackMsg.value = '';
  try {
    await apiFetch(`/revenue/payments/${selectedPaymentForVoid.value.id}/void`, {
      method: 'POST',
      body: JSON.stringify({ reason: voidPayReason.value }),
    });
    const docCode = selectedPaymentForVoid.value.receiptNumber;
    voidPayModalOpen.value = false;
    feedbackMsg.value = `Dokumen ${docCode} berhasil dibatalkan.`;
    await Promise.all([loadAll(), auth.refreshCounters()]);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal membatalkan dokumen.';
  } finally {
    approvalBusyId.value = '';
  }
}

function openSlipModal(row: any) {
  selectedRowForSlip.value = row;
  slipForm.value = {
    withholdingSlipNo: row.withholdingSlipNo || '',
    taxAlreadyProcessed: Boolean(row.taxAlreadyProcessed),
    depositDate: row.depositDate || '',
  };
  slipModalOpen.value = true;
}

async function submitSlipUpdate() {
  if (!selectedRowForSlip.value) return;
  try {
    await apiFetch(`/revenue/payments/${selectedRowForSlip.value.id}/tax-meta`, {
      method: 'PATCH',
      body: JSON.stringify(slipForm.value),
    });
    slipModalOpen.value = false;
    feedbackMsg.value = `Status pajak / bukti potong ${selectedRowForSlip.value.receiptNumber} diperbarui.`;
    await loadAll();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal memperbarui status pajak.';
  }
}

async function toggleTampungan(row: any) {
  try {
    await apiFetch(`/revenue/payments/${row.id}/tax-meta`, {
      method: 'PATCH',
      body: JSON.stringify({ taxAlreadyProcessed: !row.taxAlreadyProcessed }),
    });
    await loadAll();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengubah penanda tampungan.';
  }
}

function getCategoryOptionsForUnit(unitId: string): string[] {
  const u = businessUnits.value.find((x) => x.id === unitId);
  const presets = UNIT_CATALOG_DEFAULTS[u?.code || '']?.categories || ['Layanan Umum'];
  const existing = products.value
    .filter((p) => !unitId || p.businessUnitId === unitId)
    .map((p) => String(p.category || '').trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const merged: string[] = [];
  for (const cat of [...existing, ...presets]) {
    const key = cat.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(cat);
    }
  }
  return merged;
}

const addProdCategoryOptions = computed(() => getCategoryOptionsForUnit(addProdForm.value.businessUnitId));
const editProdCategoryOptions = computed(() => getCategoryOptionsForUnit(selectedProdForEdit.value?.businessUnitId || ''));

const addProdSkuPreview = computed(() => {
  const u = businessUnits.value.find((x) => x.id === addProdForm.value.businessUnitId);
  const short = (u?.code || 'PMO').replace(/^BU-/i, '').toUpperCase();
  return `LYN-${short}-XXX (Otomatis)`;
});

function openEditProductModal(prod: any) {
  selectedProdForEdit.value = prod;
  const knownUnits = UNIT_MEASURE_OPTIONS.map((u) => u.value);
  const isKnownUnit = knownUnits.includes(prod.unit);
  editProdNewCategory.value = '';
  editProdCustomUnit.value = isKnownUnit ? '' : prod.unit;
  editProdForm.value = {
    name: prod.name,
    category: prod.category,
    location: prod.location || '',
    unit: isKnownUnit ? prod.unit : '__CUSTOM__',
    unitPrice: Number(prod.unitPrice),
    taxScheme: prod.taxScheme || 'PPN12_PMK131',
    taxInclusive: prod.taxInclusive !== false,
    revenueAccountCode: prod.revenueAccountCode,
    reason: '',
  };
  editProdModalOpen.value = true;
}

async function submitEditProduct() {
  if (!selectedProdForEdit.value) return;
  const finalCategory =
    editProdForm.value.category === '__NEW__'
      ? editProdNewCategory.value.trim()
      : editProdForm.value.category.trim();
  const finalUnit =
    editProdForm.value.unit === '__CUSTOM__'
      ? editProdCustomUnit.value.trim() || 'Paket'
      : editProdForm.value.unit;
  if (finalCategory.length < 2) {
    errorMsg.value = 'Nama kategori layanan wajib diisi minimal 2 karakter.';
    return;
  }
  try {
    await apiFetch(`/revenue/products/${selectedProdForEdit.value.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        ...editProdForm.value,
        category: finalCategory,
        unit: finalUnit,
        unitPrice: Number(editProdForm.value.unitPrice),
      }),
    });
    editProdModalOpen.value = false;
    feedbackMsg.value = `Layanan ${selectedProdForEdit.value.sku} (COA ${editProdForm.value.revenueAccountCode}) diperbarui.`;
    await loadAll();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal memperbarui layanan.';
  }
}

function applyUnitDefaultsToAddForm(unitId: string) {
  const u = businessUnits.value.find((x) => x.id === unitId);
  const def = UNIT_CATALOG_DEFAULTS[u?.code || ''] || UNIT_CATALOG_DEFAULTS['BU-MICE'];
  const cats = getCategoryOptionsForUnit(unitId);
  addProdForm.value.revenueAccountCode = def.coa;
  addProdForm.value.taxScheme = def.taxScheme;
  addProdForm.value.category = cats[0] || def.categories[0] || 'Layanan Umum';
  addProdNewCategory.value = '';
}

function openAddProductModal() {
  const defaultUnitId = selectedUnitId.value || operationalUnits.value[0]?.id || '';
  addProdNewCategory.value = '';
  addProdCustomUnit.value = '';
  addProdForm.value = {
    sku: '',
    name: '',
    category: '',
    location: '',
    businessUnitId: defaultUnitId,
    unitPrice: 0,
    unit: 'Paket',
    taxScheme: 'PPN12_PMK131',
    taxInclusive: true,
    revenueAccountCode: '420301070200',
  };
  applyUnitDefaultsToAddForm(defaultUnitId);
  addProdModalOpen.value = true;
}

async function submitAddProduct() {
  const finalCategory =
    addProdForm.value.category === '__NEW__'
      ? addProdNewCategory.value.trim()
      : addProdForm.value.category.trim();
  const finalUnit =
    addProdForm.value.unit === '__CUSTOM__'
      ? addProdCustomUnit.value.trim() || 'Paket'
      : addProdForm.value.unit;

  if (finalCategory.length < 2) {
    errorMsg.value = 'Kategori layanan wajib dipilih atau diisi minimal 2 karakter.';
    return;
  }

  try {
    const res = await apiFetch('/revenue/products', {
      method: 'POST',
      body: JSON.stringify({
        name: addProdForm.value.name,
        category: finalCategory,
        location: addProdForm.value.location || null,
        businessUnitId: addProdForm.value.businessUnitId,
        unitPrice: Number(addProdForm.value.unitPrice),
        unit: finalUnit,
        taxScheme: addProdForm.value.taxScheme,
        taxInclusive: addProdForm.value.taxInclusive,
        revenueAccountCode: addProdForm.value.revenueAccountCode,
      }),
    });
    addProdModalOpen.value = false;
    feedbackMsg.value = `Layanan ${res.data.name} (${res.data.sku}) berhasil ditambahkan ke katalog.`;
    await loadAll();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal menambahkan layanan.';
  }
}

async function submitAddCustomer() {
  try {
    const res = await apiFetch('/revenue/customers', {
      method: 'POST',
      body: JSON.stringify(addCustForm.value),
    });
    const createdCust = res.data;
    const savedName = addCustForm.value.name;
    const shouldBindInvoice = addCustTargetInvoice.value;
    addCustTargetInvoice.value = false;
    addCustModalOpen.value = false;
    feedbackMsg.value = `Pelanggan ${savedName} berhasil didaftarkan.`;
    addCustForm.value = {
      name: '',
      organizationType: 'CORPORATE',
      taxCollectorProfile: 'BADAN_POTONG_PPH',
      taxIdNpwp: '',
      contactPerson: '',
      email: '',
      phone: '',
      address: '',
    };
    await loadAll();
    if (shouldBindInvoice && createdCust?.id) {
      invoiceForm.value.customerId = createdCust.id;
      if (createdCust.taxCollectorProfile) {
        invoiceForm.value.taxCollectorProfile = createdCust.taxCollectorProfile;
        invoiceForm.value.subCategory = createdCust.taxCollectorProfile === 'INTERNAL_UT' ? 'Internal UT' : 'Umum';
      }
    }
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mendaftarkan pelanggan.';
  }
}

// Cashier shift actions
function openShiftModal() {
  sessionOpenForm.value = {
    cashRegisterId: cashierData.value.registers?.[0]?.id || '',
    openingFloat: 1000000,
  };
  openSessionModalOpen.value = true;
}

async function submitOpenSession() {
  try {
    await apiFetch('/revenue/cashier/sessions/open', {
      method: 'POST',
      body: JSON.stringify({
        cashRegisterId: sessionOpenForm.value.cashRegisterId,
        openingFloat: Number(sessionOpenForm.value.openingFloat),
      }),
    });
    openSessionModalOpen.value = false;
    feedbackMsg.value = 'Sesi kasir loket berhasil dibuka.';
    await loadAll();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal membuka sesi kasir.';
  }
}

function openCloseShift(s: any) {
  selectedSessionForClose.value = s;
  sessionCloseForm.value = { actualCountedCash: Number(s.theoreticalBalance), discrepancyReason: '' };
  closeSessionModalOpen.value = true;
}

async function submitCloseSession() {
  if (!selectedSessionForClose.value) return;
  try {
    await apiFetch(`/revenue/cashier/sessions/${selectedSessionForClose.value.id}/close`, {
      method: 'POST',
      body: JSON.stringify({
        actualCountedCash: Number(sessionCloseForm.value.actualCountedCash),
        discrepancyReason: sessionCloseForm.value.discrepancyReason,
      }),
    });
    closeSessionModalOpen.value = false;
    feedbackMsg.value = `Sesi kasir ${selectedSessionForClose.value.sessionNumber} berhasil ditutup.`;
    await loadAll();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal menutup sesi kasir.';
  }
}

function openDepositModal(s: any) {
  depositForm.value = {
    cashierSessionId: s.id,
    bankAccountId: mandiriBankAccount.value?.id || '',
    amount: Number(s.actualCountedCash || s.theoreticalBalance || 0),
    referenceNo: `STR-${Date.now().toString().slice(-6)}`,
    notes: `Setoran kas sesi ${s.sessionNumber}`,
  };
  depositModalOpen.value = true;
}

async function submitDeposit() {
  try {
    await apiFetch('/revenue/cashier/deposits', {
      method: 'POST',
      body: JSON.stringify({
        ...depositForm.value,
        amount: Number(depositForm.value.amount),
      }),
    });
    depositModalOpen.value = false;
    feedbackMsg.value = 'Setoran kasir ke Bank Mandiri Penerimaan berhasil dicatat.';
    await loadAll();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mencatat setoran bank.';
  }
}

// Print & Export helpers (strictly locked until Manager Finance approves)
function openPrintInvoice(inv: any) {
  if (inv?.approvalStatus && inv.approvalStatus !== 'APPROVED') {
    errorMsg.value = `Invoice ${inv.docNumber} belum disetujui Bendahara dan belum dapat dicetak.`;
    return;
  }
  if (inv?.status === 'VOID') {
    errorMsg.value = `Invoice ${inv.docNumber} berstatus HANGUS dan tidak dapat dicetak.`;
    return;
  }
  printMode.value = 'INVOICE';
  printPayload.value = inv;
  printOpen.value = true;
}

function openPrintReceipt(row: any) {
  if (row?.approvalStatus && row.approvalStatus !== 'APPROVED') {
    errorMsg.value = `Dokumen ${row.receiptNumber} belum disetujui Bendahara dan belum dapat dicetak.`;
    return;
  }
  if (row?.status === 'VOID') {
    errorMsg.value = `Dokumen ${row.receiptNumber} telah dibatalkan dan tidak dapat dicetak.`;
    return;
  }
  printMode.value = row.receiptType === 'TANDA_TERIMA' ? 'TANDA_TERIMA' : 'KUITANSI';
  printPayload.value = row;
  printOpen.value = true;
}

function openPrintInvoiceFromBukuHarian(row: any) {
  const found = customerInvoices.value.find((x) => x.id === row.customerInvoiceId);
  // Tahap yang dicetak (DP / Termin / Pelunasan) mengikuti item jadwal yang dibayar Buku Harian ini.
  if (found) openPrintInvoice({ ...found, printInstallmentId: row.invoiceInstallmentId || null });
}

function openPrintSuratPajak() {
  if (!bukuHarianData.value?.withdrawal) return;
  printMode.value = 'SURAT_PAJAK';
  printPayload.value = bukuHarianData.value.withdrawal;
  printOpen.value = true;
}

async function exportMonthlyExcel() {
  try {
    const unitQs = selectedUnitId.value ? `&businessUnitId=${encodeURIComponent(selectedUnitId.value)}` : '';
    await downloadApiBlob(
      `/revenue/tax-recap/export.xlsx?month=${encodeURIComponent(selectedMonth.value)}${unitQs}`,
      `Pendapatan-BKU-Pajak-${selectedMonth.value}.xlsx`
    );
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengekspor Excel Pendapatan.';
  }
}

async function exportAgingExcel() {
  try {
    const unitQs = selectedUnitId.value ? `?businessUnitId=${encodeURIComponent(selectedUnitId.value)}` : '';
    await downloadApiBlob(`/revenue/aging/export.xlsx${unitQs}`, `Aging-Pendapatan-${new Date().toISOString().slice(0, 10)}.xlsx`);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengekspor Aging Pendapatan.';
  }
}

function toggleAgingFilter(key: 'current' | 'days31to60' | 'days61to90' | 'over90') {
  activeAgingBucket.value = activeAgingBucket.value === key ? '' : key;
}

function getTaxSchemeShort(scheme?: string) {
  if (scheme === 'PB1_10') return 'PB1 10%';
  if (scheme === 'PPN12_PPH4_2') return 'PPN 12% + PPh 4(2)';
  if (scheme === 'PPN12_PPH23') return 'PPN 12% + PPh 23 (2%)';
  if (scheme === 'PPN12_PPH23_15') return 'PPN 12% + PPh 23 (15%)';
  if (scheme === 'PPH21_5') return 'PPh 21 (5%)';
  if (scheme === 'BEBAS_PAJAK') return 'Bebas Pajak';
  return 'PPN 12%';
}

function formatMethodLabel(method?: string): string {
  if (method === 'BANK_TRANSFER') return 'Transfer';
  if (method === 'VIRTUAL_ACCOUNT_SIMULATED') return 'VA';
  if (method === 'QRIS_SIMULATED') return 'QRIS';
  if (method === 'EDC_CARD') return 'EDC';
  if (method === 'CASH') return 'Tunai';
  return method || 'Transfer';
}

// Invoice yang pembayarannya sedang berjalan lewat Buku Harian (Lengkapi Invoice) tidak dibayar lagi lewat tombol Bayar.
function pendingDailyFor(inv: any): any | null {
  return (
    (inv?.payments || []).find(
      (p: any) => p.revenueType && p.status !== 'VOID' && ['DRAFT', 'PENDING_APPROVAL', 'UNIT_VERIFIED'].includes(p.approvalStatus)
    ) || null
  );
}

function formatStageLabel(stage?: string): string {
  if (stage === 'UANG_MUKA') return 'DP';
  if (stage === 'TERMIN') return 'Termin';
  return 'Pelunasan';
}

function formatReceiptDocLabel(receiptType?: string): string {
  if (receiptType === 'TANDA_TERIMA') return 'Tanda Terima';
  if (receiptType === 'KUITANSI_UM') return 'Kuitansi UM';
  if (receiptType === 'LANGSUNG') return 'Langsung';
  return 'Kuitansi';
}

function formatActivitySub(title?: string, rincian?: string): string {
  const t = String(title || '').trim();
  const r = String(rincian || '').trim();
  if (!t) return r || '-';
  if (!r || t.toLowerCase() === r.toLowerCase()) return t;
  return `${t} · ${r}`;
}

function formatInvoiceStatusLabel(status?: string): string {
  if (status === 'PENDING_APPROVAL') return 'Menunggu Bendahara';
  if (status === 'REJECTED') return 'Perlu Revisi';
  if (status === 'ISSUED') return 'Belum Lunas';
  if (status === 'PARTIALLY_PAID') return 'Belum Lunas';
  if (status === 'PAID') return 'Lunas';
  if (status === 'VOID') return 'Hangus';
  if (status === 'REFUNDED') return 'Dikembalikan';
  return status || '-';
}

// FIN-73: dibuka dari Ringkasan Pencatatan Staf Unit. Tujuan dikirim lewat history state (bukan query URL),
// tabel tetap menampilkan semua baris dan catatan itu langsung dibuka.
type OpenTarget = { kind: 'BH' | 'INVOICE' | 'KWITANSI'; id: string; month?: string; action?: string };
function takeOpenTarget(): OpenTarget | null {
  const t = window.history.state?.openTarget;
  if (!t || typeof t.id !== 'string' || !['BH', 'INVOICE', 'KWITANSI'].includes(t.kind)) return null;
  const { openTarget: _omit, ...rest } = window.history.state;
  window.history.replaceState(rest, '');
  return t as OpenTarget;
}
function openFromTarget(t: OpenTarget) {
  if (t.kind === 'INVOICE') {
    const inv = customerInvoices.value.find((i) => i.id === t.id);
    if (!inv) return;
    if (t.action === 'INVOICE_REJECTED' && inv.approvalStatus === 'REJECTED') openResubmitModal('INVOICE', inv);
    else openReviewModal('INVOICE', inv);
    return;
  }
  const raw = (bukuHarianData.value?.rows || []).find((r: any) => r.id === t.id);
  if (!raw) return;
  if (t.kind === 'KWITANSI') return openReviewModal('PAYMENT', raw);
  if (t.action === 'WAIT_INVOICE' && needsInvoice(raw)) return openLengkapiInvoice(raw);
  openDailyRevenueModal(raw.id);
}

onMounted(async () => {
  applyRouteQueryFilters();
  const target = takeOpenTarget();
  if (target?.month && /^\d{4}-\d{2}$/.test(target.month)) selectedMonth.value = target.month;
  await loadAll();
  if (target) openFromTarget(target);
});
const submitCreateInvoiceOnce = once(submitCreateInvoice);
const submitDirectReceiptOnce = once(submitDirectReceipt);
const submitIssueReceiptFromBhOnce = once(submitIssueReceiptFromBh);
const submitImportCsvOnce = once(submitImportCsv);
const submitPaymentOnce = once(submitPayment);
const submitVoidInvoiceOnce = once(submitVoidInvoice);
const submitEditProductOnce = once(submitEditProduct);
const submitAddProductOnce = once(submitAddProduct);
const submitAddCustomerOnce = once(submitAddCustomer);
const submitSlipUpdateOnce = once(submitSlipUpdate);
const submitRejectDocumentOnce = once(submitRejectDocument);
const submitResubmitDocumentOnce = once(submitResubmitDocument);
const submitVoidPaymentOnce = once(submitVoidPayment);
</script>

<template>
  <div class="poital-penerimaan">
    <!-- DropX Page Header: Title + Subtitle left, Controls neatly aligned right -->
    <div class="rev-top-bar">
      <div class="rev-title-group">
        <h1 class="rev-title">{{ pageTitle }}</h1>
        <p class="rev-subtitle">{{ pageSubtitle }}</p>
      </div>

      <div class="rev-top-actions">
        <input
          v-model="selectedMonth"
          type="month"
          class="pill-month-input"
          aria-label="Pilih Bulan Periode"
        />
        <button
          v-if="activeTab === 'buku_harian' && auth.hasPermission('revenue:create')"
          type="button"
          class="pill-btn-soft"
          @click="openImportCsvModal"
        >
          Impor CSV
        </button>
        <button
          v-if="activeTab === 'buku_harian' && auth.hasPermission('revenue:create')"
          type="button"
          class="pill-btn-navy"
          @click="openDailyRevenueModal()"
        >
          + Catat Pendapatan
        </button>
        <button
          v-if="activeTab === 'invoices' && auth.hasPermission('revenue:create')"
          type="button"
          class="pill-btn-navy"
          @click="openCreateInvoice()"
        >
          + Buat Invoice
        </button>
        <button
          v-if="activeTab === 'kwitansi' && auth.hasPermission('payment:create')"
          type="button"
          class="pill-btn-navy"
          @click="openIssueReceiptModal()"
        >
          + Buat Kuitansi
        </button>
      </div>
    </div>

    <AlertBanner v-if="feedbackMsg" variant="success" title="Berhasil" :message="feedbackMsg" @dismiss="feedbackMsg = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Perhatian" :message="errorMsg" @dismiss="errorMsg = ''">
      {{ errorMsg }}
      <router-link
        v-if="reconLinkReceipt && auth.hasPermission('revenue:reconcile')"
        :to="{ path: '/penerimaan/verifikasi', state: { openReceipt: reconLinkReceipt } }"
        class="alert-inline-link"
      >Buka Verifikasi Pendapatan &rarr;</router-link>
    </AlertBanner>

    <!-- Context-Specific 3-Card KPI Strip: BUKU HARIAN ONLY -->
    <section v-if="activeTab === 'buku_harian' && !isStaffUnit" class="kpi-metric-row cols-3">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Total Uang Masuk ({{ bukuHarianData?.period?.label || selectedMonth }})</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1"/><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4"/></svg>
          </span>
        </div>
        <strong class="kpi-value money" :title="formatRupiah(bukuHarianData?.summary?.totalReceived || 0)">{{ formatRupiahCompact(bukuHarianData?.summary?.totalReceived || 0) }}</strong>
        <span class="kpi-foot">{{ bukuHarianData?.summary?.totalTransactions || 0 }} transaksi disetujui</span>
      </article>

      <article
        class="dropx-kpi-card"
        :class="cashInCounts.pendingApproval > 0 ? 'kpi-grad-amber' : cashInCounts.approved ? 'kpi-grad-emerald' : 'kpi-grad-ocean'"
      >
        <div class="kpi-top-row">
          <span class="kpi-label">Persetujuan Buku Harian</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>
          </span>
        </div>
        <strong class="kpi-value">
          {{ cashInCounts.pendingApproval > 0 ? `${cashInCounts.pendingApproval} Menunggu` : `${cashInCounts.approved} Disetujui` }}
        </strong>
        <span class="kpi-foot">{{ cashInCounts.all }} catatan · {{ cashInCounts.kwitansi }} sudah memiliki kuitansi</span>
      </article>

      <article
        class="dropx-kpi-card"
        :class="!bukuHarianData?.summary?.allScopeCount ? 'kpi-grad-ocean' : bukuHarianData.summary.unreconciledCount ? 'kpi-grad-amber' : 'kpi-grad-emerald'"
      >
        <div class="kpi-top-row">
          <span class="kpi-label">Status Rekonsiliasi Bank</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18"/><path d="M3 10h18"/><path d="M5 6l7-3 7 3"/><path d="M6 10v11"/><path d="M12 10v11"/><path d="M18 10v11"/></svg>
          </span>
        </div>
        <template v-if="bukuHarianData?.summary?.allScopeCount">
          <strong class="kpi-value">
            {{ bukuHarianData.summary.reconciledCount }} / {{ bukuHarianData.summary.allScopeCount }} Cocok
          </strong>
          <span class="kpi-foot">
            {{ bukuHarianData.summary.unreconciledCount
              ? `${bukuHarianData.summary.unreconciledCount} transaksi belum cocok`
              : 'Semua transaksi yang disetujui sudah cocok' }}
          </span>
        </template>
        <template v-else>
          <strong class="kpi-value">—</strong>
          <span class="kpi-foot">{{ bukuHarianData?.summary ? 'Belum ada transaksi yang disetujui' : 'Data belum tersedia' }}</span>
        </template>
      </article>
    </section>

    <!-- Context-Specific 3-Card KPI Strip: TAGIHAN & INVOICE ONLY -->
    <section v-else-if="activeTab === 'invoices'" class="kpi-metric-row cols-3">
      <article v-if="auth.hasPermission('receivable:view')" class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Total Piutang Terbuka</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>
          </span>
        </div>
        <strong class="kpi-value money" :title="formatRupiah(agingData?.buckets?.totalOutstanding || 0)">{{ formatRupiahCompact(agingData?.buckets?.totalOutstanding || 0) }}</strong>
        <span class="kpi-foot">{{ invOpenCount }} invoice menunggu pelunasan</span>
      </article>

      <article
        class="dropx-kpi-card"
        :class="invOverdueCount > 0 ? 'kpi-grad-amber' : 'kpi-grad-slate'"
      >
        <div class="kpi-top-row">
          <span class="kpi-label">Lewat Jatuh Tempo</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
          </span>
        </div>
        <strong class="kpi-value money" :title="formatRupiah(invOverdueAmount)">{{ formatRupiahCompact(invOverdueAmount) }}</strong>
        <span class="kpi-foot">{{ invOverdueCount > 0 ? `${invOverdueCount} invoice perlu penagihan` : 'Semua tagihan sesuai jatuh tempo' }}</span>
      </article>

      <article
        class="dropx-kpi-card"
        :class="invPendingApprovalCount > 0 ? 'kpi-grad-amber' : 'kpi-grad-emerald'"
      >
        <div class="kpi-top-row">
          <span class="kpi-label">Persetujuan Invoice</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>
          </span>
        </div>
        <strong class="kpi-value">
          {{ invPendingApprovalCount > 0 ? `${invPendingApprovalCount} Menunggu` : `${invApprovedCount} Disetujui` }}
        </strong>
        <span class="kpi-foot">
          {{ invPaidCount }} Lunas · {{ invOpenCount }} Belum Lunas<template v-if="invVoidCount > 0"> · {{ invVoidCount }} Hangus</template>
        </span>
      </article>
    </section>

    <!-- Context-Specific 3-Card KPI Strip: DAFTAR KWITANSI ONLY -->
    <section v-else-if="activeTab === 'kwitansi'" class="kpi-metric-row cols-3">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Total Nilai Kuitansi ({{ bukuHarianData?.period?.label || selectedMonth }})</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><line x1="8" y1="9" x2="16" y2="9"/><line x1="8" y1="13" x2="13" y2="13"/></svg>
          </span>
        </div>
        <strong class="kpi-value money" :title="formatRupiah(kwitansiStats.totalAmount)">{{ formatRupiahCompact(kwitansiStats.totalAmount) }}</strong>
        <span class="kpi-foot">{{ kwitansiStats.approved }} kuitansi resmi siap cetak</span>
      </article>

      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Kategori Kuitansi</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="7" y1="9" x2="17" y2="9"/><line x1="7" y1="14" x2="13" y2="14"/></svg>
          </span>
        </div>
        <strong class="kpi-value">{{ kwitansiStats.pelunasan }} Pelunasan</strong>
        <span class="kpi-foot">{{ kwitansiStats.dp }} DP · {{ kwitansiStats.termin }} Termin · {{ kwitansiStats.all }} total dokumen</span>
      </article>

      <article
        class="dropx-kpi-card"
        :class="kwitansiStats.pending > 0 ? 'kpi-grad-amber' : 'kpi-grad-emerald'"
      >
        <div class="kpi-top-row">
          <span class="kpi-label">Persetujuan Kuitansi</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>
          </span>
        </div>
        <strong class="kpi-value">
          {{ kwitansiStats.pending > 0 ? `${kwitansiStats.pending} Menunggu` : `${kwitansiStats.approved} Siap Cetak` }}
        </strong>
        <span class="kpi-foot">
          {{ unreceiptedBukuHarianOptions.length > 0
            ? `${unreceiptedBukuHarianOptions.length} catatan Buku Harian belum ber-Kuitansi`
            : 'Semua catatan Buku Harian sudah memiliki kuitansi' }}
        </span>
      </article>
    </section>

    <StateBanner v-if="loading" state="loading" title="Memuat Data Pendapatan" message="Mengambil data terbaru..." />

    <!-- ==================== TAB 1: BUKU HARIAN (CLEAN 2-ROW TOOLBAR + FULL-BLEED TABLE) ==================== -->
    <section v-else-if="activeTab === 'buku_harian'" class="poital-card table-card-flush">
      <div class="dropx-card-head">
        <!-- Row 1: Search + Unit Select + Expandable Filter + Export -->
        <div class="dropx-filter-row">
          <div class="dropx-toolbar-left">
            <div class="dropx-search-box">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
              <input
                v-model="searchQuery"
                type="search"
                class="dropx-search-input"
                placeholder="Cari no. bukti, pembayar, COA..."
              />
            </div>

            <select v-if="!isUnitScopedUser" v-model="selectedUnitId" class="pill-select compact" aria-label="Filter Unit Bisnis">
              <option value="">Semua Unit</option>
              <option v-for="u in operationalUnits" :key="u.id" :value="u.id">
                {{ $unit(u) }}
              </option>
            </select>
          </div>

          <div class="dropx-toolbar-right">
            <button
              type="button"
              class="pill-btn-soft filter-toggle-btn"
              :class="{ active: showBhAdvFilters || bhAdvFilterCount > 0 }"
              @click="showBhAdvFilters = !showBhAdvFilters"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>
              <span>Filter</span>
              <span v-if="bhAdvFilterCount > 0" class="filter-badge">{{ bhAdvFilterCount }}</span>
            </button>

            <button v-if="hasActiveBhFilters" type="button" class="pill-btn-soft" @click="resetBhFilters">
              Reset
            </button>

            <button type="button" class="pill-btn-soft" @click="exportMonthlyExcel">
              Ekspor Excel
            </button>
          </div>
        </div>

        <!-- Optional Expandable Advanced Filter Tray (Hidden by Default for Visual Calm) -->
        <div v-if="showBhAdvFilters" class="adv-filter-tray">
          <select v-model="bhReconFilter" class="pill-select compact" aria-label="Filter Status Rekonsiliasi Bank">
            <option value="">Rekon Bank: Semua</option>
            <option value="RECONCILED">Terekonsiliasi</option>
            <option value="UNRECONCILED">Belum Rekon</option>
          </select>

          <select v-model="stageFilter" class="pill-select compact" aria-label="Filter Tahap Bayar">
            <option value="">Tahap: Semua</option>
            <option value="UANG_MUKA">Uang Muka (DP)</option>
            <option value="TERMIN">Termin</option>
            <option value="PELUNASAN">Pelunasan</option>
          </select>

          <select v-model="bhProofFilter" class="pill-select compact" aria-label="Filter Bukti Pembayaran">
            <option value="">Bukti: Semua</option>
            <option value="HAS_PROOF">Ada Bukti</option>
            <option value="NO_PROOF">Belum Ada Bukti</option>
          </select>

          <select v-model="bhSortBy" class="pill-select compact sort-select" aria-label="Urutkan Data Buku Harian">
            <option value="newest">Urut: Terbaru Diinput</option>
            <option value="date_desc">Urut: Tanggal Terbaru</option>
            <option value="date_asc">Urut: Tanggal Terlama</option>
            <option value="amount_desc">Urut: Nominal Terbesar</option>
            <option value="amount_asc">Urut: Nominal Terkecil</option>
          </select>
        </div>

        <!-- Row 2: Quick Status Filter Chips -->
        <div class="dropx-pill-row" role="group" aria-label="Filter Status Buku Harian">
          <button type="button" class="dx-filter-tab" :class="{ active: !bhApprovalFilter }" @click="bhDocFilter = 'all'; bhApprovalFilter = ''">
            Semua <span class="dx-count">{{ cashInCounts.all }}</span>
          </button>
          <button
            type="button"
            class="dx-filter-tab"
            :class="{ active: bhApprovalFilter === 'APPROVED' }"
            @click="bhDocFilter = 'all'; bhApprovalFilter = bhApprovalFilter === 'APPROVED' ? '' : 'APPROVED'"
          >
            <span class="dx-dot dot-emerald"></span> Disetujui <span class="dx-count">{{ cashInCounts.approved }}</span>
          </button>
          <button
            v-if="cashInCounts.draft > 0 || bhApprovalFilter === 'DRAFT'"
            type="button"
            class="dx-filter-tab"
            :class="{ active: bhApprovalFilter === 'DRAFT' }"
            @click="bhDocFilter = 'all'; bhApprovalFilter = bhApprovalFilter === 'DRAFT' ? '' : 'DRAFT'"
          >
            <span class="dx-dot"></span> Draft <span class="dx-count">{{ cashInCounts.draft }}</span>
          </button>
          <button
            v-if="cashInCounts.returned > 0 || bhApprovalFilter === 'RETURNED'"
            type="button"
            class="dx-filter-tab"
            :class="{ active: bhApprovalFilter === 'RETURNED' }"
            @click="bhDocFilter = 'all'; bhApprovalFilter = bhApprovalFilter === 'RETURNED' ? '' : 'RETURNED'"
          >
            <span class="dx-dot dot-red"></span> Dikembalikan Bendahara <span class="dx-count">{{ cashInCounts.returned }}</span>
          </button>
          <button
            v-if="cashInCounts.waitInvoice > 0 || bhApprovalFilter === 'WAIT_INVOICE'"
            type="button"
            class="dx-filter-tab"
            :class="{ active: bhApprovalFilter === 'WAIT_INVOICE' }"
            @click="bhDocFilter = 'all'; bhApprovalFilter = bhApprovalFilter === 'WAIT_INVOICE' ? '' : 'WAIT_INVOICE'"
          >
            <span class="dx-dot dot-red"></span> Lengkapi Invoice <span class="dx-count">{{ cashInCounts.waitInvoice }}</span>
          </button>
          <button
            v-if="cashInCounts.waitCustomer > 0 || bhApprovalFilter === 'WAIT_CUSTOMER'"
            type="button"
            class="dx-filter-tab"
            :class="{ active: bhApprovalFilter === 'WAIT_CUSTOMER' }"
            @click="bhDocFilter = 'all'; bhApprovalFilter = bhApprovalFilter === 'WAIT_CUSTOMER' ? '' : 'WAIT_CUSTOMER'"
          >
            <span class="dx-dot dot-red"></span> Lengkapi Data Pelanggan <span class="dx-count">{{ cashInCounts.waitCustomer }}</span>
          </button>
          <button
            type="button"
            class="dx-filter-tab"
            :class="{ active: bhApprovalFilter === 'WAIT_TREASURER' }"
            @click="bhDocFilter = 'all'; bhApprovalFilter = bhApprovalFilter === 'WAIT_TREASURER' ? '' : 'WAIT_TREASURER'"
          >
            <span class="dx-dot dot-amber"></span> Menunggu Bendahara <span class="dx-count">{{ cashInCounts.waitTreasurer }}</span>
          </button>
          <button
            v-if="cashInCounts.rejected > 0"
            type="button"
            class="dx-filter-tab"
            :class="{ active: bhApprovalFilter === 'REJECTED' }"
            @click="bhDocFilter = 'all'; bhApprovalFilter = bhApprovalFilter === 'REJECTED' ? '' : 'REJECTED'"
          >
            <span class="dx-dot dot-red"></span> Perlu Revisi <span class="dx-count">{{ cashInCounts.rejected }}</span>
          </button>
        </div>
      </div>

      <div class="table-wrap">
        <table class="clean-table daily-list">
          <thead>
            <tr>
              <th>No. Bukti</th>
              <th>Pembayar</th>
              <th class="col-num">Nominal</th>
              <th>Status</th>
              <th class="col-num">Aksi</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="paginatedBukuHarian.length === 0">
              <td colspan="5" class="empty-cell">
                {{ hasActiveBhFilters ? 'Tidak ada penerimaan yang cocok dengan filter saat ini.' : (auth.hasPermission('revenue:create') ? 'Pilih Catat Pendapatan untuk menambahkan transaksi pertama.' : 'Belum ada penerimaan pada periode ini.') }}
              </td>
            </tr>
            <tr v-for="item in paginatedBukuHarian" :key="item.uid" :class="{ 'row-void': item.status === 'VOID' }">
              <td class="nowrap-cell">
                <button type="button" class="doc-link-btn mono-code" title="Klik untuk meninjau rincian lengkap &amp; COA" @click="openReviewModal('PAYMENT', item.raw)">
                  {{ item.primaryDocNo }}
                </button>
                <div class="cell-sub">
                  {{ formatDate(item.dateDisplay) }} · {{ item.installmentLabel || formatStageLabel(item.stageLabel) }} · {{ formatMethodLabel(item.method) }}
                </div>
              </td>
              <td>
                <div class="payer-line">
                  <strong class="payer-name-trim" :title="item.payerName">{{ item.payerName }}</strong>
                  <span class="unit-mini-tag">{{ $unit(item.unitCode) }}</span>
                  <span v-if="item.raw.isAdhoc" class="adhoc-mini-tag" title="Layanan di luar DRAUK/RAB. Cek skema pajak sesuai COA.">Adhoc</span>
                </div>
                <div class="cell-sub desc-single" :title="formatActivitySub(item.activityTitle, item.rincianLabel)">
                  {{ formatActivitySub(item.activityTitle, item.rincianLabel) }}
                </div>
              </td>
              <td class="col-num nowrap-cell">
                <strong class="money" :class="item.approvalStatus === 'APPROVED' && item.status === 'CONFIRMED' ? 'text-pos' : ''">+ {{ formatRupiah(item.amount) }}</strong>
                <div v-if="item.overpaymentAmount > 0" class="cell-warn">
                  Lebih bayar {{ formatRupiah(item.overpaymentAmount) }}
                </div>
                <div v-else class="cell-sub">{{ getTaxSchemeShort(item.taxScheme) }}</div>
              </td>
              <td class="nowrap-cell">
                <template v-if="item.status === 'VOID'">
                  <span class="tag-pill danger">Dibatalkan</span>
                  <div class="cell-sub">{{ item.voidReason || 'Dibatalkan' }}</div>
                </template>
                <template v-else-if="item.approvalStatus === 'DRAFT'">
                  <span class="tag-pill">Draft</span>
                  <div class="cell-sub desc-single" :title="item.raw.rejectionReason || ''">
                    {{ item.raw.rejectionReason ? `Dikembalikan: ${item.raw.rejectionReason}` : `Belum dikirim Staf Unit ${unitShort(item)}` }}
                  </div>
                </template>
                <template v-else-if="item.approvalStatus === 'PENDING_APPROVAL' && item.raw.revenueType && !item.raw.customerInvoiceId">
                  <span class="tag-pill danger">Lengkapi Invoice</span>
                  <div class="cell-sub">Belum terkirim ke Bendahara</div>
                </template>
                <template v-else-if="needsCustomerData(item.raw)">
                  <span class="tag-pill danger">Lengkapi Data Pelanggan</span>
                  <div class="cell-sub">Belum terkirim ke Bendahara</div>
                </template>
                <template v-else-if="item.approvalStatus === 'PENDING_APPROVAL' && item.raw.revenueType">
                  <span class="tag-pill warn-soft">Menunggu Bendahara</span>
                  <div class="cell-sub">Invoice {{ item.invoiceDocNo }}</div>
                </template>
                <template v-else-if="item.approvalStatus === 'UNIT_VERIFIED'">
                  <span class="tag-pill warn-soft">Terverifikasi</span>
                  <div class="cell-sub">Menunggu finalisasi Bendahara</div>
                  <div v-if="needsInvoice(item.raw)" class="cell-warn-red">Lengkapi invoice</div>
                </template>
                <template v-else-if="kwitansiNeedsCustomerData(item.raw)">
                  <span class="tag-pill danger">Lengkapi Data Pelanggan</span>
                  <div class="cell-sub">Belum diserahkan ke Bendahara</div>
                </template>
                <template v-else-if="item.approvalStatus === 'PENDING_APPROVAL'">
                  <span class="tag-pill warn-soft">Menunggu Bendahara</span>
                  <div class="cell-sub">
                    {{ item.reminderCount > 0 ? `Diingatkan ${item.reminderCount}x` : 'Menunggu persetujuan Bendahara' }}
                  </div>
                </template>
                <template v-else-if="item.approvalStatus === 'REJECTED'">
                  <span class="tag-pill danger">Perlu Revisi</span>
                  <div class="cell-sub desc-single" :title="item.rejectionReason || 'Lihat catatan revisi'">{{ item.rejectionReason || 'Lihat catatan revisi' }}</div>
                </template>
                <template v-else>
                  <span class="tag-pill ok">Disetujui</span>
                  <div class="cell-sub">
                    {{ item.isReconciled ? 'Sudah Rekon' : 'Belum Rekon' }}
                  </div>
                </template>
              </td>
              <td class="col-num nowrap-cell">
                <div class="inline-actions calm-actions">
                  <button
                    v-if="needsInvoice(item.raw) && auth.hasPermission('revenue:create')"
                    type="button"
                    class="mini-action-btn approve-ok"
                    title="Tautkan ke invoice yang sudah ada atau buat invoice baru supaya layanan dan COA pendapatannya jelas"
                    @click="openLengkapiInvoice(item.raw)"
                  >
                    Lengkapi Invoice
                  </button>
                  <button
                    v-if="needsCustomerData(item.raw) && item.raw.invoiceCustomerId && auth.hasPermission('revenue:create')"
                    type="button"
                    class="mini-action-btn approve-ok"
                    title="Lengkapi NPWP, PIC, kontak, dan alamat pelanggan Bisnis baru supaya catatan terkirim ke Bendahara"
                    @click="openLengkapiPelanggan(item.raw)"
                  >
                    Lengkapi Data Pelanggan
                  </button>
                  <button
                    v-if="item.raw.revenueType"
                    type="button"
                    class="row-ico-btn"
                    :class="{ 'has-proof': Boolean(item.raw.paymentProof) }"
                    title="Cek bukti bayar dan dokumen pendukung"
                    @click="openDailyDocs(item.raw)"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
                  </button>
                  <button
                    v-if="item.raw.revenueType && item.approvalStatus === 'DRAFT' && item.raw.customerInvoiceId && auth.hasPermission('revenue:submit')"
                    type="button"
                    class="mini-action-btn approve-ok"
                    :disabled="approvalBusyId === item.raw.id"
                    title="Kirim ke Manajer Unit untuk diverifikasi"
                    @click="sendDailyRevenue(item.raw)"
                  >
                    Kirim
                  </button>
                  <button
                    v-if="canDeleteDaily(item.raw)"
                    type="button"
                    class="mini-action-btn ghost-danger"
                    :disabled="approvalBusyId === item.raw.id"
                    title="Hapus catatan yang belum dilengkapi invoice"
                    @click="deleteDailyRevenue(item.raw)"
                  >
                    Hapus
                  </button>
                  <template v-if="item.status !== 'VOID' && item.approvalStatus === 'DRAFT'">
                    <button
                      type="button"
                      class="mini-action-btn soft"
                      title="Buka isian Draft untuk diubah, disimpan, atau dikirim"
                      @click="openDailyRevenueModal(item.raw.id)"
                    >
                      {{ auth.hasPermission('revenue:create') ? 'Ubah Draft' : 'Lihat Draft' }}
                    </button>
                  </template>
                  <template v-else-if="item.status !== 'VOID' && item.raw.revenueType && ['PENDING_APPROVAL', 'UNIT_VERIFIED'].includes(item.approvalStatus)">
                    <template
                      v-if="readyForTreasurer(item.raw) && auth.hasPermission('revenue:finalize')"
                    >
                      <button type="button" class="mini-action-btn ghost" title="Lihat rincian per sumber dan bukti" @click="openDailyRevenueModal(item.raw.id)">
                        Tinjau
                      </button>
                      <button
                        type="button"
                        class="mini-action-btn approve-ok"
                        :disabled="approvalBusyId === item.raw.id"
                        title="Finalisasi: jurnal diposting, data terkunci"
                        @click="advanceDailyRevenue(item.raw, 'finalize')"
                      >
                        Finalisasi
                      </button>
                      <button
                        type="button"
                        class="mini-action-btn ghost-danger"
                        :disabled="approvalBusyId === item.raw.id"
                        @click="openRejectModal('DAILY', item.raw)"
                      >
                        Kembalikan
                      </button>
                    </template>
                  </template>
                  <template v-else-if="kwitansiNeedsCustomerData(item.raw)">
                    <button
                      v-if="(item.raw.invoiceCustomerId || item.raw.customerId) && auth.hasPermission('revenue:create')"
                      type="button"
                      class="mini-action-btn approve-ok"
                      title="Lengkapi NPWP, PIC, kontak, dan alamat pelanggan Bisnis baru agar kuitansi diserahkan ke Bendahara"
                      @click="openLengkapiPelanggan(item.raw, 'kwitansi')"
                    >
                      Lengkapi Data Pelanggan
                    </button>
                  </template>
                  <template v-else-if="item.status !== 'VOID' && item.approvalStatus === 'PENDING_APPROVAL'">
                    <button
                      v-if="!auth.hasPermission('payment:approve') && (auth.hasPermission('payment:create') || auth.hasPermission('revenue:create'))"
                      type="button"
                      class="mini-action-btn soft"
                      :disabled="approvalBusyId === item.raw.id"
                      title="Kirim pengingat approval ke Bendahara"
                      @click="remindManager('PAYMENT', item.raw)"
                    >
                      {{ item.reminderCount > 0 ? `Ingatkan (${item.reminderCount})` : 'Ingatkan' }}
                    </button>
                    <template v-if="auth.hasPermission('payment:approve')">
                      <button
                        type="button"
                        class="mini-action-btn ghost"
                        title="Tinjau rincian pajak, COA &amp; pengaju sebelum menyetujui"
                        @click="openReviewModal('PAYMENT', item.raw)"
                      >
                        Tinjau
                      </button>
                      <button
                        type="button"
                        class="mini-action-btn approve-ok"
                        :disabled="approvalBusyId === item.raw.id"
                        title="Setujui dokumen &amp; aktifkan cetak"
                        @click="approveDocument('PAYMENT', item.raw)"
                      >
                        Setujui
                      </button>
                      <button
                        type="button"
                        class="mini-action-btn ghost-danger"
                        :disabled="approvalBusyId === item.raw.id"
                        @click="openRejectModal('PAYMENT', item.raw)"
                      >
                        Revisi
                      </button>
                    </template>
                  </template>
                  <template v-else-if="item.status !== 'VOID' && item.approvalStatus === 'REJECTED'">
                    <button
                      v-if="auth.hasPermission('payment:create')"
                      type="button"
                      class="mini-action-btn soft"
                      @click="openResubmitModal('PAYMENT', item.raw)"
                    >
                      Ajukan Ulang
                    </button>
                    <button
                      v-if="auth.hasPermission('payment:create')"
                      type="button"
                      class="mini-action-btn ghost-danger"
                      @click="openVoidPaymentModal(item.raw)"
                    >
                      Batal
                    </button>
                  </template>
                  <template v-else-if="item.status === 'CONFIRMED' && item.approvalStatus === 'APPROVED'">
                    <button
                      v-if="auth.hasPermission('payment:approve') && !item.isReconciled"
                      type="button"
                      class="mini-action-btn ghost-danger"
                      title="Batalkan dokumen beserta jurnal pembalik"
                      @click="openVoidPaymentModal(item.raw)"
                    >
                      Batal
                    </button>
                  </template>

                  <!-- Generate Kuitansi / Invoice directly from plain Buku Harian entry, OR Cetak if already approved Kuitansi -->
                  <template v-if="item.receiptType === 'LANGSUNG' && item.status !== 'VOID' && item.approvalStatus !== 'DRAFT'">
                    <button
                      v-if="auth.hasPermission('payment:create') && !item.raw.kwitansiNumber && isSettledForReceipt(item.raw)"
                      type="button"
                      class="mini-action-btn soft"
                      title="Terbitkan Kuitansi resmi (Pelunasan / DP) dari catatan Buku Harian ini"
                      @click="openIssueReceiptModal(item.raw)"
                    >
                      + Kuitansi
                    </button>
                    <button
                      v-if="!item.invoiceDocNo && !item.raw.revenueType && auth.hasPermission('revenue:create')"
                      type="button"
                      class="mini-action-btn ghost"
                      title="Buat Invoice resmi dengan data otomatis dari baris Buku Harian ini"
                      @click="openCreateInvoiceFromBukuHarian(item.raw)"
                    >
                      + Invoice
                    </button>
                  </template>
                  <button
                    v-else-if="item.approvalStatus === 'APPROVED' && item.status !== 'VOID'"
                    type="button"
                    class="mini-action-btn navy"
                    title="Cetak Kuitansi resmi"
                    @click="openPrintReceipt(item.raw)"
                  >
                    Cetak
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <TablePagination
        v-model:page="bhPage"
        v-model:pageSize="pageSize"
        :total-items="visibleBukuHarian.length"
        item-label="penerimaan"
      />
    </section>

    <!-- ==================== TAB 2: TAGIHAN & INVOICE (CLEAN 2-ROW TOOLBAR, ZERO AGING DUPLICATION) ==================== -->
    <div v-else-if="activeTab === 'invoices'" class="rev-stack">
      <section class="poital-card table-card-flush">
        <div class="dropx-card-head">
          <div class="dropx-filter-row">
            <div class="dropx-toolbar-left">
              <div class="dropx-search-box">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
                <input
                  v-model="searchQuery"
                  type="search"
                  class="dropx-search-input"
                  placeholder="Cari no. invoice, pelanggan, kegiatan..."
                />
              </div>

              <select v-if="!isUnitScopedUser" v-model="selectedUnitId" class="pill-select compact" aria-label="Filter Unit Bisnis">
                <option value="">Semua Unit</option>
                <option v-for="u in operationalUnits" :key="u.id" :value="u.id">
                  {{ $unit(u) }}
                </option>
              </select>
            </div>

            <div class="dropx-toolbar-right">
              <select v-model="invSortBy" class="pill-select compact sort-select" aria-label="Urutkan Daftar Invoice">
                <option value="newest">Urut: Terbaru Dibuat</option>
                <option value="due_asc">Urut: Jatuh Tempo Terdekat</option>
                <option value="balance_desc">Urut: Sisa Piutang Terbesar</option>
                <option value="amount_desc">Urut: Nilai Tagihan Terbesar</option>
              </select>

              <button v-if="hasActiveInvFilters" type="button" class="pill-btn-soft" @click="resetInvFilters">
                Reset
              </button>
            </div>
          </div>

          <div class="dropx-pill-row" role="group" aria-label="Filter Cepat Status Invoice">
            <button type="button" class="dx-filter-tab" :class="{ active: invoiceStatusFilter === '' }" @click="invoiceStatusFilter = ''">
              Semua <span class="dx-count">{{ customerInvoices.length }}</span>
            </button>
            <button
              v-if="invWaitCustomerCount > 0 || invoiceStatusFilter === 'WAIT_CUSTOMER'"
              type="button"
              class="dx-filter-tab"
              :class="{ active: invoiceStatusFilter === 'WAIT_CUSTOMER' }"
              @click="invoiceStatusFilter = invoiceStatusFilter === 'WAIT_CUSTOMER' ? '' : 'WAIT_CUSTOMER'"
            >
              <span class="dx-dot dot-red"></span> Lengkapi Data Pelanggan <span class="dx-count">{{ invWaitCustomerCount }}</span>
            </button>
            <button
              v-if="invPendingApprovalCount > 0 || invoiceStatusFilter === 'PENDING_APPROVAL'"
              type="button"
              class="dx-filter-tab"
              :class="{ active: invoiceStatusFilter === 'PENDING_APPROVAL' }"
              @click="invoiceStatusFilter = invoiceStatusFilter === 'PENDING_APPROVAL' ? '' : 'PENDING_APPROVAL'"
            >
              <span class="dx-dot dot-amber"></span> Menunggu Bendahara <span class="dx-count">{{ invPendingApprovalCount }}</span>
            </button>
            <button
              v-if="invRejectedCount > 0 || invoiceStatusFilter === 'REJECTED'"
              type="button"
              class="dx-filter-tab"
              :class="{ active: invoiceStatusFilter === 'REJECTED' }"
              @click="invoiceStatusFilter = invoiceStatusFilter === 'REJECTED' ? '' : 'REJECTED'"
            >
              <span class="dx-dot dot-red"></span> Perlu Revisi <span class="dx-count">{{ invRejectedCount }}</span>
            </button>
            <button type="button" class="dx-filter-tab" :class="{ active: invoiceStatusFilter === 'OPEN' }" @click="invoiceStatusFilter = invoiceStatusFilter === 'OPEN' ? '' : 'OPEN'">
              <span class="dx-dot dot-blue"></span> Belum Lunas <span class="dx-count">{{ invOpenCount }}</span>
            </button>
            <button
              v-if="invPaidCount > 0 || invoiceStatusFilter === 'PAID'"
              type="button"
              class="dx-filter-tab"
              :class="{ active: invoiceStatusFilter === 'PAID' }"
              @click="invoiceStatusFilter = invoiceStatusFilter === 'PAID' ? '' : 'PAID'"
            >
              <span class="dx-dot dot-emerald"></span> Lunas <span class="dx-count">{{ invPaidCount }}</span>
            </button>
            <button
              v-if="invVoidCount > 0 || invoiceStatusFilter === 'VOID'"
              type="button"
              class="dx-filter-tab"
              :class="{ active: invoiceStatusFilter === 'VOID' }"
              @click="invoiceStatusFilter = invoiceStatusFilter === 'VOID' ? '' : 'VOID'"
            >
              <span class="dx-dot dot-red"></span> Hangus <span class="dx-count">{{ invVoidCount }}</span>
            </button>
          </div>
        </div>

        <div class="table-wrap">
          <table class="clean-table">
            <thead>
              <tr>
                <th>No. Invoice</th>
                <th>Pelanggan</th>
                <th class="col-num">Tagihan</th>
                <th>Status</th>
                <th class="col-num">Aksi</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="paginatedInvoices.length === 0">
                <td colspan="5" class="empty-cell">Tidak ada invoice yang cocok dengan filter saat ini.</td>
              </tr>
              <tr v-for="inv in paginatedInvoices" :key="inv.id" :class="{ 'row-void': inv.status === 'VOID' }">
                <td class="nowrap-cell">
                  <button type="button" class="doc-link-btn mono-code" title="Klik untuk meninjau rincian item &amp; pajak Invoice" @click="openReviewModal('INVOICE', inv)">
                    {{ inv.docNumber }}
                  </button>
                  <div class="cell-sub">
                    {{ formatStageLabel(inv.invoiceType) }}<template v-if="inv.taxScheme !== 'PB1_10' && inv.taxScheme !== 'BEBAS_PAJAK' && inv.taxScheme !== 'PPH21_5'"> · FP {{ inv.fakturPajakCode || '040' }}</template>
                  </div>
                </td>
                <td>
                  <div class="payer-line">
                    <strong class="payer-name-trim" :title="inv.customer?.name">{{ inv.customer?.name }}</strong>
                    <span class="unit-mini-tag">{{ $unit(inv.businessUnit) }}</span>
                  </div>
                  <div class="cell-sub desc-single" :title="inv.activityTitle || inv.lines?.[0]?.description">{{ inv.activityTitle || inv.lines?.[0]?.description }}</div>
                </td>
                <td class="col-num nowrap-cell">
                  <strong class="money" :class="inv.approvalStatus !== 'APPROVED' ? 'muted-money' : ''">{{ formatRupiah(inv.status === 'PAID' ? inv.totalAmount : inv.balanceDue) }}</strong>
                  <div v-if="Number(inv.paidAmount || 0) > 0 && inv.status !== 'PAID'" class="cell-sub">Total {{ formatRupiah(inv.totalAmount) }}</div>
                  <div v-else class="cell-sub">{{ getTaxSchemeShort(inv.taxScheme) }}</div>
                </td>
                <td class="nowrap-cell">
                  <template v-if="invoiceNeedsCustomerData(inv)">
                    <span class="tag-pill danger">Lengkapi Data Pelanggan</span>
                    <div class="cell-sub">Belum diserahkan ke Bendahara</div>
                  </template>
                  <template v-else>
                    <span
                      class="tag-pill"
                      :class="
                        inv.status === 'PAID'
                          ? 'ok'
                          : inv.status === 'ISSUED' || inv.status === 'PARTIALLY_PAID'
                            ? 'info'
                            : inv.status === 'PENDING_APPROVAL'
                              ? 'warn-soft'
                              : 'danger'
                      "
                    >
                      {{ formatInvoiceStatusLabel(inv.status) }}
                    </span>
                    <div v-if="inv.status === 'PENDING_APPROVAL'" class="cell-sub">
                      {{ (inv.reminderCount || 0) > 0 ? `Diingatkan ${inv.reminderCount}x` : 'Menunggu persetujuan Bendahara' }}
                    </div>
                    <div v-else-if="inv.status === 'REJECTED'" class="cell-sub desc-single" :title="inv.rejectionReason || 'Lihat catatan revisi'">{{ inv.rejectionReason || 'Lihat catatan revisi' }}</div>
                    <div v-else-if="inv.status !== 'VOID' && inv.status !== 'PAID'" class="cell-sub">
                      <span v-if="getDaysOverdue(inv) > 0 && inv.approvalStatus === 'APPROVED'" class="overdue-chip">Lewat {{ getDaysOverdue(inv) }} hr</span>
                      <template v-else>JT {{ formatDate(inv.dueDate) }}</template>
                    </div>
                  </template>
                </td>
                <td class="col-num nowrap-cell">
                  <div class="inline-actions calm-actions">
                    <!-- Paperclip Icon: Bukti Pendukung Invoice -->
                    <button
                      type="button"
                      class="row-ico-btn"
                      :class="{ 'has-proof': Boolean(inv.invoiceProof) }"
                      :title="inv.invoiceProof ? 'Lihat atau ganti dokumen pendukung (sudah terlampir)' : 'Unggah dokumen pendukung'"
                      @click="openProofModal(inv, 'INVOICE')"
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
                      <span v-if="inv.invoiceProof" class="ico-dot" aria-hidden="true"></span>
                    </button>

                    <!-- Approval / Bayar Contextual Actions -->
                    <template v-if="invoiceNeedsCustomerData(inv)">
                      <button
                        v-if="auth.hasPermission('revenue:create')"
                        type="button"
                        class="mini-action-btn approve-ok"
                        title="Lengkapi NPWP, PIC, kontak, dan alamat pelanggan Bisnis baru supaya invoice diserahkan ke Bendahara"
                        @click="openLengkapiPelanggan(inv, 'invoices')"
                      >
                        Lengkapi Data Pelanggan
                      </button>
                    </template>
                    <template v-else-if="inv.status !== 'VOID' && inv.approvalStatus === 'PENDING_APPROVAL'">
                      <button
                        v-if="!auth.hasPermission('payment:approve') && auth.hasPermission('revenue:create')"
                        type="button"
                        class="mini-action-btn soft"
                        :disabled="approvalBusyId === inv.id"
                        title="Kirim pengingat approval ke Bendahara"
                        @click="remindManager('INVOICE', inv)"
                      >
                        {{ (inv.reminderCount || 0) > 0 ? `Ingatkan (${inv.reminderCount})` : 'Ingatkan' }}
                      </button>
                      <template v-if="auth.hasPermission('payment:approve')">
                        <button
                          type="button"
                          class="mini-action-btn ghost"
                          title="Tinjau rincian item, pajak &amp; pengaju Invoice sebelum menyetujui"
                          @click="openReviewModal('INVOICE', inv)"
                        >
                          Tinjau
                        </button>
                        <button
                          type="button"
                          class="mini-action-btn approve-ok"
                          :disabled="approvalBusyId === inv.id"
                          title="Setujui Invoice &amp; aktifkan cetak"
                          @click="approveDocument('INVOICE', inv)"
                        >
                          Setujui
                        </button>
                        <button
                          type="button"
                          class="mini-action-btn ghost-danger"
                          :disabled="approvalBusyId === inv.id"
                          @click="openRejectModal('INVOICE', inv)"
                        >
                          Revisi
                        </button>
                      </template>
                    </template>
                    <template v-else-if="inv.status !== 'VOID' && inv.approvalStatus === 'REJECTED'">
                      <button
                        v-if="auth.hasPermission('revenue:create')"
                        type="button"
                        class="mini-action-btn soft"
                        @click="openResubmitModal('INVOICE', inv)"
                      >
                        Ajukan Ulang
                      </button>
                    </template>
                    <template v-else-if="['ISSUED', 'PARTIALLY_PAID'].includes(inv.status) && inv.approvalStatus === 'APPROVED'">
                      <button
                        v-if="!pendingDailyFor(inv) && auth.hasPermission('payment:create')"
                        type="button"
                        class="mini-action-btn soft"
                        @click="openPayModal(inv)"
                      >
                        Bayar
                      </button>
                    </template>

                    <!-- Jadwal pembayaran (DP / Termin / Pelunasan) -->
                    <button
                      v-if="inv.status !== 'VOID' && (inv.schedule || []).length"
                      type="button"
                      class="mini-action-btn soft"
                      title="Lihat atau ubah jadwal pembayaran"
                      @click="openScheduleModal(inv)"
                    >
                      Jadwal
                    </button>

                    <!-- Cetak Invoice -->
                    <button
                      v-if="inv.approvalStatus === 'APPROVED' && inv.status !== 'VOID'"
                      type="button"
                      class="mini-action-btn navy"
                      title="Cetak Invoice resmi"
                      @click="openPrintInvoice(inv)"
                    >
                      Cetak
                    </button>


                    <button
                      v-if="['ISSUED', 'REJECTED'].includes(inv.status) && Number(inv.paidAmount) === 0 && auth.hasPermission('revenue:create')"
                      type="button"
                      class="mini-action-btn ghost-danger"
                      @click="openVoidModal(inv)"
                    >
                      Hangus
                    </button>
                    <button
                      v-if="inv.status === 'VOID' && auth.hasPermission('revenue:create')"
                      type="button"
                      class="mini-action-btn soft"
                      @click="reissueInvoice(inv)"
                    >
                      Terbit Ulang
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <TablePagination
          v-model:page="invPage"
          v-model:pageSize="pageSize"
          :total-items="filteredInvoices.length"
          item-label="invoice"
        />
      </section>

      <!-- Multi-Invoice Contracts / Sales Orders -->
      <section v-if="filteredSalesOrders.length > 0" class="poital-card">
        <div class="card-head-row">
          <div>
            <h2 class="card-title">Kontrak &amp; Kegiatan Multi-Invoice</h2>
            <span class="card-sub">Terbitkan invoice DP / Termin / Pelunasan / Sewa Tambahan dari induk kegiatan yang sama</span>
          </div>
        </div>
        <div class="table-wrap">
          <table class="clean-table">
            <thead>
              <tr>
                <th style="width: 42px;">#</th>
                <th>No. Kontrak</th>
                <th>Pelanggan &amp; Unit</th>
                <th class="col-num">Nilai Kontrak</th>
                <th class="col-num">Invoice Terbit</th>
                <th class="col-num">Aksi</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(so, idx) in paginatedSalesOrders" :key="so.id">
                <td class="row-num-cell">{{ (soPage - 1) * pageSize + idx + 1 }}</td>
                <td class="mono-code">{{ so.docNumber }}</td>
                <td>
                  <strong>{{ so.customer?.name }}</strong>
                  <span class="unit-mini-tag">{{ $unit(so.businessUnit) }}</span>
                </td>
                <td class="col-num money">{{ formatRupiah(so.totalAmount) }}</td>
                <td class="col-num">{{ so.customerInvoices?.length || 0 }} faktur</td>
                <td class="col-num">
                  <button
                    v-if="auth.hasPermission('revenue:create')"
                    type="button"
                    class="mini-action-btn"
                    @click="openCreateInvoice(so)"
                  >
                    + Invoice Termin / Tambahan
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <TablePagination
          v-model:page="soPage"
          v-model:pageSize="pageSize"
          :total-items="filteredSalesOrders.length"
          item-label="kontrak"
        />
      </section>
    </div>

    <!-- ==================== TAB 3: DAFTAR KWITANSI RESMI (KU-001 & KU-UM) ==================== -->
    <section v-else-if="activeTab === 'kwitansi'" class="poital-card table-card-flush">
      <div class="dropx-card-head">
        <div class="dropx-filter-row">
          <div class="dropx-toolbar-left">
            <div class="dropx-search-box">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
              <input
                v-model="searchQuery"
                type="search"
                class="dropx-search-input"
                placeholder="Cari nomor kuitansi, pembayar, kegiatan..."
              />
            </div>

            <select v-if="!isUnitScopedUser" v-model="selectedUnitId" class="pill-select compact" aria-label="Filter Unit Bisnis">
              <option value="">Semua Unit</option>
              <option v-for="u in operationalUnits" :key="u.id" :value="u.id">
                {{ $unit(u) }}
              </option>
            </select>

            <select v-model="kwCategoryFilter" class="pill-select compact" aria-label="Filter Jenis Kuitansi">
              <option value="">Semua Jenis</option>
              <option value="PELUNASAN">Pelunasan ({{ kwitansiStats.pelunasan }})</option>
              <option value="UANG_MUKA">DP ({{ kwitansiStats.dp }})</option>
              <option value="TERMIN">Termin ({{ kwitansiStats.termin }})</option>
            </select>
          </div>

          <div class="dropx-toolbar-right">
            <button
              v-if="kwCategoryFilter || kwStatusFilter || searchQuery || selectedUnitId"
              type="button"
              class="pill-btn-soft"
              @click="kwCategoryFilter = ''; kwStatusFilter = ''; searchQuery = ''; selectedUnitId = ''"
            >
              Reset
            </button>
            <button type="button" class="pill-btn-soft" @click="exportMonthlyExcel">
              Ekspor Excel
            </button>
          </div>
        </div>

        <div class="dropx-pill-row" role="group" aria-label="Filter Status Kuitansi">
          <button
            type="button"
            class="dx-filter-tab"
            :class="{ active: !kwStatusFilter }"
            @click="kwStatusFilter = ''"
          >
            Semua <span class="dx-count">{{ kwitansiStats.all }}</span>
          </button>
          <button
            type="button"
            class="dx-filter-tab"
            :class="{ active: kwStatusFilter === 'APPROVED' }"
            @click="kwStatusFilter = kwStatusFilter === 'APPROVED' ? '' : 'APPROVED'"
          >
            <span class="dx-dot dot-emerald"></span> Siap Cetak <span class="dx-count">{{ kwitansiStats.approved }}</span>
          </button>
          <button
            v-if="kwitansiStats.waitCustomer > 0 || kwStatusFilter === 'WAIT_CUSTOMER'"
            type="button"
            class="dx-filter-tab"
            :class="{ active: kwStatusFilter === 'WAIT_CUSTOMER' }"
            @click="kwStatusFilter = kwStatusFilter === 'WAIT_CUSTOMER' ? '' : 'WAIT_CUSTOMER'"
          >
            <span class="dx-dot dot-red"></span> Lengkapi Data Pelanggan <span class="dx-count">{{ kwitansiStats.waitCustomer }}</span>
          </button>
          <button
            type="button"
            class="dx-filter-tab"
            :class="{ active: kwStatusFilter === 'PENDING_APPROVAL' }"
            @click="kwStatusFilter = kwStatusFilter === 'PENDING_APPROVAL' ? '' : 'PENDING_APPROVAL'"
          >
            <span class="dx-dot dot-amber"></span> Menunggu Bendahara <span class="dx-count">{{ kwitansiStats.pending }}</span>
          </button>
          <button
            v-if="kwitansiStats.rejected > 0 || kwStatusFilter === 'REJECTED'"
            type="button"
            class="dx-filter-tab"
            :class="{ active: kwStatusFilter === 'REJECTED' }"
            @click="kwStatusFilter = kwStatusFilter === 'REJECTED' ? '' : 'REJECTED'"
          >
            <span class="dx-dot dot-red"></span> Perlu Revisi <span class="dx-count">{{ kwitansiStats.rejected }}</span>
          </button>
        </div>
      </div>

      <div class="table-wrap">
        <table class="clean-table">
          <thead>
            <tr>
              <th>No. Kuitansi</th>
              <th>Jenis</th>
              <th>Pembayar</th>
              <th class="col-num">Nominal</th>
              <th>Status</th>
              <th class="col-num">Aksi</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="paginatedKwitansiRows.length === 0">
              <td colspan="6" class="empty-cell">
                Belum ada Kuitansi resmi pada periode ini. Klik "+ Buat Kuitansi" untuk menerbitkan dari Buku Harian atau membuat baru.
              </td>
            </tr>
            <tr v-for="item in paginatedKwitansiRows" :key="item.uid" :class="{ 'row-void': item.status === 'VOID' }">
              <td class="nowrap-cell">
                <button type="button" class="doc-link-btn mono-code" title="Klik untuk melihat detail Kuitansi &amp; COA" @click="openReviewModal('PAYMENT', item.raw)">
                  {{ item.primaryDocNo }}
                </button>
                <div class="cell-sub">
                  {{ formatDate(item.dateDisplay) }} · {{ formatMethodLabel(item.method) }}
                </div>
                <div v-if="item.bhNumber" class="cell-sub">Dari {{ item.bhNumber }}<template v-if="item.invoiceDocNo"> · {{ item.invoiceDocNo }}</template></div>
              </td>
              <td class="nowrap-cell">
                <span class="tag-pill" :class="kwitansiKindClass(item)">
                  {{ kwitansiKindLabel(item) }}
                </span>
                <div v-if="item.installmentLabel && item.installmentLabel.toLowerCase().startsWith('termin ')" class="cell-sub">
                  {{ item.installmentLabel }}
                </div>
              </td>
              <td>
                <div class="payer-line">
                  <strong class="payer-name-trim" :title="item.payerName">{{ item.payerName }}</strong>
                  <span class="unit-mini-tag">{{ $unit(item.unitCode) }}</span>
                </div>
                <div class="cell-sub desc-single" :title="formatActivitySub(item.activityTitle, item.rincianLabel)">
                  {{ formatActivitySub(item.activityTitle, item.rincianLabel) }}
                </div>
              </td>
              <td class="col-num nowrap-cell">
                <strong class="money" :class="item.approvalStatus === 'APPROVED' && item.status === 'CONFIRMED' ? 'text-pos' : ''">{{ formatRupiah(item.amount) }}</strong>
                <div class="cell-sub">{{ getTaxSchemeShort(item.taxScheme) }}</div>
              </td>
              <td class="nowrap-cell">
                <template v-if="item.status === 'VOID'">
                  <span class="tag-pill danger">Dibatalkan</span>
                  <div class="cell-sub">{{ item.voidReason || 'Dibatalkan' }}</div>
                </template>
                <template v-else-if="kwitansiNeedsCustomerData(item.raw)">
                  <span class="tag-pill danger">Lengkapi Data Pelanggan</span>
                  <div class="cell-sub">Belum diserahkan ke Bendahara</div>
                </template>
                <template v-else-if="item.approvalStatus === 'PENDING_APPROVAL'">
                  <span class="tag-pill warn-soft">Menunggu Bendahara</span>
                  <div class="cell-sub">
                    {{ item.reminderCount > 0 ? `Diingatkan ${item.reminderCount}x` : 'Menunggu persetujuan Bendahara' }}
                  </div>
                </template>
                <template v-else-if="item.approvalStatus === 'REJECTED'">
                  <span class="tag-pill danger">Perlu Revisi</span>
                  <div class="cell-sub desc-single" :title="item.rejectionReason || 'Lihat catatan revisi'">{{ item.rejectionReason || 'Lihat catatan revisi' }}</div>
                </template>
                <template v-else>
                  <span class="tag-pill ok">Siap Cetak</span>
                  <div class="cell-sub">
                    {{ item.receiptType === 'KUITANSI_UM' || item.stageLabel === 'UANG_MUKA' ? 'Format KU-UM' : 'Format KU-001' }}
                  </div>
                </template>
              </td>
              <td class="col-num nowrap-cell">
                <div class="inline-actions calm-actions">
                  <button
                    type="button"
                    class="row-ico-btn"
                    :class="{ 'has-proof': Boolean(item.raw.paymentProof) }"
                    :title="item.raw.paymentProof ? 'Lihat atau ganti bukti transfer' : 'Unggah bukti transfer'"
                    @click="item.raw.revenueType ? openDailyRevenueModal(item.raw.id) : openProofModal(item.raw, 'PAYMENT')"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
                    <span v-if="item.raw.paymentProof" class="ico-dot" aria-hidden="true"></span>
                  </button>

                  <template v-if="item.status !== 'VOID' && item.approvalStatus === 'DRAFT'">
                    <button
                      type="button"
                      class="mini-action-btn soft"
                      title="Lengkapi rincian dan bukti per sumber, lalu kirim"
                      @click="openDailyRevenueModal(item.raw.id)"
                    >
                      {{ auth.hasPermission('revenue:submit') ? 'Lengkapi dan Kirim' : 'Lihat Draft' }}
                    </button>
                  </template>
                  <template v-else-if="kwitansiNeedsCustomerData(item.raw)">
                    <button
                      v-if="(item.raw.invoiceCustomerId || item.raw.customerId) && auth.hasPermission('revenue:create')"
                      type="button"
                      class="mini-action-btn approve-ok"
                      title="Lengkapi NPWP, PIC, kontak, dan alamat pelanggan Bisnis baru agar kuitansi diserahkan ke Bendahara"
                      @click="openLengkapiPelanggan(item.raw, 'kwitansi')"
                    >
                      Lengkapi Data Pelanggan
                    </button>
                  </template>
                  <template v-else-if="item.status !== 'VOID' && item.approvalStatus === 'PENDING_APPROVAL'">
                    <button
                      v-if="!auth.hasPermission('payment:approve') && auth.hasPermission('payment:create')"
                      type="button"
                      class="mini-action-btn soft"
                      :disabled="approvalBusyId === item.raw.id"
                      @click="remindManager('PAYMENT', item.raw)"
                    >
                      {{ item.reminderCount > 0 ? `Ingatkan (${item.reminderCount})` : 'Ingatkan' }}
                    </button>
                    <template v-if="auth.hasPermission('payment:approve')">
                      <button type="button" class="mini-action-btn ghost" @click="openReviewModal('PAYMENT', item.raw)">Tinjau</button>
                      <button
                        type="button"
                        class="mini-action-btn approve-ok"
                        :disabled="approvalBusyId === item.raw.id"
                        @click="approveDocument('PAYMENT', item.raw)"
                      >
                        Setujui
                      </button>
                      <button
                        type="button"
                        class="mini-action-btn ghost-danger"
                        :disabled="approvalBusyId === item.raw.id"
                        @click="openRejectModal('PAYMENT', item.raw)"
                      >
                        Revisi
                      </button>
                    </template>
                  </template>
                  <template v-else-if="item.status !== 'VOID' && item.approvalStatus === 'REJECTED'">
                    <button v-if="auth.hasPermission('payment:create')" type="button" class="mini-action-btn soft" @click="openResubmitModal('PAYMENT', item.raw)">Ajukan Ulang</button>
                  </template>

                  <button
                    v-if="item.approvalStatus === 'APPROVED' && item.status !== 'VOID'"
                    type="button"
                    class="mini-action-btn navy"
                    title="Cetak Kuitansi resmi"
                    @click="openPrintReceipt(item.raw)"
                  >
                    Cetak
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <TablePagination
        v-model:page="kwPage"
        v-model:pageSize="pageSize"
        :total-items="visibleKwitansiRows.length"
        item-label="kwitansi"
      />
    </section>

    <!-- ==================== MODAL 1: INPUT BUKU HARIAN / BUAT INVOICE / BUAT KWITANSI (100% AUTO-FIT) ==================== -->
    <PendapatanHarianModal
      :open="dailyModalOpen"
      :entry-id="dailyEntryId"
      @close="dailyModalOpen = false"
      @saved="onDailyRevenueSaved"
    />

    <ModalDialog
      :open="entryModalOpen"
      :title="entryMode === 'INVOICE' ? 'Buat Invoice Baru' : entryMode === 'KWITANSI' ? 'Buat Kuitansi Baru' : 'Input Buku Harian'"
      maxWidth="980px"
      @close="entryModalOpen = false"
    >
      <AlertBanner
        v-if="modalErrorMsg"
        variant="danger"
        title="Gagal Menyimpan"
        :message="modalErrorMsg"
        style="margin-bottom: 12px;"
        @dismiss="modalErrorMsg = ''"
      />

      <!-- MODE A: BUAT INVOICE -->
      <form v-if="entryMode === 'INVOICE'" class="clean-form" novalidate @submit.prevent="submitCreateInvoiceOnce" :class="{ 'form-busy': formBusy }">
        <div class="form-req-legend">
          <span><span class="req-star">*</span> Wajib diisi</span>
          <span class="legend-dot">&middot;</span>
          <span>Pajak, COA, dan Nomor Invoice diproses otomatis dari Master Tarif &amp; Pelanggan</span>
        </div>

        <div class="form-3col">
          <div class="field">
            <label>Unit Bisnis <span v-if="!invoiceUnitLocked" class="req-star">*</span></label>
            <input
              v-if="invoiceUnitLocked"
              type="text"
              class="input input-locked"
              :value="invoiceUnitLabel"
              disabled
              aria-label="Unit bisnis"
              title="Unit bisnis mengikuti akun atau Buku Harian dan tidak bisa diganti"
            />
            <select v-else v-model="invoiceForm.businessUnitId" class="input" required @change="handleInvoiceUnitChange">
              <option v-for="u in operationalUnits" :key="u.id" :value="u.id">{{ formatShortUnitLabel(u) }}</option>
            </select>
          </div>
          <div class="field">
            <label>
              Pelanggan <span class="req-star">*</span>
              <button
                type="button"
                class="link-mini-btn"
                @click="setInvoiceCustomerMode(invoiceForm.customerMode === 'MANUAL' ? 'MASTER' : 'MANUAL')"
              >
                {{ invoiceForm.customerMode === 'MANUAL' ? 'Pilih dari master' : 'Ketik manual' }}
              </button>
            </label>
            <div v-if="invoiceForm.customerMode === 'MANUAL'" class="manual-customer">
              <input
                v-model="invoiceForm.newCustomerName"
                type="text"
                class="input"
                maxlength="200"
                placeholder="Nama pelanggan yang belum tercatat"
              />
              <CustomerKindSelect
                v-model="invoiceForm.newCustomerKind"
                placeholder="Kategori"
                class="poital-pv-select"
                @change="handleManualCustomerTypeChange"
              />
            </div>
            <Select
              v-else
              v-model="invoiceForm.customerId"
              :options="invoiceCustomerOptions"
              optionLabel="optionLabel"
              optionValue="id"
              filter
              filterPlaceholder="Cari nama pelanggan / instansi..."
              emptyFilterMessage="Pelanggan tidak ditemukan"
              placeholder="Pilih pelanggan..."
              class="poital-pv-select"
              @update:model-value="handleInvoiceCustomerChange"
            />
          </div>
          <div class="field">
            <label>Jenis Tagihan <span class="req-star">*</span></label>
            <input type="text" class="input" value="Pelunasan" readonly disabled title="Invoice selalu berjenis Pelunasan; DP dan termin diatur di Jadwal Pembayaran" />
          </div>
        </div>

        <div class="form-2col">
          <div class="field">
            <label>Nama Kegiatan / Kontrak <span class="req-star">*</span></label>
            <input v-model="invoiceForm.activityTitle" type="text" class="input" placeholder="Contoh: Pernikahan UTCC / Promise Termin 2 / Batch Tutor UT" required />
          </div>
          <div class="field">
            <label>Tanggal Kegiatan <span class="opt-tag">Opsional</span></label>
            <input v-model="invoiceForm.activityDate" type="date" class="input" />
          </div>
        </div>

        <!-- Line Items (Baris 1: Layanan + Uraian, Baris 2: Jumlah | Satuan x Jumlah | Satuan, Baris 3: Harga Satuan + Subtotal) -->
        <div class="lines-box">
          <div class="lines-head">
            <strong>Rincian Item Tagihan (Jumlah &times; Jumlah &times; Harga)</strong>
            <button type="button" class="pill-btn-outline" @click="addInvoiceLine">+ Tambah Baris</button>
          </div>
          <div v-for="(line, idx) in invoiceForm.lines" :key="idx" class="line-item-card">
            <div class="line-card-top" :class="{ 'has-del': invoiceForm.lines.length > 1 }">
              <div class="field">
                <label>Layanan Master Tarif <span class="req-star">*</span></label>
                <input
                  v-if="invoiceAdhoc"
                  type="text"
                  class="input"
                  value="Adhoc · di luar DRAUK"
                  disabled
                  title="Buku Harian adhoc: layanan tidak ada di Tarif Layanan. COA dan skema pajak mengikuti Buku Harian."
                />
                <Select
                  v-else
                  v-model="line.productServiceId"
                  :options="invoiceCatalogOptions"
                  optionLabel="optionLabel"
                  optionValue="id"
                  filter
                  filterPlaceholder="Ketik nama layanan..."
                  emptyFilterMessage="Layanan tidak ditemukan"
                  emptyMessage="Belum ada layanan untuk unit ini"
                  placeholder="Pilih layanan dari Master Tarif..."
                  class="poital-pv-select"
                  @update:model-value="(val) => handleInvoiceLineProductChange(idx, val)"
                />
              </div>
              <div class="field">
                <label>Uraian Item <span class="req-star">*</span></label>
                <input v-model="line.description" type="text" class="input" placeholder="Uraian tagihan pada dokumen" required />
              </div>
              <button
                v-if="invoiceForm.lines.length > 1"
                type="button"
                class="mini-action-btn danger line-del-btn"
                title="Hapus baris"
                @click="removeInvoiceLine(idx)"
              >
                &times;
              </button>
            </div>
            <div class="line-card-bottom">
              <div class="field">
                <label>Jumlah <span class="req-star">*</span></label>
                <input v-model.number="line.quantity" type="number" step="1" min="1" inputmode="numeric" class="input" placeholder="1" required />
              </div>
              <div class="field">
                <label>Satuan <span class="req-star">*</span></label>
                <input
                  v-model="line.quantityUnit"
                  type="text"
                  class="input"
                  maxlength="80"
                  placeholder="Peserta / Paket"
                  title="Satuan pertama, maksimal 5 kata"
                  required
                />
              </div>
              <div class="field">
                <label>Jumlah</label>
                <input
                  :value="line.duration ?? ''"
                  type="number"
                  step="1"
                  min="1"
                  inputmode="numeric"
                  class="input"
                  placeholder="1"
                  title="Jumlah kedua, mis. hari / malam / sesi"
                  @input="(e) => { const raw = (e.target as HTMLInputElement).value.trim(); line.duration = raw === '' ? null : Number(raw); }"
                />
              </div>
              <div class="field">
                <label>Satuan</label>
                <input
                  v-model="line.durationUnit"
                  type="text"
                  class="input"
                  maxlength="80"
                  placeholder="Hari / Malam"
                  title="Satuan kedua, maksimal 5 kata"
                />
              </div>
              <div class="field">
                <label>Harga Satuan <span class="req-star">*</span></label>
                <CurrencyInput v-model="line.unitPrice" :min="0" placeholder="0" required />
              </div>
              <div class="field line-sub-col">
                <label>Subtotal</label>
                <div class="line-sub-val money">
                  {{ formatRupiah(Math.round(Number(line.quantity || 0) * lineEffectiveDuration(line) * Number(line.unitPrice || 0))) }}
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Clean 2-Column Bottom Section: Left = Term/Discount + Optional Details, Right = Financial Receipt Summary -->
        <div class="bh-bottom-split">
          <div class="bh-left-col">
            <!-- Bukti invoice: wajib saat Lengkapi Invoice, langsung tersimpan sebagai dokumen invoice di menu Invoice -->
            <label v-if="!invoiceProofDataUrl" class="bh-upload-drop" :class="{ 'is-required': Boolean(linkDailyRevenueId) }">
              <span class="bh-upload-ico" aria-hidden="true">
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
              </span>
              <span class="bh-upload-copy">
                <strong>
                  Bukti Invoice
                  <span v-if="linkDailyRevenueId" class="req-star">*</span>
                  <span v-else class="opt-tag">Opsional</span>
                </strong>
                <span>Klik untuk unggah JPG, PNG, WebP, atau PDF (maks 4 MB)</span>
              </span>
              <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" style="display: none;" @change="handleInvoiceProofChange" />
            </label>
            <div v-else class="bh-upload-filled">
              <img v-if="invoiceProofDataUrl.startsWith('data:image/')" :src="invoiceProofDataUrl" alt="Pratinjau bukti invoice" class="proof-thumb" />
              <span v-else class="tag-pill info">PDF</span>
              <div class="bh-file-meta">
                <strong class="proof-file-name">{{ invoiceProofFileName }}</strong>
                <span>Bukti invoice terlampir</span>
              </div>
              <div class="bh-file-acts">
                <label class="mini-action-btn soft" style="cursor: pointer;">
                  Ganti
                  <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" style="display: none;" @change="handleInvoiceProofChange" />
                </label>
                <button type="button" class="mini-action-btn danger" @click="invoiceProofDataUrl = ''; invoiceProofFileName = ''">Hapus</button>
              </div>
            </div>

            <div :class="invoiceForm.invoiceType === 'UANG_MUKA' ? 'inline-3' : 'inline-2'">
              <div v-if="invoiceForm.invoiceType === 'UANG_MUKA'" class="field">
                <label>DP (%) <span class="opt-tag">Opsional</span></label>
                <input
                  v-model.number="invoiceForm.dpPercent"
                  type="number"
                  min="0"
                  max="100"
                  class="input"
                  placeholder="20"
                  title="Persentase Uang Muka (mis. 20 untuk 20%, 0 untuk nominal penuh)"
                />
              </div>
              <div class="field">
                <label>Diskon (%) <span class="opt-tag">Opsional</span></label>
                <input v-model.number="invoiceForm.discountPercent" type="number" min="0" max="100" class="input" placeholder="0" />
              </div>
              <div class="field">
                <label>Jatuh Tempo (Hari) <span class="req-star">*</span></label>
                <input v-model.number="invoiceForm.dueInDays" type="number" min="0" max="365" class="input" placeholder="14" />
              </div>
            </div>

          </div>

          <aside class="bh-receipt-card" aria-label="Ringkasan Tagihan Otomatis">
            <div class="bh-receipt-head">
              <span class="bh-receipt-title">Ringkasan Tagihan</span>
              <span class="tag-pill" :class="invoiceHasCatalogProduct ? 'ok' : 'muted'">
                {{ invoiceHasCatalogProduct ? invoiceAutoTaxSummary.schemeLabel : 'Pilih layanan' }}
              </span>
            </div>

            <div class="bh-receipt-rows">
              <div class="bh-r-row">
                <span>Nilai Jual / DPP</span>
                <strong class="money">{{ formatRupiah(invoiceTaxPreview.dppPb1 > 0 ? invoiceTaxPreview.dppPb1 : invoiceTaxPreview.nilaiJual) }}</strong>
              </div>
              <div v-if="invoiceTaxPreview.ppn > 0" class="bh-r-row">
                <span>PPN 12%</span>
                <strong class="money">{{ formatRupiah(invoiceTaxPreview.ppn) }}</strong>
              </div>
              <div v-if="invoiceTaxPreview.pb1 > 0" class="bh-r-row">
                <span>PB1 10%</span>
                <strong class="money">{{ formatRupiah(invoiceTaxPreview.pb1) }}</strong>
              </div>
              <div v-if="invoiceTaxPreview.pph42 > 0" class="bh-r-row">
                <span>PPh 4(2) 10%</span>
                <strong class="money">{{ formatRupiah(invoiceTaxPreview.pph42) }}</strong>
              </div>
              <div v-if="invoiceTaxPreview.pph23 > 0" class="bh-r-row">
                <span>PPh 23 (2%)</span>
                <strong class="money">{{ formatRupiah(invoiceTaxPreview.pph23) }}</strong>
              </div>
              <div v-if="invoiceTaxPreview.pph23Rate15 > 0" class="bh-r-row">
                <span>PPh 23 (15%)</span>
                <strong class="money">{{ formatRupiah(invoiceTaxPreview.pph23Rate15) }}</strong>
              </div>
              <div v-if="invoiceTaxPreview.pph21 > 0" class="bh-r-row">
                <span>PPh 21 (5%)</span>
                <strong class="money">{{ formatRupiah(invoiceTaxPreview.pph21) }}</strong>
              </div>
              <div v-if="invoiceHasCatalogProduct && invoiceForm.taxScheme === 'BEBAS_PAJAK'" class="bh-r-row">
                <span>Pajak</span>
                <strong class="money">Bebas Pajak (Rp 0)</strong>
              </div>
              <div v-if="invoiceTaxPreview.rounding !== 0" class="bh-r-row" title="Hitung mundur tidak bisa pas karena pembulatan pajak per rupiah; selisihnya ikut ke pendapatan.">
                <span>Pembulatan</span>
                <strong class="money">{{ formatRupiah(invoiceTaxPreview.rounding) }}</strong>
              </div>
            </div>

            <div class="bh-receipt-total">
              <span>Tagihan Neto Klien</span>
              <strong class="money">{{ formatRupiah(invoiceTaxPreview.netReceivable) }}</strong>
            </div>
            <p v-if="invoiceBhMismatch" class="bh-compare-warn" role="alert">
              Tagihan neto berbeda {{ formatRupiah(Math.abs(invoiceTaxPreview.netReceivable - invoiceReceivedTarget)) }} dari nominal Buku Harian
              {{ formatRupiah(invoiceReceivedTarget) }} dan akan menjadi selisih saat rekonsiliasi.
            </p>

            <div class="bh-receipt-foot">
              <span>{{ invoiceHasCatalogProduct ? formatTaxFootNote(invoiceForm.taxScheme, invoiceForm.taxCollectorProfile) : 'Profil pajak otomatis' }}</span>
              <span>&middot;</span>
              <span class="mono-sub">COA {{ invoiceHasCatalogProduct ? invoiceAutoTaxSummary.coaCode : '-' }}</span>
              <span>&middot;</span>
              <span>Bank Mandiri</span>
            </div>
          </aside>
        </div>

        <button type="button" class="bh-extra-link" @click="showInvoiceExtraDetails = !showInvoiceExtraDetails">
          <svg
            class="bh-chev"
            :class="{ open: showInvoiceExtraDetails }"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <polyline points="9 18 15 12 9 6" />
          </svg>
          <span>{{ showInvoiceExtraDetails ? 'Tutup detail opsional' : 'Tambah detail opsional (PIC kegiatan, catatan khusus)' }}</span>
        </button>
        <div v-if="showInvoiceExtraDetails" class="extra-accordion-panel extra-2col">
          <div class="field">
            <label>Nama PIC Kegiatan <span class="opt-tag">Opsional</span></label>
            <input v-model="invoiceForm.picName" type="text" class="input" placeholder="Contoh: Rina / Tim MICE" />
          </div>
          <div class="field">
            <label>Catatan Klausul Khusus <span class="opt-tag">Opsional</span></label>
            <input v-model="invoiceForm.notes" type="text" class="input" placeholder="Otomatis terisi klausul pajak sesuai profil klien..." />
          </div>
        </div>

        <ScheduleEditor
          v-if="invoiceScheduleStage !== 'PELUNASAN'"
          v-model="invoiceSchedule"
          :total="invoiceTaxPreview.netReceivable"
          :required-stage="invoiceScheduleStage"
          :bh-amount="invoiceScheduleBhAmount"
        />
        <div v-else class="cell-sub">
          Buku Harian ini berjenis Pelunasan: invoice dibayar lunas sekali sebesar total tagihan.
        </div>

        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="entryModalOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy">Simpan &amp; Buat Invoice</button>
        </div>
      </form>

      <!-- MODE B: INPUT BUKU HARIAN (CLEAN REQUIRED/OPTIONAL HIERARCHY + 2-COL SUMMARY/UPLOAD) -->
      <form v-else class="clean-form" @submit.prevent="submitDirectReceiptOnce" :class="{ 'form-busy': formBusy }">
        <div class="form-req-legend">
          <span><span class="req-star">*</span> Wajib diisi</span>
          <span class="legend-dot">&middot;</span>
          <span>Pajak, COA, dan Kuitansi diproses otomatis oleh sistem</span>
        </div>

        <!-- Baris 1: Unit Bisnis (Wajib) & Layanan Katalog (Wajib) -->
        <div class="form-2col">
          <div class="field">
            <label>Unit Bisnis <span class="req-star">*</span></label>
            <select v-model="directForm.businessUnitId" class="input" required @change="handleDirectUnitChange">
              <option v-for="u in operationalUnits" :key="u.id" :value="u.id">{{ formatShortUnitLabel(u) }}</option>
            </select>
          </div>
          <div class="field">
            <label>Layanan Master Tarif <span class="req-star">*</span></label>
            <Select
              v-model="directForm.productServiceId"
              :options="directCatalogOptions"
              optionLabel="optionLabel"
              optionValue="id"
              filter
              filterPlaceholder="Ketik nama layanan..."
              emptyFilterMessage="Layanan tidak ditemukan"
              emptyMessage="Belum ada layanan untuk unit ini"
              placeholder="Pilih layanan dari Master Tarif..."
              class="poital-pv-select"
              @update:model-value="handleDirectProductChange"
            />
          </div>
        </div>

        <!-- Baris 2: Pelanggan (Wajib) & Nama Pembayar / Keterangan (Wajib) -->
        <div class="form-2col">
          <div class="field">
            <label>Pelanggan <span class="req-star">*</span></label>
            <Select
              v-model="directPayerSelection"
              :options="directCustomerOptions"
              optionLabel="optionLabel"
              optionValue="id"
              filter
              filterPlaceholder="Cari nama pelanggan / instansi..."
              emptyFilterMessage="Pelanggan tidak ditemukan"
              class="poital-pv-select"
              @update:model-value="handleDirectCustomerSelect"
            />
          </div>
          <div v-if="directPayerSelection === '__WALKIN__'" class="field">
            <label>Nama Pembayar <span class="req-star">*</span></label>
            <input
              v-model="directForm.payerName"
              type="text"
              class="input"
              placeholder="Contoh: Budi Santoso / Tamu Wisma / Pasien Poli"
              required
            />
          </div>
          <div v-else class="field">
            <label>Keterangan / Kegiatan <span class="req-star">*</span></label>
            <input
              v-model="directForm.activityTitle"
              type="text"
              class="input"
              placeholder="Contoh: Sewa Ruang Sidang / Pelatihan / Maintenance"
              required
            />
          </div>
        </div>

        <div v-if="directPayerSelection === '__WALKIN__' || isDirectUnitKlinik" :class="directPayerSelection === '__WALKIN__' && isDirectUnitKlinik ? 'form-2col' : ''">
          <div v-if="directPayerSelection === '__WALKIN__'" class="field">
            <label>Keterangan / Kegiatan <span class="req-star">*</span></label>
            <input
              v-model="directForm.activityTitle"
              type="text"
              class="input"
              placeholder="Contoh: Menginap Wisma 2 Malam / Pemeriksaan Poli Umum / Pelatihan"
              required
            />
          </div>
          <div v-if="isDirectUnitKlinik" class="field">
            <label>No. Nota Aplikasi Poliklinik <span class="opt-tag">Opsional</span></label>
            <input v-model="directForm.externalInvoiceNo" type="text" class="input" placeholder="Contoh: INV-0038868 (dari sistem klinik)" />
          </div>
        </div>

        <!-- Baris 3: Nominal, Tanggal, Metode Bayar (+ Kategori Kuitansi inline pada mode Buat Kuitansi) -->
        <div :class="entryMode === 'KWITANSI' ? 'form-4col' : 'form-3col'">
          <div class="field">
            <label>
              Nominal Masuk (IDR) <span class="req-star">*</span>
              <span v-if="directUnitPrice > 0" class="opt-tag">
                Tarif: {{ formatRupiah(directUnitPrice) }}
              </span>
            </label>
            <CurrencyInput v-model="directForm.grossAmount" :min="1" required />
          </div>
          <div class="field">
            <label>Tanggal Terima <span class="req-star">*</span></label>
            <input v-model="directForm.paymentDate" type="date" class="input" required />
          </div>
          <div class="field">
            <label>Metode Pembayaran <span class="req-star">*</span></label>
            <select v-model="directForm.method" class="input">
              <option v-for="m in PAYMENT_METHODS" :key="m.value" :value="m.value">{{ m.label }}</option>
            </select>
          </div>
          <div v-if="entryMode === 'KWITANSI'" class="field">
            <label>Kategori Kuitansi <span class="req-star">*</span></label>
            <select v-model="directForm.paymentStage" class="input" @change="handleDirectStageChange">
              <option value="PELUNASAN">Pelunasan</option>
              <option value="UANG_MUKA">Uang Muka (DP)</option>
            </select>
          </div>
        </div>

        <!-- Clean 2-Column Bottom Section: Left = Lampiran & Opsi, Right = Receipt Summary -->
        <div class="bh-bottom-split">
          <div class="bh-left-col">
            <label v-if="!directProofDataUrl" class="bh-upload-drop">
              <span class="bh-upload-ico" aria-hidden="true">
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
              </span>
              <span class="bh-upload-copy">
                <strong>Bukti Transfer <span class="opt-tag">Opsional</span></strong>
                <span>Klik untuk unggah JPG, PNG, WebP, atau PDF (maks 4 MB)</span>
              </span>
              <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" style="display: none;" @change="handleDirectProofChange" />
            </label>

            <div v-else class="bh-upload-filled">
              <img v-if="directProofDataUrl.startsWith('data:image/')" :src="directProofDataUrl" alt="Pratinjau bukti bayar" class="proof-thumb" />
              <span v-else class="tag-pill info">PDF</span>
              <div class="bh-file-meta">
                <strong class="proof-file-name">{{ directProofFileName }}</strong>
                <span>Bukti terlampir</span>
              </div>
              <div class="bh-file-acts">
                <label class="mini-action-btn soft" style="cursor: pointer;">
                  Ganti
                  <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" style="display: none;" @change="handleDirectProofChange" />
                </label>
                <button type="button" class="mini-action-btn danger" @click="directProofDataUrl = ''; directProofFileName = ''">Hapus</button>
              </div>
            </div>

            <button type="button" class="bh-extra-link" @click="showDirectExtraDetails = !showDirectExtraDetails">
              <svg
                class="bh-chev"
                :class="{ open: showDirectExtraDetails }"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <polyline points="9 18 15 12 9 6" />
              </svg>
              <span>{{ showDirectExtraDetails ? 'Tutup detail opsional' : 'Tambah detail opsional (NPWP, alamat, PIC, lebih bayar)' }}</span>
              <span v-if="directExtraFilledCount > 0" class="bh-extra-count">{{ directExtraFilledCount }} terisi</span>
            </button>
          </div>

          <aside class="bh-receipt-card" aria-label="Ringkasan Perhitungan Otomatis">
            <div class="bh-receipt-head">
              <span class="bh-receipt-title">Ringkasan Otomatis</span>
              <span class="tag-pill" :class="directForm.productServiceId ? 'ok' : 'muted'">
                {{ directForm.productServiceId ? directAutoTaxSummary.schemeLabel : 'Pilih layanan' }}
              </span>
            </div>

            <div class="bh-receipt-rows">
              <div class="bh-r-row">
                <span>Nilai Jual / DPP</span>
                <strong class="money">{{ formatRupiah(directTaxPreview.dppPb1 > 0 ? directTaxPreview.dppPb1 : directTaxPreview.nilaiJual) }}</strong>
              </div>
              <div v-if="directTaxPreview.ppn > 0" class="bh-r-row">
                <span>PPN 12%</span>
                <strong class="money">{{ formatRupiah(directTaxPreview.ppn) }}</strong>
              </div>
              <div v-if="directTaxPreview.pb1 > 0" class="bh-r-row">
                <span>PB1 10%</span>
                <strong class="money">{{ formatRupiah(directTaxPreview.pb1) }}</strong>
              </div>
              <div v-if="directTaxPreview.pph42 > 0" class="bh-r-row">
                <span>PPh 4(2) 10%</span>
                <strong class="money">{{ formatRupiah(directTaxPreview.pph42) }}</strong>
              </div>
              <div v-if="directTaxPreview.pph23 > 0" class="bh-r-row">
                <span>PPh 23 (2%)</span>
                <strong class="money">{{ formatRupiah(directTaxPreview.pph23) }}</strong>
              </div>
              <div v-if="directTaxPreview.pph23Rate15 > 0" class="bh-r-row">
                <span>PPh 23 (15%)</span>
                <strong class="money">{{ formatRupiah(directTaxPreview.pph23Rate15) }}</strong>
              </div>
              <div v-if="directTaxPreview.pph21 > 0" class="bh-r-row">
                <span>PPh 21 (5%)</span>
                <strong class="money">{{ formatRupiah(directTaxPreview.pph21) }}</strong>
              </div>
              <div v-if="directForm.productServiceId && directForm.taxScheme === 'BEBAS_PAJAK'" class="bh-r-row">
                <span>Pajak</span>
                <strong class="money">Bebas Pajak (Rp 0)</strong>
              </div>
            </div>

            <div class="bh-receipt-total">
              <span>Bersih Diterima PMO</span>
              <strong class="money">{{ formatRupiah(directNetPmoAmount) }}</strong>
            </div>

            <div class="bh-receipt-foot">
              <span>{{ directForm.productServiceId ? formatTaxFootNote(directForm.taxScheme, directForm.taxCollectorProfile) : 'Profil pajak otomatis' }}</span>
              <span>&middot;</span>
              <span class="mono-sub">COA {{ directForm.productServiceId ? directAutoTaxSummary.coaCode : '-' }}</span>
              <span>&middot;</span>
              <span>{{ directForm.method === 'CASH' ? 'Kas Tunai' : 'Bank Mandiri' }}</span>
            </div>
          </aside>
        </div>

        <!-- Expandable Optional Details Panel -->
        <div v-if="showDirectExtraDetails" class="extra-accordion-panel">
          <div class="form-3col">
            <div class="field">
              <label>No. KTP / NPWP <span class="opt-tag">Opsional</span></label>
              <input v-model="directForm.payerTaxId" type="text" class="input" placeholder="Untuk kebutuhan Faktur Pajak" />
            </div>
            <div class="field">
              <label>Tanggal Kegiatan <span class="opt-tag">Opsional</span></label>
              <input v-model="directForm.activityDate" type="text" class="input" placeholder="Contoh: 01-03 Nov 2026" />
            </div>
            <div class="field">
              <label>Tanggal Setor Bank <span class="opt-tag">Opsional</span></label>
              <input v-model="directForm.depositDate" type="date" class="input" />
            </div>
          </div>
          <div class="form-3col">
            <div class="field">
              <label>Alamat Pembayar <span class="opt-tag">Opsional</span></label>
              <input v-model="directForm.payerAddress" type="text" class="input" placeholder="Alamat di Kuitansi & pajak" />
            </div>
            <div class="field">
              <label>PIC Kegiatan <span class="opt-tag">Opsional</span></label>
              <input v-model="directForm.picName" type="text" class="input" placeholder="Nama PIC penanggung jawab" />
            </div>
            <div class="field">
              <label>No. Referensi Bank <span class="opt-tag">Opsional</span></label>
              <input v-model="directForm.referenceNo" type="text" class="input" placeholder="Otomatis TRF-xxxxxx" />
            </div>
          </div>
          <div :class="Number(directForm.overpaymentAmount) > 0 ? 'form-3col' : 'form-2col'">
            <div class="field">
              <label>Lebih Bayar / Refund (IDR) <span class="opt-tag">Opsional</span></label>
              <CurrencyInput v-model="directForm.overpaymentAmount" :min="0" />
            </div>
            <div v-if="Number(directForm.overpaymentAmount) <= 0" class="field">
              <label>Label Rincian / Objek <span class="opt-tag">Opsional</span></label>
              <input v-model="directForm.rincianLabel" type="text" class="input" placeholder="Otomatis dari layanan / keterangan" />
            </div>
            <div v-if="Number(directForm.overpaymentAmount) > 0" class="field">
              <label>Bank &amp; No. Rek Penerima Refund</label>
              <div class="inline-2">
                <input v-model="directForm.refundBankName" type="text" class="input" placeholder="Bank BRI/BCA" />
                <input v-model="directForm.refundAccountNumber" type="text" class="input" placeholder="No. Rekening" />
              </div>
            </div>
            <div v-if="Number(directForm.overpaymentAmount) > 0" class="field">
              <label>Atas Nama Rekening Refund</label>
              <input v-model="directForm.refundAccountHolder" type="text" class="input" placeholder="a.n. Penerima pengembalian" />
            </div>
          </div>
        </div>

        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="entryModalOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy">
            {{ entryMode === 'KWITANSI' ? 'Simpan & Buat Kuitansi' : 'Simpan Pendapatan' }}
          </button>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 2: TERBITKAN KWITANSI RESMI (DARI BUKU HARIAN / INPUT BARU) ==================== -->
    <ModalDialog
      :open="issueReceiptModalOpen"
      :title="issueReceiptLockedRow ? 'Terbitkan Kuitansi dari Buku Harian' : 'Buat Kuitansi Resmi'"
      maxWidth="620px"
      @close="issueReceiptModalOpen = false"
    >
      <AlertBanner
        v-if="issueReceiptError"
        variant="danger"
        title="Perhatian"
        :message="issueReceiptError"
        style="margin-bottom: 12px;"
        @dismiss="issueReceiptError = ''"
      />

      <form class="clean-form" @submit.prevent="submitIssueReceiptFromBhOnce" :class="{ 'form-busy': formBusy }">
        <!-- Case A: Triggered directly from a Buku Harian row -->
        <div v-if="issueReceiptLockedRow" class="pay-banner">
          <div>
            <strong>{{ issueReceiptLockedRow.receiptNumber }} · {{ issueReceiptLockedRow.payerName }}</strong>
            <div class="cell-sub">{{ issueReceiptLockedRow.activityTitle || issueReceiptLockedRow.rincianLabel }}</div>
          </div>
          <div class="col-num">
            <span class="cell-sub">Nominal</span>
            <strong class="money">{{ formatRupiah(issueReceiptLockedRow.grossAmount) }}</strong>
          </div>
        </div>

        <!-- Case B: Triggered from "+ Buat Kuitansi" on Kuitansi tab -->
        <div v-else class="field">
          <label>Ambil dari Catatan Buku Harian <span class="req-star">*</span></label>
          <Select
            v-if="unreceiptedBukuHarianOptions.length > 0"
            v-model="issueReceiptSelectedId"
            :options="unreceiptedBukuHarianOptions"
            optionLabel="optionLabel"
            optionValue="id"
            filter
            filterPlaceholder="Cari nomor BH atau nama pembayar..."
            emptyFilterMessage="Catatan Buku Harian tidak ditemukan"
            placeholder="Pilih transaksi Buku Harian..."
            class="poital-pv-select"
          />
          <div v-else class="bh-empty-picker">
            Semua catatan Buku Harian pada bulan ini sudah memiliki Kuitansi. Anda dapat langsung membuat Kuitansi baru.
          </div>
        </div>

        <div class="field">
          <label>Kategori Kuitansi <span class="req-star">*</span></label>
          <div class="kw-cat-grid" role="radiogroup" aria-label="Pilih Kategori Kuitansi">
            <button
              type="button"
              class="kw-cat-card"
              :class="{ active: issueReceiptType === 'KUITANSI' }"
              :disabled="issueReceiptForcedType === 'KUITANSI_UM'"
              @click="issueReceiptType = 'KUITANSI'"
            >
              <strong>Pelunasan</strong>
              <span>Nomor resmi KU-001 (No.xxx/KU/PMO)</span>
            </button>
            <button
              type="button"
              class="kw-cat-card"
              :class="{ active: issueReceiptType === 'KUITANSI_UM' }"
              :disabled="issueReceiptForcedType === 'KUITANSI'"
              @click="issueReceiptType = 'KUITANSI_UM'"
            >
              <strong>Uang Muka (DP / Termin)</strong>
              <span>Nomor resmi KU-UM (No.xxx/KU-UM/PMO)</span>
            </button>
          </div>
        </div>

        <div class="modal-foot" style="justify-content: space-between;">
          <button
            v-if="!issueReceiptLockedRow"
            type="button"
            class="pill-btn-outline"
            @click="switchIssueToNewKwitansi"
          >
            + Input Kuitansi Baru
          </button>
          <span v-else></span>
          <div style="display: flex; gap: 8px;">
            <button type="button" class="pill-btn-soft" @click="issueReceiptModalOpen = false">Batal</button>
            <button
              type="submit"
              class="pill-btn-navy"
              :disabled="issueReceiptBusy || !issueReceiptSelectedId"
            >
              {{ issueReceiptBusy ? 'Menerbitkan...' : 'Terbitkan Kuitansi' }}
            </button>
          </div>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 3: IMPORT CSV BUKU HARIAN ==================== -->
    <ModalDialog :open="importCsvModalOpen" title="Import Rekap Harian (CSV)" maxWidth="780px" @close="importCsvModalOpen = false">
      <form class="clean-form" @submit.prevent="submitImportCsvOnce" :class="{ 'form-busy': formBusy }">
        <div class="form-2col">
          <div class="field">
            <label>Unit Bisnis</label>
            <select v-model="csvForm.businessUnitId" class="input" required :disabled="Boolean(auth.user?.businessUnitId)" @change="handleCsvUnitChange">
              <option v-for="u in operationalUnits" :key="u.id" :value="u.id">{{ $unit(u) }}</option>
            </select>
          </div>
          <div class="field">
            <label>Skema Pajak Default</label>
            <select v-model="csvForm.defaultTaxScheme" class="input">
              <option v-for="ts in TAX_SCHEMES" :key="ts.value" :value="ts.value">{{ ts.label }}</option>
            </select>
          </div>
        </div>

        <div class="field">
          <label>Kode COA Default (Per Unit · v7)</label>
          <select v-model="csvForm.defaultRevenueAccountCode" class="input" required>
            <optgroup :label="csvGroupedCoas.unitGroupLabel">
              <option v-for="c in csvGroupedCoas.primary" :key="c.code" :value="c.code">{{ $unit(c) }}</option>
            </optgroup>
            <optgroup v-if="csvGroupedCoas.others.length" :label="csvGroupedCoas.othersGroupLabel">
              <option v-for="c in csvGroupedCoas.others" :key="c.code" :value="c.code">{{ $unit(c) }}</option>
            </optgroup>
          </select>
        </div>

        <div class="btn-row">
          <input type="file" accept=".csv,.txt" @change="handleCsvFileUpload" />
          <button type="button" class="mini-action-btn soft" @click="loadSampleDirectCsv">Muat Contoh CSV (Sesuai Unit)</button>
        </div>

        <div class="field">
          <label>Isi CSV (Kolom: Tanggal,Nama,Kegiatan,Rincian,Nominal,COA,SkemaPajak,NoInvEksternal,Ref,Sumber,Jenis). Sumber: TRANSFER, QRIS, DEBIT, KREDIT, TUNAI. Jenis: EKSTERNAL atau INTERNAL_UT. Setiap baris menjadi Draft.</label>
          <textarea v-model="csvForm.rawContent" rows="7" class="input" required></textarea>
        </div>

        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="importCsvModalOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy">Impor sebagai Draft</button>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 4: CATAT PEMBAYARAN INVOICE ==================== -->
    <ModalDialog :open="paymentModalOpen" title="Catat Pembayaran Invoice" maxWidth="720px" @close="paymentModalOpen = false">
      <form v-if="selectedInvoiceForPay" class="clean-form" @submit.prevent="submitPaymentOnce" :class="{ 'form-busy': formBusy }">
        <div class="pay-banner">
          <div>
            <strong>{{ selectedInvoiceForPay.docNumber }}</strong>
            <div class="cell-sub">
              {{ selectedInvoiceForPay.customer?.name }} · {{ selectedInvoiceForPay.activityTitle }} · Otomatis terbit
              <strong>{{ paymentForm.receiptType === 'KUITANSI_UM' ? 'Kuitansi Uang Muka (KU-UM)' : 'Kuitansi (KU-001)' }}</strong>
            </div>
          </div>
          <div class="col-num">
            <span class="cell-sub">Sisa Tagihan</span>
            <strong class="money">{{ formatRupiah(selectedInvoiceForPay.balanceDue) }}</strong>
          </div>
        </div>

        <div class="form-2col">
          <div class="field">
            <label>Nominal Masuk (IDR) <span class="req-star">*</span></label>
            <CurrencyInput v-model="paymentForm.grossAmount" :min="1" required />
          </div>
          <div class="field">
            <label>Tanggal Masuk Bank <span class="req-star">*</span></label>
            <input v-model="paymentForm.paymentDate" type="date" class="input" required />
          </div>
          <div class="field">
            <label>Metode Pembayaran <span class="req-star">*</span></label>
            <select v-model="paymentForm.method" class="input">
              <option value="BANK_TRANSFER">Transfer Bank Mandiri</option>
              <option value="VIRTUAL_ACCOUNT_SIMULATED">Virtual Account</option>
              <option value="QRIS_SIMULATED">QRIS</option>
              <option value="CASH">Tunai</option>
            </select>
          </div>
          <div class="field">
            <label>Kategori Kuitansi <span class="req-star">*</span></label>
            <select v-model="paymentForm.receiptType" class="input">
              <option value="KUITANSI">Pelunasan (KU-001)</option>
              <option value="KUITANSI_UM">Uang Muka / DP (KU-UM)</option>
            </select>
          </div>
        </div>

        <label v-if="!payProofDataUrl" class="bh-upload-drop">
          <span class="bh-upload-ico" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
          </span>
          <span class="bh-upload-copy">
            <strong>Bukti Transfer <span class="opt-tag">Opsional</span></strong>
            <span>Klik untuk unggah JPG, PNG, WebP, atau PDF (maks 4 MB)</span>
          </span>
          <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" style="display: none;" @change="handlePayProofChange" />
        </label>
        <div v-else class="bh-upload-filled">
          <img v-if="payProofDataUrl.startsWith('data:image/')" :src="payProofDataUrl" alt="Pratinjau bukti transfer" class="proof-thumb" />
          <span v-else class="tag-pill info">PDF</span>
          <div class="bh-file-meta">
            <strong class="proof-file-name">{{ payProofFileName }}</strong>
            <span>Bukti terlampir</span>
          </div>
          <div class="bh-file-acts">
            <label class="mini-action-btn soft" style="cursor: pointer;">
              Ganti
              <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" style="display: none;" @change="handlePayProofChange" />
            </label>
            <button type="button" class="mini-action-btn danger" @click="payProofDataUrl = ''; payProofFileName = ''">Hapus</button>
          </div>
        </div>

        <button type="button" class="bh-extra-link" @click="showPaymentExtraDetails = !showPaymentExtraDetails">
          <svg
            class="bh-chev"
            :class="{ open: showPaymentExtraDetails }"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <polyline points="9 18 15 12 9 6" />
          </svg>
          <span>{{ showPaymentExtraDetails ? 'Tutup detail opsional' : 'Detail opsional (No. Referensi, Bukti Potong, Lebih Bayar)' }}</span>
        </button>

        <div v-if="showPaymentExtraDetails" class="extra-accordion-panel">
          <div class="form-2col">
            <div class="field">
              <label>No. Referensi Transfer <span class="opt-tag">Opsional</span></label>
              <input v-model="paymentForm.referenceNo" type="text" class="input" required />
            </div>
            <div class="field">
              <label>No. Bukti Potong PPh / PPN <span class="opt-tag">Opsional</span></label>
              <input v-model="paymentForm.withholdingSlipNo" type="text" class="input" placeholder="FP 020/030/PPh (jika dipotong klien)" />
            </div>
          </div>

          <label class="check-label">
            <input v-model="paymentForm.allowOverpayment" type="checkbox" />
            <span>Izinkan Lebih Bayar (selisih dicatat sebagai Pengembalian Dana di Surat Pajak)</span>
          </label>

          <div v-if="paymentForm.allowOverpayment" class="form-3col">
            <div class="field">
              <label>Bank Penerima Pengembalian</label>
              <input v-model="paymentForm.refundBankName" type="text" class="input" placeholder="Contoh: Bank BRI" />
            </div>
            <div class="field">
              <label>No. Rekening Pengembalian</label>
              <input v-model="paymentForm.refundAccountNumber" type="text" class="input" placeholder="Contoh: 1173-01-..." />
            </div>
            <div class="field">
              <label>Atas Nama Rekening</label>
              <input v-model="paymentForm.refundAccountHolder" type="text" class="input" placeholder="a.n. Klien / Yayasan" />
            </div>
          </div>
        </div>

        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="paymentModalOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy">Simpan Pembayaran</button>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 5: HANGUS (VOID) INVOICE ==================== -->
    <ModalDialog :open="voidModalOpen" title="Batalkan (HANGUS) Invoice" maxWidth="480px" @close="voidModalOpen = false">
      <form v-if="selectedInvoiceForVoid" class="clean-form" @submit.prevent="submitVoidInvoiceOnce" :class="{ 'form-busy': formBusy }">
        <p class="cell-sub">
          Invoice <strong>{{ selectedInvoiceForVoid.docNumber }}</strong> akan ditandai <strong>HANGUS</strong> dan jurnal piutangnya otomatis dibalik.
        </p>
        <div class="field">
          <label>Alasan Pembatalan</label>
          <input v-model="voidReason" type="text" class="input" placeholder="Contoh: Revisi nominal/jadwal kegiatan klien" required />
        </div>
        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="voidModalOpen = false">Batal</button>
          <button type="submit" class="pill-btn-danger">Tandai HANGUS</button>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 6: EDIT LAYANAN & COA ==================== -->
    <ModalDialog :open="editProdModalOpen" title="Edit Layanan, Tarif & Mapping COA" maxWidth="780px" @close="editProdModalOpen = false">
      <form v-if="selectedProdForEdit" class="clean-form" @submit.prevent="submitEditProductOnce" :class="{ 'form-busy': formBusy }">
        <div class="auto-sku-strip">
          <span>Kode Layanan (Sistem):</span>
          <strong class="mono-code">{{ selectedProdForEdit.sku }}</strong>
        </div>

        <div class="form-2col">
          <div class="field">
            <label>Nama Layanan</label>
            <input v-model="editProdForm.name" type="text" class="input" required />
          </div>
          <div class="field">
            <label>Kategori Layanan</label>
            <select v-model="editProdForm.category" class="input" required>
              <option v-for="cat in editProdCategoryOptions" :key="cat" :value="cat">{{ cat }}</option>
              <option value="__NEW__">+ Tambah Kategori Baru...</option>
            </select>
            <input
              v-if="editProdForm.category === '__NEW__'"
              v-model="editProdNewCategory"
              type="text"
              class="input"
              style="margin-top: 6px;"
              placeholder="Ketik nama kategori baru..."
              required
            />
          </div>
          <div class="field">
            <label>Lokasi / Rincian (Opsional)</label>
            <input v-model="editProdForm.location" type="text" class="input" placeholder="Contoh: Gedung UTCC / Poli Umum" />
          </div>
          <div class="field">
            <label>Satuan Hitung (per ...)</label>
            <select v-model="editProdForm.unit" class="input" required>
              <option v-for="u in UNIT_MEASURE_OPTIONS" :key="u.value" :value="u.value">{{ u.label }}</option>
              <option value="__CUSTOM__">+ Satuan Lain...</option>
            </select>
            <input
              v-if="editProdForm.unit === '__CUSTOM__'"
              v-model="editProdCustomUnit"
              type="text"
              class="input"
              style="margin-top: 6px;"
              placeholder="Contoh: Sesi / Lembar / Kg"
              required
            />
          </div>
        </div>

        <div class="field">
          <label>Tarif Satuan (IDR)</label>
          <CurrencyInput v-model="editProdForm.unitPrice" :min="0" required />
        </div>

        <div class="field">
          <label>Kode COA Pendapatan (Per Unit · v7)</label>
          <select v-model="editProdForm.revenueAccountCode" class="input" required>
            <optgroup :label="editProdGroupedCoas.unitGroupLabel">
              <option v-for="c in editProdGroupedCoas.primary" :key="c.code" :value="c.code">{{ $unit(c) }}</option>
            </optgroup>
            <optgroup v-if="editProdGroupedCoas.others.length" :label="editProdGroupedCoas.othersGroupLabel">
              <option v-for="c in editProdGroupedCoas.others" :key="c.code" :value="c.code">{{ $unit(c) }}</option>
            </optgroup>
          </select>
        </div>
        <div class="field">
          <label>Skema Pajak Default</label>
          <select v-model="editProdForm.taxScheme" class="input">
            <option v-for="ts in TAX_SCHEMES" :key="ts.value" :value="ts.value">{{ ts.label }}</option>
          </select>
        </div>
        <label class="check-label">
          <input v-model="editProdForm.taxInclusive" type="checkbox" />
          <span>Tarif sudah termasuk pajak (Inclusive)</span>
        </label>
        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="editProdModalOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy">Simpan Perubahan</button>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 7: TAMBAH LAYANAN BARU ==================== -->
    <ModalDialog :open="addProdModalOpen" title="Tambah Layanan Baru" maxWidth="780px" @close="addProdModalOpen = false">
      <form class="clean-form" @submit.prevent="submitAddProductOnce" :class="{ 'form-busy': formBusy }">
        <div class="auto-sku-strip">
          <span>Kode Layanan:</span>
          <strong class="mono-code">{{ addProdSkuPreview }}</strong>
        </div>

        <div class="form-2col">
          <div class="field">
            <label>Unit Bisnis</label>
            <select
              v-model="addProdForm.businessUnitId"
              class="input"
              required
              @change="applyUnitDefaultsToAddForm(addProdForm.businessUnitId)"
            >
              <option v-for="u in operationalUnits" :key="u.id" :value="u.id">{{ $unit(u) }}</option>
            </select>
          </div>
          <div class="field">
            <label>Kategori Layanan</label>
            <select v-model="addProdForm.category" class="input" required>
              <option v-for="cat in addProdCategoryOptions" :key="cat" :value="cat">{{ cat }}</option>
              <option value="__NEW__">+ Tambah Kategori Baru...</option>
            </select>
            <input
              v-if="addProdForm.category === '__NEW__'"
              v-model="addProdNewCategory"
              type="text"
              class="input"
              style="margin-top: 6px;"
              placeholder="Ketik kategori baru (sistem cek duplikat otomatis)"
              required
            />
          </div>
          <div class="field">
            <label>Nama Layanan</label>
            <input v-model="addProdForm.name" type="text" class="input" placeholder="Contoh: Pemeriksaan Poli Gigi / Sewa Aula" required />
          </div>
          <div class="field">
            <label>Lokasi / Keterangan Singkat (Opsional)</label>
            <input v-model="addProdForm.location" type="text" class="input" placeholder="Contoh: Klinik Pratama / UTCC" />
          </div>
          <div class="field">
            <label>Tarif Satuan (IDR)</label>
            <CurrencyInput v-model="addProdForm.unitPrice" :min="0" required />
          </div>
          <div class="field">
            <label>Satuan Hitung (per ...)</label>
            <select v-model="addProdForm.unit" class="input" required>
              <option v-for="u in UNIT_MEASURE_OPTIONS" :key="u.value" :value="u.value">{{ u.label }}</option>
              <option value="__CUSTOM__">+ Satuan Lain...</option>
            </select>
            <input
              v-if="addProdForm.unit === '__CUSTOM__'"
              v-model="addProdCustomUnit"
              type="text"
              class="input"
              style="margin-top: 6px;"
              placeholder="Contoh: Sesi / Lembar / Kg"
              required
            />
          </div>
        </div>
        <div class="field">
          <label>Kode COA Pendapatan (Per Unit · v7)</label>
          <select v-model="addProdForm.revenueAccountCode" class="input" required>
            <optgroup :label="addProdGroupedCoas.unitGroupLabel">
              <option v-for="c in addProdGroupedCoas.primary" :key="c.code" :value="c.code">{{ $unit(c) }}</option>
            </optgroup>
            <optgroup v-if="addProdGroupedCoas.others.length" :label="addProdGroupedCoas.othersGroupLabel">
              <option v-for="c in addProdGroupedCoas.others" :key="c.code" :value="c.code">{{ $unit(c) }}</option>
            </optgroup>
          </select>
        </div>
        <div class="field">
          <label>Skema Pajak Default (Otomatis sesuai Unit)</label>
          <select v-model="addProdForm.taxScheme" class="input">
            <option v-for="ts in TAX_SCHEMES" :key="ts.value" :value="ts.value">{{ ts.label }}</option>
          </select>
        </div>
        <label class="check-label">
          <input v-model="addProdForm.taxInclusive" type="checkbox" />
          <span>Tarif sudah termasuk pajak (Inclusive)</span>
        </label>
        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="addProdModalOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy">Simpan Layanan</button>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 8: PELANGGAN BARU ==================== -->
    <ModalDialog :open="addCustModalOpen" title="Daftarkan Pelanggan / Instansi" maxWidth="600px" @close="addCustModalOpen = false">
      <form class="clean-form" @submit.prevent="submitAddCustomerOnce" :class="{ 'form-busy': formBusy }">
        <div class="form-2col">
          <div class="field">
            <label>Nama Pelanggan / Instansi</label>
            <input v-model="addCustForm.name" type="text" class="input" required />
          </div>
          <div class="field">
            <label>Tipe Organisasi</label>
            <select v-model="addCustForm.organizationType" class="input" @change="handleAddCustOrgTypeChange">
              <option value="CORPORATE">Korporasi / Swasta</option>
              <option value="GOVERNMENT">Instansi Pemerintah / PTN</option>
              <option value="SOE_BUMN">BUMN</option>
              <option value="INDIVIDUAL">Perorangan / Umum</option>
              <option value="INTERNAL_UT">Internal Satker UT (PPK)</option>
            </select>
          </div>
          <div class="field">
            <label>Profil Pemungut Pajak</label>
            <select v-model="addCustForm.taxCollectorProfile" class="input">
              <option v-for="p in COLLECTOR_PROFILES" :key="p.value" :value="p.value">{{ p.label }}</option>
            </select>
          </div>
          <div class="field">
            <label>NPWP / NIK</label>
            <input v-model="addCustForm.taxIdNpwp" type="text" class="input" />
          </div>
          <div class="field">
            <label>PIC / Kontak</label>
            <input v-model="addCustForm.contactPerson" type="text" class="input" required />
          </div>
          <div class="field">
            <label>Email</label>
            <input v-model="addCustForm.email" type="email" class="input" required />
          </div>
          <div class="field">
            <label>Telepon</label>
            <input v-model="addCustForm.phone" type="text" class="input" required />
          </div>
          <div class="field">
            <label>Alamat</label>
            <input v-model="addCustForm.address" type="text" class="input" required />
          </div>
        </div>
        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="addCustModalOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy">Simpan Pelanggan</button>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 9: BUKTI POTONG & TAMPUNGAN ==================== -->
    <ModalDialog :open="slipModalOpen" title="Update Bukti Potong & Status Tampungan" maxWidth="480px" @close="slipModalOpen = false">
      <form v-if="selectedRowForSlip" class="clean-form" @submit.prevent="submitSlipUpdateOnce" :class="{ 'form-busy': formBusy }">
        <div class="field">
          <label>Nomor Bukti Potong PPh / PPN dari Klien</label>
          <input v-model="slipForm.withholdingSlipNo" type="text" class="input" placeholder="Contoh: BP-23-2026-0091" />
        </div>
        <div class="field">
          <label>Tanggal Setor Bank</label>
          <input v-model="slipForm.depositDate" type="date" class="input" />
        </div>
        <label class="check-label">
          <input v-model="slipForm.taxAlreadyProcessed" type="checkbox" />
          <span>Sudah diolah di Rekening Tampungan / Kelolaan sebelumnya (kecualikan dari Surat Pajak)</span>
        </label>
        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="slipModalOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy">Simpan</button>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 10: LIHAT / UNGGAH BUKTI DOKUMEN ==================== -->
    <ModalDialog
      :open="proofModalOpen"
      :title="proofModalTargetType === 'INVOICE' ? 'Bukti Pendukung Invoice' : 'Bukti Pembayaran Buku Harian'"
      maxWidth="660px"
      @close="closeProofModal"
    >
      <div v-if="proofModalRow" class="clean-form">
        <div class="pay-banner">
          <div>
            <strong>{{ proofModalTargetType === 'INVOICE' ? proofModalRow.docNumber : proofModalRow.receiptNumber }}</strong>
            <div class="cell-sub">
              {{ proofModalTargetType === 'INVOICE' ? proofModalRow.customer?.name : proofModalRow.payerName }} · {{ proofModalRow.activityTitle }}
            </div>
          </div>
          <div class="col-num">
            <span class="cell-sub">{{ formatDate(proofModalTargetType === 'INVOICE' ? proofModalRow.issueDate : proofModalRow.paymentDate) }}</span>
            <strong class="money">{{ formatRupiah(proofModalTargetType === 'INVOICE' ? proofModalRow.totalAmount : proofModalRow.bankReceivedAmount) }}</strong>
          </div>
        </div>

        <div v-if="proofLoading" class="empty-cell">Memuat file bukti dokumen...</div>

        <div v-else-if="proofPreviewUrl" class="proof-viewer-box">
          <img
            v-if="proofPreviewMime.startsWith('image/')"
            :src="proofPreviewUrl"
            :alt="proofPreviewFileName"
            class="proof-full-img"
          />
          <iframe
            v-else
            :src="proofPreviewUrl"
            title="Pratinjau Bukti Dokumen PDF"
            class="proof-pdf-frame"
          ></iframe>
          <div class="proof-viewer-foot">
            <span class="cell-sub">{{ proofPreviewFileName }}</span>
            <button type="button" class="mini-action-btn soft" @click="downloadActiveProof">Unduh Bukti</button>
          </div>
        </div>

        <div v-else class="proof-empty-box">
          Belum ada gambar atau dokumen bukti terlampir untuk transaksi ini.
        </div>

        <div v-if="auth.hasPermission('payment:create') || auth.hasPermission('revenue:create')" class="proof-upload-box">
          <div class="proof-upload-head">
            <div>
              <strong>{{ proofPreviewUrl ? 'Ganti Bukti Dokumen' : 'Unggah Bukti Dokumen' }}</strong>
              <div class="cell-sub">JPG, PNG, WebP, atau PDF (maks 4 MB)</div>
            </div>
            <label class="mini-action-btn soft" style="cursor: pointer;">
              Pilih File
              <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" style="display: none;" @change="handleStandaloneProofChange" />
            </label>
          </div>
          <div v-if="standaloneProofDataUrl" class="proof-thumb-row">
            <img v-if="standaloneProofDataUrl.startsWith('data:image/')" :src="standaloneProofDataUrl" alt="Pratinjau unggahan baru" class="proof-thumb" />
            <span v-else class="tag-pill info">PDF</span>
            <span class="proof-file-name">{{ standaloneProofFileName }}</span>
            <button type="button" class="pill-btn-navy" :disabled="proofUploading" @click="submitStandaloneProofUpload">
              {{ proofUploading ? 'Menyimpan...' : 'Simpan Bukti' }}
            </button>
          </div>
        </div>

        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="closeProofModal">Tutup</button>
        </div>
      </div>
    </ModalDialog>

    <!-- ==================== MODAL 11: MINTA REVISI / TOLAK DOKUMEN ==================== -->
    <ModalDialog
      :open="rejectModalOpen"
      :title="rejectTargetType === 'INVOICE' ? 'Minta Revisi Invoice' : rejectTargetType === 'DAILY' ? 'Kembalikan ke Draft' : 'Minta Revisi Kuitansi'"
      maxWidth="480px"
      @close="rejectModalOpen = false"
    >
      <form v-if="rejectTargetRow" class="clean-form" @submit.prevent="submitRejectDocumentOnce" :class="{ 'form-busy': formBusy }">
        <p class="cell-sub">
          Dokumen <strong>{{ rejectTargetType === 'INVOICE' ? rejectTargetRow.docNumber : rejectTargetRow.receiptNumber }}</strong>
          <template v-if="rejectTargetType === 'DAILY'">akan dikembalikan ke Staf Unit dengan status <strong>Draft</strong> untuk diperbaiki lalu dikirim ulang.</template>
          <template v-else>akan dikembalikan ke PIC pembuat dengan status <strong>Perlu Revisi</strong> (tombol Cetak tetap terkunci &amp; belum masuk jurnal).</template>
        </p>
        <div class="field">
          <label>Catatan Revisi / Alasan Penolakan *</label>
          <input v-model="rejectReason" type="text" class="input" required :minlength="rejectTargetType === 'DAILY' ? 5 : 4" placeholder="Cth: Nominal/COA belum sesuai bukti transfer" />
        </div>
        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="rejectModalOpen = false">Batal</button>
          <button type="submit" class="pill-btn-danger" :disabled="approvalBusyId === rejectTargetRow.id">Kirim Permintaan Revisi</button>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 12: REVISI & AJUKAN ULANG DOKUMEN ==================== -->
    <ModalDialog
      :open="resubmitModalOpen"
      :title="resubmitTargetType === 'INVOICE' ? 'Revisi & Ajukan Ulang Invoice' : 'Revisi & Ajukan Ulang Dokumen'"
      maxWidth="680px"
      @close="resubmitModalOpen = false"
    >
      <form v-if="resubmitTargetRow" class="clean-form" @submit.prevent="submitResubmitDocumentOnce" :class="{ 'form-busy': formBusy }">
        <div v-if="resubmitTargetRow.rejectionReason" class="overpay-note" style="margin-top: 0;">
          <strong>Catatan Bendahara:</strong> {{ resubmitTargetRow.rejectionReason }}
        </div>
        <div v-if="resubmitTargetType === 'PAYMENT'" class="form-2col">
          <div class="field">
            <label>Nama Pembayar *</label>
            <input v-model="resubmitForm.payerName" type="text" class="input" required />
          </div>
          <div class="field">
            <label>Nominal Masuk (Rp) *</label>
            <CurrencyInput v-model="resubmitForm.grossAmount" required />
          </div>
        </div>
        <div class="field">
          <label>Uraian Kegiatan *</label>
          <input v-model="resubmitForm.activityTitle" type="text" class="input" required />
        </div>
        <div class="field">
          <label>Rincian Layanan / Objek *</label>
          <input v-model="resubmitForm.rincianLabel" type="text" class="input" required />
        </div>
        <div class="field">
          <label>Kode COA Pendapatan (Per Unit · v7) *</label>
          <select v-model="resubmitForm.revenueAccountCode" class="input" required>
            <optgroup :label="resubmitGroupedCoas.unitGroupLabel">
              <option v-for="c in resubmitGroupedCoas.primary" :key="c.code" :value="c.code">{{ $unit(c) }}</option>
            </optgroup>
            <optgroup v-if="resubmitGroupedCoas.others.length" :label="resubmitGroupedCoas.othersGroupLabel">
              <option v-for="c in resubmitGroupedCoas.others" :key="c.code" :value="c.code">{{ $unit(c) }}</option>
            </optgroup>
          </select>
        </div>
        <div class="field">
          <label>Catatan Tambahan</label>
          <input v-model="resubmitForm.notes" type="text" class="input" placeholder="Opsional" />
        </div>
        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="resubmitModalOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="approvalBusyId === resubmitTargetRow.id">Ajukan Ulang ke Manajer</button>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 13: BATALKAN (VOID) DOKUMEN BUKU HARIAN ==================== -->
    <ModalDialog :open="voidPayModalOpen" title="Batalkan Dokumen Buku Harian" maxWidth="480px" @close="voidPayModalOpen = false">
      <form v-if="selectedPaymentForVoid" class="clean-form" @submit.prevent="submitVoidPaymentOnce" :class="{ 'form-busy': formBusy }">
        <p class="cell-sub">
          Dokumen <strong>{{ selectedPaymentForVoid.receiptNumber }}</strong> akan dibatalkan.
          <template v-if="selectedPaymentForVoid.status === 'CONFIRMED'">
            Jurnal pembalik otomatis akan diposting agar buku besar tetap seimbang.
          </template>
        </p>
        <div class="field">
          <label>Alasan Pembatalan *</label>
          <input v-model="voidPayReason" type="text" class="input" required minlength="4" placeholder="Cth: Salah input nominal / transaksi dobel" />
        </div>
        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="voidPayModalOpen = false">Tutup</button>
          <button type="submit" class="pill-btn-danger" :disabled="approvalBusyId === selectedPaymentForVoid.id">Batalkan Dokumen</button>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 14: TINJAU DETAIL DOKUMEN SEBELUM APPROVAL ==================== -->
    <ModalDialog
      :open="reviewModalOpen"
      :title="reviewTargetType === 'INVOICE' ? 'Tinjau Detail Invoice' : reviewTargetRow?.revenueType ? 'Detail Buku Harian' : 'Tinjau Detail Kuitansi'"
      maxWidth="640px"
      @close="reviewModalOpen = false"
    >
      <div v-if="reviewTargetRow" class="clean-form">
        <div class="pay-banner">
          <div>
            <strong>{{ reviewTargetType === 'INVOICE' ? reviewTargetRow.docNumber : reviewTargetRow.receiptNumber }}</strong>
            <div class="cell-sub">
              {{ reviewTargetType === 'INVOICE' ? reviewTargetRow.customer?.name : reviewTargetRow.payerName }} ·
              {{ reviewTargetType === 'INVOICE' ? reviewTargetRow.businessUnit?.name : reviewTargetRow.businessUnitName }}
            </div>
          </div>
          <div class="col-num">
            <span v-if="reviewTargetType === 'PAYMENT' && reviewTargetRow.revenueType" class="tag-pill" :class="needsCustomerData(reviewTargetRow) ? 'danger' : reviewTargetRow.approvalStatus === 'APPROVED' ? 'ok' : reviewTargetRow.approvalStatus === 'DRAFT' ? '' : 'warn-soft'">
              {{ needsInvoice(reviewTargetRow) ? 'Lengkapi Invoice' : needsCustomerData(reviewTargetRow) ? 'Lengkapi Data Pelanggan' : ({ DRAFT: 'Draft', PENDING_APPROVAL: 'Menunggu Bendahara', UNIT_VERIFIED: 'Terverifikasi', APPROVED: 'Final' } as Record<string, string>)[reviewTargetRow.approvalStatus] || reviewTargetRow.approvalStatus }}
            </span>
            <span v-else-if="(reviewTargetType === 'INVOICE' && invoiceNeedsCustomerData(reviewTargetRow)) || (reviewTargetType === 'PAYMENT' && kwitansiNeedsCustomerData(reviewTargetRow))" class="tag-pill danger">
              Lengkapi Data Pelanggan
            </span>
            <span v-else class="tag-pill" :class="reviewTargetRow.approvalStatus === 'APPROVED' ? 'ok' : reviewTargetRow.approvalStatus === 'REJECTED' ? 'danger' : 'warn-soft'">
              {{ reviewTargetRow.approvalStatus === 'APPROVED' ? 'Disetujui' : reviewTargetRow.approvalStatus === 'REJECTED' ? 'Perlu Revisi' : 'Menunggu Approval' }}
            </span>
            <strong class="money" style="display: block; margin-top: 4px;">
              {{ formatRupiah(reviewTargetType === 'INVOICE' ? reviewTargetRow.totalAmount : reviewTargetRow.bankReceivedAmount) }}
            </strong>
          </div>
        </div>

        <div class="review-meta-grid">
          <div>
            <span>Pengaju / Operator</span>
            <strong>{{ reviewTargetType === 'INVOICE' ? (reviewTargetRow.createdByName || '-') : (reviewTargetRow.receivedByName || '-') }}</strong>
          </div>
          <div>
            <span>Tanggal Dokumen</span>
            <strong>{{ formatDate(reviewTargetType === 'INVOICE' ? reviewTargetRow.issueDate : reviewTargetRow.paymentDate) }}</strong>
          </div>
          <div>
            <span>Kode COA Pendapatan</span>
            <template v-if="reviewTargetType === 'PAYMENT' && coaMissing(reviewTargetRow)">
              <strong class="coa-missing">Lengkapi invoice terlebih dahulu</strong>
              <button
                v-if="needsInvoice(reviewTargetRow) && auth.hasPermission('revenue:create')"
                type="button"
                class="mini-action-btn approve-ok"
                style="margin-top: 6px;"
                @click="reviewModalOpen = false; openLengkapiInvoice(reviewTargetRow)"
              >
                Lengkapi Invoice
              </button>
            </template>
            <template v-else>
              <strong class="mono-code">{{ reviewTargetRow.revenueAccountCode || '-' }}</strong>
              <div v-if="reviewTargetType === 'PAYMENT' && reviewTargetRow.revenueType && reviewTargetRow.invoiceDocNumber" class="cell-sub">
                Dari invoice {{ reviewTargetRow.invoiceDocNumber }}
              </div>
            </template>
          </div>
          <div v-if="reviewTargetType === 'INVOICE'">
            <span>Jenis Tagihan</span>
            <strong>{{ formatStageLabel(reviewTargetRow.invoiceType) }}</strong>
          </div>
          <div>
            <span>Skema Pajak</span>
            <strong>
              {{ getTaxSchemeShort(reviewTargetRow.taxScheme) }}<template v-if="reviewTargetRow.taxScheme !== 'PB1_10' && reviewTargetRow.taxScheme !== 'BEBAS_PAJAK' && reviewTargetRow.taxScheme !== 'PPH21_5'"> · FP {{ reviewTargetRow.fakturPajakCode || '040' }}</template>
            </strong>
          </div>
          <div :style="reviewTargetType === 'INVOICE' ? '' : 'grid-column: 1 / -1;'">
            <span>Uraian Kegiatan &amp; Rincian</span>
            <strong>{{ reviewTargetRow.activityTitle || '-' }}</strong>
            <div class="cell-sub">{{ reviewTargetRow.rincianLabel || '' }}</div>
          </div>
        </div>

        <div v-if="reviewTargetType === 'INVOICE' && reviewTargetRow.lines?.length" class="lines-box">
          <div class="lines-head"><strong>Rincian Item Tagihan ({{ reviewTargetRow.lines.length }})</strong></div>
          <table class="clean-table compact">
            <thead>
              <tr>
                <th>Deskripsi</th>
                <th class="col-num">Vol</th>
                <th class="col-num">Tarif</th>
                <th class="col-num">Subtotal</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="l in reviewTargetRow.lines" :key="l.id || l.description">
                <td>{{ l.description }}</td>
                <td class="col-num">{{ formatSavedInvoiceLineVol(l) }}</td>
                <td class="col-num money">{{ formatRupiah(l.unitPrice) }}</td>
                <td class="col-num money"><strong>{{ formatRupiah(l.lineTotal) }}</strong></td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="live-tax-preview">
          <div>
            <span>Nilai Jual / DPP</span>
            <strong class="money">{{ formatRupiah(reviewTargetRow.nilaiJual || reviewTargetRow.dppPb1 || 0) }}</strong>
          </div>
          <div>
            <span>PPN 12%</span>
            <strong class="money">{{ formatRupiah(reviewTargetRow.ppnAmount || 0) }}</strong>
          </div>
          <div>
            <span>PPh 4(2) / 23 / 21</span>
            <strong class="money">{{ formatRupiah((Number(reviewTargetRow.pph42Amount) || 0) + (Number(reviewTargetRow.pph23Amount) || 0) + (Number(reviewTargetRow.pph23Rate15Amount) || 0) + (Number(reviewTargetRow.pph21Amount) || 0)) }}</strong>
          </div>
          <div>
            <span>PB1 10%</span>
            <strong class="money">{{ formatRupiah(reviewTargetRow.pb1Amount || 0) }}</strong>
          </div>
          <div class="highlight">
            <span>{{ reviewTargetType === 'INVOICE' ? 'Tagihan Neto' : 'Nominal Masuk' }}</span>
            <strong class="money">{{ formatRupiah(reviewTargetType === 'INVOICE' ? reviewTargetRow.totalAmount : reviewTargetRow.bankReceivedAmount) }}</strong>
          </div>
        </div>

        <div v-if="reviewTargetRow.notes" class="cell-sub" style="padding: 8px 12px; background: #f8fafc; border-radius: 10px;">
          <strong>Catatan:</strong> {{ reviewTargetRow.notes }}
        </div>

        <div class="modal-foot">
          <button
            type="button"
            class="pill-btn-soft"
            @click="reviewTargetType === 'INVOICE' ? openInvoiceDocs(reviewTargetRow) : reviewTargetRow.revenueType ? openDailyDocs(reviewTargetRow) : (reviewModalOpen = false, openProofModal(reviewTargetRow, reviewTargetType))"
          >
            <template v-if="reviewTargetType === 'INVOICE' || reviewTargetRow.revenueType">Cek Bukti</template>
            <template v-else>{{ reviewTargetRow.paymentProof ? 'Lihat Bukti Lampiran' : 'Unggah / Cek Bukti' }}</template>
          </button>
          <template
            v-if="
              auth.hasPermission('payment:approve') &&
              reviewTargetRow.status !== 'VOID' &&
              reviewTargetRow.approvalStatus === 'PENDING_APPROVAL' &&
              !(reviewTargetType === 'INVOICE' ? invoiceNeedsCustomerData(reviewTargetRow) : kwitansiNeedsCustomerData(reviewTargetRow))
            "
          >
            <button
              type="button"
              class="mini-action-btn revise-warn modal-action-btn"
              @click="reviewModalOpen = false; openRejectModal(reviewTargetType, reviewTargetRow)"
            >
              Minta Revisi
            </button>
            <button
              type="button"
              class="mini-action-btn approve-ok modal-action-btn"
              :disabled="approvalBusyId === reviewTargetRow.id"
              @click="reviewModalOpen = false; approveDocument(reviewTargetType, reviewTargetRow)"
            >
              Setujui Dokumen
            </button>
          </template>
          <button type="button" class="pill-btn-soft" @click="reviewModalOpen = false">Tutup</button>
        </div>
      </div>
    </ModalDialog>

    <!-- Jadwal pembayaran invoice -->
    <ModalDialog
      :open="Boolean(scheduleModal)"
      :title="scheduleModal ? `Jadwal Pembayaran ${scheduleModal.inv.docNumber}` : 'Jadwal Pembayaran'"
      maxWidth="640px"
      @close="scheduleModal = null"
    >
      <div v-if="scheduleModal" class="clean-form">
        <div class="lk-summary">
          <div><span>Pelanggan</span><strong>{{ scheduleModal.inv.customer?.name || '-' }}</strong></div>
          <div><span>Total</span><strong>{{ formatRupiah(scheduleModal.inv.totalAmount) }}</strong></div>
          <div><span>Sisa tagihan</span><strong>{{ formatRupiah(scheduleModal.inv.balanceDue) }}</strong></div>
        </div>
        <AlertBanner v-if="scheduleModal.error" variant="danger" title="Perhatian" :message="scheduleModal.error" @dismiss="scheduleModal && (scheduleModal.error = '')" />
        <ScheduleTable v-if="!scheduleModal.editing" :items="scheduleModal.inv.schedule" />
        <template v-else>
          <ScheduleEditor v-model="scheduleModal.form" :total="Number(scheduleModal.inv.totalAmount)" />
          <div class="cell-sub">Item yang sudah dibayar atau sedang diproses Buku Harian terkunci. Total jadwal harus sama dengan total invoice.</div>
        </template>
        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="scheduleModal = null">Tutup</button>
          <button v-if="scheduleEditable && !scheduleModal.editing" type="button" class="pill-btn-outline" @click="scheduleModal.editing = true">Ubah Jadwal</button>
          <button v-if="scheduleModal.editing" type="button" class="pill-btn-navy" :disabled="scheduleModal.busy" @click="saveSchedule">
            {{ scheduleModal.busy ? 'Menyimpan...' : 'Simpan Jadwal' }}
          </button>
        </div>
      </div>
    </ModalDialog>

    <!-- Lengkapi Invoice: tautkan ke invoice yang ada atau buat invoice baru -->
    <ModalDialog
      :open="Boolean(lengkapi)"
      :title="lengkapi ? `Lengkapi Invoice ${lengkapi.raw.receiptNumber}` : 'Lengkapi Invoice'"
      maxWidth="680px"
      @close="lengkapi = null"
    >
      <div v-if="lengkapi" class="clean-form">
        <div class="lk-summary">
          <div><span>Pembayar</span><strong>{{ lengkapi.raw.payerName || '-' }}</strong></div>
          <div><span>Tanggal</span><strong>{{ formatDate(lengkapi.raw.paymentDate) }}</strong></div>
          <div><span>Jenis pembayaran</span><strong>{{ formatStageLabel(bhStage(lengkapi.raw)) }}</strong></div>
          <div><span>Nominal masuk</span><strong>{{ formatRupiah(dailyAmount(lengkapi.raw)) }}</strong></div>
        </div>
        <AlertBanner v-if="lengkapi.error" variant="danger" title="Perhatian" :message="lengkapi.error" @dismiss="lengkapi && (lengkapi.error = '')" />

        <div class="field">
          <label>Invoice <span class="req-star">*</span></label>
          <div class="lk-pick-row">
            <Select
              v-model="lengkapi.selectedId"
              :options="linkableInvoices"
              optionLabel="optionLabel"
              optionValue="id"
              optionDisabled="overBalance"
              :filterFields="['searchText']"
              filter
              filterPlaceholder="Cari nomor invoice, pelanggan, atau kegiatan..."
              emptyFilterMessage="Invoice tidak ditemukan"
              :emptyMessage="`Belum ada invoice unit ini dengan ${formatStageLabel(bhStage(lengkapi.raw))} yang belum dibayar`"
              :placeholder="`Pilih invoice untuk ${formatStageLabel(bhStage(lengkapi.raw))}...`"
              class="poital-pv-select"
            >
              <template #option="{ option }">
                <div class="lk-opt">
                  <div class="lk-opt-top">
                    <span class="mono-code">{{ option.inv.docNumber }}</span>
                    <span class="lk-opt-amt">{{ option.openItems[0].label }} {{ formatRupiah(option.openItems[0].amount) }}</span>
                  </div>
                  <div class="lk-opt-sub">
                    {{ option.inv.customer?.name || '-' }}<template v-if="option.inv.activityTitle"> · {{ option.inv.activityTitle }}</template>
                    <span v-if="option.samePayer" class="lk-opt-same">Pembayar sama</span>
                  </div>
                  <div v-if="option.overBalance" class="lk-warn">Nominal masuk melebihi sisa tagihan</div>
                </div>
              </template>
            </Select>
            <button
              type="button"
              class="lk-new-btn"
              title="Buat invoice baru dari catatan ini"
              aria-label="Buat invoice baru dari catatan ini"
              :disabled="Boolean(lengkapi.busyId)"
              @click="lengkapiCreateNew"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="12" x2="12" y2="18"/><line x1="9" y1="15" x2="15" y2="15"/></svg>
            </button>
          </div>
          <div class="cell-sub">Yang tampil hanya invoice yang masih punya {{ formatStageLabel(bhStage(lengkapi.raw)) }} belum dibayar sesuai jadwalnya. Tidak ada invoicenya? Klik ikon di samping untuk membuat invoice baru.</div>
        </div>

        <div v-if="lengkapiSelected" class="lk-detail">
          <div><span>Total</span><strong>{{ formatRupiah(lengkapiSelected.inv.totalAmount) }}</strong></div>
          <div><span>Sudah dibayar</span><strong>{{ formatRupiah(lengkapiSelected.inv.paidAmount) }}</strong></div>
          <div><span>Sisa tagihan</span><strong>{{ formatRupiah(lengkapiSelected.inv.balanceDue) }}</strong></div>
          <div class="lk-detail-wide">
            <span>Jadwal pembayaran</span>
            <ScheduleTable :items="lengkapiSelected.inv.schedule" :highlight-key="lengkapiItem ? installmentKey(lengkapiItem) : ''" />
          </div>
          <div v-if="lengkapiSelected.openItems.length > 1" class="lk-detail-wide">
            <span>Dibayar untuk</span>
            <select v-model="lengkapi.installmentKey" class="input">
              <option v-for="it in lengkapiSelected.openItems" :key="installmentKey(it)" :value="installmentKey(it)">
                {{ it.label }} · {{ formatRupiah(it.amount) }} · jatuh tempo {{ formatDate(it.dueDate) }}
              </option>
            </select>
          </div>
          <div v-if="lengkapiItem" class="lk-detail-wide lk-stage">
            Catatan ini membayar <strong>{{ lengkapiItem.label }}</strong> sebesar {{ formatRupiah(lengkapiItem.amount) }}.
            <span v-if="Number(lengkapiItem.amount) !== dailyAmount(lengkapi.raw)" class="lk-warn">
              Nominal masuk {{ formatRupiah(dailyAmount(lengkapi.raw)) }} berbeda dengan {{ lengkapiItem.label }}: rekon akan Selisih. Periksa nominal atau ubah jadwal invoice.
            </span>
          </div>
        </div>

        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="lengkapi = null">Batal</button>
          <button
            type="button"
            class="pill-btn-navy"
            :disabled="!lengkapiSelected || lengkapiSelected.overBalance || Boolean(lengkapi.busyId)"
            @click="lengkapiLink(lengkapiSelected?.inv)"
          >
            {{ lengkapi.busyId ? 'Menautkan...' : 'Tautkan Invoice' }}
          </button>
        </div>
      </div>
    </ModalDialog>

    <!-- Cek Bukti: bukti bayar per sumber dan dokumen pendukung dari input harian, juga dari invoice -->
    <ModalDialog
      :open="dailyDocsOpen"
      :title="dailyDocsInvoice ? `Bukti Invoice ${dailyDocsInvoice.docNumber}` : dailyDocsEntries[0] ? `Bukti ${dailyDocsEntries[0].receiptNumber}` : 'Cek Bukti'"
      maxWidth="600px"
      @close="dailyDocsOpen = false"
    >
      <div class="clean-form">
        <div v-if="dailyDocsLoading" class="cell-sub">Memuat dokumen...</div>
        <AlertBanner v-if="dailyDocsError" variant="danger" title="Perhatian" :message="dailyDocsError" @dismiss="dailyDocsError = ''" />
        <div v-if="dailyDocsInvoice" class="lines-box">
          <div class="lines-head"><strong>Bukti Invoice</strong></div>
          <div class="cell-sub" style="padding: 8px 12px; display: flex; justify-content: space-between; align-items: center;">
            <span>{{ dailyDocsInvoice.invoiceProof ? dailyDocsInvoice.invoiceProof.displayName || 'Lampiran invoice' : 'Tidak ada lampiran di invoice.' }}</span>
            <template v-if="dailyDocsInvoice.invoiceProof">
              <span class="doc-btns">
                <button type="button" class="row-ico-btn" :class="{ active: docPreview?.key === 'inv' }" :disabled="docPreviewLoading === 'inv'" title="Lihat di sini" aria-label="Lihat di sini" @click="toggleDocPreview('inv', `/revenue/customer-invoices/${dailyDocsInvoice.id}/proof`)">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>
                </button>
                <button type="button" class="row-ico-btn" title="Buka di tab baru" aria-label="Buka di tab baru" @click="openDailyFile(`/revenue/customer-invoices/${dailyDocsInvoice.id}/proof`)">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>
                </button>
              </span>
            </template>
          </div>
          <div v-if="docPreview?.key === 'inv'" style="padding: 0 12px 12px;">
            <img v-if="docPreview.mime.startsWith('image/')" :src="docPreview.url" alt="Pratinjau bukti" class="doc-preview-img" />
            <iframe v-else :src="docPreview.url" title="Pratinjau bukti" class="doc-preview-frame"></iframe>
          </div>
        </div>
        <div v-if="dailyDocsInvoice && !dailyDocsLoading && dailyDocsEntries.length === 0" class="cell-sub">
          Belum ada input harian yang tertaut ke invoice ini.
        </div>
        <template v-for="entry in dailyDocsEntries" :key="entry.id">
          <div class="lines-box">
            <div class="lines-head">
              <strong>Bukti Bayar<template v-if="dailyDocsInvoice"> · {{ entry.receiptNumber }}</template></strong>
            </div>
            <table class="clean-table compact">
              <tbody>
                <template v-for="l in entry.lines" :key="l.id">
                  <tr>
                    <td>{{ DAILY_SOURCE_LABEL[l.source] || l.source }}</td>
                    <td class="col-num money">{{ formatRupiah(l.amount) }}</td>
                    <td class="col-num">
                      <template v-if="l.proof">
                        <span class="doc-btns">
                          <button type="button" class="row-ico-btn" :class="{ active: docPreview?.key === `line-${l.id}` }" :disabled="docPreviewLoading === `line-${l.id}`" title="Lihat di sini" aria-label="Lihat di sini" @click="toggleDocPreview(`line-${l.id}`, `/revenue/daily-revenues/${entry.id}/lines/${l.source}/proof`)">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>
                          </button>
                          <button type="button" class="row-ico-btn" title="Buka di tab baru" aria-label="Buka di tab baru" @click="openDailyFile(`/revenue/daily-revenues/${entry.id}/lines/${l.source}/proof`)">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>
                          </button>
                        </span>
                      </template>
                      <span v-else class="cell-warn-red">Belum ada bukti</span>
                    </td>
                  </tr>
                  <tr v-if="docPreview?.key === `line-${l.id}`" class="doc-preview-row">
                    <td :colspan="3">
                      <img v-if="docPreview.mime.startsWith('image/')" :src="docPreview.url" alt="Pratinjau bukti" class="doc-preview-img" />
                      <iframe v-else :src="docPreview.url" title="Pratinjau bukti" class="doc-preview-frame"></iframe>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
          <div class="lines-box">
            <div class="lines-head">
              <strong>Dokumen Pendukung<template v-if="dailyDocsInvoice"> · {{ entry.receiptNumber }}</template> ({{ entry.documents?.length || 0 }})</strong>
            </div>
            <table v-if="entry.documents?.length" class="clean-table compact">
              <tbody>
                <template v-for="d in entry.documents" :key="d.id">
                  <tr>
                    <td>{{ d.name }}</td>
                    <td class="col-num">
                      <span class="doc-btns">
                        <button type="button" class="row-ico-btn" :class="{ active: docPreview?.key === `doc-${d.id}` }" :disabled="docPreviewLoading === `doc-${d.id}`" title="Lihat di sini" aria-label="Lihat di sini" @click="toggleDocPreview(`doc-${d.id}`, `/revenue/daily-revenues/${entry.id}/documents/${d.id}`)">
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>
                        </button>
                        <button type="button" class="row-ico-btn" title="Buka di tab baru" aria-label="Buka di tab baru" @click="openDailyFile(`/revenue/daily-revenues/${entry.id}/documents/${d.id}`)">
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>
                        </button>
                      </span>
                    </td>
                  </tr>
                  <tr v-if="docPreview?.key === `doc-${d.id}`" class="doc-preview-row">
                    <td :colspan="2">
                      <img v-if="docPreview.mime.startsWith('image/')" :src="docPreview.url" alt="Pratinjau bukti" class="doc-preview-img" />
                      <iframe v-else :src="docPreview.url" title="Pratinjau bukti" class="doc-preview-frame"></iframe>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
            <div v-else class="cell-sub" style="padding: 8px 12px;">Tidak ada dokumen pendukung.</div>
          </div>
        </template>
        <div class="modal-foot">
          <button type="button" class="pill-btn-soft" @click="dailyDocsOpen = false">Tutup</button>
        </div>
      </div>
    </ModalDialog>

    <!-- Formal Print Modal (Invoice KU-003 / Kuitansi KU-001 / Tanda Terima KU-002 / Surat Pajak) -->
    <PenerimaanPrintModal
      :open="printOpen"
      :mode="printMode"
      :data="printPayload"
      :bank-account="activePrintBankAccount"
      @close="printOpen = false"
    />

    <!-- Syarat form yang belum terpenuhi saat Simpan, muncul dari kanan. -->
    <SideAlert :open="formSideAlert.open" :title="formSideAlert.title" :items="formSideAlert.items" @close="formSideAlert.open = false" />
  </div>
</template>

<style scoped>
.poital-penerimaan {
  width: 100%;
  max-width: 1440px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-bottom: 24px;
}

.rev-top-bar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.rev-title-group {
  flex: 1;
  min-width: 260px;
}

.rev-title {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
  font-weight: 600;
  letter-spacing: -0.025em;
  color: #111827;
}

.rev-subtitle {
  margin: 2px 0 0;
  font-size: 14px;
  color: #6b7280;
  line-height: 1.45;
  max-width: 680px;
}

.rev-top-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  flex-shrink: 0;
}

/* DropX Integrated Table Card Header */
.table-card-flush {
  padding: 0 !important;
  overflow: hidden;
}

.dropx-card-head {
  padding: 14px 18px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dropx-head-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.dropx-filter-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.dropx-toolbar-left,
.dropx-toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.filter-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.filter-toggle-btn.active {
  border-color: #034693;
  background: rgba(3, 70, 147, 0.06);
  color: #034693;
}

.filter-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9999px;
  background: #034693;
  color: #ffffff;
  font-size: 11px;
  font-weight: 500;
}

.adv-filter-tray {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 8px;
  background: #f9fafb;
  border: 1px solid #e5e7eb;
}

.master-seg-switch {
  display: inline-flex;
  align-items: center;
  padding: 3px;
  border-radius: 8px;
  background: #f3f4f6;
  gap: 3px;
}

.master-seg-btn {
  height: 30px;
  padding: 0 12px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #6b7280;
  font-size: 13px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease, box-shadow 140ms ease;
}

.master-seg-btn:hover:not(.active) {
  color: #111827;
}

.master-seg-btn.active {
  background: #ffffff;
  color: #111827;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
}

.dropx-search-box {
  position: relative;
  display: flex;
  align-items: center;
  width: 290px;
  max-width: 100%;
}

.dropx-search-box svg {
  position: absolute;
  left: 11px;
  color: #6b7280;
  pointer-events: none;
}

.dropx-search-input {
  width: 100%;
  height: 36px;
  padding: 0 12px 0 34px;
  border-radius: 8px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #111827;
  font-size: 13.5px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
  outline: none;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.dropx-search-input:focus {
  border-color: #034693;
  box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2);
}

.dropx-pill-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.dx-filter-tab {
  height: 32px;
  padding: 0 12px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #6b7280;
  font-size: 13px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}

.dx-filter-tab:hover:not(.active) {
  background: #f3f4f6;
  color: #111827;
}

.dx-filter-tab.active {
  background: #034693;
  color: #ffffff;
}

.dx-count {
  font-size: 11.5px;
  font-weight: 500;
  padding: 1px 6px;
  border-radius: 9999px;
  background: #f3f4f6;
  color: #6b7280;
}

.dx-filter-tab.active .dx-count {
  background: rgba(255, 255, 255, 0.22);
  color: #ffffff;
}

.dx-dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  flex-shrink: 0;
}

.dx-filter-tab.active .dx-dot {
  background: #ffffff;
}

.dot-emerald { background: #10b981; }
.dot-blue { background: #3b82f6; }
.dot-sky { background: #0ea5e9; }
.dot-amber { background: #f59e0b; }
.dot-red { background: #ef4444; }

.bh-filter-pills {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.bh-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 14px;
}

.bh-toolbar-selects {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.pill-select.compact {
  height: 36px;
  padding: 0 30px 0 11px;
  font-size: 13px;
  appearance: none;
  -webkit-appearance: none;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%236b7280' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 10px center;
  background-size: 14px 14px;
  cursor: pointer;
}

.pill-select.sort-select {
  color: #111827;
}

.row-num-cell {
  font-size: 13px;
  color: #6b7280;
  text-align: center;
  white-space: nowrap;
}

.bh-filter-pill {
  height: 32px;
  padding: 0 12px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: #6b7280;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}

.bh-filter-pill:hover:not(.active) {
  background: #f3f4f6;
  color: #111827;
}

.bh-filter-pill.active {
  background: #034693;
  color: #ffffff;
}

.tag-pill.warn-soft {
  background: #fef3c7;
  color: #92400e;
}

.entry-mode-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 16px;
}

.entry-mode-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  text-align: left;
  gap: 4px;
  padding: 12px 14px;
  border-radius: 14px;
  border: 1.5px solid #e2e8f0;
  background: #f8fafc;
  color: #334155;
  cursor: pointer;
  transition: all 0.15s ease;
}

.entry-mode-card strong {
  font-size: 0.85rem;
  color: #0b2144;
}

.entry-mode-card span {
  font-size: 0.74rem;
  color: #64748b;
  line-height: 1.3;
}

.entry-mode-card.active {
  background: #eff6ff;
  border-color: #0b2144;
  box-shadow: 0 0 0 2px rgba(11, 33, 68, 0.12);
}

.auto-sku-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 9px 14px;
  border-radius: 12px;
  background: #f8fafc;
  border: 1px dashed #cbd5e1;
  font-size: 0.8rem;
  color: #475569;
}

.poital-pv-select {
  width: 100%;
  min-width: 0;
  height: 44px;
  min-height: 44px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  border-radius: var(--radius-md, 10px) !important;
  border: 1px solid var(--border-subtle, #cbd5e1) !important;
  background: #ffffff !important;
  color: var(--text-primary, #0f172a) !important;
  font-size: 0.88rem;
  cursor: pointer;
}

:deep(.poital-pv-select .p-select-label) {
  padding: 0 4px 0 12px;
  font-size: 0.9rem;
  color: var(--text-primary, #0f172a);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

:deep(.poital-pv-select .p-select-label.p-placeholder) {
  color: #6b7280;
}

:deep(.poital-pv-select .p-select-dropdown) {
  width: 38px;
  padding-right: 2px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #6b7280;
}

:deep(.poital-pv-select .p-select-dropdown svg) {
  width: 14px;
  height: 14px;
}

.mini-action-btn.proof-ok {
  background: #ecfdf5;
  border-color: #a7f3d0;
  color: #047857;
}

.proof-upload-box {
  padding: 12px 14px;
  border-radius: 14px;
  border: 1px dashed #cbd5e1;
  background: #f8fafc;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.proof-upload-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 0.84rem;
  color: #0b2144;
}

.proof-thumb-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.proof-thumb {
  width: 52px;
  height: 52px;
  object-fit: cover;
  border-radius: 8px;
  border: 1px solid #cbd5e1;
  background: #ffffff;
}

.proof-file-name {
  font-size: 0.8rem;
  color: #334155;
  flex: 1;
  min-width: 140px;
  word-break: break-all;
}

.proof-viewer-box {
  border: 1px solid #e2e8f0;
  border-radius: 14px;
  overflow: hidden;
  background: #f8fafc;
}

.proof-full-img {
  display: block;
  width: 100%;
  max-height: 420px;
  object-fit: contain;
  background: #0f172a0a;
}

.proof-pdf-frame {
  width: 100%;
  height: 420px;
  border: none;
}

.proof-viewer-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  background: #ffffff;
  border-top: 1px solid #e2e8f0;
}

.proof-empty-box {
  padding: 20px;
  text-align: center;
  border-radius: 12px;
  background: #f8fafc;
  color: #64748b;
  font-size: 0.84rem;
}

@media (max-width: 680px) {
  .entry-mode-grid {
    grid-template-columns: 1fr;
  }
}

.pill-month-input,
.pill-select,
.pill-search-input {
  height: 36px;
  background: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  padding: 0 12px;
  font-size: 13.5px;
  font-weight: 400;
  color: #111827;
  outline: none;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
  transition: border-color 140ms ease, box-shadow 140ms ease;
}
.pill-month-input:focus,
.pill-select:focus,
.pill-search-input:focus {
  border-color: #034693;
  box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2);
}

.pill-search-input {
  min-width: 240px;
}

.pill-btn-navy {
  height: 36px;
  border: 1px solid #034693;
  border-radius: 8px;
  padding: 0 16px;
  background: #034693;
  color: #ffffff;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease;
}
.pill-btn-navy:hover:not(:disabled) {
  background: #023470;
  border-color: #023470;
}
.pill-btn-navy:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.mini-action-btn.modal-action-btn {
  /* Tombol aksi di footer modal disamakan ukurannya dengan pill-btn-soft (Cek Bukti, Tutup). */
  height: 36px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: 13.5px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.pill-btn-soft {
  height: 36px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  padding: 0 14px;
  background: #ffffff;
  color: #111827;
  font-size: 13.5px;
  font-weight: 500;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease;
}
.pill-btn-soft:hover { background: #f3f4f6; }

.pill-btn-danger {
  height: 36px;
  border: 1px solid #ef4444;
  border-radius: 8px;
  padding: 0 16px;
  background: #ef4444;
  color: #ffffff;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
}
.pill-btn-danger:hover { background: #dc2626; }

/* Unit Filter Compact Buttons */
.unit-filter-row {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.unit-pill {
  height: 30px;
  border: 1px solid transparent;
  border-radius: 6px;
  padding: 0 10px;
  background: transparent;
  color: #6b7280;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}
.unit-pill:hover:not(.active) {
  background: #f3f4f6;
  color: #111827;
}
.unit-pill.active {
  background: #034693;
  color: #ffffff;
}

/* DropX Luminous Gradient KPI Row */
.kpi-metric-row {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 16px;
}

.kpi-metric-row.cols-3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.dropx-kpi-card {
  position: relative;
  overflow: hidden;
  border-radius: 12px;
  padding: 15px 18px;
  color: #ffffff;
  display: flex;
  flex-direction: column;
  gap: 2px;
  border: none;
  box-shadow: 0 4px 14px -4px rgba(17, 24, 39, 0.16);
}

.dropx-kpi-card::before,
.dropx-kpi-card::after {
  content: '';
  position: absolute;
  border-radius: 9999px;
  pointer-events: none;
}

.dropx-kpi-card::before {
  width: 112px;
  height: 112px;
  right: -26px;
  top: -26px;
  background: rgba(255, 255, 255, 0.11);
}

.dropx-kpi-card::after {
  width: 82px;
  height: 82px;
  right: 22px;
  bottom: -36px;
  background: rgba(255, 255, 255, 0.06);
}

.kpi-grad-navy { background: linear-gradient(135deg, #0b2144 0%, #034693 100%); }
.kpi-grad-emerald { background: linear-gradient(135deg, #22c55e 0%, #10b981 55%, #059669 100%); }
.kpi-grad-ocean { background: linear-gradient(135deg, #38bdf8 0%, #0ea5e9 55%, #0284c7 100%); }
.kpi-grad-amber { background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%); }
.kpi-grad-slate { background: linear-gradient(135deg, #64748b 0%, #475569 100%); }

.unit-filter-bar-clean {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.kpi-top-row {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.kpi-label {
  font-size: 12.5px;
  font-weight: 400;
  color: rgba(255, 255, 255, 0.9);
}

.kpi-icon-box {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.18);
  color: #ffffff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.kpi-value {
  position: relative;
  z-index: 1;
  margin-top: 4px;
  font-size: clamp(1.2rem, 1.45vw, 1.42rem);
  line-height: 1.2;
  font-weight: 700;
  color: #ffffff;
  letter-spacing: -0.025em;
  overflow-wrap: anywhere;
}

.kpi-foot {
  position: relative;
  z-index: 1;
  margin-top: 2px;
  font-size: 12px;
  font-weight: 400;
  color: rgba(255, 255, 255, 0.84);
}

/* Sub-Nav Underline Strip & DropX Pure White Cards */
.rev-tab-strip,
.subtab-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  border-bottom: 1px solid #e5e7eb;
  padding-bottom: 6px;
}

.tab-pills {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: -7px;
}

.tab-pill {
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: #6b7280;
  font-size: 13.5px;
  font-weight: 500;
  padding: 8px 12px 10px;
  border-radius: 6px 6px 0 0;
  cursor: pointer;
  transition: color 140ms ease, border-color 140ms ease;
}
.tab-pill:hover {
  color: #111827;
}
.tab-pill.active {
  color: #034693;
  border-bottom-color: #034693;
  font-weight: 600;
}

.poital-card {
  background: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 20px;
  box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05);
  min-width: 0;
}

.rev-stack { display: flex; flex-direction: column; gap: 16px; }
.split-2-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }

.card-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}

.card-title { margin: 0; font-size: 14.5px; font-weight: 600; letter-spacing: -0.015em; color: #111827; }
.card-sub { display: block; font-size: 13px; font-weight: 400; color: #6b7280; margin-top: 2px; }
.btn-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

/* Aging Piutang Strip */
.aging-strip-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}

.aging-bucket-card {
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 14px 16px;
  background: #ffffff;
  box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  cursor: pointer;
  text-align: left;
  transition: transform 140ms ease, border-color 140ms ease;
}
.aging-bucket-card:hover { transform: translateY(-1px); border-color: #d1d5db; }
.aging-bucket-card span { font-size: 12.5px; font-weight: 400; color: #6b7280; }
.aging-bucket-card strong { font-size: 16px; font-weight: 600; letter-spacing: -0.02em; color: #111827; }
.aging-bucket-card.warn strong { color: #d97706; }
.aging-bucket-card.danger strong { color: #ef4444; }
.aging-bucket-card.active { border-color: #034693; background: rgba(3, 70, 147, 0.04); }

/* Exact DropX Data Table */
.table-wrap { width: 100%; overflow-x: auto; }
.clean-table { width: 100%; border-collapse: collapse; }
.clean-table th {
  text-align: left;
  font-size: 12px;
  line-height: 16px;
  font-weight: 500;
  color: #6b7280;
  background: #fafafa;
  padding: 10px 8px;
  border-top: 1px solid #e5e7eb;
  border-bottom: 1px solid #e5e7eb;
  white-space: nowrap;
}
.clean-table td {
  padding: 10px 8px;
  font-size: 13px;
  font-weight: 400;
  line-height: 19px;
  color: #111827;
  border-bottom: 1px solid #f3f4f6;
  vertical-align: middle;
}
.clean-table th:first-child,
.clean-table td:first-child {
  padding-left: 16px;
}
.clean-table th:last-child,
.clean-table td:last-child {
  padding-right: 16px;
}
.clean-table tbody tr:hover td {
  background: rgba(249, 250, 251, 0.85);
}
.clean-table.compact td, .clean-table.compact th { padding: 9px 8px; font-size: 12.5px; }
.col-num,
.clean-table th.col-num { text-align: right; white-space: nowrap; }
.nowrap-cell { white-space: nowrap; }
.muted-money { color: #6b7280; }
.doc-link-btn {
  border: none;
  background: transparent;
  padding: 0;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
  text-decoration-thickness: 1px;
  text-underline-offset: 3px;
  transition: color 140ms ease;
}
.doc-link-btn:hover {
  color: #023470;
  text-decoration: underline;
  text-decoration-color: rgba(3, 70, 147, 0.38);
}
.payer-line {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 5px;
  min-width: 0;
}
.payer-line strong {
  font-weight: 500;
  color: #111827;
}
.payer-name-trim {
  max-width: 148px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.desc-clamp {
  max-width: 185px;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.desc-single {
  max-width: 185px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cat-main {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  font-weight: 500;
  color: #111827;
}
.cat-method {
  font-weight: 400;
  color: #4b5563;
}
.meta-dot {
  color: #cbd5e1;
}
.calm-actions {
  gap: 4px;
}
.row-ico-btn {
  position: relative;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: #6b7280;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
}
.row-ico-btn:hover:not(:disabled) {
  background: #f3f4f6;
  color: #111827;
}
.row-ico-btn.has-proof {
  color: #034693;
  background: rgba(3, 70, 147, 0.06);
}
.row-ico-btn.has-proof:hover {
  background: rgba(3, 70, 147, 0.12);
}
.row-ico-btn .ico-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: #10b981;
  box-shadow: 0 0 0 1.5px #ffffff;
}
.row-ico-btn.is-locked {
  color: #d1d5db;
  cursor: not-allowed;
}
.mini-action-btn.ghost {
  border-color: transparent;
  background: transparent;
  color: #4b5563;
}
.mini-action-btn.ghost:hover:not(:disabled) {
  background: #f3f4f6;
  color: #111827;
}
.mini-action-btn.ghost-danger {
  border-color: transparent;
  background: transparent;
  color: #6b7280;
}
.mini-action-btn.ghost-danger:hover:not(:disabled) {
  background: rgba(239, 68, 68, 0.08);
  color: #dc2626;
}
.mono-sub {
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-feature-settings: 'tnum' 1;
  font-size: 11.5px;
  font-weight: 500;
  color: #6b7280;
}
.review-meta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
  padding: 12px 14px;
  border-radius: 10px;
  background: #f9fafb;
  border: 1px solid #e5e7eb;
}
.review-meta-grid > div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.review-meta-grid span { font-size: 12px; color: #6b7280; }
.review-meta-grid strong { font-size: 13.5px; color: #111827; }
.empty-cell { text-align: center; padding: 32px !important; color: #6b7280; }
.row-void { opacity: 0.6; }
.summary-row td { background: #f9fafb; border-top: 1px solid #d1d5db; font-weight: 600; }

.mono-code {
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-feature-settings: 'tnum' 1;
  font-size: 13px;
  font-weight: 500;
  letter-spacing: -0.005em;
  color: #034693;
}
.cell-sub { font-size: 12px; color: #6b7280; margin-top: 2px; }
.cell-warn { font-size: 12px; color: #d97706; font-weight: 500; margin-top: 2px; }
.cell-warn-red { font-size: 12px; color: #dc2626; font-weight: 600; margin-top: 2px; }
.coa-missing { color: #dc2626; font-weight: 600; }
.form-busy button[type='submit'] { pointer-events: none; opacity: 0.6; }
.doc-btns { display: inline-flex; gap: 6px; justify-content: flex-end; }
.row-ico-btn.active { background: #e0ecff; color: #1d4ed8; }
.doc-preview-row td { background: #f8fafc; padding: 10px 12px; }
.doc-preview-img { display: block; max-width: 100%; max-height: 420px; margin: 0 auto; border-radius: 8px; object-fit: contain; }
.doc-preview-frame { display: block; width: 100%; height: 420px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; }
.link-mini-btn { margin-left: 8px; border: 0; background: none; padding: 0; color: #1d4ed8; font-size: 0.78rem; font-weight: 600; cursor: pointer; text-decoration: underline; }
.alert-inline-link { margin-left: 6px; font-weight: 600; color: inherit; text-decoration: underline; white-space: nowrap; }
.manual-customer { display: grid; grid-template-columns: minmax(0, 1fr) 200px; gap: 8px; }
.unit-mini-tag {
  display: inline-block; padding: 1px 7px; border-radius: 9999px;
  background: #f3f4f6; color: #4b5563; font-size: 11px; font-weight: 500;
}
.adhoc-mini-tag {
  display: inline-block; padding: 1px 7px; border-radius: 9999px;
  background: #fef3c7; color: #92400e; font-size: 11px; font-weight: 600;
}

/* DropX True Borderless Soft Rounded-Full Status Pills */
.tag-pill {
  display: inline-flex; align-items: center; padding: 2px 10px; height: 22px;
  border-radius: 9999px; font-size: 12px; font-weight: 500; white-space: nowrap; border: none;
}
.tag-pill.ok { background: rgba(16, 185, 129, 0.12); color: #059669; }
.tag-pill.info { background: rgba(59, 130, 246, 0.12); color: #2563eb; }
.tag-pill.muted { background: #f3f4f6; color: #4b5563; }
.tag-pill.danger { background: rgba(239, 68, 68, 0.12); color: #dc2626; }
.tag-pill.warn-soft { background: rgba(245, 158, 11, 0.14); color: #d97706; }

.overdue-chip {
  display: inline-block; margin-top: 2px; padding: 2px 8px; border-radius: 9999px;
  background: rgba(239, 68, 68, 0.1); color: #dc2626; font-size: 11px; font-weight: 500;
}

.inline-actions { display: inline-flex; gap: 6px; justify-content: flex-end; flex-wrap: nowrap; align-items: center; }
.inline-actions.inv-actions { display: inline-grid; grid-template-columns: repeat(2, auto); gap: 5px; justify-content: end; }
.mini-action-btn {
  border: 1px solid #e5e7eb; border-radius: 6px; padding: 3px 8px; height: 27px; font-size: 12px; font-weight: 500;
  background: #ffffff; color: #374151; cursor: pointer; white-space: nowrap;
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
}
.mini-action-btn:hover:not(:disabled) { background: #f3f4f6; color: #111827; }
.mini-action-btn.navy { background: #034693; border-color: #034693; color: #ffffff; }
.mini-action-btn.navy:hover:not(:disabled) { background: #023470; }
.mini-action-btn.soft { background: #ffffff; border-color: #e5e7eb; color: #374151; }
.mini-action-btn.warn { background: rgba(245, 158, 11, 0.12); border-color: transparent; color: #b45309; }
.mini-action-btn.danger { background: rgba(239, 68, 68, 0.1); border-color: transparent; color: #dc2626; }
.mini-action-btn.approve-ok { background: #10b981; border-color: #10b981; color: #ffffff; }
.mini-action-btn.approve-ok:hover:not(:disabled) { background: #059669; }
.mini-action-btn.revise-warn { background: rgba(245, 158, 11, 0.12); color: #b45309; border-color: transparent; }
.mini-action-btn.locked-print,
.mini-action-btn:disabled {
  background: #f3f4f6;
  border-color: #e5e7eb;
  color: #9ca3af;
  cursor: not-allowed;
}
.bh-filter-pill.warn-pill { background: rgba(245, 158, 11, 0.12); color: #b45309; }
.bh-filter-pill.danger-pill { background: rgba(239, 68, 68, 0.1); color: #dc2626; }
.tab-pending-dot {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 18px; height: 18px; padding: 0 5px; margin-left: 5px;
  border-radius: 9999px; background: #f59e0b; color: #ffffff;
  font-size: 11px; font-weight: 600; line-height: 1;
}

.overpay-note {
  margin-top: 12px; padding: 10px 12px; border-radius: 12px; background: #fef9ed; color: #92400e; font-size: 0.8rem;
}
.text-pos { color: #059669; }

/* Clean Modal Forms */
.clean-form { display: flex; flex-direction: column; gap: 8px; }
.clean-form .input { height: 40px; min-height: 40px; font-size: 0.875rem; box-sizing: border-box; }
.clean-form textarea.input {
  height: auto;
  min-height: 144px;
  padding: 10px 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.84rem;
  line-height: 1.5;
}
.clean-form :deep(.poital-pv-select) { height: 40px; min-height: 40px; font-size: 0.875rem; }
.clean-form :deep(.currency-input-wrap) { height: 40px; min-height: 40px; box-sizing: border-box; }
.clean-form :deep(.currency-field) { min-height: 38px; padding: 6px 10px; font-size: 0.875rem; }
.form-2col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; align-items: end; }
.form-3col { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; align-items: end; }
.form-4col { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; align-items: end; }
.inline-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; align-items: end; }
.inline-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; align-items: end; }
.field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.field label { font-size: 0.78rem; font-weight: 600; color: var(--text-secondary); }
.field-head-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.inline-link-btn {
  border: none; background: transparent; padding: 0; color: #034693; font-size: 0.76rem; font-weight: 700; cursor: pointer;
}
.inline-link-btn:hover { text-decoration: underline; }
.pill-btn-outline {
  display: inline-flex; align-items: center; gap: 6px;
  border: 1px solid #cbd5e1; border-radius: 8px; padding: 5px 11px;
  background: #ffffff; color: #0b2144; font-size: 0.78rem; font-weight: 600; cursor: pointer;
  white-space: nowrap; transition: background 140ms ease, border-color 140ms ease;
}
.pill-btn-outline:hover { background: #eff6ff; border-color: #93c5fd; color: #034693; }
.check-align { justify-content: center; height: 40px; padding-bottom: 0; }
.check-label { display: inline-flex; align-items: center; gap: 8px; font-size: 0.84rem; color: var(--text-primary); cursor: pointer; }

.lines-box {
  padding: 8px 10px; border-radius: 12px; background: var(--bg-subtle); display: flex; flex-direction: column; gap: 6px;
}
.lines-head { display: flex; justify-content: space-between; align-items: center; font-size: 0.82rem; }
.line-item-card {
  display: flex; flex-direction: column; gap: 6px; padding: 8px 10px;
  border-radius: 10px; background: #ffffff; border: 1px solid var(--border-subtle, #e2e8f0);
}
.line-card-top {
  display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr); gap: 10px; align-items: end;
}
.line-card-top.has-del {
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) 34px;
}
.line-del-btn { height: 40px; width: 34px; display: inline-flex; align-items: center; justify-content: center; font-size: 1rem; padding: 0; }
.line-card-bottom {
  display: grid; grid-template-columns: 68px 96px 68px 96px minmax(170px, 1.2fr) minmax(150px, 1fr); gap: 8px; align-items: end;
}
.line-sub-col { text-align: right; }
.line-sub-val {
  min-height: 40px; display: flex; align-items: center; justify-content: flex-end;
  padding: 0 12px; border-radius: var(--radius-md, 10px); background: #f8fafc; border: 1px solid #e2e8f0;
  font-size: 0.86rem; font-weight: 700; color: #0b2144; white-space: nowrap;
}
.direct-calc-strip {
  display: grid; grid-template-columns: 88px auto 116px auto minmax(110px, 1fr) auto minmax(120px, 1fr);
  gap: 8px; align-items: end; padding: 10px 12px; border-radius: 12px;
  background: #f8fafc; border: 1px solid #e2e8f0;
}
.direct-calc-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.direct-calc-field label { font-size: 0.7rem; font-weight: 650; color: var(--text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.direct-calc-op { padding-bottom: 11px; font-weight: 700; color: #64748b; text-align: center; }
.direct-calc-rate { display: flex; flex-direction: column; gap: 2px; padding-bottom: 6px; }
.direct-calc-rate span { font-size: 0.69rem; color: var(--text-secondary); }
.direct-calc-rate strong { font-size: 0.85rem; color: #0b2144; }

.extra-accordion-btn {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%;
  padding: 9px 14px; border-radius: 12px; border: 1px dashed #cbd5e1; background: #f8fafc;
  color: #034693; font-size: 0.78rem; font-weight: 650; cursor: pointer; text-align: left;
  transition: background 140ms ease, border-color 140ms ease;
}
.extra-accordion-btn:hover { background: #eff6ff; border-color: #93c5fd; }
.extra-accordion-panel {
  display: flex; flex-direction: column; gap: 10px;
  padding: 12px 14px; border-radius: 14px; background: #f8fafc; border: 1px solid #e2e8f0;
}
/* Detail opsional invoice dalam satu baris: Nama PIC | Catatan khusus. */
.extra-accordion-panel.extra-2col { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 10px; }

.entry-mode-grid.cols-2 {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.auto-tax-banner {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 14px;
  border-radius: 10px;
  background: rgba(3, 70, 147, 0.05);
  border: 1px solid rgba(3, 70, 147, 0.18);
}

.auto-tax-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 13px;
  color: #111827;
}

.auto-tax-head strong {
  font-weight: 600;
  color: #034693;
}

.auto-tax-badge {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 9px;
  border-radius: 9999px;
  background: #034693;
  color: #ffffff;
  font-size: 11.5px;
  font-weight: 500;
}

.auto-tax-sep {
  color: #cbd5e1;
}

.auto-tax-sub {
  font-size: 12px;
  color: #6b7280;
}

.form-req-legend {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12px;
  color: #6b7280;
  margin-bottom: -2px;
}

.legend-dot {
  color: #cbd5e1;
}

.req-star {
  color: #dc2626;
  font-weight: 600;
  margin-left: 1px;
}

.opt-tag {
  display: inline-block;
  margin-left: 5px;
  font-size: 11px;
  font-weight: 400;
  color: #9ca3af;
}

.bh-bottom-split {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr);
  gap: 12px;
  align-items: start;
  margin-top: 0;
}

.bh-left-col {
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
  gap: 8px;
  min-width: 0;
}

.bh-upload-drop {
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 11px 13px;
  border-radius: 10px;
  border: 1px dashed #d1d5db;
  background: #ffffff;
  cursor: pointer;
  flex: 0 0 auto;
  transition: border-color 140ms ease, background 140ms ease;
}

.bh-upload-drop:hover {
  border-color: #034693;
  background: rgba(3, 70, 147, 0.03);
}

.bh-upload-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  background: #f3f4f6;
  color: #034693;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.bh-upload-copy {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.bh-upload-copy strong {
  font-size: 12.5px;
  font-weight: 500;
  color: #111827;
}

.bh-upload-copy > span {
  font-size: 11.5px;
  color: #6b7280;
  line-height: 1.35;
}

.bh-upload-filled {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  flex: 0 0 auto;
}

.bh-file-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.bh-file-meta strong {
  font-size: 12.5px;
  font-weight: 500;
  color: #111827;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bh-file-meta span {
  font-size: 11.5px;
  color: #059669;
}

.bh-file-acts {
  display: inline-flex;
  gap: 6px;
  flex-shrink: 0;
}

.bh-extra-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: transparent;
  padding: 4px 2px;
  color: #4b5563;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  transition: color 140ms ease;
}

.bh-extra-link:hover {
  color: #034693;
}

.bh-chev {
  transition: transform 160ms ease;
  flex-shrink: 0;
}

.bh-chev.open {
  transform: rotate(90deg);
}

.bh-extra-count {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 9999px;
  background: rgba(3, 70, 147, 0.1);
  color: #034693;
  font-size: 11px;
  font-weight: 500;
}

.bh-receipt-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 10px 13px;
  border-radius: 10px;
  background: #f9fafb;
  border: 1px solid #e5e7eb;
}

.bh-receipt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bh-receipt-title {
  font-size: 11.5px;
  font-weight: 600;
  color: #4b5563;
  letter-spacing: 0.02em;
  text-transform: uppercase;
}

.bh-receipt-rows {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.bh-r-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 12.5px;
  color: #4b5563;
}

.bh-r-row strong {
  font-weight: 500;
  color: #111827;
}

.bh-receipt-total {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  padding-top: 7px;
  border-top: 1px solid #e5e7eb;
}

.bh-receipt-total span {
  font-size: 12.5px;
  font-weight: 600;
  color: #111827;
}

.bh-receipt-total strong {
  font-size: 15px;
  font-weight: 600;
  color: #034693;
  letter-spacing: -0.02em;
}

.bh-receipt-foot {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11.5px;
  color: #6b7280;
}

.kw-cat-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.kw-cat-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1.5px solid #e5e7eb;
  background: #ffffff;
  text-align: left;
  cursor: pointer;
  transition: border-color 140ms ease, background 140ms ease;
}

.kw-cat-card strong {
  font-size: 13.5px;
  font-weight: 600;
  color: #111827;
}

.kw-cat-card span {
  font-size: 12px;
  color: #6b7280;
}

.kw-cat-card:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.kw-cat-card.active {
  border-color: #034693;
  background: rgba(3, 70, 147, 0.05);
}

.kw-cat-card.active strong {
  color: #034693;
}

.bh-empty-picker {
  padding: 12px 14px;
  border-radius: 10px;
  background: #f9fafb;
  border: 1px solid #e5e7eb;
  font-size: 13px;
  color: #6b7280;
}

.live-tax-preview {
  display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px;
  padding: 12px 14px; border-radius: 14px; background: #f8fafc;
}
.live-tax-preview > div { display: flex; flex-direction: column; gap: 2px; }
.live-tax-preview span { font-size: 0.69rem; color: var(--text-secondary); }
.live-tax-preview strong { font-size: 0.84rem; color: var(--text-primary); }
.live-tax-preview .highlight strong { color: #034693; }

.pay-banner {
  display: flex; justify-content: space-between; align-items: center; gap: 12px;
  padding: 12px 14px; border-radius: 14px; background: #eff6ff;
}
/* Kolom kanan banner (tanggal atau label di atas, nominal di bawah) supaya tidak menempel. */
.pay-banner > .col-num {
  display: flex; flex-direction: column; align-items: flex-end; gap: 4px; flex-shrink: 0;
}

.modal-foot {
  position: sticky;
  /* Menempel ke tepi bawah modal: modal-body punya padding bawah 24px, sticky mengikuti padding itu. */
  bottom: -24px;
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 0 18px;
  margin-bottom: -24px;
  margin-top: 2px;
  background: var(--bg-surface, #ffffff);
  border-top: 1px solid var(--border-subtle, #e2e8f0);
  z-index: 5;
}

@media (max-width: 1120px) {
  .kpi-metric-row, .aging-strip-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .split-2-grid { grid-template-columns: 1fr; }
  .live-tax-preview { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@media (max-width: 768px) {
  .bh-bottom-split {
    grid-template-columns: 1fr;
  }
  .form-4col {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .pill-month-input,
  .pill-select,
  .pill-search-input,
  .pill-btn-navy,
  .pill-btn-soft,
  .pill-btn-danger,
  .modal-action-btn,
  .dropx-search-input {
    min-height: 44px;
    height: auto;
  }
  .unit-pill,
  .dx-filter-tab,
  .tab-pill,
  .mini-action-btn {
    min-height: 40px;
  }
  .dropx-search-box {
    width: 100%;
  }
  .rev-top-actions {
    width: 100%;
  }
}

@media (max-width: 680px) {
  .kpi-metric-row, .aging-strip-grid, .form-2col, .form-3col, .line-card-top, .line-card-bottom, .direct-calc-strip { grid-template-columns: 1fr; }
  .dropx-kpi-card { padding: 16px; }
  .dropx-card-head { padding: 14px 14px 12px; }
  .direct-calc-op { display: none; }
  .line-sub-col { text-align: left; }
  .line-sub-val { justify-content: flex-start; }
  .pill-search-input { width: 100%; min-width: 0; }
  .bh-toolbar-selects { width: 100%; }
  .bh-toolbar-selects .pill-select { flex: 1 1 calc(50% - 4px); min-width: 140px; }
  .poital-card { padding: 14px; }
}
.lk-summary { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; padding: 10px 12px; border-radius: 10px; background: #f8fafc; border: 1px solid #e2e8f0; }
.lk-summary span { display: block; font-size: 12px; color: #64748b; }
.lk-summary strong { font-size: 14px; color: #0f172a; }
.lk-pick-row { display: flex; gap: 8px; align-items: center; }
.lk-pick-row .poital-pv-select { flex: 1; }
.lk-new-btn { flex-shrink: 0; width: 44px; height: 44px; border-radius: var(--radius-md, 10px); border: 1px solid var(--border-subtle, #cbd5e1); background: #fff; color: #034693; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: background 140ms ease, border-color 140ms ease; }
.lk-new-btn:hover:not(:disabled) { background: rgba(3, 70, 147, 0.06); border-color: #034693; }
.lk-new-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.lk-opt { display: flex; flex-direction: column; gap: 2px; width: 100%; min-width: 0; }
.lk-opt-top { display: flex; justify-content: space-between; gap: 12px; }
.lk-opt-amt { font-weight: 600; color: #0f172a; white-space: nowrap; }
.lk-opt-sub { font-size: 12px; color: #64748b; }
.lk-opt-same { margin-left: 6px; padding: 1px 6px; border-radius: 999px; background: #ecfdf5; color: #047857; font-size: 11px; }
.lk-detail { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; padding: 10px 12px; border-radius: 10px; border: 1px solid #e2e8f0; }
.lk-detail span { display: block; font-size: 12px; color: #64748b; }
.lk-detail strong { font-size: 13.5px; color: #0f172a; }
.lk-detail-wide { grid-column: 1 / -1; }
.lk-warn { font-size: 12px; color: #b91c1c; font-weight: 600; }
.lk-stage { font-size: 12px; color: #1e3a8a; }
@media (max-width: 640px) {
  .lk-summary { grid-template-columns: 1fr; }
  .lk-detail { grid-template-columns: repeat(2, 1fr); }
}

/* FIN-70: peringatan tagihan neto berbeda dari Buku Harian */
.bh-compare-warn { margin: 6px 0 0; padding: 8px 10px; border-radius: 8px; background: #fef2f2; color: #b91c1c; font-size: 0.78rem; line-height: 1.4; }
.input-locked { background: #f1f5f9; color: #475569; cursor: not-allowed; pointer-events: none; -webkit-text-fill-color: #475569; opacity: 1; }

/* Group document, payer, status and actions in one mobile ledger entry. */
@media (max-width: 870px), (min-width:1025px) and (max-width:1140px) {
  .daily-list,.daily-list tbody { display:block }
  .daily-list thead { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%) }
  .daily-list tbody tr { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:10px; padding:16px; border-top:1px solid #dde5ec }
  .daily-list tbody tr td { padding:0; min-width:0; border:none; white-space:normal; overflow-wrap:anywhere }
  .daily-list tbody tr td:is(:first-child,:nth-child(2),:last-child) { grid-column:1/-1; text-align:left }
  .daily-list tbody tr td:nth-child(3) { text-align:left }
  .daily-list tbody tr td:nth-child(4) { text-align:right; max-width:145px }
  .daily-list .inline-actions { flex-wrap:wrap; justify-content:flex-start; gap:8px; width:100% }
  .daily-list .inline-actions :is(.row-ico-btn,.mini-action-btn) { min-height:40px; min-width:40px }
  .daily-list .row-ico-btn { background:#f1f5f9 }
  .daily-list .payer-line { flex-wrap:wrap }
  .daily-list :is(.desc-single,.payer-name-trim,.doc-link-btn,.tag-pill,.cell-sub) { white-space:normal; max-width:100% }
  .daily-list .money { font-size:15px }
  .dropx-card-head .dropx-toolbar-left,.dropx-card-head .dropx-toolbar-right { width:100% }
  .dropx-card-head .dropx-toolbar-left > :is(select,.dropx-search-box) { flex:1 1 100%; max-width:100%; width:100%; min-width:0 }
  .dropx-card-head .dropx-toolbar-right button { flex:1 1 auto; justify-content:center }
  .dropx-card-head .dropx-pill-row { gap:5px }
}
@media (max-width:374px) {
  .daily-list tbody tr { grid-template-columns:minmax(0,1fr) }
  .daily-list tbody tr td:nth-child(4) { text-align:left; max-width:100% }
}
</style>
