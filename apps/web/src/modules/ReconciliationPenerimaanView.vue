<script setup lang="ts">
import { ref, computed, watch, onMounted } from "vue";
import { useAuthStore } from "../stores/auth";
import { useRoute, useRouter } from "vue-router";
import { apiFetch, downloadApiBlob } from "../services/api";
import { formatRupiah, formatDate, formatDateTime } from "../utils/format";
import StateBanner from "../components/StateBanner.vue";
import ModalDialog from "../components/ModalDialog.vue";
import AlertBanner from "../components/AlertBanner.vue";
import CurrencyInput from "../components/CurrencyInput.vue";
import TablePagination from "../components/TablePagination.vue";

const auth = useAuthStore();
const router = useRouter();

const loading = ref(true);
const errorMsg = ref("");
const feedbackMsg = ref("");
const modalErrorMsg = ref("");

const bankAccounts = ref<any[]>([]);
const statementImports = ref<any[]>([]);
const selectedImport = ref<any>(null);
const selectedAccountId = ref<string>("");
const accountSummary = ref<any>(null);
const penerimaanCandidates = ref<any>(null);
const autoMatching = ref(false);
const finalizing = ref(false);

// Table filters & pagination
const lineStatusFilter = ref<
  "ALL" | "UNMATCHED" | "MATCHED" | "EXCEPTION" | "NEEDS_REVIEW"
>("ALL");
const lineSearch = ref("");
const candidateSearch = ref("");
const reconPage = ref(1);
const reconPageSize = ref(15);

// Preview & Import Modal State
const importModalOpen = ref(false);
const importEntryTab = ref<"upload" | "manual">("upload");
const previewResult = ref<any>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);
const isUploading = ref(false);
const isPreviewing = ref(false);
const isCommitting = ref(false);
const uploadedFileName = ref("");
const uploadedFileBase64 = ref("");
const uploadedSheetNames = ref<string[]>([]);
const selectedSheetName = ref("");
const parsedTotals = ref<{ totalCredit: number; totalDebit: number }>({
  totalCredit: 0,
  totalDebit: 0,
});

// Finalize Confirm Modal
const finalizeModalOpen = ref(false);

function getCurrentPeriodMeta() {
  const now = new Date();
  const months = [
    "Januari",
    "Februari",
    "Maret",
    "April",
    "Mei",
    "Juni",
    "Juli",
    "Agustus",
    "September",
    "Oktober",
    "November",
    "Desember",
  ];
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return {
    periodLabel: `${months[now.getMonth()]} ${yyyy}`,
    fileSlug: `${yyyy}-${mm}`,
    todayIso: `${yyyy}-${mm}-${dd}`,
  };
}

const initialPeriodMeta = getCurrentPeriodMeta();
const importForm = ref({
  bankAccountId: "",
  periodLabel: initialPeriodMeta.periodLabel,
  fileName: `mutasi-mandiri-${initialPeriodMeta.fileSlug}.xlsx`,
  rows: [] as Array<{
    transactionDate: string;
    description: string;
    referenceNo: string;
    direction: "CREDIT" | "DEBIT";
    amount: number;
  }>,
});

// Reconcile Line Modal
const matchModalOpen = ref(false);
const selectedLine = ref<any>(null);
const isSavingMatch = ref(false);
const matchForm = ref({
  matchStatus: "MATCHED" as
    | "MATCHED"
    | "NEEDS_REVIEW"
    | "EXCEPTION"
    | "UNMATCHED",
  matchedEntityType: "Payment",
  matchedEntityId: "" as string,
  matchedDocNumber: "",
  exceptionNote: "",
});

/** FIN-40: peruntukan rekening dari server (kolom BankAccount.domain), tidak ditebak dari kode atau nama bank. */
function getAccountDomain(acc: any): "PENERIMAAN" | "PENGELUARAN" {
  return acc?.domain === "PENERIMAAN" ? "PENERIMAAN" : "PENGELUARAN";
}

function getFriendlyAccountTitle(acc: any): string {
  if (!acc) return "Rekening Bank PMO";
  return acc.accountNumberMasked
    ? `${acc.bankName} (${acc.accountNumberMasked})`
    : acc.bankName;
}

function getFriendlyAccountHint(acc: any): string {
  if (!acc) return "";
  const purpose =
    getAccountDomain(acc) === "PENERIMAAN"
      ? "Rekening Penerimaan"
      : "Rekening Pengeluaran";
  return acc.accountHolder ? `${purpose} · ${acc.accountHolder}` : purpose;
}

const visibleBankAccounts = computed(() => {
  return bankAccounts.value.filter((acc) => {
    const dom = getAccountDomain(acc);
    if (dom === "PENERIMAAN" && !auth.canAccessPenerimaan) return false;
    if (dom === "PENGELUARAN" && !auth.canAccessPengeluaran) return false;
    if (auth.activeWorkspace === "PENERIMAAN") return dom === "PENERIMAAN";
    if (auth.activeWorkspace === "PENGELUARAN") return dom === "PENGELUARAN";
    return true;
  });
});

const mandiriAccount = computed(
  () =>
    visibleBankAccounts.value.find(
      (b) => getAccountDomain(b) === "PENERIMAAN",
    ) || visibleBankAccounts.value[0],
);

const btnAccount = computed(
  () =>
    visibleBankAccounts.value.find(
      (b) => getAccountDomain(b) === "PENGELUARAN",
    ) || visibleBankAccounts.value[0],
);

const selectedAccount = computed(
  () =>
    visibleBankAccounts.value.find((b) => b.id === selectedAccountId.value) ||
    visibleBankAccounts.value[0] ||
    null,
);

// Dua mode di bawah Rekonsiliasi Bank (workspace Penerimaan):
// - 'mutasi' (/penerimaan/mutasi-bank): upload dan lihat mutasi saja (tanpa status cocok, dokumen, aksi).
// - 'rekonsiliasi' (/penerimaan/rekonsiliasi): pantau pencocokan mutasi terhadap Buku Harian, lihat detail pencocokan, dan tandai mutasi.
const reconRoute = useRoute();
const reconMode = computed<"mutasi" | "rekonsiliasi">(() =>
  reconRoute.meta.reconMode === "mutasi" ? "mutasi" : "rekonsiliasi",
);
const isMutasiView = computed(() => reconMode.value === "mutasi");
const isRekonView = computed(() => reconMode.value === "rekonsiliasi");
const selectedAccountDomain = computed<"PENERIMAAN" | "PENGELUARAN">(() =>
  getAccountDomain(selectedAccount.value),
);

watch(reconMode, () => {
  lineStatusFilter.value = "ALL";
  lineSearch.value = "";
  reconPage.value = 1;
});

const accountImports = computed(() => {
  if (!selectedAccountId.value) return statementImports.value;
  return statementImports.value.filter(
    (imp) => imp.bankAccountId === selectedAccountId.value,
  );
});

// Riwayat upload mutasi (menu Mutasi Bank): daftar batch impor rekening terpilih, terbaru dulu.
const historyModalOpen = ref(false);
const historyPage = ref(1);
const historyPageSize = ref(10);
const paginatedImportHistory = computed(() => {
  const start = (historyPage.value - 1) * historyPageSize.value;
  return accountImports.value.slice(start, start + historyPageSize.value);
});
watch(selectedAccountId, () => {
  historyPage.value = 1;
});
function viewImportFromHistory(imp: any) {
  selectedImport.value = imp;
  showAllImports.value = false;
  lineStatusFilter.value = "ALL";
  lineSearch.value = "";
  historyModalOpen.value = false;
}

// Menu Mutasi Bank & Rekonsiliasi Pendapatan: tampilkan semua file upload rekening ini sekaligus, atau satu file saja.
const showAllImports = ref(true);
const viewAllImports = computed(() => showAllImports.value && accountImports.value.length > 0);
const fileFilter = computed<string>({
  get: () => (viewAllImports.value ? "ALL" : selectedImport.value?.id || "ALL"),
  set: (v) => {
    if (v === "ALL") {
      showAllImports.value = true;
      return;
    }
    showAllImports.value = false;
    selectedImport.value = accountImports.value.find((x) => x.id === v) || selectedImport.value;
  },
});
/** Baris mutasi yang ditampilkan: gabungan semua file (terbaru dulu) atau baris file terpilih. */
const tableLines = computed<any[]>(() => {
  if (!viewAllImports.value) return selectedImport.value?.lines || [];
  return accountImports.value
    .flatMap((imp) => (imp.lines || []).map((l: any) => ({ ...l, _fileName: imp.fileName, _importStatus: imp.status })))
    .sort((a, b) => String(b.transactionDate).localeCompare(String(a.transactionDate)));
});
const lineLocked = (line: any) => (line._importStatus ?? selectedImport.value?.status) === "FINALIZED";

/** Statistik murni mutasi (untuk KPI card menu Mutasi Bank tanpa status pencocokan). */
const mutasiStats = computed(() => {
  const lines = tableLines.value;
  let totalCredit = 0;
  let totalDebit = 0;
  let creditCount = 0;
  let debitCount = 0;
  let minDate = "";
  let maxDate = "";
  for (const l of lines) {
    const amt = Number(l.amount || 0);
    if (l.direction === "DEBIT") {
      totalDebit += amt;
      debitCount++;
    } else {
      totalCredit += amt;
      creditCount++;
    }
    const d = String(l.transactionDate || "").slice(0, 10);
    if (d) {
      if (!minDate || d < minDate) minDate = d;
      if (!maxDate || d > maxDate) maxDate = d;
    }
  }
  const dateRangeLabel =
    minDate && maxDate
      ? minDate === maxDate
        ? formatDate(minDate)
        : `${formatDate(minDate)} s.d. ${formatDate(maxDate)}`
      : "";
  return {
    total: lines.length,
    totalCredit,
    totalDebit,
    creditCount,
    debitCount,
    dateRangeLabel,
  };
});

const latestAccountImport = computed(() => accountImports.value[0] || null);

// Modal Detail Pencocokan (aksi icon 1 di menu Rekonsiliasi Pendapatan)
const detailModalOpen = ref(false);
const detailLoading = ref(false);
const detailError = ref("");
const detailData = ref<any>(null);

async function openDetailLine(line: any) {
  detailModalOpen.value = true;
  detailLoading.value = true;
  detailError.value = "";
  detailData.value = null;
  try {
    const res = await apiFetch(`/reconciliation/lines/${encodeURIComponent(line.id)}/detail`);
    detailData.value = res.data;
  } catch (err: any) {
    detailError.value = err.message || "Gagal memuat detail pencocokan mutasi.";
  } finally {
    detailLoading.value = false;
  }
}

function goToVerifikasiForReceipt(receiptNumber?: string | null) {
  detailModalOpen.value = false;
  if (receiptNumber) {
    router.push({ path: "/penerimaan/verifikasi", state: { openReceipt: receiptNumber } });
  } else {
    router.push("/penerimaan/verifikasi");
  }
}

function formatThreeWayResult(res?: string): { label: string; cls: string } {
  if (res === "COCOK") return { label: "Cocok", cls: "ok" };
  if (res === "SELISIH") return { label: "Selisih", cls: "danger" };
  return { label: "Belum Lengkap", cls: "warn" };
}

function formatComponentStatus(st?: string): { label: string; cls: string } {
  if (st === "COCOK") return { label: "Cocok", cls: "ok" };
  if (st === "SELISIH") return { label: "Selisih", cls: "danger" };
  return { label: "Belum Ada", cls: "muted" };
}

function canMarkLine(line: any): boolean {
  return (
    auth.hasPermission("reconciliation:manage") &&
    !lineLocked(line) &&
    line.matchedEntityType !== "PaymentSourceLine"
  );
}

function markLineTooltip(line: any): string {
  if (line.matchedEntityType === "PaymentSourceLine") {
    return "Pasangan mutasi ini diatur lewat menu Verifikasi Pendapatan";
  }
  if (lineLocked(line)) {
    return "Sesi rekonsiliasi sudah terkunci";
  }
  if (!auth.hasPermission("reconciliation:manage")) {
    return "Hanya Bendahara yang dapat menandai mutasi";
  }
  return line.matchStatus === "UNMATCHED"
    ? "Tandai mutasi (Catatan Khusus / Perlu Cek)"
    : "Ubah penandaan mutasi";
}

const selectedImportStats = computed(() => {
  const lines = tableLines.value;
  let matched = 0;
  let unmatched = 0;
  let exception = 0;
  let review = 0;
  for (const l of lines) {
    if (l.matchStatus === "MATCHED") matched++;
    else if (l.matchStatus === "EXCEPTION") exception++;
    else if (l.matchStatus === "NEEDS_REVIEW") review++;
    else unmatched++;
  }
  return { total: lines.length, matched, unmatched, exception, review };
});

const previewTotals = computed(() => {
  const rows = previewResult.value?.rows || [];
  let totalCredit = 0;
  let totalDebit = 0;
  for (const r of rows) {
    if (r.isDuplicate) continue;
    const amt = Number(r.amount || 0);
    if (r.direction === "DEBIT") totalDebit += amt;
    else totalCredit += amt;
  }
  return {
    totalCredit: totalCredit > 0 ? totalCredit : parsedTotals.value.totalCredit,
    totalDebit: totalDebit > 0 ? totalDebit : parsedTotals.value.totalDebit,
  };
});

const filteredStatementLines = computed(() => {
  const lines = tableLines.value;
  const q = lineSearch.value.trim().toLowerCase();
  return lines.filter((l: any) => {
    if (
      !isMutasiView.value &&
      lineStatusFilter.value !== "ALL" &&
      l.matchStatus !== lineStatusFilter.value
    )
      return false;
    if (!q) return true;
    const hay = isMutasiView.value
      ? `${l.referenceNo} ${l.description} ${l._fileName || ""}`
      : `${l.referenceNo} ${l.description} ${l.matchedDocNumber || ""} ${l.exceptionNote || ""}`;
    return hay.toLowerCase().includes(q);
  });
});

const paginatedStatementLines = computed(() => {
  const start = (reconPage.value - 1) * reconPageSize.value;
  return filteredStatementLines.value.slice(start, start + reconPageSize.value);
});

watch([lineStatusFilter, lineSearch, () => selectedImport.value?.id, viewAllImports], () => {
  reconPage.value = 1;
});

const filteredCandidates = computed(() => {
  const list = penerimaanCandidates.value?.unreconciled || [];
  const q = candidateSearch.value.trim().toLowerCase();
  if (!q) return list;
  return list.filter((p: any) =>
    `${p.receiptNumber} ${p.payerName} ${p.activityTitle} ${p.referenceNo} ${p.invoiceDocNumber} ${p.businessUnitCode}`
      .toLowerCase()
      .includes(q),
  );
});

const entityTypeOptions = computed(() => {
  if (selectedAccountDomain.value === "PENERIMAAN") {
    return [
      {
        value: "Payment",
        label: "Buku Harian Pendapatan (Kwitansi / TT / Bayar Invoice)",
      },
      { value: "Refund", label: "Pengembalian Dana Lebih Bayar (Refund)" },
    ];
  }
  return [
    { value: "Expense", label: "Pengeluaran Tagihan Vendor (LS)" },
    {
      value: "PettyCashSubmission",
      label: "Pencairan Uang Persediaan / Kas Kecil (GUP)",
    },
    { value: "Refund", label: "Pengembalian Dana (Refund)" },
  ];
});

const differenceExplanation = computed(() => {
  if (!accountSummary.value) return "";
  const diff = Number(accountSummary.value.difference || 0);
  if (diff === 0)
    return "Catatan buku dan mutasi bank sudah cocok tanpa selisih.";
  const excCount = Number(accountSummary.value.exceptionLineCount || 0);
  const excNet = Number(accountSummary.value.exceptionNetAmount || 0);
  const unmatchedCount = Number(accountSummary.value.unmatchedLineCount || 0);
  if (excCount > 0 && Math.abs(diff + excNet) === 0) {
    return `Selisih tepat berasal dari ${excCount} mutasi Catatan Khusus / biaya bank (${formatRupiah(Math.abs(excNet))}).`;
  }
  if (unmatchedCount > 0) {
    return `Masih ada ${unmatchedCount} baris mutasi bank belum dicocokkan dengan catatan buku.`;
  }
  if (diff > 0) {
    return "Catatan Buku Harian lebih besar dari mutasi bank yang sudah diimpor.";
  }
  return "Mutasi rekening koran bank lebih besar dari catatan Buku Harian yang disetujui.";
});

/** Menu Mutasi Bank (Penerimaan): status pemakaian mutasi, bukan status pencocokan. */
function formatMutasiStatusLabel(status: string): string {
  if (status === "MATCHED") return "Cocok";
  if (status === "UNMATCHED") return "Belum Cocok";
  return formatMatchStatusLabel(status);
}

function formatMatchStatusLabel(status: string): string {
  switch (status) {
    case "MATCHED":
      return "Cocok";
    case "UNMATCHED":
      return "Belum Cocok";
    case "NEEDS_REVIEW":
      return "Perlu Cek";
    case "EXCEPTION":
      return "Catatan Khusus";
    case "DUPLICATE":
      return "Duplikat";
    default:
      return status;
  }
}

function getMatchStatusClass(status: string): string {
  switch (status) {
    case "MATCHED":
      return "ok";
    case "UNMATCHED":
      return "warn";
    case "NEEDS_REVIEW":
      return "info";
    case "EXCEPTION":
      return "muted";
    case "DUPLICATE":
      return "danger";
    default:
      return "muted";
  }
}

function formatEntityTypeLabel(type?: string | null): string {
  switch (type) {
    case "Payment":
      return "Buku Harian";
    case "CashDeposit":
      return "Setoran Kas";
    case "Expense":
      return "Tagihan Vendor";
    case "PettyCashSubmission":
      return "Kas Kecil GUP";
    case "Refund":
      return "Pengembalian Dana";
    default:
      return type || "Dokumen";
  }
}

function pickDefaultAccountForWorkspace() {
  if (visibleBankAccounts.value.length === 0) return;
  if (auth.activeWorkspace === "PENGELUARAN" && btnAccount.value) {
    selectedAccountId.value = btnAccount.value.id;
  } else if (auth.activeWorkspace === "PENERIMAAN" && mandiriAccount.value) {
    selectedAccountId.value = mandiriAccount.value.id;
  } else if (
    !selectedAccountId.value ||
    !visibleBankAccounts.value.some((a) => a.id === selectedAccountId.value)
  ) {
    selectedAccountId.value = (
      mandiriAccount.value || visibleBankAccounts.value[0]
    ).id;
  }
}

function syncSelectedImportToAccount() {
  const list = accountImports.value;
  if (list.length > 0) {
    selectedImport.value =
      list.find((x) => x.id === selectedImport.value?.id) || list[0];
  } else {
    selectedImport.value = null;
  }
  lineStatusFilter.value = "ALL";
  lineSearch.value = "";
}

async function fetchAccountSummary(accId: string) {
  try {
    const res = await apiFetch(`/reconciliation/summary/${accId}`);
    accountSummary.value = res.data;
  } catch {
    accountSummary.value = null;
  }
}

async function fetchPenerimaanCandidates(accId?: string) {
  if (!auth.canAccessPenerimaan) return;
  try {
    const qs = accId ? `?bankAccountId=${encodeURIComponent(accId)}` : "";
    const res = await apiFetch(`/reconciliation/penerimaan-candidates${qs}`);
    penerimaanCandidates.value = res.data || null;
  } catch {
    penerimaanCandidates.value = null;
  }
}

async function loadReconciliation() {
  loading.value = true;
  errorMsg.value = "";
  try {
    const [bRes, iRes] = await Promise.all([
      apiFetch("/reconciliation/bank-accounts"),
      apiFetch("/reconciliation/imports"),
    ]);
    bankAccounts.value = bRes.data || [];
    statementImports.value = iRes.data || [];

    pickDefaultAccountForWorkspace();
    syncSelectedImportToAccount();

    if (selectedAccountId.value) {
      await Promise.all([
        fetchAccountSummary(selectedAccountId.value),
        fetchPenerimaanCandidates(selectedAccountId.value),
      ]);
    }
  } catch (err: any) {
    errorMsg.value =
      err.message || "Gagal memuat data rekening dan rekonsiliasi bank.";
  } finally {
    loading.value = false;
  }
}

function selectAccount(accId: string) {
  selectedAccountId.value = accId;
  syncSelectedImportToAccount();
  fetchAccountSummary(accId);
  fetchPenerimaanCandidates(accId);
}

watch(
  () => auth.activeWorkspace,
  async () => {
    pickDefaultAccountForWorkspace();
    syncSelectedImportToAccount();
    if (selectedAccountId.value) {
      await Promise.all([
        fetchAccountSummary(selectedAccountId.value),
        fetchPenerimaanCandidates(selectedAccountId.value),
      ]);
    }
  },
);

async function downloadExcelTemplate() {
  errorMsg.value = "";
  const pm = getCurrentPeriodMeta();
  const domain = selectedAccountDomain.value;
  const accountCode =
    selectedAccount.value?.code ||
    (domain === "PENGELUARAN" ? "BNK-BTN-01" : "BNK-MDR-01");
  const fallback = `template-mutasi-${String(accountCode).toLowerCase()}-${pm.fileSlug}.xlsx`;
  try {
    await downloadApiBlob(
      `/reconciliation/template.xlsx?domain=${encodeURIComponent(domain)}&accountCode=${encodeURIComponent(accountCode)}`,
      fallback,
    );
    feedbackMsg.value = `Template Excel (${fallback}) berhasil diunduh.`;
  } catch (err: any) {
    errorMsg.value =
      err.message || "Gagal mengunduh template Excel mutasi bank.";
  }
}

function openImportModal(startTab: "upload" | "manual" = "upload") {
  modalErrorMsg.value = "";
  previewResult.value = null;
  uploadedFileName.value = "";
  uploadedFileBase64.value = "";
  uploadedSheetNames.value = [];
  selectedSheetName.value = "";
  parsedTotals.value = { totalCredit: 0, totalDebit: 0 };
  importEntryTab.value = startTab;
  const pm = getCurrentPeriodMeta();
  const targetAcc = selectedAccount.value || visibleBankAccounts.value[0];
  const codeSlug = String(targetAcc?.code || "mandiri").toLowerCase();
  importForm.value = {
    bankAccountId: targetAcc?.id || "",
    periodLabel: pm.periodLabel,
    fileName: `mutasi-${codeSlug}-${pm.fileSlug}.xlsx`,
    rows: [],
  };
  if (startTab === "manual") {
    addSampleRow();
  }
  importModalOpen.value = true;
}

function switchImportTab(tab: "upload" | "manual") {
  modalErrorMsg.value = "";
  previewResult.value = null;
  importEntryTab.value = tab;
  if (tab === "manual" && importForm.value.rows.length === 0) {
    addSampleRow();
  }
}

function loadSampleRows() {
  modalErrorMsg.value = "";
  previewResult.value = null;
  const pm = getCurrentPeriodMeta();
  const isOut = selectedAccountDomain.value === "PENGELUARAN";
  const targetAcc =
    visibleBankAccounts.value.find(
      (b) => b.id === importForm.value.bankAccountId,
    ) || selectedAccount.value;
  const codeSlug = String(
    targetAcc?.code || (isOut ? "btn" : "mandiri"),
  ).toLowerCase();
  importForm.value.fileName = `mutasi-${codeSlug}-${pm.fileSlug}.xlsx`;
  importForm.value.periodLabel = pm.periodLabel;
  if (isOut) {
    importForm.value.rows = [
      {
        transactionDate: pm.todayIso,
        description: "Pelunasan Tagihan Vendor Pengadaan LS",
        referenceNo: `LS-BTN-${pm.todayIso.replace(/-/g, "")}-01`,
        direction: "DEBIT",
        amount: 5000000,
      },
      {
        transactionDate: pm.todayIso,
        description: "Biaya Administrasi Rekening Bank",
        referenceNo: `ADM-BTN-${pm.todayIso.replace(/-/g, "")}-99`,
        direction: "DEBIT",
        amount: 25000,
      },
    ];
  } else {
    // If there are real unreconciled Buku Harian rows, prefill the first one so PIC sees matching immediately
    const firstCand = (penerimaanCandidates.value?.unreconciled || [])[0];
    if (firstCand) {
      importForm.value.rows = [
        {
          transactionDate: firstCand.paymentDate || pm.todayIso,
          description: `Transfer Masuk - ${firstCand.payerName} (${firstCand.rincianLabel})`,
          referenceNo: firstCand.referenceNo || firstCand.receiptNumber,
          direction: "CREDIT",
          amount: Number(firstCand.grossAmount || 0),
        },
        {
          transactionDate: pm.todayIso,
          description: "Biaya Administrasi Rekening Bank Mandiri",
          referenceNo: `ADM-MDR-${pm.todayIso.replace(/-/g, "")}-99`,
          direction: "DEBIT",
          amount: 25000,
        },
      ];
    } else {
      importForm.value.rows = [
        {
          transactionDate: pm.todayIso,
          description: "Transfer Masuk Pendapatan Layanan PMO UTama",
          referenceNo: `STR-MDR-${pm.todayIso.replace(/-/g, "")}-01`,
          direction: "CREDIT",
          amount: 1500000,
        },
        {
          transactionDate: pm.todayIso,
          description: "Biaya Administrasi Rekening Bank Mandiri",
          referenceNo: `ADM-MDR-${pm.todayIso.replace(/-/g, "")}-99`,
          direction: "DEBIT",
          amount: 25000,
        },
      ];
    }
  }
}

function triggerFileInput() {
  fileInputRef.value?.click();
}

async function handleFileSelect(event: Event) {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  if (!file) return;
  await processUploadedFile(file);
}

async function handleFileDrop(event: DragEvent) {
  const file = event.dataTransfer?.files?.[0];
  if (!file) return;
  await processUploadedFile(file);
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Gagal membaca file Excel."));
      }
    };
    reader.onerror = () =>
      reject(new Error("Gagal membaca file dari perangkat."));
    reader.readAsDataURL(file);
  });
}

function inferPeriodLabelFromRows(
  rows: Array<{ transactionDate?: string }>,
): string | null {
  const firstDate = rows.find(
    (r) => r.transactionDate && /^\d{4}-\d{2}-\d{2}$/.test(r.transactionDate),
  )?.transactionDate;
  if (!firstDate) return null;
  const [yr, mo] = firstDate.split("-").map(Number);
  const months = [
    "Januari",
    "Februari",
    "Maret",
    "April",
    "Mei",
    "Juni",
    "Juli",
    "Agustus",
    "September",
    "Oktober",
    "November",
    "Desember",
  ];
  if (!yr || !mo || mo < 1 || mo > 12) return null;
  return `${months[mo - 1]} ${yr}`;
}

async function parseExcelSheetSelection(sheetName?: string) {
  if (!uploadedFileBase64.value) return;
  isUploading.value = true;
  modalErrorMsg.value = "";
  previewResult.value = null;
  try {
    const res = await apiFetch("/reconciliation/parse-file", {
      method: "POST",
      body: JSON.stringify({
        fileBase64: uploadedFileBase64.value,
        fileName: uploadedFileName.value,
        sheetName: sheetName || undefined,
      }),
    });
    uploadedSheetNames.value = res.data.sheetNames || [];
    selectedSheetName.value = res.data.selectedSheetName || "";
    parsedTotals.value = {
      totalCredit: Number(res.data.totalCredit || 0),
      totalDebit: Number(res.data.totalDebit || 0),
    };
    importForm.value.rows = res.data.rows || [];
    const inferredPeriod = inferPeriodLabelFromRows(importForm.value.rows);
    if (inferredPeriod) importForm.value.periodLabel = inferredPeriod;
    if (importForm.value.rows.length > 0 && importForm.value.bankAccountId) {
      await runPreview();
    }
  } catch (err: any) {
    modalErrorMsg.value =
      err.message || "Gagal membaca sheet Excel yang dipilih.";
  } finally {
    isUploading.value = false;
  }
}

async function processUploadedFile(file: File) {
  isUploading.value = true;
  modalErrorMsg.value = "";
  previewResult.value = null;
  uploadedSheetNames.value = [];
  selectedSheetName.value = "";
  uploadedFileBase64.value = "";
  parsedTotals.value = { totalCredit: 0, totalDebit: 0 };
  try {
    const lowerName = file.name.toLowerCase();
    if (lowerName.endsWith(".xls") && !lowerName.endsWith(".xlsx")) {
      modalErrorMsg.value =
        'Format Excel lama (.xls) belum didukung langsung. Buka di Excel lalu pilih "Save As -> Excel Workbook (.xlsx)" dan unggah kembali.';
      return;
    }

    const isExcel =
      lowerName.endsWith(".xlsx") ||
      file.type ===
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

    const fileB64 = isExcel ? await readFileAsBase64(file) : "";
    const payload = isExcel
      ? { fileBase64: fileB64, fileName: file.name }
      : { rawContent: await file.text(), fileName: file.name };

    const res = await apiFetch("/reconciliation/parse-file", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    uploadedFileName.value = file.name;
    uploadedFileBase64.value = fileB64;
    uploadedSheetNames.value = res.data.sheetNames || [];
    selectedSheetName.value = res.data.selectedSheetName || "";
    parsedTotals.value = {
      totalCredit: Number(res.data.totalCredit || 0),
      totalDebit: Number(res.data.totalDebit || 0),
    };
    importForm.value.fileName = file.name;
    importForm.value.rows = res.data.rows || [];
    const inferredPeriod = inferPeriodLabelFromRows(importForm.value.rows);
    if (inferredPeriod) importForm.value.periodLabel = inferredPeriod;
    if (importForm.value.rows.length > 0 && importForm.value.bankAccountId) {
      await runPreview();
    }
  } catch (err: any) {
    modalErrorMsg.value =
      err.message ||
      "Gagal membaca file rekening koran. Pastikan format file (.xlsx / .csv) sesuai template.";
  } finally {
    isUploading.value = false;
    if (fileInputRef.value) fileInputRef.value.value = "";
  }
}

function addSampleRow() {
  const pm = getCurrentPeriodMeta();
  const isOut = selectedAccountDomain.value === "PENGELUARAN";
  importForm.value.rows.push({
    transactionDate: pm.todayIso,
    description: isOut
      ? "Mutasi Keluar Rekening Bank"
      : "Transfer Masuk Rekening Bank Mandiri",
    referenceNo: `${isOut ? "BTN" : "MDR"}-${Date.now().toString().slice(-6)}`,
    direction: isOut ? "DEBIT" : "CREDIT",
    amount: 0,
  });
  previewResult.value = null;
}

function removeRow(idx: number) {
  importForm.value.rows.splice(idx, 1);
  previewResult.value = null;
}

async function runPreview() {
  modalErrorMsg.value = "";
  if (!importForm.value.bankAccountId) {
    modalErrorMsg.value = "Pilih rekening bank tujuan terlebih dahulu.";
    return;
  }
  if (importForm.value.rows.length === 0) {
    modalErrorMsg.value =
      "Belum ada baris mutasi. Unggah file CSV atau tambahkan baris manual terlebih dahulu.";
    return;
  }
  const invalidRow = importForm.value.rows.find(
    (r) => !r.amount || Number(r.amount) <= 0 || !r.referenceNo?.trim(),
  );
  if (invalidRow) {
    modalErrorMsg.value =
      "Setiap baris mutasi wajib memiliki No. Referensi Bank dan Nominal lebih dari Rp 0.";
    return;
  }
  isPreviewing.value = true;
  try {
    const res = await apiFetch("/reconciliation/preview", {
      method: "POST",
      body: JSON.stringify(importForm.value),
    });
    previewResult.value = res.data;
  } catch (err: any) {
    modalErrorMsg.value =
      err.message || "Gagal memeriksa pratinjau mutasi bank.";
  } finally {
    isPreviewing.value = false;
  }
}

async function commitImport() {
  modalErrorMsg.value = "";
  errorMsg.value = "";
  feedbackMsg.value = "";
  isCommitting.value = true;
  try {
    const targetAccId = importForm.value.bankAccountId;
    const res = await apiFetch("/reconciliation/import", {
      method: "POST",
      body: JSON.stringify(importForm.value),
    });
    importModalOpen.value = false;
    selectedAccountId.value = targetAccId;
    const dupText =
      res.data.duplicateCount > 0
        ? `, ${res.data.duplicateCount} baris duplikat dilewati`
        : "";
    feedbackMsg.value = `Mutasi ${res.data.importNumber} berhasil disimpan (${res.data.totalLines} baris valid, ${res.data.matchedCount} langsung cocok otomatis${dupText}).`;
    await loadReconciliation();
    selectedImport.value =
      accountImports.value[0] || statementImports.value[0] || null;
  } catch (err: any) {
    modalErrorMsg.value = err.message || "Gagal menyimpan mutasi bank.";
  } finally {
    isCommitting.value = false;
  }
}

async function runAutoMatchPenerimaan(imp: any) {
  autoMatching.value = true;
  errorMsg.value = "";
  feedbackMsg.value = "";
  try {
    const res = await apiFetch(
      `/reconciliation/imports/${imp.id}/auto-match-penerimaan`,
      { method: "POST" },
    );
    const count = res.data?.newlyMatchedCount || 0;
    feedbackMsg.value =
      count > 0
        ? `${count} mutasi masuk Bank Mandiri berhasil dicocokkan otomatis dengan transaksi Buku Harian.`
        : 'Tidak ada kecocokan otomatis baru. Klik tombol "Cocokkan" di baris mutasi untuk memilih transaksi secara manual.';
    await loadReconciliation();
  } catch (err: any) {
    errorMsg.value =
      err.message || "Gagal menjalankan pencocokan otomatis Buku Harian.";
  } finally {
    autoMatching.value = false;
  }
}

function openMatchLine(line: any) {
  modalErrorMsg.value = "";
  selectedLine.value = line;
  const defaultType =
    selectedAccountDomain.value === "PENERIMAAN"
      ? line.direction === "DEBIT"
        ? "Refund"
        : "Payment"
      : "Expense";
  const defaultStatus =
    line.matchStatus === "UNMATCHED"
      ? "EXCEPTION"
      : line.matchStatus;
  matchForm.value = {
    matchStatus: defaultStatus,
    matchedEntityType: line.matchedEntityType || defaultType,
    matchedEntityId: line.matchedEntityId || "",
    matchedDocNumber: line.matchedDocNumber || "",
    exceptionNote: line.exceptionNote || "",
  };
  matchModalOpen.value = true;
}

function handleCandidatePaymentSelect() {
  const found = (penerimaanCandidates.value?.unreconciled || []).find(
    (p: any) => p.id === matchForm.value.matchedEntityId,
  );
  if (found) {
    matchForm.value.matchedDocNumber = found.receiptNumber;
  }
}

async function submitMatchLine() {
  if (!selectedLine.value) return;
  modalErrorMsg.value = "";
  errorMsg.value = "";
  feedbackMsg.value = "";

  if (
    matchForm.value.matchStatus === "EXCEPTION" &&
    matchForm.value.exceptionNote.trim().length < 4
  ) {
    modalErrorMsg.value =
      "Isi keterangan selisih / biaya bank minimal 4 karakter (misal: Biaya admin bulanan Mandiri).";
    return;
  }

  isSavingMatch.value = true;
  try {
    await apiFetch(`/reconciliation/lines/${selectedLine.value.id}/match`, {
      method: "POST",
      body: JSON.stringify({
        ...matchForm.value,
        matchedEntityId: matchForm.value.matchedEntityId || null,
      }),
    });
    matchModalOpen.value = false;
    feedbackMsg.value = `Status mutasi ref ${selectedLine.value.referenceNo} diperbarui menjadi "${formatMatchStatusLabel(matchForm.value.matchStatus)}".`;
    await loadReconciliation();
  } catch (err: any) {
    modalErrorMsg.value =
      err.message || "Gagal menyimpan hasil pencocokan mutasi.";
  } finally {
    isSavingMatch.value = false;
  }
}

function requestFinalizeReconciliation() {
  if (!selectedImport.value) return;
  finalizeModalOpen.value = true;
}

async function confirmFinalizeReconciliation() {
  if (!selectedImport.value) return;
  finalizing.value = true;
  errorMsg.value = "";
  feedbackMsg.value = "";
  try {
    const imp = selectedImport.value;
    await apiFetch(`/reconciliation/imports/${imp.id}/finalize`, {
      method: "POST",
    });
    finalizeModalOpen.value = false;
    feedbackMsg.value = `Sesi rekonsiliasi ${imp.importNumber} (${imp.periodLabel}) telah dikunci resmi.`;
    await Promise.all([loadReconciliation(), auth.refreshCounters()]);
  } catch (err: any) {
    errorMsg.value = err.message || "Gagal mengunci sesi rekonsiliasi.";
  } finally {
    finalizing.value = false;
  }
}

onMounted(loadReconciliation);
</script>

<template>
  <div class="poital-recon">
    <!-- Top Header -->
    <div class="recon-top-bar">
      <div>
        <h1 class="recon-title">
          {{ isMutasiView ? "Mutasi Bank" : "Rekonsiliasi Pendapatan" }}
        </h1>
        <p class="recon-subtitle">
          {{
            isMutasiView
              ? "Upload dan lihat daftar mutasi rekening koran rekening Penerimaan."
              : "Pantau status pencocokan mutasi rekening koran dengan Buku Harian, lihat detail pencocokan, atau tandai mutasi non-pendapatan."
          }}
        </p>
      </div>
      <div class="recon-top-actions">
        <button
          v-if="isMutasiView"
          type="button"
          class="pill-btn-soft"
          @click="downloadExcelTemplate"
        >
          Unduh Template Excel (.xlsx)
        </button>
        <button
          type="button"
          class="pill-btn-soft"
          :disabled="loading"
          @click="loadReconciliation"
        >
          {{ loading ? "Memuat..." : "Muat Ulang" }}
        </button>
        <button
          v-if="isMutasiView && auth.hasPermission('bankstatement:import')"
          type="button"
          class="pill-btn-navy"
          @click="openImportModal('upload')"
        >
          + Upload Mutasi Bank
        </button>
      </div>
    </div>

    <AlertBanner
      v-if="feedbackMsg"
      variant="success"
      title="Berhasil"
      :message="feedbackMsg"
      @dismiss="feedbackMsg = ''"
    />

    <AlertBanner
      v-if="errorMsg"
      variant="danger"
      title="Perhatian Rekonsiliasi"
      :message="errorMsg"
      @dismiss="errorMsg = ''"
    />

    <!-- Bank Account Selector Cards -->
    <!-- <section v-if="visibleBankAccounts.length > 0" class="bank-selector-grid" aria-label="Pilih Rekening Bank">
      <button
        v-for="acc in visibleBankAccounts"
        :key="acc.id"
        type="button"
        class="bank-card"
        :class="{ active: acc.id === selectedAccountId }"
        @click="selectAccount(acc.id)"
      >
        <div class="bank-card-top">
          <div class="bank-card-badges">
            <span class="mono-pill">{{ acc.code }}</span>
            <span class="tag-pill" :class="getAccountDomain(acc) === 'PENERIMAAN' ? 'ok' : 'muted'">
              {{ getAccountDomain(acc) === 'PENERIMAAN' ? 'Penerimaan' : 'Pengeluaran' }}
            </span>
          </div>
          <span class="coa-pill">COA {{ acc.glAccountCode }}</span>
        </div>
        <div class="bank-card-name">{{ getFriendlyAccountTitle(acc) }}</div>
        <div class="bank-card-balance money">{{ formatRupiah(acc.currentBalance) }}</div>
        <div class="bank-card-meta">
          <span>No. Rek: {{ acc.accountNumberMasked }}</span>
          <span>&middot;</span>
          <span>{{ getFriendlyAccountHint(acc) }}</span>
        </div>
      </button>
    </section> -->

    <!-- KPI Cards: Mutasi Bank (ringkasan mutasi murni, tanpa status cocok / saldo buku) -->
    <section v-if="isMutasiView && !loading" class="kpi-metric-row">
      <div class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Total Nominal Mutasi Masuk</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
              <path d="M3 21h18" />
              <path d="M3 10h18" />
              <path d="M5 6l7-3 7 3" />
              <path d="M6 10v11" />
              <path d="M18 10v11" />
            </svg>
          </span>
        </div>
        <div class="kpi-value money">
          {{ formatRupiah(mutasiStats.totalCredit) }}
        </div>
        <span class="kpi-foot">
          {{
            viewAllImports
              ? `Akumulasi ${mutasiStats.creditCount} mutasi masuk dari ${accountImports.length} file upload`
              : `Dari file ${selectedImport?.fileName || "-"}`
          }}
        </span>
      </div>

      <div class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Jumlah Baris Mutasi</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
              <line x1="8" y1="6" x2="21" y2="6" />
              <line x1="8" y1="12" x2="21" y2="12" />
              <line x1="8" y1="18" x2="21" y2="18" />
              <line x1="3" y1="6" x2="3.01" y2="6" />
              <line x1="3" y1="12" x2="3.01" y2="12" />
              <line x1="3" y1="18" x2="3.01" y2="18" />
            </svg>
          </span>
        </div>
        <div class="kpi-value">
          {{ mutasiStats.total }} Baris
        </div>
        <span class="kpi-foot">
          {{ mutasiStats.creditCount }} Masuk<template v-if="mutasiStats.debitCount > 0"> &middot; {{ mutasiStats.debitCount }} Keluar</template><template v-if="mutasiStats.dateRangeLabel"> &middot; {{ mutasiStats.dateRangeLabel }}</template>
        </span>
      </div>

      <div class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Upload Mutasi Terakhir</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
          </span>
        </div>
        <div class="kpi-value">
          {{ latestAccountImport ? latestAccountImport.periodLabel : "Belum Ada" }}
        </div>
        <span class="kpi-foot">
          {{
            latestAccountImport
              ? `${latestAccountImport.fileName} · ${formatDate(latestAccountImport.createdAt)}`
              : `Rekening ${getFriendlyAccountTitle(selectedAccount)}`
          }}
        </span>
      </div>
    </section>

    <!-- KPI Cards: Rekonsiliasi Pendapatan (perbandingan saldo Buku Harian vs Bank) -->
    <section v-else-if="isRekonView && accountSummary" class="kpi-metric-row">
      <div class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">
            {{
              accountSummary.bookBalanceBasis ===
              "FINAL_DAILY_REVENUE"
                ? "Saldo Buku Harian (Final)"
                : "Saldo Catatan Buku Kas (GL)"
            }}
          </span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
            >
              <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
              <path
                d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"
              />
            </svg>
          </span>
        </div>
        <div class="kpi-value money">
          {{ formatRupiah(accountSummary.bookBalance) }}
        </div>
        <span class="kpi-foot">
          {{
            accountSummary.bookBalanceBasis === "FINAL_DAILY_REVENUE"
              ? "Buku Harian Final yang masuk ke rekening ini"
              : `Akumulasi jurnal posted pada COA ${accountSummary.glAccountCode}`
          }}
        </span>
      </div>

      <div class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">Saldo Rekening Koran Bank</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
            >
              <path d="M3 21h18" />
              <path d="M3 10h18" />
              <path d="M5 6l7-3 7 3" />
              <path d="M6 10v11" />
              <path d="M18 10v11" />
            </svg>
          </span>
        </div>
        <div class="kpi-value money">
          {{ formatRupiah(accountSummary.bankBalance) }}
        </div>
        <span class="kpi-foot">
          {{
            accountSummary.totalImports > 0
              ? `Dari ${accountSummary.totalImports} batch mutasi bank yang diimpor`
              : "Belum ada mutasi bank yang diimpor"
          }}
        </span>
      </div>

      <div
        class="dropx-kpi-card"
        :class="
          accountSummary.isBalanced ? 'kpi-grad-emerald' : 'kpi-grad-amber'
        "
      >
        <div class="kpi-top-row">
          <span class="kpi-label">
            Selisih Buku vs Bank ({{
              accountSummary.isBalanced ? "Seimbang" : "Ada Selisih"
            }})
          </span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
            >
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              <path d="m9 12 2 2 4-4" />
            </svg>
          </span>
        </div>
        <div class="kpi-value money">
          {{ formatRupiah(Math.abs(accountSummary.difference)) }}
        </div>
        <span class="kpi-foot">{{ differenceExplanation }}</span>
      </div>
    </section>

    <!-- Loading State -->
    <StateBanner
      v-if="loading"
      state="loading"
      title="Memuat Data Rekonsiliasi Bank"
      message="Mengambil data rekening, riwayat impor mutasi, dan antrean transaksi..."
    />

    <!-- Main Content: Imported Bank Statement Lines -->
    <section v-else-if="selectedImport" class="poital-card table-card-flush">
      <div class="recon-card-head">
        <div class="card-head-row">
          <div class="batch-meta-col">
            <div v-if="viewAllImports" class="batch-title-row">
              <span class="tag-pill info">{{ accountImports.length }} file</span>
            </div>
            <div v-else class="batch-title-row">
              <span class="mono-pill">{{ selectedImport.importNumber }}</span>
              <span
                v-if="isRekonView"
                class="tag-pill"
                :class="selectedImport.status === 'FINALIZED' ? 'ok' : 'info'"
              >
                {{
                  selectedImport.status === "FINALIZED"
                    ? "Terkunci Resmi"
                    : "Sedang Dicocokkan"
                }}
              </span>
              <span class="batch-period">{{ selectedImport.periodLabel }}</span>
            </div>
            <h2 class="card-title">
              Mutasi Rekening Koran: {{ viewAllImports ? "Semua file" : selectedImport.fileName }}
            </h2>
            <span v-if="isMutasiView" class="card-sub">
              Total <strong>{{ mutasiStats.total }}</strong> baris mutasi &middot; Total Masuk:
              <strong class="money">{{ formatRupiah(mutasiStats.totalCredit) }}</strong>
              <template v-if="mutasiStats.debitCount > 0">
                &middot; Total Keluar:
                <strong class="money">{{ formatRupiah(mutasiStats.totalDebit) }}</strong>
              </template>
              <template v-if="!viewAllImports && selectedImport.duplicateCount > 0">
                &middot; Duplikat dilewati:
                <strong>{{ selectedImport.duplicateCount }}</strong>
              </template>
            </span>
            <span v-else class="card-sub">
              Total {{ selectedImportStats.total }} baris &middot; Cocok:
              <strong>{{ selectedImportStats.matched }}</strong> &middot; Belum
              Cocok:
              <strong>{{ selectedImportStats.unmatched }}</strong> &middot;
              Catatan Khusus:
              <strong>{{ selectedImportStats.exception }}</strong>
              <template v-if="!viewAllImports && selectedImport.duplicateCount > 0">
                &middot; Duplikat dilewati:
                <strong>{{ selectedImport.duplicateCount }}</strong>
              </template>
            </span>
          </div>

          <div class="batch-actions">
            <select
              v-model="fileFilter"
              class="pill-select batch-select"
              aria-label="Tampilkan mutasi dari file"
            >
              <option value="ALL">Semua file ({{ accountImports.length }})</option>
              <option v-for="imp in accountImports" :key="imp.id" :value="imp.id">
                {{ imp.fileName }} · {{ imp.periodLabel }}
              </option>
            </select>
            <button
              type="button"
              class="history-btn"
              title="Lihat riwayat upload mutasi bank rekening ini"
              @click="historyModalOpen = true"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                <polyline points="3 3 3 8 8 8" />
                <polyline points="12 7 12 12 15 14" />
              </svg>
              Riwayat Upload
            </button>

            <button
              v-if="
                isRekonView &&
                !viewAllImports &&
                selectedImport.status !== 'FINALIZED' &&
                auth.hasPermission('reconciliation:manage')
              "
              type="button"
              class="pill-btn-emerald"
              :disabled="finalizing"
              @click="requestFinalizeReconciliation"
            >
              Finalisasi &amp; Kunci
            </button>
          </div>
        </div>

        <!-- Filter Bar for Statement Lines -->
        <div class="table-filter-bar">
          <div
            v-if="isRekonView"
            class="filter-pills"
            role="tablist"
            aria-label="Filter Status Mutasi"
          >
            <button
              type="button"
              class="filter-pill"
              :class="{ active: lineStatusFilter === 'ALL' }"
              @click="lineStatusFilter = 'ALL'"
            >
              Semua ({{ selectedImportStats.total }})
            </button>
            <button
              type="button"
              class="filter-pill"
              :class="{ active: lineStatusFilter === 'UNMATCHED' }"
              @click="lineStatusFilter = 'UNMATCHED'"
            >
              Belum Cocok ({{ selectedImportStats.unmatched }})
            </button>
            <button
              type="button"
              class="filter-pill"
              :class="{ active: lineStatusFilter === 'MATCHED' }"
              @click="lineStatusFilter = 'MATCHED'"
            >
              Cocok ({{ selectedImportStats.matched }})
            </button>
            <button
              type="button"
              class="filter-pill"
              :class="{ active: lineStatusFilter === 'EXCEPTION' }"
              @click="lineStatusFilter = 'EXCEPTION'"
            >
              Catatan Khusus ({{ selectedImportStats.exception }})
            </button>
            <button
              v-if="selectedImportStats.review > 0"
              type="button"
              class="filter-pill"
              :class="{ active: lineStatusFilter === 'NEEDS_REVIEW' }"
              @click="lineStatusFilter = 'NEEDS_REVIEW'"
            >
              Perlu Cek ({{ selectedImportStats.review }})
            </button>
          </div>
          <input
            v-model="lineSearch"
            type="search"
            class="pill-search-input"
            :placeholder="isMutasiView ? 'Cari no. referensi atau uraian mutasi...' : 'Cari no. referensi, uraian, atau buku harian...'"
          />
        </div>
      </div>

      <div class="table-wrap">
        <table class="clean-table">
          <thead>
            <tr>
              <th>Tgl &amp; Ref Bank</th>
              <th>Uraian Mutasi</th>
              <th>Jenis</th>
              <th class="col-num">Nominal</th>
              <th v-if="isRekonView">Dokumen</th>
              <th v-if="isRekonView">Status</th>
              <th v-if="isRekonView" class="col-num">Aksi</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="paginatedStatementLines.length === 0">
              <td :colspan="isRekonView ? 7 : 4" class="empty-cell">
                Tidak ada baris mutasi yang cocok dengan filter saat ini.
              </td>
            </tr>
            <tr v-for="line in paginatedStatementLines" :key="line.id">
              <td>
                <div class="mono-code ref-clamp" :title="line.referenceNo">
                  {{ line.referenceNo }}
                </div>
                <div class="cell-sub">
                  {{ formatDate(line.transactionDate) }}
                </div>
                <div v-if="viewAllImports" class="cell-sub file-sub" :title="line._fileName">
                  {{ line._fileName }}
                </div>
              </td>
              <td>
                <div
                  class="row-main-text recon-desc-clamp"
                  :title="line.description"
                >
                  {{ line.description }}
                </div>
                <div v-if="isRekonView && line.exceptionNote" class="note-sub">
                  Catatan: {{ line.exceptionNote }}
                </div>
              </td>
              <td class="nowrap-doc">
                <span
                  class="tag-pill"
                  :class="line.direction === 'CREDIT' ? 'ok' : 'muted'"
                >
                  {{ line.direction === "CREDIT" ? "Masuk" : "Keluar" }}
                </span>
              </td>
              <td class="col-num nowrap-doc">
                <strong
                  class="money"
                  :class="
                    line.direction === 'CREDIT' ? 'text-pos' : 'text-dark'
                  "
                >
                  {{ line.direction === "CREDIT" ? "+" : "-"
                  }}{{ formatRupiah(line.amount) }}
                </strong>
              </td>
              <td v-if="isRekonView">
                <template v-if="line.matchedDocNumber">
                  <div class="mono-code nowrap-doc">
                    {{ line.matchedDocNumber }}
                  </div>
                  <div class="cell-sub">
                    {{ line.matchedEntityType === 'PaymentSourceLine' ? 'Dicocokkan di Verifikasi Pendapatan' : formatEntityTypeLabel(line.matchedEntityType) }}
                  </div>
                </template>
                <span v-else-if="line.exceptionNote" class="cell-sub">{{ line.exceptionNote }}</span>
                <span v-else class="cell-sub">Belum cocok</span>
              </td>
              <td v-if="isRekonView" class="nowrap-doc">
                <span
                  class="tag-pill"
                  :class="getMatchStatusClass(line.matchStatus)"
                >
                  {{ formatMutasiStatusLabel(line.matchStatus) }}
                </span>
              </td>
              <td v-if="isRekonView" class="col-num nowrap-doc">
                <div class="recon-icon-actions">
                  <button
                    type="button"
                    class="row-ico-btn"
                    title="Lihat detail pencocokan"
                    aria-label="Lihat detail pencocokan"
                    @click="openDetailLine(line)"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    class="row-ico-btn"
                    :class="{ 'is-marked': line.matchStatus === 'EXCEPTION' || line.matchStatus === 'NEEDS_REVIEW' }"
                    :disabled="!canMarkLine(line)"
                    :title="markLineTooltip(line)"
                    :aria-label="markLineTooltip(line)"
                    @click="openMatchLine(line)"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z" />
                      <line x1="7" y1="7" x2="7.01" y2="7" />
                    </svg>
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <TablePagination
        v-model:page="reconPage"
        v-model:pageSize="reconPageSize"
        :total-items="filteredStatementLines.length"
        item-label="baris mutasi"
      />
    </section>

    <!-- Honest Empty State when no import batch exists yet -->
    <section v-else class="poital-card empty-recon-card">
      <div class="empty-recon-inner">
        <h2>
          Belum Ada Mutasi Bank di
          {{ getFriendlyAccountTitle(selectedAccount) }}
        </h2>
        <p>
          {{
            isMutasiView
              ? "Unggah file rekening koran Excel (.xlsx) atau CSV dari Kopra / Internet Banking Bank Mandiri."
              : "Belum ada mutasi rekening koran yang diunggah. Unggah mutasi terlebih dahulu di menu Mutasi Bank."
          }}
        </p>
        <div class="empty-recon-actions">
          <template v-if="isMutasiView">
            <button
              v-if="auth.hasPermission('bankstatement:import')"
              type="button"
              class="pill-btn-navy"
              @click="openImportModal('upload')"
            >
              + Upload Excel (.xlsx) Mutasi Bank
            </button>
            <button
              v-if="auth.hasPermission('bankstatement:import')"
              type="button"
              class="pill-btn-soft"
              @click="openImportModal('manual')"
            >
              Input Baris Manual
            </button>
            <button
              type="button"
              class="pill-btn-soft"
              @click="downloadExcelTemplate"
            >
              Unduh Template Excel (.xlsx)
            </button>
          </template>
          <button
            v-else
            type="button"
            class="pill-btn-navy"
            @click="router.push('/penerimaan/mutasi-bank')"
          >
            Buka Menu Mutasi Bank
          </button>
        </div>
      </div>
    </section>

    <!-- ==================== MODAL 1: UPLOAD / INPUT MUTASI BANK ==================== -->
    <!-- Riwayat upload mutasi bank untuk rekening terpilih (menu Mutasi Bank), hanya untuk dicek -->
    <ModalDialog
      :open="historyModalOpen"
      title="Riwayat Upload Mutasi Bank"
      maxWidth="980px"
      @close="historyModalOpen = false"
    >
      <div class="history-intro">
        <span class="history-intro-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="17 8 12 3 7 8" />
            <line x1="12" y1="3" x2="12" y2="15" />
          </svg>
        </span>
        <div>
          <strong>{{ accountImports.length }} kali upload</strong> di
          {{ getFriendlyAccountTitle(selectedAccount) }}
          <div class="cell-sub">Klik Lihat untuk menampilkan baris mutasi dari upload tersebut.</div>
        </div>
      </div>
      <div class="table-wrap">
        <table class="clean-table">
          <thead>
            <tr>
              <th>No. Impor</th>
              <th>Nama File</th>
              <th>Periode</th>
              <th>Diupload</th>
              <th class="col-num">Baris</th>
              <th class="col-num">Duplikat Dilewati</th>
              <th v-if="isRekonView">Status</th>
              <th class="col-num">Aksi</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="imp in paginatedImportHistory"
              :key="imp.id"
              :class="{ 'history-active': !viewAllImports && imp.id === selectedImport?.id }"
            >
              <td><span class="mono-code">{{ imp.importNumber }}</span></td>
              <td>{{ imp.fileName }}</td>
              <td>{{ imp.periodLabel }}</td>
              <td>
                <div>{{ formatDateTime(imp.createdAt) }}</div>
                <div class="cell-sub">{{ imp.importedByName }}</div>
              </td>
              <td class="col-num">{{ imp.totalLines }}</td>
              <td class="col-num">
                <span v-if="imp.duplicateCount > 0" class="history-dup">{{ imp.duplicateCount }}</span>
                <span v-else class="cell-sub">0</span>
              </td>
              <td v-if="isRekonView">
                <span
                  class="history-status"
                  :class="imp.status === 'FINALIZED' ? 'is-final' : 'is-open'"
                >
                  <span class="history-dot" aria-hidden="true"></span>
                  {{ imp.status === "FINALIZED" ? "Terkunci Resmi" : "Sedang Dicocokkan" }}
                </span>
              </td>
              <td class="col-num">
                <span v-if="!viewAllImports && imp.id === selectedImport?.id" class="history-shown">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>
                  Ditampilkan
                </span>
                <button
                  v-else
                  type="button"
                  class="mini-action-btn navy"
                  @click="viewImportFromHistory(imp)"
                >
                  Lihat
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <TablePagination
        v-model:page="historyPage"
        v-model:pageSize="historyPageSize"
        :total-items="accountImports.length"
        item-label="upload"
      />
    </ModalDialog>

    <ModalDialog
      :open="importModalOpen"
      title="Upload & Pratinjau Mutasi Rekening Koran"
      maxWidth="920px"
      @close="importModalOpen = false"
    >
      <div class="modal-stack">
        <AlertBanner
          v-if="modalErrorMsg"
          variant="danger"
          title="Periksa Data Mutasi"
          :message="modalErrorMsg"
          @dismiss="modalErrorMsg = ''"
        />

        <!-- 2-Mode Entry Switcher -->
        <div
          class="entry-mode-tabs"
          role="tablist"
          aria-label="Cara Memasukkan Mutasi Bank"
        >
          <button
            type="button"
            class="entry-tab-btn"
            :class="{ active: importEntryTab === 'upload' }"
            @click="switchImportTab('upload')"
          >
            <strong>Upload File Excel (.xlsx) / CSV</strong>
            <span
              >Ekspor langsung dari Kopra Bank Mandiri atau Template Excel</span
            >
          </button>
          <button
            type="button"
            class="entry-tab-btn"
            :class="{ active: importEntryTab === 'manual' }"
            @click="switchImportTab('manual')"
          >
            <strong>Input Baris Manual</strong>
            <span>Ketik beberapa baris mutasi tanpa file Excel</span>
          </button>
        </div>

        <!-- Account & Period Metadata -->
        <div class="form-3col">
          <div class="field">
            <label for="imp-bank">Rekening Bank Tujuan</label>
            <select
              id="imp-bank"
              v-model="importForm.bankAccountId"
              class="input"
              @change="previewResult = null"
            >
              <option
                v-for="b in visibleBankAccounts"
                :key="b.id"
                :value="b.id"
              >
                {{ getFriendlyAccountTitle(b) }}
              </option>
            </select>
          </div>
          <div class="field">
            <label for="imp-period">Periode Mutasi</label>
            <input
              id="imp-period"
              v-model="importForm.periodLabel"
              type="text"
              class="input"
              placeholder="Contoh: November 2026"
            />
          </div>
          <div class="field">
            <label for="imp-file">Nama Sumber / File</label>
            <input
              id="imp-file"
              v-model="importForm.fileName"
              type="text"
              class="input"
              placeholder="mutasi-mandiri.xlsx"
            />
          </div>
        </div>

        <!-- MODE 1: Excel (.xlsx) / CSV File Upload -->
        <div v-if="importEntryTab === 'upload'" class="upload-section">
          <div
            class="drop-zone"
            role="button"
            tabindex="0"
            @click="triggerFileInput"
            @keydown.enter.prevent="triggerFileInput"
            @keydown.space.prevent="triggerFileInput"
            @dragover.prevent
            @drop.prevent="handleFileDrop"
          >
            <input
              ref="fileInputRef"
              type="file"
              accept=".xlsx,.csv,.txt,.tsv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              style="display: none"
              @change="handleFileSelect"
            />
            <div class="drop-zone-content">
              <strong>
                {{
                  isUploading
                    ? "Membaca file rekening koran..."
                    : uploadedFileName
                      ? `File terpilih: ${uploadedFileName} (${importForm.rows.length} baris)`
                      : "Klik di sini atau tarik file Excel (.xlsx) / CSV Rekening Koran"
                }}
              </strong>
              <span
                >Mendukung format .xlsx (Excel Kopra Bank Mandiri / Template
                PMO) serta .csv dan .tsv</span
              >
            </div>
          </div>

          <div v-if="uploadedSheetNames.length > 1" class="sheet-picker-row">
            <label for="imp-sheet"
              >Sheet Excel yang Dibaca ({{ uploadedSheetNames.length }} sheet
              tersedia)</label
            >
            <select
              id="imp-sheet"
              v-model="selectedSheetName"
              class="input"
              @change="parseExcelSheetSelection(selectedSheetName)"
            >
              <option v-for="sn in uploadedSheetNames" :key="sn" :value="sn">
                {{ sn }}
              </option>
            </select>
          </div>

          <div class="upload-helper-row">
            <span class="cell-sub">Belum punya file contoh?</span>
            <div class="inline-actions">
              <button
                type="button"
                class="mini-action-btn soft"
                @click="downloadExcelTemplate"
              >
                Unduh Template Excel (.xlsx)
              </button>
              <button
                type="button"
                class="mini-action-btn soft"
                @click="
                  loadSampleRows();
                  runPreview();
                "
              >
                Isi Contoh Cepat &amp; Pratinjau
              </button>
            </div>
          </div>
        </div>

        <!-- MODE 2: Manual Row Editor -->
        <div v-else class="manual-section">
          <div class="manual-head">
            <strong
              >Daftar Baris Mutasi ({{ importForm.rows.length }} baris)</strong
            >
            <div class="inline-actions">
              <button
                type="button"
                class="mini-action-btn soft"
                @click="loadSampleRows"
              >
                Muat Contoh Baris
              </button>
              <button
                type="button"
                class="mini-action-btn navy"
                @click="addSampleRow"
              >
                + Tambah Baris
              </button>
            </div>
          </div>

          <div class="manual-rows-scroll">
            <div
              v-for="(r, idx) in importForm.rows"
              :key="idx"
              class="manual-row-card"
            >
              <div class="manual-row-head">
                <span class="mono-pill">Baris #{{ idx + 1 }}</span>
                <button
                  v-if="importForm.rows.length > 1"
                  type="button"
                  class="mini-action-btn danger"
                  @click="removeRow(idx)"
                >
                  Hapus
                </button>
              </div>
              <div class="form-2col">
                <div class="field">
                  <label :for="`r-date-${idx}`">Tanggal Mutasi</label>
                  <input
                    :id="`r-date-${idx}`"
                    v-model="r.transactionDate"
                    type="date"
                    class="input"
                    @input="previewResult = null"
                  />
                </div>
                <div class="field">
                  <label :for="`r-ref-${idx}`">No. Referensi Bank</label>
                  <input
                    :id="`r-ref-${idx}`"
                    v-model="r.referenceNo"
                    type="text"
                    class="input"
                    placeholder="Contoh: TRF-123456"
                    @input="previewResult = null"
                  />
                </div>
                <div class="field">
                  <label :for="`r-dir-${idx}`">Jenis Mutasi</label>
                  <select
                    :id="`r-dir-${idx}`"
                    v-model="r.direction"
                    class="input"
                    @change="previewResult = null"
                  >
                    <option value="CREDIT">Uang Masuk (Kredit Bank)</option>
                    <option value="DEBIT">
                      Uang Keluar (Debet Bank / Biaya Admin)
                    </option>
                  </select>
                </div>
                <div class="field">
                  <label :for="`r-amt-${idx}`">Nominal (IDR)</label>
                  <CurrencyInput
                    v-model="r.amount"
                    :min="1"
                    @update:model-value="previewResult = null"
                  />
                </div>
              </div>
              <div class="field">
                <label :for="`r-desc-${idx}`"
                  >Uraian Transaksi di Rekening Koran</label
                >
                <input
                  :id="`r-desc-${idx}`"
                  v-model="r.description"
                  type="text"
                  class="input"
                  placeholder="Keterangan mutasi bank"
                  @input="previewResult = null"
                />
              </div>
            </div>
          </div>
        </div>

        <!-- Preview Result Box -->
        <div v-if="previewResult" class="preview-result-box">
          <div class="preview-summary-strip">
            <div>
              <span>Total Baris</span
              ><strong>{{ previewResult.summary.totalRows }}</strong>
            </div>
            <div>
              <span>Cocok Otomatis</span
              ><strong class="text-pos">{{
                previewResult.summary.autoMatchedCount
              }}</strong>
            </div>
            <div>
              <span>Belum Cocok</span
              ><strong class="text-warn">{{
                previewResult.summary.unmatchedCount
              }}</strong>
            </div>
            <div>
              <span>Duplikat Dilewati</span
              ><strong class="text-danger">{{
                previewResult.summary.duplicateCount
              }}</strong>
            </div>
          </div>

          <div
            v-if="previewTotals.totalCredit > 0 || previewTotals.totalDebit > 0"
            class="preview-totals-bar"
          >
            <span>
              Total Uang Masuk (Kredit):
              <strong class="money text-pos">{{
                formatRupiah(previewTotals.totalCredit)
              }}</strong>
            </span>
            <span>
              Total Uang Keluar (Debet):
              <strong class="money">{{
                formatRupiah(previewTotals.totalDebit)
              }}</strong>
            </span>
          </div>

          <div class="preview-table-wrap">
            <table class="clean-table compact">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Tanggal &amp; Ref</th>
                  <th>Uraian</th>
                  <th>Jenis</th>
                  <th class="col-num">Nominal</th>
                  <th>Hasil Cek</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in previewResult.rows.slice(0, 100)"
                  :key="row.rowNumber"
                >
                  <td>{{ row.rowNumber }}</td>
                  <td>
                    <div class="mono-code">{{ row.referenceNo }}</div>
                    <div class="cell-sub">
                      {{ formatDate(row.transactionDate) }}
                    </div>
                  </td>
                  <td>{{ row.description }}</td>
                  <td>
                    <span
                      class="tag-pill"
                      :class="row.direction === 'CREDIT' ? 'ok' : 'muted'"
                    >
                      {{ row.direction === "CREDIT" ? "Masuk" : "Keluar" }}
                    </span>
                  </td>
                  <td class="col-num money">{{ formatRupiah(row.amount) }}</td>
                  <td>
                    <span
                      class="tag-pill"
                      :class="
                        getMatchStatusClass(
                          row.isDuplicate ? 'DUPLICATE' : row.matchStatus,
                        )
                      "
                    >
                      {{
                        row.isDuplicate
                          ? "Duplikat (Dilewati)"
                          : formatMatchStatusLabel(row.matchStatus)
                      }}
                    </span>
                    <div
                      v-if="row.matchedDocNumber"
                      class="cell-sub nowrap-doc"
                    >
                      {{ row.matchedDocNumber }}
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-if="previewResult.rows.length > 100" class="cell-sub">
            Menampilkan 100 baris pertama dari total
            {{ previewResult.rows.length }} baris. Seluruh baris valid akan
            disimpan saat klik "2. Simpan Mutasi ke Rekonsiliasi".
          </div>
        </div>

        <!-- Sticky Modal Footer -->
        <div class="modal-foot">
          <button
            type="button"
            class="pill-btn-soft"
            @click="importModalOpen = false"
          >
            Batal
          </button>
          <button
            type="button"
            class="pill-btn-outline"
            :disabled="isPreviewing || importForm.rows.length === 0"
            @click="runPreview"
          >
            {{ isPreviewing ? "Memeriksa..." : "1. Periksa & Cek Otomatis" }}
          </button>
          <button
            type="button"
            class="pill-btn-navy"
            :disabled="!previewResult || isCommitting"
            @click="commitImport"
          >
            {{
              isCommitting ? "Menyimpan..." : "2. Simpan Mutasi ke Rekonsiliasi"
            }}
          </button>
        </div>
      </div>
    </ModalDialog>

    <!-- ==================== MODAL 2: DETAIL PENCOCOKAN MUTASI ==================== -->
    <ModalDialog
      :open="detailModalOpen"
      title="Detail Pencocokan Mutasi"
      maxWidth="760px"
      @close="detailModalOpen = false"
    >
      <div class="modal-stack">
        <AlertBanner
          v-if="detailError"
          variant="danger"
          title="Gagal Memuat Detail"
          :message="detailError"
          @dismiss="detailError = ''"
        />
        <div v-if="detailLoading" class="empty-cell">Memuat detail pencocokan...</div>

        <template v-else-if="detailData">
          <!-- Ringkasan Mutasi Bank -->
          <div class="detail-box">
            <div class="detail-box-head">
              <strong>Mutasi Rekening Koran</strong>
              <span class="tag-pill" :class="getMatchStatusClass(detailData.line.matchStatus)">
                {{ formatMutasiStatusLabel(detailData.line.matchStatus) }}
              </span>
            </div>
            <div class="detail-meta-grid">
              <div>
                <span>No. Referensi</span>
                <strong class="mono-code">{{ detailData.line.referenceNo }}</strong>
              </div>
              <div>
                <span>Tanggal Mutasi</span>
                <strong>{{ formatDate(detailData.line.transactionDate) }}</strong>
              </div>
              <div>
                <span>Nominal</span>
                <strong class="money" :class="detailData.line.direction === 'CREDIT' ? 'text-pos' : 'text-dark'">
                  {{ detailData.line.direction === "CREDIT" ? "+" : "-" }}{{ formatRupiah(detailData.line.amount) }}
                </strong>
              </div>
              <div>
                <span>File Impor</span>
                <strong>{{ detailData.line.statementImport?.fileName || "-" }}</strong>
              </div>
              <div class="wide">
                <span>Uraian Mutasi</span>
                <strong>{{ detailData.line.description }}</strong>
              </div>
              <div v-if="detailData.line.reconciledByName" class="wide">
                <span>Diproses Oleh</span>
                <strong>
                  {{ detailData.line.reconciledByName }}
                  <template v-if="detailData.line.reconciledAt"> · {{ formatDateTime(detailData.line.reconciledAt) }}</template>
                </strong>
              </div>
              <div v-if="detailData.line.exceptionNote" class="wide">
                <span>Catatan Khusus</span>
                <strong>{{ detailData.line.exceptionNote }}</strong>
              </div>
            </div>
          </div>

          <!-- Detail Pencocokan Tiga Sumber (Buku Harian) -->
          <div v-if="detailData.threeWay" class="detail-box">
            <div class="detail-box-head">
              <strong>Buku Harian &amp; Verifikasi Pendapatan</strong>
              <span
                class="tag-pill"
                :class="detailData.threeWay.locked ? 'info' : formatThreeWayResult(detailData.threeWay.result).cls"
              >
                {{ detailData.threeWay.locked ? "Final" : formatThreeWayResult(detailData.threeWay.result).label }}
              </span>
            </div>
            <div class="detail-meta-grid">
              <div>
                <span>No. Bukti Buku Harian</span>
                <strong class="mono-code">{{ detailData.threeWay.receiptNumber }}</strong>
              </div>
              <div>
                <span>Tanggal Pendapatan</span>
                <strong>{{ formatDate(detailData.threeWay.paymentDate) }}</strong>
              </div>
              <div>
                <span>Nominal Buku Harian</span>
                <strong class="money">{{ formatRupiah(detailData.threeWay.grossAmount) }}</strong>
              </div>
              <div>
                <span>Unit &amp; Pembayar</span>
                <strong>{{ detailData.threeWay.payerName || "-" }} ({{ detailData.threeWay.businessUnitCode || "-" }})</strong>
              </div>
              <div class="wide">
                <span>Kegiatan &amp; Rincian</span>
                <strong>
                  {{ detailData.threeWay.activityTitle || "-" }}
                  <template v-if="detailData.threeWay.rincianLabel"> · {{ detailData.threeWay.rincianLabel }}</template>
                </strong>
              </div>
            </div>

            <!-- Perbandingan Komponen -->
            <div class="detail-checks">
              <div v-if="detailData.sourceLine" class="detail-check-row">
                <div>
                  <span class="detail-check-label">Sumber Bayar ({{ detailData.sourceLine.source }})</span>
                  <div class="cell-sub">
                    Nominal sumber {{ formatRupiah(detailData.sourceLine.amount) }} vs mutasi {{ formatRupiah(detailData.line.amount) }}
                    <template v-if="detailData.sourceLine.mdrFeeAmount"> · MDR {{ formatRupiah(detailData.sourceLine.mdrFeeAmount) }}</template>
                  </div>
                </div>
                <span
                  class="tag-pill"
                  :class="
                    formatComponentStatus(
                      detailData.threeWay.sources?.find((s: any) => s.id === detailData.sourceLine.id)?.status,
                    ).cls
                  "
                >
                  {{
                    formatComponentStatus(
                      detailData.threeWay.sources?.find((s: any) => s.id === detailData.sourceLine.id)?.status,
                    ).label
                  }}
                </span>
              </div>

              <div class="detail-check-row">
                <div>
                  <span class="detail-check-label">Invoice</span>
                  <div class="cell-sub">
                    <template v-if="detailData.threeWay.invoice?.docNumber">
                      <span class="mono-code">{{ detailData.threeWay.invoice.docNumber }}</span>
                      · Tagihan {{ formatRupiah(detailData.threeWay.invoice.expectedAmount ?? detailData.threeWay.invoice.totalAmount) }}
                    </template>
                    <template v-else>Belum ada invoice tertaut</template>
                  </div>
                </div>
                <span class="tag-pill" :class="formatComponentStatus(detailData.threeWay.invoice?.status).cls">
                  {{ formatComponentStatus(detailData.threeWay.invoice?.status).label }}
                </span>
              </div>

              <div class="detail-check-row">
                <div>
                  <span class="detail-check-label">Faktur Pajak</span>
                  <div class="cell-sub">
                    <template v-if="detailData.threeWay.faktur?.nomorFaktur">
                      <span class="mono-code">{{ detailData.threeWay.faktur.nomorFaktur }}</span>
                      · DPP {{ formatRupiah(detailData.threeWay.faktur.dpp) }} · PPN {{ formatRupiah(detailData.threeWay.faktur.ppn) }}
                    </template>
                    <template v-else>Belum diisi</template>
                  </div>
                </div>
                <span class="tag-pill" :class="formatComponentStatus(detailData.threeWay.faktur?.status).cls">
                  {{ formatComponentStatus(detailData.threeWay.faktur?.status).label }}
                </span>
              </div>

              <div v-if="detailData.threeWay.buktiPotong?.required" class="detail-check-row">
                <div>
                  <span class="detail-check-label">Bukti Potong Pajak</span>
                  <div class="cell-sub">
                    Pajak dipotong pelanggan {{ formatRupiah(detailData.threeWay.buktiPotong.withheldTotal) }} ({{ detailData.threeWay.buktiPotong.fileCount }} file)
                  </div>
                </div>
                <span class="tag-pill" :class="formatComponentStatus(detailData.threeWay.buktiPotong.status).cls">
                  {{ formatComponentStatus(detailData.threeWay.buktiPotong.status).label }}
                </span>
              </div>
            </div>

            <div v-if="detailData.threeWay.reasons?.length" class="warn-callout">
              <strong>Catatan Verifikasi:</strong> {{ detailData.threeWay.reasons.join(" ") }}
            </div>
          </div>

          <!-- Detail Pembayaran Lama (Non-Three-Way) -->
          <div v-else-if="detailData.payment" class="detail-box">
            <div class="detail-box-head">
              <strong>Dokumen Buku Harian Terkait</strong>
              <span class="tag-pill ok">Cocok</span>
            </div>
            <div class="detail-meta-grid">
              <div>
                <span>No. Bukti</span>
                <strong class="mono-code">{{ detailData.payment.receiptNumber }}</strong>
              </div>
              <div>
                <span>Tanggal</span>
                <strong>{{ formatDate(detailData.payment.paymentDate) }}</strong>
              </div>
              <div>
                <span>Pembayar</span>
                <strong>{{ detailData.payment.payerName || "-" }}</strong>
              </div>
              <div>
                <span>Nominal</span>
                <strong class="money">{{ formatRupiah(detailData.payment.grossAmount) }}</strong>
              </div>
              <div class="wide">
                <span>Kegiatan</span>
                <strong>{{ detailData.payment.activityTitle || "-" }}</strong>
              </div>
            </div>
          </div>

          <!-- Belum Cocok / Catatan Khusus -->
          <div v-else class="detail-box detail-empty-box">
            <p v-if="detailData.line.matchStatus === 'EXCEPTION'" class="confirm-text">
              Mutasi ini ditandai sebagai <strong>Catatan Khusus</strong> (non-pendapatan atau selisih bank) dan tidak dipasangkan ke Buku Harian.
            </p>
            <p v-else-if="detailData.line.matchStatus === 'NEEDS_REVIEW'" class="confirm-text">
              Mutasi ini ditandai <strong>Perlu Cek</strong> untuk pengecekan lebih lanjut.
            </p>
            <p v-else class="confirm-text">
              Mutasi ini <strong>belum dicocokkan</strong> dengan catatan Buku Harian mana pun. Pasangkan mutasi ini lewat menu <strong>Verifikasi Pendapatan</strong>, atau tandai sebagai Catatan Khusus bila bukan pendapatan.
            </p>
          </div>

          <div class="modal-foot">
            <button
              v-if="auth.hasPermission('revenue:reconcile') && (detailData.threeWay || detailData.line.matchStatus === 'UNMATCHED')"
              type="button"
              class="pill-btn-navy"
              @click="goToVerifikasiForReceipt(detailData.threeWay?.receiptNumber)"
            >
              Buka di Verifikasi Pendapatan
            </button>
            <button type="button" class="pill-btn-soft" @click="detailModalOpen = false">
              Tutup
            </button>
          </div>
        </template>
      </div>
    </ModalDialog>

    <!-- ==================== MODAL 3: TANDAI BARIS MUTASI ==================== -->
    <ModalDialog
      :open="matchModalOpen"
      title="Tandai Mutasi Bank"
      maxWidth="680px"
      @close="matchModalOpen = false"
    >
      <form
        v-if="selectedLine"
        class="clean-form"
        @submit.prevent="submitMatchLine"
      >
        <AlertBanner
          v-if="modalErrorMsg"
          variant="danger"
          title="Gagal Menyimpan"
          :message="modalErrorMsg"
          @dismiss="modalErrorMsg = ''"
        />

        <!-- Bank Line Summary Banner -->
        <div class="line-summary-banner">
          <div>
            <div class="mono-code">
              {{ selectedLine.referenceNo }} &middot;
              {{ formatDate(selectedLine.transactionDate) }}
            </div>
            <strong>{{ selectedLine.description }}</strong>
          </div>
          <div class="line-summary-amt">
            <span
              class="tag-pill"
              :class="selectedLine.direction === 'CREDIT' ? 'ok' : 'muted'"
            >
              {{
                selectedLine.direction === "CREDIT"
                  ? "Uang Masuk"
                  : "Uang Keluar"
              }}
            </span>
            <strong
              class="money"
              :class="
                selectedLine.direction === 'CREDIT' ? 'text-pos' : 'text-dark'
              "
            >
              {{ selectedLine.direction === "CREDIT" ? "+" : "-"
              }}{{ formatRupiah(selectedLine.amount) }}
            </strong>
          </div>
        </div>

        <div class="field">
          <label for="m-status">Keputusan Penandaan</label>
          <select id="m-status" v-model="matchForm.matchStatus" class="input">
            <option value="EXCEPTION">
              Catatan Khusus / Selisih Bank (Biaya Admin, Jasa Giro, dll.)
            </option>
            <option value="NEEDS_REVIEW">
              Tandai Perlu Pengecekan Lebih Lanjut
            </option>
            <option
              v-if="selectedLine.matchStatus !== 'UNMATCHED'"
              value="UNMATCHED"
            >
              Batalkan Penandaan (Kembalikan ke Belum Cocok)
            </option>
          </select>
        </div>

        <template v-if="matchForm.matchStatus === 'MATCHED'">
          <div class="field">
            <label for="m-type">Jenis Dokumen Internal</label>
            <select
              id="m-type"
              v-model="matchForm.matchedEntityType"
              class="input"
            >
              <option
                v-for="opt in entityTypeOptions"
                :key="opt.value"
                :value="opt.value"
              >
                {{ opt.label }}
              </option>
            </select>
          </div>

          <div
            v-if="
              matchForm.matchedEntityType === 'Payment' &&
              (penerimaanCandidates?.unreconciled?.length || 0) > 0
            "
            class="field"
          >
            <label for="m-payment-cand"
              >Pilih Transaksi Buku Harian (Belum Terekonsiliasi)</label
            >
            <select
              id="m-payment-cand"
              v-model="matchForm.matchedEntityId"
              class="input"
              @change="handleCandidatePaymentSelect"
            >
              <option value="">
                -- Pilih transaksi Buku Harian yang sesuai --
              </option>
              <option
                v-for="p in penerimaanCandidates.unreconciled"
                :key="p.id"
                :value="p.id"
              >
                {{ p.receiptNumber }} | {{ formatDate(p.paymentDate) }} |
                {{ p.payerName }} | {{ formatRupiah(p.grossAmount) }}
              </option>
            </select>
          </div>

          <div class="field">
            <label for="m-doc">Nomor Dokumen Internal</label>
            <input
              id="m-doc"
              v-model="matchForm.matchedDocNumber"
              type="text"
              class="input"
              placeholder="Contoh: 001/KU/PMO-UT/XI/2026"
              required
            />
          </div>
        </template>

        <div class="field">
          <label for="m-note">
            {{
              matchForm.matchStatus === "EXCEPTION"
                ? "Keterangan Selisih / Biaya Bank *"
                : "Catatan Tambahan (Opsional)"
            }}
          </label>
          <textarea
            id="m-note"
            v-model="matchForm.exceptionNote"
            rows="3"
            class="input"
            :required="matchForm.matchStatus === 'EXCEPTION'"
            :placeholder="
              matchForm.matchStatus === 'EXCEPTION'
                ? 'Contoh: Biaya administrasi bulanan rekening Bank Mandiri'
                : 'Catatan hasil pemeriksaan mutasi bank (opsional)'
            "
          ></textarea>
        </div>

        <div class="modal-foot">
          <button
            type="button"
            class="pill-btn-soft"
            @click="matchModalOpen = false"
          >
            Batal
          </button>
          <button type="submit" class="pill-btn-navy" :disabled="isSavingMatch">
            {{ isSavingMatch ? "Menyimpan..." : "Simpan Pencocokan" }}
          </button>
        </div>
      </form>
    </ModalDialog>

    <!-- ==================== MODAL 3: KONFIRMASI FINALISASI ==================== -->
    <ModalDialog
      :open="finalizeModalOpen"
      title="Finalisasi & Kunci Rekonsiliasi"
      maxWidth="520px"
      @close="finalizeModalOpen = false"
    >
      <div v-if="selectedImport" class="clean-form">
        <p class="confirm-text">
          Sesi rekonsiliasi
          <strong>{{ selectedImport.importNumber }}</strong> ({{
            selectedImport.periodLabel
          }}) akan dikunci permanen dan tidak bisa diubah lagi.
        </p>

        <div
          v-if="
            selectedImportStats.unmatched > 0 || selectedImportStats.review > 0
          "
          class="warn-callout"
        >
          <strong>Perhatian:</strong> Masih ada
          <strong>{{ selectedImportStats.unmatched }} baris Belum Cocok</strong>
          <template v-if="selectedImportStats.review > 0">
            dan
            <strong>{{ selectedImportStats.review }} baris Perlu Cek</strong>
          </template>
          pada sesi ini. Sebaiknya cocokkan seluruh baris terlebih dahulu
          sebelum mengunci.
        </div>
        <div v-else class="ok-callout">
          Seluruh {{ selectedImportStats.total }} baris mutasi sudah ditangani
          ({{ selectedImportStats.matched }} cocok,
          {{ selectedImportStats.exception }} catatan khusus). Siap dikunci
          resmi.
        </div>

        <div class="modal-foot">
          <button
            type="button"
            class="pill-btn-soft"
            @click="finalizeModalOpen = false"
          >
            Batal
          </button>
          <button
            type="button"
            class="pill-btn-emerald"
            :disabled="finalizing"
            @click="confirmFinalizeReconciliation"
          >
            {{ finalizing ? "Mengunci..." : "Ya, Kunci Rekonsiliasi" }}
          </button>
        </div>
      </div>
    </ModalDialog>
  </div>
</template>

<style scoped>
.poital-recon {
  width: 100%;
  max-width: 1440px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding-bottom: 28px;
}

.recon-top-bar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 16px;
}

.recon-top-bar > div:first-child {
  flex: 1;
  min-width: 240px;
}

.recon-title {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
  font-weight: 600;
  color: #111827;
  letter-spacing: -0.025em;
}

.recon-subtitle {
  margin: 2px 0 0;
  font-size: 14px;
  color: #6b7280;
  line-height: 1.45;
  max-width: 560px;
}

.recon-top-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.pill-btn-navy {
  padding: 0 16px;
  border-radius: 8px;
  border: 1px solid #034693;
  background: #034693;
  color: #ffffff;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  height: 36px;
  transition: background 150ms ease;
}
.pill-btn-navy:hover:not(:disabled) {
  background: #023470;
}
.pill-btn-navy:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.pill-btn-emerald {
  padding: 0 16px;
  border-radius: 8px;
  border: 1px solid #10b981;
  background: #10b981;
  color: #ffffff;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  height: 36px;
  transition: background 150ms ease;
}
.pill-btn-emerald:hover:not(:disabled) {
  background: #059669;
}
.pill-btn-emerald:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.pill-btn-soft {
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #111827;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  height: 36px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
  transition: background 150ms ease;
}
.pill-btn-soft:hover:not(:disabled) {
  background: #f3f4f6;
}
.pill-btn-soft:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.pill-btn-outline {
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid #034693;
  background: rgba(3, 70, 147, 0.06);
  color: #034693;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  height: 36px;
  transition: background 150ms ease;
}
.pill-btn-outline:hover:not(:disabled) {
  background: rgba(3, 70, 147, 0.12);
}
.pill-btn-outline:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* Bank Account Selector Cards */
.bank-selector-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
  gap: 14px;
}

.bank-card {
  text-align: left;
  background: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  cursor: pointer;
  box-shadow:
    0 1px 3px 0 rgba(0, 0, 0, 0.05),
    0 1px 2px -1px rgba(0, 0, 0, 0.05);
  transition:
    border-color 150ms ease,
    background 150ms ease;
}
.bank-card:hover {
  border-color: #d1d5db;
}
.bank-card.active {
  border-color: #034693;
  box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.14);
}

.bank-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.bank-card-badges {
  display: flex;
  align-items: center;
  gap: 6px;
}
.bank-card-name {
  font-size: 14.5px;
  font-weight: 600;
  color: #111827;
  margin-top: 2px;
  letter-spacing: -0.015em;
}
.bank-card-balance {
  font-size: 20px;
  font-weight: 600;
  color: #111827;
  letter-spacing: -0.025em;
}
.bank-card-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 13px;
  color: #6b7280;
}

.mono-pill {
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
  font-size: 12px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: 6px;
  background: #f3f4f6;
  color: #111827;
}

.coa-pill {
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
  font-size: 12px;
  font-weight: 500;
  color: #034693;
}

/* DropX Luminous 3-Card Summary Row */
.kpi-metric-row {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}

.dropx-kpi-card {
  position: relative;
  overflow: hidden;
  border-radius: 12px;
  padding: 20px;
  color: #ffffff;
  display: flex;
  flex-direction: column;
  gap: 4px;
  border: none;
  box-shadow: 0 4px 14px -4px rgba(17, 24, 39, 0.16);
}

.dropx-kpi-card::before,
.dropx-kpi-card::after {
  content: "";
  position: absolute;
  border-radius: 9999px;
  pointer-events: none;
}

.dropx-kpi-card::before {
  width: 126px;
  height: 126px;
  right: -28px;
  top: -28px;
  background: rgba(255, 255, 255, 0.12);
}

.dropx-kpi-card::after {
  width: 96px;
  height: 96px;
  right: 26px;
  bottom: -40px;
  background: rgba(255, 255, 255, 0.07);
}

.kpi-grad-navy {
  background: linear-gradient(135deg, #0b2144 0%, #034693 100%);
}
.kpi-grad-emerald {
  background: linear-gradient(135deg, #22c55e 0%, #10b981 55%, #059669 100%);
}
.kpi-grad-ocean {
  background: linear-gradient(135deg, #38bdf8 0%, #0ea5e9 55%, #0284c7 100%);
}
.kpi-grad-amber {
  background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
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
  font-size: 13px;
  font-weight: 400;
  color: rgba(255, 255, 255, 0.9);
}
.kpi-icon-box {
  width: 38px;
  height: 38px;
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
  margin-top: 6px;
  font-size: clamp(1.25rem, 1.55vw, 1.5rem);
  line-height: 1.2;
  font-weight: 700;
  color: #ffffff;
  letter-spacing: -0.025em;
}
.kpi-foot {
  position: relative;
  z-index: 1;
  margin-top: 4px;
  font-size: 12px;
  font-weight: 400;
  color: rgba(255, 255, 255, 0.84);
  line-height: 1.4;
}

/* Main Cards & Tables */
.poital-card {
  background: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 20px;
  box-shadow:
    0 1px 3px 0 rgba(0, 0, 0, 0.05),
    0 1px 2px -1px rgba(0, 0, 0, 0.05);
}

.file-sub {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.history-active td {
  background: #eff6ff;
}
.history-btn {
  display: inline-flex; align-items: center; gap: 7px; height: 36px; padding: 0 14px;
  border: 1px solid #034693; border-radius: 8px; background: #034693; color: #ffffff;
  font-size: 0.8rem; font-weight: 650; cursor: pointer; white-space: nowrap;
  transition: background 140ms ease, border-color 140ms ease;
}
.history-btn:hover { background: #02386f; border-color: #02386f; }
.history-intro {
  display: flex; align-items: center; gap: 12px; margin-bottom: 12px; padding: 12px 14px;
  border-radius: 12px; background: linear-gradient(135deg, #eff6ff, #f8fafc); border: 1px solid #dbeafe;
  font-size: 0.86rem; color: #0f172a;
}
.history-intro-icon {
  width: 36px; height: 36px; flex-shrink: 0; border-radius: 10px; background: #034693; color: #fff;
  display: inline-flex; align-items: center; justify-content: center;
}
.history-status {
  display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 9999px;
  font-size: 0.74rem; font-weight: 650; white-space: nowrap;
}
.history-status.is-open { background: #fef3c7; color: #92400e; }
.history-status.is-final { background: #dcfce7; color: #166534; }
.history-dot { width: 7px; height: 7px; border-radius: 9999px; background: currentColor; }
.history-dup {
  display: inline-block; min-width: 22px; padding: 1px 7px; border-radius: 9999px;
  background: #fee2e2; color: #b91c1c; font-weight: 700; font-size: 0.75rem; text-align: center;
}
.history-shown { display: inline-flex; align-items: center; gap: 4px; color: #047857; font-size: 0.78rem; font-weight: 650; }
.table-card-flush {
  padding: 0;
  overflow: hidden;
}

.recon-card-head {
  padding: 18px 20px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.recon-card-head .card-head-row,
.recon-card-head .table-filter-bar {
  margin-bottom: 0;
}

.batch-meta-col {
  flex: 1;
  min-width: 260px;
}

.batch-select {
  max-width: 260px;
  text-overflow: ellipsis;
}

.ref-clamp {
  max-width: 155px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.recon-desc-clamp {
  max-width: 230px;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.card-head-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 14px;
}

.batch-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}
.batch-period {
  font-size: 13px;
  font-weight: 500;
  color: #6b7280;
}
.card-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: #111827;
}
.card-sub {
  display: block;
  margin-top: 3px;
  font-size: 13px;
  color: #6b7280;
}

.batch-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.pill-select {
  height: 36px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #111827;
  font-size: 13.5px;
  font-weight: 400;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}

.table-filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 14px;
}

.filter-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.filter-pill {
  height: 32px;
  padding: 0 12px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: #6b7280;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition:
    background 140ms ease,
    color 140ms ease;
}
.filter-pill:hover:not(.active) {
  background: #f3f4f6;
  color: #111827;
}
.filter-pill.active {
  background: #034693;
  color: #ffffff;
}

.pill-search-input {
  height: 36px;
  min-width: 260px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #111827;
  font-size: 13.5px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
  outline: none;
}
.pill-search-input:focus {
  border-color: #034693;
  box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2);
}

.table-wrap {
  width: 100%;
  overflow-x: auto;
}
.clean-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;
}
.clean-table.compact {
  font-size: 13px;
}
.clean-table th {
  text-align: left;
  padding: 11px 12px;
  color: #6b7280;
  background: #fafafa;
  font-size: 12px;
  font-weight: 500;
  border-top: 1px solid #e5e7eb;
  border-bottom: 1px solid #e5e7eb;
  white-space: nowrap;
}
.clean-table td {
  padding: 12px 12px;
  border-bottom: 1px solid #f3f4f6;
  vertical-align: middle;
  font-weight: 400;
  color: #111827;
}
.clean-table tbody tr:hover td {
  background: rgba(249, 250, 251, 0.85);
}
.col-num {
  text-align: right !important;
  white-space: nowrap;
}
.nowrap-doc {
  white-space: nowrap;
}
.empty-cell {
  text-align: center;
  padding: 32px !important;
  color: #6b7280;
}
.mono-code {
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
  font-size: 13px;
  font-weight: 500;
  letter-spacing: -0.005em;
  color: #034693;
}
.row-main-text {
  font-weight: 500;
  color: #111827;
}
.cell-sub {
  font-size: 12px;
  color: #6b7280;
  margin-top: 2px;
}
.note-sub {
  font-size: 12px;
  color: #b45309;
  background: rgba(245, 158, 11, 0.12);
  padding: 2px 8px;
  border-radius: 6px;
  display: inline-block;
  margin-top: 4px;
}
.unit-mini-tag {
  display: inline-block;
  margin-left: 6px;
  padding: 1px 7px;
  border-radius: 9999px;
  background: #f3f4f6;
  color: #4b5563;
  font-size: 11px;
  font-weight: 500;
}

.tag-pill {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 2px 10px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  border: none;
}
.tag-pill.ok {
  background: rgba(16, 185, 129, 0.12);
  color: #059669;
}
.tag-pill.warn {
  background: rgba(245, 158, 11, 0.14);
  color: #d97706;
}
.tag-pill.info {
  background: rgba(59, 130, 246, 0.12);
  color: #2563eb;
}
.tag-pill.muted {
  background: #f3f4f6;
  color: #4b5563;
}
.tag-pill.danger {
  background: rgba(239, 68, 68, 0.12);
  color: #dc2626;
}

.text-pos {
  color: #059669;
}
.text-warn {
  color: #d97706;
}
.text-danger {
  color: #dc2626;
}
.text-dark {
  color: #111827;
}

.inline-actions {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
}
.mini-action-btn {
  height: 28px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #374151;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition:
    background 140ms ease,
    color 140ms ease;
}
.mini-action-btn:hover {
  background: #f3f4f6;
  color: #111827;
}
.mini-action-btn.navy {
  background: #034693;
  border-color: #034693;
  color: #ffffff;
}
.mini-action-btn.navy:hover {
  background: #023470;
}
.mini-action-btn.soft {
  background: #ffffff;
}
.mini-action-btn.danger {
  background: rgba(239, 68, 68, 0.1);
  border-color: transparent;
  color: #dc2626;
}

.recon-icon-actions {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
.row-ico-btn {
  width: 30px;
  height: 30px;
  padding: 0;
  border-radius: 7px;
  border: 1px solid #e2e8f0;
  background: #ffffff;
  color: #334155;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
}
.row-ico-btn:hover:not(:disabled) {
  background: #eff6ff;
  border-color: #93c5fd;
  color: #034693;
}
.row-ico-btn.is-marked:not(:disabled) {
  background: rgba(245, 158, 11, 0.12);
  border-color: rgba(245, 158, 11, 0.35);
  color: #b45309;
}
.row-ico-btn:disabled {
  opacity: 0.38;
  cursor: not-allowed;
  background: #f8fafc;
}

.detail-box {
  border: 1px solid #e2e8f0;
  border-radius: 12px;
  padding: 14px 16px;
  background: #f8fafc;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.detail-empty-box {
  background: #ffffff;
}
.detail-box-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.detail-box-head strong {
  font-size: 0.92rem;
  color: #0b2144;
}
.detail-meta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 16px;
}
.detail-meta-grid > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.detail-meta-grid > div.wide {
  grid-column: 1 / -1;
}
.detail-meta-grid span {
  font-size: 0.74rem;
  color: #64748b;
}
.detail-meta-grid strong {
  font-size: 0.86rem;
  color: #0f172a;
  word-break: break-word;
}
.detail-checks {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid #e2e8f0;
}
.detail-check-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 10px;
  border-radius: 8px;
  background: #ffffff;
  border: 1px solid #e5e7eb;
}
.detail-check-label {
  font-size: 0.82rem;
  font-weight: 600;
  color: #0f172a;
}

/* Empty Recon Card */
.empty-recon-card {
  text-align: center;
  padding: 38px 24px;
}
.empty-recon-inner {
  max-width: 580px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.empty-recon-inner h2 {
  margin: 0;
  font-size: 1.15rem;
  font-weight: 750;
  color: #0b2144;
}
.empty-recon-inner p {
  margin: 0;
  font-size: 0.88rem;
  color: #475569;
  line-height: 1.5;
}
.empty-recon-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}

/* Modal Forms */
.modal-stack,
.clean-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.clean-form .input,
.modal-stack .input {
  height: 46px;
  min-height: 46px;
  font-size: 0.9rem;
  box-sizing: border-box;
}
.clean-form textarea.input {
  height: auto;
  min-height: 84px;
  padding: 10px 12px;
}

.entry-mode-tabs {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.entry-tab-btn {
  text-align: left;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1.5px solid #cbd5e1;
  background: #ffffff;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.entry-tab-btn strong {
  font-size: 0.88rem;
  color: #0b2144;
}
.entry-tab-btn span {
  font-size: 0.76rem;
  color: #475569;
}
.entry-tab-btn.active {
  border-color: #0b2144;
  background: #eff6ff;
}

.form-2col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  align-items: end;
}
.form-3col {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  align-items: end;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.field label {
  font-size: 0.8rem;
  font-weight: 650;
  color: #334155;
}

.upload-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.drop-zone {
  border: 2px dashed #94a3b8;
  border-radius: 14px;
  padding: 26px 20px;
  text-align: center;
  background: #f8fafc;
  cursor: pointer;
  transition:
    border-color 150ms ease,
    background 150ms ease;
}
.drop-zone:hover {
  border-color: #034693;
  background: #eff6ff;
}
.drop-zone-content {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.drop-zone-content strong {
  font-size: 0.92rem;
  color: #0b2144;
}
.drop-zone-content span {
  font-size: 0.78rem;
  color: #475569;
}
.upload-helper-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.sheet-picker-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 10px 12px;
  border-radius: 12px;
  background: #eff6ff;
  border: 1px solid #bfdbfe;
}
.sheet-picker-row label {
  font-size: 0.78rem;
  font-weight: 700;
  color: #034693;
}
.preview-totals-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 10px;
  background: #ffffff;
  border: 1px solid #e2e8f0;
  font-size: 0.82rem;
  color: #334155;
}

.manual-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.manual-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.manual-rows-scroll {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 290px;
  overflow-y: auto;
  padding-right: 4px;
}
.manual-row-card {
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid #e2e8f0;
  background: #f8fafc;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.manual-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.preview-result-box {
  border: 1px solid #cbd5e1;
  border-radius: 14px;
  padding: 14px;
  background: #f8fafc;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.preview-summary-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}
.preview-summary-strip > div {
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.preview-summary-strip span {
  font-size: 0.74rem;
  color: #475569;
}
.preview-summary-strip strong {
  font-size: 1.05rem;
  color: #0b2144;
}
.preview-table-wrap {
  max-height: 280px;
  overflow-y: auto;
  background: #ffffff;
  border-radius: 10px;
  border: 1px solid #e2e8f0;
}

.line-summary-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 14px 16px;
  border-radius: 12px;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
}
.line-summary-amt {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
}

.confirm-text {
  margin: 0;
  font-size: 0.9rem;
  color: #1e293b;
  line-height: 1.5;
}
.warn-callout {
  padding: 12px 14px;
  border-radius: 12px;
  background: #fffbeb;
  border: 1px solid #fcd34d;
  color: #92400e;
  font-size: 0.84rem;
  line-height: 1.45;
}
.ok-callout {
  padding: 12px 14px;
  border-radius: 12px;
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  color: #065f46;
  font-size: 0.84rem;
  line-height: 1.45;
}

.modal-foot {
  position: sticky;
  bottom: -24px;
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  padding: 12px 0 18px;
  margin-top: 4px;
  background: #ffffff;
  border-top: 1px solid #e2e8f0;
  z-index: 5;
}

@media (max-width: 1024px) {
  .kpi-metric-row {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .form-3col {
    grid-template-columns: 1fr;
  }
  .preview-summary-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 768px) {
  .pill-btn-navy,
  .pill-btn-emerald,
  .pill-btn-soft,
  .pill-btn-outline,
  .pill-select,
  .pill-search-input {
    min-height: 44px;
    height: auto;
  }
  .filter-pill,
  .mini-action-btn {
    min-height: 40px;
  }
  .batch-select {
    max-width: 100%;
    width: 100%;
  }
}

@media (max-width: 680px) {
  .kpi-metric-row,
  .form-2col,
  .entry-mode-tabs {
    grid-template-columns: 1fr;
  }
  .dropx-kpi-card {
    padding: 16px;
  }
  .recon-card-head {
    padding: 14px;
  }
  .pill-search-input {
    width: 100%;
    min-width: 0;
  }
  .line-summary-amt {
    align-items: flex-start;
  }
}
</style>
