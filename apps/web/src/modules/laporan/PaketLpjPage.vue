<script setup lang="ts">
import './report.css';
import { useBookMonth } from './filters';
import { computed, ref, watch, onUnmounted } from 'vue';

import { useAuthStore } from '../../stores/auth';
import { grantRows, createLpjPdf } from './lpjPdf';
import CashInspection from './CashInspection.vue';
import AlertBanner from '../../components/AlertBanner.vue';
import ModalDialog from '../../components/ModalDialog.vue';
import { api, downloadApiBlob } from '../../services/api';
import { formatDate, formatDateTime } from '../../utils/format';

interface ScopeSummary {
  opening: string;
  totalIn: string;
  totalOut: string;
  totalTransfer: string;
  closing: string;
  rowCount: number;
}

interface BankBookSummary {
  account: {
    id: string;
    code: string;
    name: string;
    number: string;
    domain: string;
    isActive: boolean;
  };
  openingBalance: string;
  totalDebit: string;
  totalCredit: string;
  closingBalance: string;
  entries: {
    date: string; sourceType: string; journalNumber: string; description: string; reference: string;
    debit: string; credit: string; runningBalance: string;
  }[];
  reconciliation: {
    status: 'MATCHED' | 'DIFFERENCE' | 'INCOMPLETE' | 'PENDING';
    evidence: {
      openingBalance: string;
      closingBalance: string;
      reference: string;
      noActivity: boolean;
      recordedByName: string;
    } | null;
    unpostedGrants?: string[];
    openingDifference: string | null;
    closingDifference: string | null;
  };
}

interface TaxAccountRow {
  accountCode: string;
  taxType: string;
  taxLabel: string;
  openingBalance: string;
  totalWithheld: string;
  totalRemitted: string;
  closingBalance: string;
  entryCount: number;
}

interface LpjAttachment {
  journals?: string[];
  id: string;
  displayName: string;
  module: string;
  entityId: string;
  documentType: string;
  mimeType: string;
  sizeBytes: number;
  uploadedByName: string;
  uploadedAt: string;
}

export interface Denomination {
  key: string;
  unit: string;
  value: number;
}
export interface LpjSnapshot {
  cashOnly?: LpjSnapshot['cashBook'];
  inspection?: {
    revision: number;
    inspectedOn: string;
    recordedByName: string;
    items: (Denomination & { quantity: number })[];
    note: string;
    total: string;
    difference: string;
  } | null;
  month: string;
  periodId: string | null;
  periodCode: string;
  periodName: string;
  periodStatus: string;
  cashBook: {
    opening: string;
    totalIn: string;
    totalOut: string;
    totalTransfer: string;
    closing: string;
    rows: {
      date: string; cashIn: string; cashOut: string; journalNumber: string;
      description: string; transfer: string; balance: string;
    }[];
    notices: { account: string; status: string; detail: string; link: string }[];
  };
  cashBookScopes: {
    PENERIMAAN: ScopeSummary;
    PENGELUARAN: ScopeSummary;
  };
  bankBooks: BankBookSummary[];
  taxBook: {
    openingBalance: string;
    totalWithheld: string;
    totalRemitted: string;
    closingBalance: string;
    accounts: TaxAccountRow[];
    entries: {
      date: string; taxLabel: string; description: string; journalNumber: string;
      withheld: string; remitted: string; runningBalance: string;
    }[];
    invoicePpnInfo: {
      totalAmount: string;
      transactionCount: number;
      note: string;
    };
    notices: { code: string; message: string }[];
  };
  attachments: LpjAttachment[];
}

export interface LpjVersionSummary {
  id: string;
  month: string;
  version: number;
  status: 'FINAL' | 'SUPERSEDED';
  periodStatusAtIssue: string;
  snapshotHash: string;
  note: string | null;
  approvedById: string;
  approvedByName: string;
  approvedAt: string;
  summaryTotals: {
    bkuClosing: string;
    bkuTotalIn: string;
    bkuTotalOut: string;
    taxClosing: string;
    bankCount: number;
    attachmentCount: number;
  } | null;
}

interface LpjVersionDetail extends LpjVersionSummary {
  snapshot: LpjSnapshot;
}

export interface LpjPackageResponse extends LpjSnapshot {
  canInspect: boolean;
  attachmentsToReview: LpjAttachment[];
  finalizationIssues: string[];
  denominations: Denomination[];
  revision: string;
  latestFinalVersion: LpjVersionSummary | null;
  changedSinceFinal: boolean;
  canFinalizeRole: boolean;
  canFinalizeNow: boolean;
  versions: LpjVersionSummary[];
}


const monthPattern = /^20\d{2}-(0[1-9]|1[0-2])$/;
const month = useBookMonth();
const auth = useAuthStore();
const canBank = computed(() => auth.hasPermission('accounting:view') || auth.hasPermission('accounting:bank:view'));
const pkg = ref<LpjPackageResponse | null>(null);
const loading = ref(false);
const exporting = ref(false);
const exportingVersionId = ref<string | null>(null);
const error = ref('');
const notice = ref('');

const finalizeOpen = ref(false);
const finalizeNote = ref('');
const finalizing = ref(false);
const finalizeError = ref('');

const inspectOpen = ref(false);
const inspectLoading = ref(false);
const inspectError = ref('');
const inspectedVersion = ref<LpjVersionDetail | null>(null);

const validMonth = computed(() => monthPattern.test(month.value));

const periodLabels: Record<string, string> = {
  CLOSED: 'Periode ditutup',
  LOCKED: 'Periode dikunci',
  OPEN: 'Periode terbuka',
  MISSING: 'Periode fiskal belum tersedia',
};

const reconLabels: Record<string, string> = {
  MATCHED: 'Cocok',
  DIFFERENCE: 'Selisih',
  INCOMPLETE: 'Bukti belum lengkap',
  PENDING: 'Menunggu rekonsiliasi',
};

const packageBadge = computed(() => {
  if (!pkg.value) return null;
  if (pkg.value.latestFinalVersion && !pkg.value.changedSinceFinal) {
    return { tone: 'final', label: `Final v${pkg.value.latestFinalVersion.version}` };
  }
  if (pkg.value.latestFinalVersion && pkg.value.changedSinceFinal) {
    return { tone: 'changed', label: `Berubah sejak v${pkg.value.latestFinalVersion.version}` };
  }
  return { tone: 'draft', label: 'Draf' };
});

const matchedBankCount = computed(() =>
  pkg.value ? pkg.value.bankBooks.filter((b) => b.reconciliation.status === 'MATCHED').length : 0
);

const grants = computed(() => pkg.value ? grantRows(pkg.value) : []);
const bkuScopeRows = computed(() => {
  if (!pkg.value) return [];
  const g = pkg.value.cashBook;
  const pIn = pkg.value.cashBookScopes.PENERIMAAN;
  const pOut = pkg.value.cashBookScopes.PENGELUARAN;
  return [
    {
      label: 'Gabungan kas dan bank',
      opening: g.opening,
      totalIn: g.totalIn,
      totalOut: g.totalOut,
      totalTransfer: g.totalTransfer,
      closing: g.closing,
      rowCount: g.rows.length,
    },
    { label: 'Rekening Penerimaan', ...pIn },
    { label: 'Rekening Pengeluaran', ...pOut },
  ];
});

const finalizeBlockedReason = computed(() => {
  if (!pkg.value || !pkg.value.canFinalizeRole || pkg.value.canFinalizeNow) return '';
  if (pkg.value.finalizationIssues?.length) return pkg.value.finalizationIssues.join(' ');
  if (pkg.value.latestFinalVersion && !pkg.value.changedSinceFinal) {
    return `Data periode ini sudah sesuai dengan versi final v${pkg.value.latestFinalVersion.version}.`;
  }
  return '';
});

function money(value: string | null | undefined) {
  if (value === null || value === undefined || value === '') return '-';
  const negative = value.startsWith('-');
  const abs = negative ? value.slice(1) : value;
  const [whole, cents = '00'] = abs.split('.');
  return `${negative ? '-' : ''}Rp ${whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${cents}`;
}

function sizeKb(bytes: number) {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function errMsg(err: unknown, fallback: string) {
  return err instanceof Error ? err.message : fallback;
}

let seq = 0;
async function load() {
  const current = ++seq;
  pkg.value = null;
  error.value = '';
  loading.value = validMonth.value;
  if (!loading.value) return;
  try {
    const res = await api.get<LpjPackageResponse>(`/accounting/lpj?month=${encodeURIComponent(month.value)}`);
    if (current === seq) pkg.value = res.data;
  } catch (err) {
    if (current === seq) error.value = errMsg(err, 'Gagal memuat Paket LPJ Bulanan.');
  } finally {
    if (current === seq) loading.value = false;
  }
}

watch(month, () => {
  notice.value = '';
  void load();
}, { immediate: true });

async function downloadCurrentPackage() {
  if (!pkg.value) return;
  exporting.value = true;
  error.value = '';
  try {
    const params = new URLSearchParams({ month: pkg.value.month });
    let fileName = `lpj-pmo-${pkg.value.month}-draf.xlsx`;
    if (pkg.value.latestFinalVersion && !pkg.value.changedSinceFinal) {
      params.set('versionId', pkg.value.latestFinalVersion.id);
      fileName = `lpj-pmo-${pkg.value.month}-v${pkg.value.latestFinalVersion.version}.xlsx`;
    } else {
      params.set('revision', pkg.value.revision);
    }
    await downloadApiBlob(`/accounting/lpj/export?${params.toString()}`, fileName);
  } catch (err) {
    const reason = errMsg(err, 'Gagal mengunduh paket LPJ.');
    await load();
    error.value ||= reason;
  } finally {
    exporting.value = false;
  }
}

async function downloadVersion(v: LpjVersionSummary) {
  exportingVersionId.value = v.id;
  error.value = '';
  try {
    const params = new URLSearchParams({ month: v.month, versionId: v.id });
    await downloadApiBlob(`/accounting/lpj/export?${params.toString()}`, `lpj-pmo-${v.month}-v${v.version}.xlsx`);
  } catch (err) {
    error.value = errMsg(err, `Gagal mengunduh paket LPJ versi v${v.version}.`);
  } finally {
    exportingVersionId.value = null;
  }
}

function openFinalizeModal() {
  finalizeNote.value = '';
  finalizeError.value = '';
  finalizeOpen.value = true;
}

async function submitFinalize() {
  if (!pkg.value) return;
  finalizing.value = true;
  finalizeError.value = '';
  try {
    const res = await api.post<LpjVersionSummary>('/accounting/lpj/finalize', {
      month: pkg.value.month,
      revision: pkg.value.revision,
      note: finalizeNote.value.trim() || undefined,
    });
    finalizeOpen.value = false;
    notice.value = `Paket LPJ bulan ${pkg.value.month} disahkan sebagai versi final v${res.data.version}.`;
    await load();
  } catch (err) {
    finalizeError.value = errMsg(err, 'Gagal mengesahkan versi final LPJ.');
  } finally {
    finalizing.value = false;
  }
}

async function inspectVersion(v: LpjVersionSummary) {
  inspectOpen.value = true;
  inspectLoading.value = true;
  inspectError.value = '';
  inspectedVersion.value = null;
  try {
    const res = await api.get<LpjVersionDetail>(`/accounting/lpj/versions/${v.id}`);
    inspectedVersion.value = res.data;
  } catch (err) {
    inspectError.value = errMsg(err, 'Gagal memuat arsip versi LPJ.');
  } finally {
    inspectLoading.value = false;
  }
}
const pdfUrl = ref('');
const pdfName = ref('');
const preparing = ref(false);
let pdfRequest = 0;
function closePreview() {
  pdfRequest++;
  preparing.value = false;
  if (pdfUrl.value) URL.revokeObjectURL(pdfUrl.value);
  pdfUrl.value = '';
}
onUnmounted(closePreview);
watch(month, closePreview);

async function preview(version?: LpjVersionSummary) {
  const current = pkg.value;
  if (!current || preparing.value) return;
  const request = ++pdfRequest;
  preparing.value = true;
  error.value = '';
  try {
    const snapshot = version
      ? (await api.get<LpjVersionDetail>('/accounting/lpj/versions/' + version.id)).data.snapshot
      : current;
    if (request !== pdfRequest) return;
    const pdf = await createLpjPdf(snapshot, version);
    if (request !== pdfRequest) return;
    pdfName.value = 'LPJ-PMO-' + snapshot.month + (version ? '-v' + version.version : '-draf') + '.pdf';
    pdfUrl.value = URL.createObjectURL(pdf.output('blob'));
  } catch (err) {
    if (request === pdfRequest) error.value = errMsg(err, 'Gagal menyiapkan PDF.');
  } finally {
    if (request === pdfRequest) preparing.value = false;
  }
}
</script>

<template>
  <div class="lpj-page report-view dx-fade-in" :aria-busy="loading">
    <header class="report-heading">
      <div class="report-intro">
        <i class="pi pi-folder" aria-hidden="true"></i>
        <div>
          <div class="lpj-title-group">
            <h1>Paket LPJ Bulanan</h1>
            <span v-if="packageBadge" :class="['lpj-pill', packageBadge.tone]">{{ packageBadge.label }}</span>
          </div>
          <p>Periksa kelengkapan laporan pertanggungjawaban (LPJ) sebelum pengesahan.</p>
        </div>
      </div>
      <div class="lpj-actions">
        <button type="button" class="pill-btn-soft" :disabled="!pkg || preparing"
          @click="preview(pkg?.latestFinalVersion && !pkg.changedSinceFinal ? pkg.latestFinalVersion : undefined)">
          {{ preparing ? 'Menyiapkan PDF…' : 'Pratinjau PDF' }}
        </button>
        <button
          v-if="pkg?.canFinalizeRole"
          type="button"
          class="pill-btn-soft"
          :disabled="!pkg?.canFinalizeNow || finalizing"
          :title="finalizeBlockedReason || 'Sahkan paket LPJ periode ini sebagai versi final'"
          @click="openFinalizeModal"
        >
          {{ pkg?.latestFinalVersion ? `Terbitkan Versi v${pkg.latestFinalVersion.version + 1}` : 'Sahkan Versi Final' }}
        </button>
        <button type="button" class="pill-btn-navy" :disabled="!pkg || exporting" @click="downloadCurrentPackage">
          {{
            exporting
              ? 'Menyiapkan Excel...'
              : pkg?.latestFinalVersion && !pkg.changedSinceFinal
                ? `Unduh Excel Final v${pkg.latestFinalVersion.version}`
                : 'Unduh Excel Draf'
          }}
        </button>
      </div>
    </header>

    <div class="lpj-filters">
      <label>
        Bulan
        <input v-model="month" type="month" class="form-input" />
      </label>
      <div v-if="pkg" class="lpj-period-meta">
        <span>{{ pkg.periodCode }}</span>
        <span>·</span>
        <span>{{ periodLabels[pkg.periodStatus] ?? pkg.periodStatus }}</span>
        <template v-if="pkg.periodStatus !== 'CLOSED'">
          <span>·</span>
          <RouterLink v-if="auth.hasPermission('accounting:view')" to="/laporan/siklus-akuntansi">Buka Tutup Buku</RouterLink>
        </template>
      </div>
    </div>

    <AlertBanner v-if="error" variant="danger" :message="error" @dismiss="error = ''" />
    <AlertBanner v-if="notice" variant="success" :message="notice" @dismiss="notice = ''" />
    <AlertBanner
      v-if="pkg?.changedSinceFinal && pkg.latestFinalVersion"
      variant="warning"
      :message="`Data pembukuan berubah sejak versi final v${pkg.latestFinalVersion.version}. Versi lama tetap tersimpan di riwayat; tutup kembali periode dan terbitkan versi v${pkg.latestFinalVersion.version + 1} setelah koreksi selesai.`"
    />
    <p v-if="finalizeBlockedReason" class="lpj-hint">{{ finalizeBlockedReason }}</p>

    <p v-if="loading" class="lpj-state" role="status">Menyusun paket LPJ bulanan...</p>
    <p v-else-if="!validMonth" class="lpj-state">Pilih bulan yang valid.</p>

    <template v-if="pkg">
      <dl class="lpj-summary" aria-label="Ringkasan angka utama LPJ">
        <div>
          <dt>Saldo akhir BKU gabungan</dt>
          <dd>{{ money(pkg.cashBook.closing) }}</dd>
          <small>Masuk {{ money(pkg.cashBook.totalIn) }} · Keluar {{ money(pkg.cashBook.totalOut) }}</small>
        </div>
        <div>
          <dt>Status Buku Bank</dt>
          <dd>{{ matchedBankCount }} / {{ pkg.bankBooks.length }} cocok</dd>
          <small>Rekening aktif atau bermutasi bulan ini</small>
        </div>
        <div>
          <dt>Saldo akhir Buku Pajak</dt>
          <dd>{{ money(pkg.taxBook.closingBalance) }}</dd>
          <small>Potong {{ money(pkg.taxBook.totalWithheld) }} · Setor {{ money(pkg.taxBook.totalRemitted) }}</small>
        </div>
        <div>
          <dt>Status pengesahan LPJ</dt>
          <dd>{{ pkg.latestFinalVersion ? `Versi v${pkg.latestFinalVersion.version}` : 'Belum disahkan' }}</dd>
          <small v-if="pkg.latestFinalVersion">
            {{ pkg.latestFinalVersion.approvedByName }} · {{ formatDate(pkg.latestFinalVersion.approvedAt) }}
          </small>
          <small v-else>{{ pkg.attachments.length }} lampiran tercatat</small>
        </div>
      </dl>

      <!-- 1. Ringkasan BKU -->
      <section class="lpj-card review">
        <h2>Pemeriksaan LPJ</h2>
        <ul>
          <li v-for="check in [
            { ok: !!pkg.inspection && pkg.inspection.difference === '0.00', text: !pkg.inspection ? 'Kas belum diperiksa' : pkg.inspection.difference === '0.00' ? 'Kas fisik cocok' : 'Selisih kas fisik' },
            { ok: pkg.periodStatus === 'CLOSED', text: periodLabels[pkg.periodStatus] ?? pkg.periodStatus },
            { ok: pkg.bankBooks.length > 0 && matchedBankCount === pkg.bankBooks.length, text: matchedBankCount + ' dari ' + pkg.bankBooks.length + ' rekening cocok' },
            { ok: !pkg.taxBook.notices.length, text: pkg.taxBook.notices.length ? 'Tinjau catatan pajak' : 'Tidak ada catatan sumber pajak' },
            { ok: !!pkg.latestFinalVersion && !pkg.changedSinceFinal, text: packageBadge?.label }
          ]" :key="check.text">
            <i :class="check.ok ? 'pi pi-check-circle' : 'pi pi-clock'" aria-hidden="true"></i>
            {{ check.text }}
          </li>
        </ul>
        <nav class="review-links" aria-label="Pemeriksaan LPJ">
          <a href="#lpj-bku-title">BKU <strong>{{ pkg.cashBook.rows.length }} mutasi</strong></a>
          <a href="#lpj-bank-title">Bank <strong>{{ pkg.bankBooks.length - matchedBankCount }} belum cocok</strong></a>
          <a href="#lpj-tax-title">Pajak <strong>{{ pkg.taxBook.notices.length }} catatan</strong></a>
          <a href="#lpj-att-title">Lampiran <strong>{{ pkg.attachments.length }} dokumen</strong></a>
          <a href="#lpj-ver-title">Riwayat <strong>{{ pkg.versions.length }} versi</strong></a>
        </nav>
      </section>
      <CashInspection v-if="pkg.cashOnly" :key="pkg.month" :report="pkg" :can-bank="canBank" @saved="load" />
      <section class="lpj-card" aria-labelledby="lpj-bku-title">
        <div class="lpj-card-head">
          <div>
            <h2 id="lpj-bku-title">1. Ringkasan Buku Kas Umum (BKU PMO)</h2>
            <p>Angka diambil langsung dari perhitungan BKU bulan {{ pkg.month }}.</p>
          </div>
          <RouterLink v-if="canBank" class="lpj-link" :to="{ name: 'laporan-bku' }">Buka BKU</RouterLink>
        </div>
        <div class="lpj-scroll" tabindex="0" role="region" aria-label="Ringkasan BKU">
          <table>
            <thead>
              <tr>
                <th>Cakupan</th>
                <th class="num">Saldo awal</th>
                <th class="num">Kas masuk</th>
                <th class="num">Kas keluar</th>
                <th class="num">Transfer internal</th>
                <th class="num">Saldo akhir</th>
                <th class="num">Mutasi</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in bkuScopeRows" :key="row.label">
                <td>{{ row.label }}</td>
                <td class="num">{{ money(row.opening) }}</td>
                <td class="num">{{ money(row.totalIn) }}</td>
                <td class="num">{{ money(row.totalOut) }}</td>
                <td class="num">{{ money(row.totalTransfer) }}</td>
                <td class="num strong">{{ money(row.closing) }}</td>
                <td class="num">{{ row.rowCount }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- 2. Ringkasan Buku Bank -->
      <section class="lpj-card" aria-labelledby="lpj-bank-title">
        <div class="lpj-card-head">
          <div>
            <h2 id="lpj-bank-title">2. Ringkasan Buku Bank per Rekening</h2>
            <p>Membandingkan saldo buku terhadap saldo rekening koran yang dicatat Bendahara.</p>
          </div>
          <RouterLink v-if="canBank" class="lpj-link" :to="{ name: 'laporan-buku-bank', query: { month: pkg.month } }">Buka Buku Bank</RouterLink>
        </div>
        <div class="lpj-scroll" tabindex="0" role="region" aria-label="Ringkasan Buku Bank">
          <table>
            <thead>
              <tr>
                <th>Rekening</th>
                <th class="num">Saldo awal</th>
                <th class="num">Debit</th>
                <th class="num">Kredit</th>
                <th class="num">Saldo akhir buku</th>
                <th class="num">Rekening koran</th>
                <th class="num">Selisih</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!pkg.bankBooks.length">
                <td colspan="8" class="lpj-empty">Belum ada rekening bank aktif atau bermutasi pada bulan ini.</td>
              </tr>
              <tr v-for="bb in pkg.bankBooks" :key="bb.account.id">
                <td>
                  <RouterLink v-if="canBank" :to="{ name: 'laporan-buku-bank', query: { bankAccountId: bb.account.id, month: pkg.month } }">
                    {{ bb.account.name }} {{ bb.account.number }}
                  </RouterLink>
                  <span v-else>{{ bb.account.name }}</span>
                  <small>{{ bb.account.code }} · {{ bb.entries.length }} mutasi</small>
                </td>
                <td class="num">{{ money(bb.openingBalance) }}</td>
                <td class="num">{{ money(bb.totalDebit) }}</td>
                <td class="num">{{ money(bb.totalCredit) }}</td>
                <td class="num strong">{{ money(bb.closingBalance) }}</td>
                <td class="num">{{ money(bb.reconciliation.evidence?.closingBalance) }}</td>
                <td class="num">{{ money(bb.reconciliation.closingDifference) }}</td>
                <td>
                  <span :class="['recon-tag', bb.reconciliation.status.toLowerCase()]">
                    {{ reconLabels[bb.reconciliation.status] ?? bb.reconciliation.status }}
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- 3. Ringkasan Buku Pajak -->
      <section class="lpj-card" aria-labelledby="lpj-grants">
        <div class="lpj-card-head">
          <h2 id="lpj-grants">Block Grant</h2>
          <RouterLink v-if="auth.hasPermission('blockgrant:view')" class="lpj-link" to="/pengeluaran/block-grant">Buka Dana Block Grant</RouterLink>
        </div>
        <div class="lpj-scroll">
          <table v-if="grants.length">
            <thead><tr><th>Tanggal</th><th>Rekening</th><th>Referensi</th><th>Jurnal</th><th class="num">Debit</th><th class="num">Kredit</th></tr></thead>
            <tbody>
              <tr v-for="(row, i) in grants" :key="i">
                <td v-for="(value, col) in row" :key="col" :class="{ num: col >= 4 }">{{ value }}</td>
              </tr>
            </tbody>
          </table>
          <p v-else class="lpj-empty">Belum ada mutasi Block Grant yang teridentifikasi di Buku Bank bulan ini.</p>
        </div>
      </section>
      <section class="lpj-card" aria-labelledby="lpj-tax-title">
        <div class="lpj-card-head">
          <div>
            <h2 id="lpj-tax-title">3. Ringkasan Buku Pajak Bulanan</h2>
            <p>Kewajiban pajak yang dipotong atau dipungut terhadap setoran kas negara bulan {{ pkg.month }}.</p>
          </div>
          <RouterLink v-if="['accounting:view', 'report:view', 'procurement:finalize'].some(p => auth.hasPermission(p))" class="lpj-link" :to="{ name: 'laporan-buku-pajak' }">Buka Buku Pajak</RouterLink>
        </div>
        <div class="lpj-scroll" tabindex="0" role="region" aria-label="Ringkasan Buku Pajak">
          <table>
            <thead>
              <tr>
                <th>Jenis pajak</th>
                <th>Akun COA</th>
                <th class="num">Saldo awal</th>
                <th class="num">Potong / Pungut</th>
                <th class="num">Setor / Kurang</th>
                <th class="num">Saldo akhir</th>
                <th class="num">Mutasi</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!pkg.taxBook.accounts.length">
                <td colspan="7" class="lpj-empty">Tidak ada saldo atau mutasi kewajiban pajak pada bulan ini.</td>
              </tr>
              <tr v-for="acc in pkg.taxBook.accounts" :key="acc.accountCode">
                <td>{{ acc.taxLabel }}</td>
                <td class="code-cell">{{ acc.accountCode }}</td>
                <td class="num">{{ money(acc.openingBalance) }}</td>
                <td class="num">{{ money(acc.totalWithheld) }}</td>
                <td class="num">{{ money(acc.totalRemitted) }}</td>
                <td class="num strong">{{ money(acc.closingBalance) }}</td>
                <td class="num">{{ acc.entryCount }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" colspan="2">Total Buku Pajak</th>
                <td class="num">{{ money(pkg.taxBook.openingBalance) }}</td>
                <td class="num">{{ money(pkg.taxBook.totalWithheld) }}</td>
                <td class="num">{{ money(pkg.taxBook.totalRemitted) }}</td>
                <td class="num">{{ money(pkg.taxBook.closingBalance) }}</td>
                <td class="num">{{ pkg.taxBook.entries.length }}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div class="lpj-footnote">
          <p>
            <strong>Informasi PPN tagihan pengadaan (terpisah):</strong>
            {{ money(pkg.taxBook.invoicePpnInfo.totalAmount) }} ({{ pkg.taxBook.invoicePpnInfo.transactionCount }} transaksi).
            {{ pkg.taxBook.invoicePpnInfo.note }}
          </p>
          <p v-for="n in pkg.taxBook.notices" :key="n.code" class="warn-note">{{ n.message }}</p>
        </div>
      </section>

      <!-- 4. Daftar Lampiran -->
      <section class="lpj-card" aria-labelledby="lpj-att-title">
        <div class="lpj-card-head">
          <div>
            <h2 id="lpj-att-title">4. Daftar Lampiran Periode ({{ pkg.attachments.length }})</h2>
            <p>Berdasarkan tanggal jurnal. Bukti yang diunggah setelah akhir bulan tetap disertakan.</p>
          </div>
        </div>
        <div class="lpj-scroll" tabindex="0" role="region" aria-label="Daftar lampiran periode">
          <table>
            <thead>
              <tr>
                <th>Tanggal unggah</th>
                <th>Nama dokumen</th>
                <th>Jurnal sumber</th>
                <th>Modul</th>
                <th>Jenis dokumen</th>
                <th>Diunggah oleh</th>
                <th class="num">Ukuran</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!pkg.attachments.length">
                <td colspan="7" class="lpj-empty">Belum ada bukti yang terhubung ke jurnal periode ini.</td>
              </tr>
              <tr v-for="att in pkg.attachments" :key="att.id">
                <td class="nowrap">{{ formatDate(att.uploadedAt) }}</td>
                <td>
                  {{ att.displayName }}
                  <small v-if="att.uploadedAt.slice(0, 7) !== pkg.month" class="cross-month">Unggah lintas bulan</small>
                </td>
                <td>
                  <div v-for="journal in att.journals" :key="journal">
                    <RouterLink v-if="auth.hasPermission('accounting:view')" :to="{ path: '/laporan/jurnal', query: { search: journal } }">{{ journal }}</RouterLink>
                    <span v-else>{{ journal }}</span>
                  </div>
                </td>
                <td>{{ att.module }}</td>
                <td>{{ att.documentType }}</td>
                <td>{{ att.uploadedByName }}</td>
                <td class="num">{{ sizeKb(att.sizeBytes) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <details v-if="pkg.attachmentsToReview?.length" class="attachment-review">
          <summary>{{ pkg.attachmentsToReview.length }} unggahan perlu ditinjau</summary>
          <p>Diunggah bulan ini, tetapi belum terhubung ke jurnal periode ini. Periksa periode transaksi asal sebelum memasukkannya ke LPJ.</p>
          <ul>
            <li v-for="file in pkg.attachmentsToReview" :key="file.id">
              {{ formatDate(file.uploadedAt) }} · {{ file.displayName }} · {{ file.module }} · {{ file.uploadedByName }}
            </li>
          </ul>
        </details>
      </section>

      <!-- 5. Riwayat Versi Final -->
      <section class="lpj-card" aria-labelledby="lpj-ver-title">
        <div class="lpj-card-head">
          <div>
            <h2 id="lpj-ver-title">5. Riwayat Versi Final LPJ</h2>
            <p>Buka atau unduh laporan sesuai tanggal pengesahan. Koreksi tersimpan sebagai versi baru.</p>
          </div>
        </div>
        <div class="lpj-scroll" tabindex="0" role="region" aria-label="Riwayat versi final LPJ">
          <table>
            <thead>
              <tr>
                <th>Versi</th>
                <th>Status</th>
                <th>Disahkan oleh</th>
                <th>Waktu pengesahan</th>
                <th>Catatan</th>
                <th class="num">Saldo BKU / Pajak</th>
                <th>Aksi</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!pkg.versions.length">
                <td colspan="7" class="lpj-empty">Belum ada versi final yang disahkan untuk bulan {{ pkg.month }}.</td>
              </tr>
              <tr v-for="ver in pkg.versions" :key="ver.id">
                <td class="strong nowrap">v{{ ver.version }}</td>
                <td>
                  <span :class="['lpj-pill', ver.status === 'FINAL' ? 'final' : 'superseded']">
                    {{ ver.status === 'FINAL' ? 'Final Aktif' : 'Versi Sebelumnya' }}
                  </span>
                </td>
                <td>{{ ver.approvedByName }}</td>
                <td class="nowrap">{{ formatDateTime(ver.approvedAt) }}</td>
                <td>{{ ver.note || '-' }}</td>
                <td class="num">
                  <div>{{ money(ver.summaryTotals?.bkuClosing) }}</div>
                  <small>Pajak: {{ money(ver.summaryTotals?.taxClosing) }}</small>
                </td>
                <td class="nowrap">
                  <div class="row-actions">
                    <button type="button" class="link-btn" :disabled="preparing" @click="preview(ver)">PDF</button>
                    <button type="button" class="link-btn" @click="inspectVersion(ver)">Periksa</button>
                    <button
                      type="button"
                      class="link-btn"
                      :disabled="exportingVersionId === ver.id"
                      @click="downloadVersion(ver)"
                    >
                      {{ exportingVersionId === ver.id ? 'Mengunduh...' : 'Excel' }}
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <ModalDialog :open="!!pdfUrl" :title="pdfName" preview max-width="1000px" @close="closePreview">
      <div v-if="pdfUrl" style="display:flex;flex-direction:column;min-height:0;flex:1;gap:8px">
        <div class="lpj-form-actions">
          <a :href="pdfUrl" :download="pdfName" class="pill-btn-navy">Unduh PDF</a>
        </div>
        <iframe :src="pdfUrl + '#view=Fit&pagemode=none'" title="Pratinjau LPJ" style="width:100%;flex:1;min-height:0;border:0"></iframe>
      </div>
    </ModalDialog>
    <!-- Modal Pengesahan Versi Final -->
    <ModalDialog
      :open="finalizeOpen"
      :title="pkg?.latestFinalVersion ? `Terbitkan Paket LPJ v${pkg.latestFinalVersion.version + 1}` : 'Sahkan Paket LPJ Versi Final'"
      max-width="520px"
      @close="!finalizing && (finalizeOpen = false)"
    >
      <form class="lpj-form" @submit.prevent="submitFinalize">
        <p v-if="pkg">
          Sistem akan mengarsipkan BKU, Buku Bank, Buku Pajak, dan daftar lampiran bulan
          <strong>{{ pkg.month }}</strong> atas nama akun Anda.
        </p>
        <AlertBanner
          v-if="pkg && matchedBankCount < pkg.bankBooks.length"
          variant="warning"
          :dismissible="false"
          title="Periksa Buku Bank sebelum mengesahkan"
          :message="(pkg.bankBooks.length - matchedBankCount) + ' dari ' + pkg.bankBooks.length + ' rekening belum cocok. Periksa saldo rekening koran dan mutasi. Jika Anda melanjutkan, status ini akan tercantum dalam versi final.'"
        />
        <AlertBanner v-if="finalizeError" variant="danger" :message="finalizeError" @dismiss="finalizeError = ''" />
        <label>
          Catatan pengesahan (opsional)
          <textarea
            v-model="finalizeNote"
            class="form-input"
            rows="3"
            maxlength="500"
            placeholder="Contoh: LPJ bulanan final setelah rekonsiliasi rekening koran"
          />
        </label>
        <div class="lpj-form-actions">
          <button type="button" class="pill-btn-soft" :disabled="finalizing" @click="finalizeOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="finalizing">
            {{ finalizing ? 'Mengesahkan...' : 'Sahkan Sekarang' }}
          </button>
        </div>
      </form>
    </ModalDialog>

    <!-- Modal Inspeksi Versi Tersimpan -->
    <ModalDialog
      :open="inspectOpen"
      :title="inspectedVersion ? `Arsip Paket LPJ ${inspectedVersion.month} (v${inspectedVersion.version})` : 'Arsip Paket LPJ'"
      max-width="760px"
      @close="inspectOpen = false"
    >
      <p v-if="inspectLoading" class="lpj-state">Memuat arsip versi...</p>
      <AlertBanner v-if="inspectError" variant="danger" :message="inspectError" @dismiss="inspectError = ''" />
      <div v-if="inspectedVersion" class="inspect-body">
        <dl class="inspect-meta">
          <div>
            <dt>Status versi</dt>
            <dd>{{ inspectedVersion.status === 'FINAL' ? 'Final Aktif' : 'Versi Sebelumnya' }}</dd>
          </div>
          <div>
            <dt>Disahkan oleh</dt>
            <dd>{{ inspectedVersion.approvedByName }}</dd>
          </div>
          <div>
            <dt>Waktu pengesahan</dt>
            <dd>{{ formatDateTime(inspectedVersion.approvedAt) }}</dd>
          </div>
          <div>
            <dt>Checksum SHA-256</dt>
            <dd class="code-cell">{{ inspectedVersion.snapshotHash.slice(0, 16) }}...</dd>
          </div>
        </dl>
        <p v-if="inspectedVersion.note" class="inspect-note"><strong>Catatan:</strong> {{ inspectedVersion.note }}</p>
        <div class="lpj-scroll">
          <table class="compact-table">
            <thead>
              <tr>
                <th>Buku</th>
                <th class="num">Saldo awal</th>
                <th class="num">Masuk / Potong</th>
                <th class="num">Keluar / Setor</th>
                <th class="num">Saldo akhir</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>BKU Gabungan</td>
                <td class="num">{{ money(inspectedVersion.snapshot.cashBook.opening) }}</td>
                <td class="num">{{ money(inspectedVersion.snapshot.cashBook.totalIn) }}</td>
                <td class="num">{{ money(inspectedVersion.snapshot.cashBook.totalOut) }}</td>
                <td class="num strong">{{ money(inspectedVersion.snapshot.cashBook.closing) }}</td>
              </tr>
              <tr v-for="bb in inspectedVersion.snapshot.bankBooks" :key="bb.account.id">
                <td>Buku Bank: {{ bb.account.name }} {{ bb.account.number }}</td>
                <td class="num">{{ money(bb.openingBalance) }}</td>
                <td class="num">{{ money(bb.totalDebit) }}</td>
                <td class="num">{{ money(bb.totalCredit) }}</td>
                <td class="num strong">{{ money(bb.closingBalance) }}</td>
              </tr>
              <tr>
                <td>Buku Pajak</td>
                <td class="num">{{ money(inspectedVersion.snapshot.taxBook.openingBalance) }}</td>
                <td class="num">{{ money(inspectedVersion.snapshot.taxBook.totalWithheld) }}</td>
                <td class="num">{{ money(inspectedVersion.snapshot.taxBook.totalRemitted) }}</td>
                <td class="num strong">{{ money(inspectedVersion.snapshot.taxBook.closingBalance) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="lpj-form-actions">
          <button type="button" class="pill-btn-soft" @click="inspectOpen = false">Tutup</button>
          <button
            type="button"
            class="pill-btn-navy"
            :disabled="exportingVersionId === inspectedVersion.id"
            @click="downloadVersion(inspectedVersion)"
          >
            {{ exportingVersionId === inspectedVersion.id ? 'Menyiapkan Excel...' : `Unduh Excel v${inspectedVersion.version}` }}
          </button>
        </div>
      </div>
    </ModalDialog>
  </div>
</template>

<style scoped>
.attachment-review { margin: 16px; padding: 14px; border-radius: 10px; background: #fff7e6; color: #75490d; font-size: 13px; overflow-wrap: anywhere; }
.attachment-review summary { cursor: pointer; font-weight: 600; }
.attachment-review li { margin-block: 6px; }
.cross-month { display: block; color: #854b08; margin-top: 4px; }
.review { padding: 18px; }
.review ul { list-style: none; display: flex; flex-wrap: wrap; gap: 14px 22px; padding: 0; font-size: 13px; }
.review li { display: flex; gap: 6px; align-items: center; }
.review .pi-clock { color: #986018; }
.review .pi-check-circle { color: #117a65; }
.review-links { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px; }
.review-links a { display: grid; gap: 4px; padding: 12px; border-radius: 10px; background: #eaf2fd; color: #174782; text-decoration: none; font-size: 13px; }
.review-links a:hover { background: #daebff; }
.lpj-card h2 { scroll-margin-top: 100px; }
.lpj-page { display: grid; gap: 16px; min-width: 0; color: #111827; }
.lpj-title-group, .lpj-actions, .lpj-filters, .lpj-card-head, .lpj-form-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}
.lpj-card-head { justify-content: space-between; }
.lpj-filters label, .lpj-form label { display: grid; gap: 6px; font-size: 13px; font-weight: 500; }
.lpj-filters .form-input { min-height: 42px; }
.lpj-period-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; color: #4b5563; padding-top: 20px; }
.lpj-period-meta a, .lpj-link, td a { color: #034693; text-decoration: underline; font-size: 13px; }
.lpj-hint { margin: 0; font-size: 13px; color: #6b7280; }
.lpj-state { margin: 0; color: #6b7280; font-size: 13px; }
.lpj-pill {
  display: inline-flex;
  align-items: center;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
}
.lpj-pill.final { background: #ecfdf5; color: #047857; border: 1px solid #a7f3d0; }
.lpj-pill.changed { background: #fffbeb; color: #b45309; border: 1px solid #fde68a; }
.lpj-pill.draft { background: #f3f4f6; color: #374151; border: 1px solid #e5e7eb; }
.lpj-pill.superseded { background: #f3f4f6; color: #6b7280; border: 1px solid #e5e7eb; }

.lpj-summary { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin: 0; }
.lpj-summary > div, .lpj-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; min-width: 0; }
.lpj-summary > div { padding: 14px; }
.lpj-summary dt, .lpj-card-head p, .lpj-footnote, small, .inspect-meta dt { color: #6b7280; font-size: 12px; }
.lpj-summary dd { margin: 6px 0 4px; font-size: 17px; font-weight: 650; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.lpj-card-head { padding: 14px 16px; }
.lpj-card-head h2 { margin: 0; font-size: 15px; font-weight: 600; }
.lpj-card-head p { margin: 4px 0 0; }

.lpj-scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; min-width: 760px; }
.compact-table { min-width: 600px; }
th, td { border-top: 1px solid #e5e7eb; padding: 10px 12px; text-align: left; vertical-align: top; font-size: 13px; }
thead { background: #f9fafb; font-size: 12px; color: #374151; }
tfoot { background: #f9fafb; font-weight: 650; }
td small { display: block; margin-top: 3px; }
.num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.strong { font-weight: 600; }
.nowrap { white-space: nowrap; }
.code-cell { font-variant-numeric: tabular-nums; color: #374151; }
.lpj-empty { color: #6b7280; padding: 14px 12px; }

.recon-tag { font-size: 12px; font-weight: 600; color: #92400e; white-space: nowrap; }
.recon-tag.matched { color: #047857; }
.recon-tag.difference { color: #b91c1c; }

.lpj-footnote { padding: 10px 16px 14px; border-top: 1px solid #f3f4f6; }
.lpj-footnote p { margin: 4px 0; }
.warn-note { color: #92400e; }

.row-actions { display: inline-flex; gap: 10px; }
.link-btn {
  background: none;
  border: 0;
  padding: 0;
  color: #034693;
  text-decoration: underline;
  font-size: 13px;
  cursor: pointer;
}
.link-btn:disabled { opacity: 0.5; cursor: not-allowed; }

.lpj-form { display: grid; gap: 14px; }
.lpj-form p { margin: 0; font-size: 13px; color: #374151; line-height: 1.5; }
.lpj-form textarea { resize: vertical; min-height: 78px; }
.lpj-form-actions { justify-content: flex-end; }

.inspect-body { display: grid; gap: 14px; }
.inspect-meta { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin: 0; background: #f9fafb; padding: 12px; border-radius: 10px; border: 1px solid #e5e7eb; }
.inspect-meta dd { margin: 4px 0 0; font-size: 13px; font-weight: 600; }
.inspect-note { margin: 0; font-size: 13px; color: #374151; }

@media (max-width: 960px) {
  .lpj-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
  .lpj-summary, .inspect-meta { grid-template-columns: 1fr; }
}
</style>
