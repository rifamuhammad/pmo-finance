<script setup lang="ts">
/**
 * FIN-33 Pencatatan Selisih.
 * Bendahara: melihat semua selisih, menerima selisih yang tidak bisa diselesaikan (Belum Terverifikasi).
 * Manajer Unit: melihat selisih unitnya, memberi penjelasan dan bukti, mengembalikan pendapatan ke Staf Unit
 * untuk dikoreksi. Selisih baru dicatat Bendahara dari panel Rekonsiliasi Tiga Sumber.
 */
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { apiFetch } from '../services/api';
import { useAuthStore } from '../stores/auth';
import ModalDialog from '../components/ModalDialog.vue';
import LampiranPanel from '../components/LampiranPanel.vue';
import AlertBanner from '../components/AlertBanner.vue';

interface Discrepancy {
  id: string;
  docNumber: string;
  status: string;
  amount: string;
  cause: string;
  reasons: string[];
  createdByName: string;
  createdAt: string;
  unitExplanation: string | null;
  unitRespondedByName: string | null;
  unitRespondedAt: string | null;
  returnedForCorrection: boolean;
  correctedAt: string | null;
  resolutionNote: string | null;
  resolvedByName: string | null;
  resolvedAt: string | null;
  payment: {
    id: string;
    receiptNumber: string;
    status: string;
    paymentDate: string;
    payerName: string | null;
    activityTitle: string | null;
    grossAmount: string;
    businessUnitCode: string | null;
  };
  currentResult?: 'COCOK' | 'SELISIH' | null;
  currentReasons?: string[];
}

const STATUS_LABEL: Record<string, string> = {
  SELISIH: 'Menunggu Manajer Unit',
  DIKONFIRMASI_MU: 'Dikonfirmasi Manajer Unit',
  DIKOREKSI: 'Dikoreksi',
  BELUM_TERVERIFIKASI: 'Belum Terverifikasi',
};

const auth = useAuthStore();
const route = useRoute();
const isTreasurer = computed(() => auth.hasPermission('revenue:reconcile'));
const isUnitManager = computed(() => auth.hasPermission('revenue:verify'));

// Tab status ala menu lain: data dimuat sekali, disaring di layar.
type StatusTab = '' | 'SELISIH' | 'DIKONFIRMASI_MU' | 'DIKOREKSI' | 'BELUM_TERVERIFIKASI';
const statusTab = ref<StatusTab>('');
const searchQuery = ref('');
const unitFilter = ref('');
const STATUS_TABS: Array<{ key: Exclude<StatusTab, ''>; dot: string }> = [
  { key: 'SELISIH', dot: 'dot-red' },
  { key: 'DIKONFIRMASI_MU', dot: 'dot-amber' },
  { key: 'DIKOREKSI', dot: 'dot-blue' },
  { key: 'BELUM_TERVERIFIKASI', dot: 'dot-violet' },
];
const items = ref<Discrepancy[]>([]);
const loading = ref(false);
const busy = ref(false);
const errorMsg = ref('');
const infoMsg = ref('');
const detail = ref<Discrepancy | null>(null);
const respondForm = ref({ explanation: '', returnForCorrection: true });
const acceptNote = ref('');

const idr = (v: string | number) =>
  new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 2 }).format(Number(v || 0));
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '-');

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const qs = new URLSearchParams({ status: 'ALL' });
    items.value = (await apiFetch<Discrepancy[]>(`/revenue/discrepancies?${qs.toString()}`)).data;
  } catch (err: any) {
    items.value = [];
    errorMsg.value = err.message || 'Gagal memuat selisih.';
  } finally {
    loading.value = false;
  }
}

async function openDetail(id: string) {
  errorMsg.value = '';
  try {
    detail.value = (await apiFetch<Discrepancy>(`/revenue/discrepancies/${encodeURIComponent(id)}`)).data;
    respondForm.value = { explanation: '', returnForCorrection: true };
    acceptNote.value = '';
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal membuka selisih.';
  }
}

async function act(path: string, body: unknown, ok: string) {
  if (!detail.value) return;
  busy.value = true;
  errorMsg.value = '';
  infoMsg.value = '';
  try {
    await apiFetch(`/revenue/discrepancies/${detail.value.id}/${path}`, { method: 'POST', body: JSON.stringify(body) });
    infoMsg.value = ok;
    const id = detail.value.id;
    await Promise.all([load(), openDetail(id)]);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal memproses selisih.';
  } finally {
    busy.value = false;
  }
}

function respond() {
  act(
    'respond',
    { explanation: respondForm.value.explanation.trim(), returnForCorrection: respondForm.value.returnForCorrection },
    respondForm.value.returnForCorrection
      ? 'Penjelasan terkirim. Pendapatan dikembalikan ke Staf Unit untuk dikoreksi.'
      : 'Penjelasan terkirim ke Bendahara.'
  );
}

function accept() {
  act('accept', { note: acceptNote.value.trim() }, 'Selisih diterima (Belum Terverifikasi). Pendapatan bisa difinalisasi dari menu Transaksi.');
}

const canRespond = computed(() => isUnitManager.value && detail.value?.status === 'SELISIH');
const canAccept = computed(
  () =>
    isTreasurer.value &&
    !!detail.value &&
    ['DIKONFIRMASI_MU', 'DIKOREKSI'].includes(detail.value.status) &&
    ['UNIT_VERIFIED', 'PENDING_APPROVAL'].includes(detail.value.payment.status) &&
    detail.value.currentResult !== 'COCOK'
);

/** Selesai: diterima Bendahara, atau sudah dikoreksi dan pendapatannya Final. */
const isSettled = (d: Discrepancy) => d.status === 'BELUM_TERVERIFIKASI' || (d.status === 'DIKOREKSI' && d.payment.status === 'APPROVED');

const unitShort = (code: string | null | undefined) => (code || '').replace(/^BU-/, '');
const unitOptions = computed(() => [...new Set(items.value.map((d) => d.payment.businessUnitCode).filter(Boolean) as string[])].sort());
const scopedItems = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return items.value.filter((d) => {
    if (unitFilter.value && d.payment.businessUnitCode !== unitFilter.value) return false;
    if (!q) return true;
    return [d.docNumber, d.payment.receiptNumber, d.payment.payerName, d.payment.activityTitle, d.cause]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(q));
  });
});
const tabCounts = computed(() => {
  const c: Record<string, number> = { all: scopedItems.value.length };
  for (const t of STATUS_TABS) c[t.key] = scopedItems.value.filter((d) => d.status === t.key).length;
  return c;
});
const visibleItems = computed(() => (statusTab.value ? scopedItems.value.filter((d) => d.status === statusTab.value) : scopedItems.value));
const pickTab = (t: StatusTab) => (statusTab.value = statusTab.value === t ? '' : t);
const kpi = computed(() => {
  const open = items.value.filter((d) => !isSettled(d));
  return {
    openCount: open.length,
    openAmount: open.reduce((sum, d) => sum + Math.abs(Number(d.amount || 0)), 0),
    waitingUnit: items.value.filter((d) => d.status === 'SELISIH').length,
    waitingTreasurer: open.filter((d) => ['DIKONFIRMASI_MU', 'DIKOREKSI'].includes(d.status)).length,
    accepted: items.value.filter((d) => d.status === 'BELUM_TERVERIFIKASI').length,
  };
});
/** Langkah alur selisih di modal: selesai, sedang berjalan, atau belum. */
const steps = computed(() => {
  const d = detail.value;
  if (!d) return { unit: 'todo', resolve: 'todo' };
  return {
    unit: d.unitExplanation ? 'done' : 'current',
    resolve: d.resolvedAt || isSettled(d) ? 'done' : d.unitExplanation ? 'current' : 'todo',
  };
});
// Klik notifikasi selisih lain saat sudah di halaman ini.
watch(
  () => route.query.no,
  (no) => {
    if (typeof no === 'string') searchQuery.value = no;
  }
);
onMounted(async () => {
  await load();
  // Link dari rekonsiliasi dan notifikasi: tabel disaring ke selisih itu (?no=SLS-...). ?id= dari notifikasi lama ikut didukung.
  const no = typeof route.query.no === 'string' ? route.query.no : null;
  const byId = typeof route.query.id === 'string' ? items.value.find((d) => d.id === route.query.id) : null;
  if (no || byId) searchQuery.value = no ?? byId!.docNumber;
});
</script>

<template>
  <div class="sl-page">
    <header class="sl-head">
      <h1>Selisih Rekonsiliasi</h1>
      <p>
        Selisih hasil rekonsiliasi tiga sumber. Bendahara mencatat selisih, Manajer Unit memberi penjelasan, bukti, dan koreksi lewat Staf Unit.
        Selisih yang tidak bisa diselesaikan diterima Bendahara sebagai Belum Terverifikasi.
      </p>
    </header>

    <AlertBanner v-if="errorMsg && !detail" variant="danger" title="Perhatian" :message="errorMsg" @dismiss="errorMsg = ''" />
    <AlertBanner v-if="infoMsg && !detail" variant="success" title="Berhasil" :message="infoMsg" @dismiss="infoMsg = ''" />

    <!-- Ringkasan -->
    <section class="sl-kpis">
      <article class="sl-kpi kpi-red">
        <span class="sl-kpi-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" /></svg>
        </span>
        <div>
          <span class="sl-kpi-label">Selisih belum selesai</span>
          <strong class="sl-kpi-value">{{ kpi.openCount }}</strong>
          <span class="sl-kpi-foot">Total {{ idr(kpi.openAmount) }}</span>
        </div>
      </article>
      <article class="sl-kpi kpi-amber">
        <span class="sl-kpi-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
        </span>
        <div>
          <span class="sl-kpi-label">Menunggu Manajer Unit</span>
          <strong class="sl-kpi-value">{{ kpi.waitingUnit }}</strong>
          <span class="sl-kpi-foot">Perlu penjelasan dan bukti</span>
        </div>
      </article>
      <article class="sl-kpi kpi-blue">
        <span class="sl-kpi-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg>
        </span>
        <div>
          <span class="sl-kpi-label">Menunggu Bendahara</span>
          <strong class="sl-kpi-value">{{ kpi.waitingTreasurer }}</strong>
          <span class="sl-kpi-foot">Sudah dijelaskan atau dikoreksi</span>
        </div>
      </article>
      <article class="sl-kpi kpi-violet">
        <span class="sl-kpi-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.1V12a10 10 0 1 1-5.9-9.1" /><polyline points="22 4 12 14 9 11" /></svg>
        </span>
        <div>
          <span class="sl-kpi-label">Belum Terverifikasi</span>
          <strong class="sl-kpi-value">{{ kpi.accepted }}</strong>
          <span class="sl-kpi-foot">Diterima Bendahara</span>
        </div>
      </article>
    </section>

    <section class="sl-card">
      <div class="sl-card-head">
        <div class="sl-toolbar">
          <div class="sl-search">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8" /><path d="m21 21-4.35-4.35" /></svg>
            <input v-model="searchQuery" type="search" placeholder="Cari no. selisih, no. bukti, pembayar, penyebab..." />
          </div>
          <select v-if="unitOptions.length > 1" v-model="unitFilter" class="sl-select" aria-label="Filter Unit Bisnis">
            <option value="">Semua Unit</option>
            <option v-for="u in unitOptions" :key="u" :value="u">Unit {{ unitShort(u) }}</option>
          </select>
        </div>
        <div class="sl-tabs" role="group" aria-label="Filter Status Selisih">
          <button type="button" class="sl-tab" :class="{ active: !statusTab }" @click="statusTab = ''">
            Semua <span class="sl-count">{{ tabCounts.all }}</span>
          </button>
          <button v-for="t in STATUS_TABS" :key="t.key" type="button" class="sl-tab" :class="{ active: statusTab === t.key }" @click="pickTab(t.key)">
            <span class="sl-dot" :class="t.dot"></span> {{ STATUS_LABEL[t.key] }} <span class="sl-count">{{ tabCounts[t.key] }}</span>
          </button>
        </div>
      </div>

      <div class="sl-table-wrap">
        <table class="sl-table">
          <thead>
            <tr>
              <th>No. Selisih</th>
              <th>Pendapatan</th>
              <th>Unit</th>
              <th class="num">Nominal Selisih</th>
              <th>Penyebab</th>
              <th>Status</th>
              <th class="num">Aksi</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="loading"><td colspan="7" class="sl-empty">Memuat selisih...</td></tr>
            <tr v-else-if="!visibleItems.length">
              <td colspan="7" class="sl-empty">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 11.1V12a10 10 0 1 1-5.9-9.1" /><polyline points="22 4 12 14 9 11" /></svg>
                <div>{{ items.length ? 'Tidak ada selisih yang cocok dengan filter.' : 'Belum ada selisih. Semua rekonsiliasi cocok.' }}</div>
              </td>
            </tr>
            <tr v-for="d in visibleItems" v-else :key="d.id">
              <td><button type="button" class="sl-doc-link" @click="openDetail(d.id)">{{ d.docNumber }}</button></td>
              <td>
                <div class="sl-strong mono">{{ d.payment.receiptNumber }}</div>
                <div class="sl-sub">{{ d.payment.paymentDate }} · {{ d.payment.payerName || '-' }}</div>
              </td>
              <td><span class="sl-unit">{{ unitShort(d.payment.businessUnitCode) || '-' }}</span></td>
              <td class="num"><strong class="sl-money-bad">{{ idr(d.amount) }}</strong></td>
              <td><div class="sl-cause" :title="d.cause">{{ d.cause }}</div></td>
              <td>
                <span class="sl-status" :data-s="d.status"><span class="sl-status-dot"></span>{{ STATUS_LABEL[d.status] || d.status }}</span>
              </td>
              <td class="num">
                <button type="button" class="sl-open-btn" @click="openDetail(d.id)">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" /></svg>
                  Buka
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <ModalDialog :open="Boolean(detail)" :title="detail ? `Selisih ${detail.docNumber}` : 'Selisih'" maxWidth="820px" @close="detail = null">
      <div v-if="detail" class="sl-detail">
        <AlertBanner v-if="errorMsg" variant="danger" title="Perhatian" :message="errorMsg" @dismiss="errorMsg = ''" />
        <AlertBanner v-if="infoMsg" variant="success" title="Berhasil" :message="infoMsg" @dismiss="infoMsg = ''" />

        <!-- Ringkasan pendapatan dan nominal selisih -->
        <div class="sl-summary">
          <div class="sl-summary-main">
            <div class="sl-summary-top">
              <span class="sl-receipt mono">{{ detail.payment.receiptNumber }}</span>
              <span class="sl-status" :data-s="detail.status"><span class="sl-status-dot"></span>{{ STATUS_LABEL[detail.status] || detail.status }}</span>
            </div>
            <div class="sl-summary-title">{{ detail.payment.activityTitle || '-' }}</div>
            <div class="sl-summary-meta">
              <span>{{ detail.payment.payerName || '-' }}</span>
              <span>·</span>
              <span>{{ detail.payment.paymentDate }}</span>
              <span>·</span>
              <span>Unit {{ unitShort(detail.payment.businessUnitCode) || '-' }}</span>
            </div>
          </div>
          <div class="sl-summary-nums">
            <div><span>Nominal Buku Harian</span><strong>{{ idr(detail.payment.grossAmount) }}</strong></div>
            <div class="bad"><span>Nominal selisih</span><strong>{{ idr(detail.amount) }}</strong></div>
          </div>
        </div>

        <!-- 1. Dicatat Bendahara -->
        <section class="sl-step" data-state="done">
          <div class="sl-step-mark">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
          </div>
          <div class="sl-step-body">
            <div class="sl-step-head">
              <h4>Dicatat Bendahara</h4>
              <span class="sl-by">{{ detail.createdByName }} · {{ when(detail.createdAt) }}</span>
            </div>
            <div class="sl-quote">{{ detail.cause }}</div>
            <div v-if="detail.reasons.length" class="sl-reasons">
              <div class="sl-reasons-title">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" /></svg>
                Temuan rekonsiliasi
              </div>
              <ul>
                <li v-for="(r, i) in detail.reasons" :key="i">{{ r }}</li>
              </ul>
            </div>
            <LampiranPanel
              module="REVENUE_DISCREPANCY"
              :entity-id="detail.id"
              :document-types="[{ value: 'BUKTI_BENDAHARA', label: 'Bukti Bendahara' }]"
              only-listed-types
              :can-upload="isTreasurer && detail.status === 'SELISIH'"
            />
          </div>
        </section>

        <!-- 2. Penjelasan Manajer Unit -->
        <section class="sl-step" :data-state="steps.unit">
          <div class="sl-step-mark">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
          </div>
          <div class="sl-step-body">
            <div class="sl-step-head">
              <h4>Penjelasan Manajer Unit</h4>
              <span v-if="detail.unitExplanation" class="sl-by">{{ detail.unitRespondedByName }} · {{ when(detail.unitRespondedAt) }}</span>
              <span v-else class="sl-wait">Menunggu</span>
            </div>
            <template v-if="detail.unitExplanation">
              <div class="sl-quote">{{ detail.unitExplanation }}</div>
              <div v-if="detail.returnedForCorrection || detail.correctedAt" class="sl-chips">
                <span v-if="detail.returnedForCorrection" class="sl-chip chip-amber">Dikembalikan ke Staf Unit untuk koreksi</span>
                <span v-if="detail.correctedAt" class="sl-chip chip-blue">Dikoreksi {{ when(detail.correctedAt) }}</span>
              </div>
            </template>
            <p v-else-if="!canRespond" class="sl-sub">Manajer Unit belum memberi penjelasan.</p>
            <form v-if="canRespond" class="sl-form" @submit.prevent="respond">
              <label class="sl-label">Penjelasan penyebab selisih</label>
              <textarea v-model="respondForm.explanation" class="sl-textarea" rows="3" maxlength="1000" placeholder="Contoh: pembayar transfer kurang Rp 6.500 karena biaya antarbank" required />
              <label class="sl-check-card">
                <input v-model="respondForm.returnForCorrection" type="checkbox" />
                <span>
                  <strong>Kembalikan pendapatan ke Staf Unit</strong>
                  <small>Staf Unit memperbaiki Buku Harian, lalu rekonsiliasi diperiksa ulang.</small>
                </span>
              </label>
              <div class="sl-form-foot">
                <button type="submit" class="sl-btn-navy" :disabled="busy || respondForm.explanation.trim().length < 5">Kirim penjelasan</button>
              </div>
            </form>
            <LampiranPanel
              module="REVENUE_DISCREPANCY"
              :entity-id="detail.id"
              :document-types="[{ value: 'BUKTI_UNIT', label: 'Bukti Manajer Unit' }]"
              only-listed-types
              :can-upload="isUnitManager && detail.status === 'SELISIH'"
            />
          </div>
        </section>

        <!-- 3. Penyelesaian -->
        <section class="sl-step sl-step-last" :data-state="steps.resolve">
          <div class="sl-step-mark">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>
          </div>
          <div class="sl-step-body">
            <div class="sl-step-head">
              <h4>Penyelesaian</h4>
              <span v-if="detail.currentResult" class="sl-result" :class="detail.currentResult === 'COCOK' ? 'ok' : 'bad'">
                Rekon saat ini: {{ detail.currentResult === 'COCOK' ? 'Cocok' : 'Selisih' }}
              </span>
            </div>
            <template v-if="detail.resolvedAt">
              <div class="sl-quote">{{ detail.resolutionNote }}</div>
              <div class="sl-by">Diterima {{ detail.resolvedByName }} · {{ when(detail.resolvedAt) }}</div>
            </template>
            <template v-else-if="isSettled(detail)">
              <div class="sl-quote">Dikoreksi Staf Unit. Rekonsiliasi ulang Cocok dan pendapatan {{ detail.payment.receiptNumber }} sudah Final.</div>
              <div v-if="detail.correctedAt" class="sl-by">Dikoreksi · {{ when(detail.correctedAt) }}</div>
            </template>
            <form v-else-if="canAccept" class="sl-form" @submit.prevent="accept">
              <label class="sl-label">Alasan menerima selisih</label>
              <textarea v-model="acceptNote" class="sl-textarea" rows="2" maxlength="1000" placeholder="Contoh: selisih biaya transfer, tidak bisa ditagih ulang" required />
              <p class="sl-hint">Pendapatan boleh difinalisasi. Selisih nominal mutasi dijurnal ke beban admin bank atau pendapatan lainnya.</p>
              <div class="sl-form-foot">
                <button type="submit" class="sl-btn-danger" :disabled="busy || acceptNote.trim().length < 5">Terima selisih (Belum Terverifikasi)</button>
              </div>
            </form>
            <p v-else class="sl-sub">Belum ada penyelesaian.</p>
          </div>
        </section>

        <div class="sl-modal-foot">
          <button type="button" class="sl-btn-soft" @click="detail = null">Tutup</button>
        </div>
      </div>
    </ModalDialog>
  </div>
</template>

<style scoped>
.sl-page { display: flex; flex-direction: column; gap: 16px; }
.sl-head h1 { margin: 0; font-size: 1.5rem; font-weight: 700; color: #0b2144; }
.sl-head p { margin: 4px 0 0; color: #64748b; font-size: 0.9rem; max-width: 820px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }

/* Ringkasan */
.sl-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
.sl-kpi { display: flex; gap: 12px; align-items: flex-start; padding: 14px 16px; border-radius: 12px; background: #fff; border: 1px solid #e5e7eb; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.sl-kpi > div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.sl-kpi-icon { width: 38px; height: 38px; flex-shrink: 0; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; }
.sl-kpi-label { font-size: 0.78rem; color: #64748b; font-weight: 600; }
.sl-kpi-value { font-size: 1.4rem; color: #0f172a; line-height: 1.2; }
.sl-kpi-foot { font-size: 0.74rem; color: #94a3b8; }
.kpi-red .sl-kpi-icon { background: #fee2e2; color: #b91c1c; }
.kpi-amber .sl-kpi-icon { background: #fef3c7; color: #b45309; }
.kpi-blue .sl-kpi-icon { background: #dbeafe; color: #1d4ed8; }
.kpi-violet .sl-kpi-icon { background: #ede9fe; color: #6d28d9; }

/* Kartu tabel */
.sl-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05); }
.sl-card-head { padding: 14px 18px 12px; display: flex; flex-direction: column; gap: 10px; border-bottom: 1px solid #f1f5f9; }
.sl-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sl-search { position: relative; display: flex; align-items: center; width: 320px; max-width: 100%; }
.sl-search svg { position: absolute; left: 11px; color: #6b7280; pointer-events: none; }
.sl-search input { width: 100%; height: 36px; padding: 0 12px 0 34px; border-radius: 8px; border: 1px solid #e5e7eb; font-size: 13.5px; outline: none; }
.sl-search input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.sl-select { height: 36px; min-height: 36px; border-radius: 8px; font-size: 13px; }
.sl-tabs { display: flex; flex-wrap: wrap; gap: 6px; }
.sl-tab { height: 32px; padding: 0 12px; border: none; border-radius: 6px; background: transparent; color: #6b7280; font-size: 13px; font-weight: 500; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; transition: background 140ms ease, color 140ms ease; }
.sl-tab:hover:not(.active) { background: #f3f4f6; color: #111827; }
.sl-tab.active { background: #034693; color: #fff; }
.sl-count { font-size: 11.5px; padding: 1px 6px; border-radius: 9999px; background: #f3f4f6; color: #6b7280; }
.sl-tab.active .sl-count { background: rgba(255, 255, 255, 0.22); color: #fff; }
.sl-dot { width: 6px; height: 6px; border-radius: 9999px; }
.sl-tab.active .sl-dot { background: #fff; }
.dot-red { background: #ef4444; }
.dot-amber { background: #f59e0b; }
.dot-blue { background: #3b82f6; }
.dot-violet { background: #8b5cf6; }

.sl-table-wrap { overflow-x: auto; }
.sl-table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
.sl-table thead th { background: #f8fafc; color: #475569; font-weight: 600; font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.03em; text-align: left; padding: 10px 14px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.sl-table tbody td { padding: 12px 14px; border-bottom: 1px solid #f1f5f9; vertical-align: middle; }
.sl-table tbody tr:hover td { background: #f8fbff; }
.sl-table tbody tr:last-child td { border-bottom: none; }
.sl-table .num { text-align: right; white-space: nowrap; }
.sl-empty { text-align: center; color: #94a3b8; padding: 36px 14px !important; }
.sl-empty svg { color: #10b981; margin-bottom: 6px; }
.sl-doc-link { border: none; background: transparent; padding: 0; cursor: pointer; color: #034693; font-weight: 600; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82rem; white-space: nowrap; }
.sl-doc-link:hover { text-decoration: underline; text-underline-offset: 3px; }
.sl-strong { font-weight: 600; color: #0f172a; font-size: 0.82rem; }
.sl-sub { color: #64748b; font-size: 0.78rem; margin: 2px 0 0; }
.sl-unit { display: inline-block; padding: 2px 8px; border-radius: 6px; background: #f1f5f9; color: #334155; font-size: 0.76rem; font-weight: 600; }
.sl-money-bad { color: #b91c1c; }
.sl-cause { max-width: 300px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; color: #334155; }
.sl-status { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font-size: 0.74rem; font-weight: 650; white-space: nowrap; background: #f1f5f9; color: #475569; }
.sl-status-dot { width: 7px; height: 7px; border-radius: 9999px; background: currentColor; }
.sl-status[data-s='SELISIH'] { background: #fee2e2; color: #b91c1c; }
.sl-status[data-s='DIKONFIRMASI_MU'] { background: #fef3c7; color: #92400e; }
.sl-status[data-s='DIKOREKSI'] { background: #dbeafe; color: #1d4ed8; }
.sl-status[data-s='BELUM_TERVERIFIKASI'] { background: #ede9fe; color: #6d28d9; }
.sl-open-btn { display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 12px; border-radius: 8px; border: 1px solid #034693; background: #034693; color: #fff; font-size: 0.78rem; font-weight: 600; cursor: pointer; }
.sl-open-btn:hover { background: #02386f; }

/* Modal */
.sl-detail { display: flex; flex-direction: column; gap: 14px; }
.sl-summary { display: flex; justify-content: space-between; gap: 16px; padding: 14px 16px; border-radius: 12px; background: linear-gradient(135deg, #f8fafc, #eff6ff); border: 1px solid #e2e8f0; flex-wrap: wrap; }
.sl-summary-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.sl-summary-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sl-receipt { font-size: 0.8rem; font-weight: 700; color: #034693; }
.sl-summary-title { font-size: 1rem; font-weight: 700; color: #0f172a; }
.sl-summary-meta { display: flex; gap: 6px; flex-wrap: wrap; font-size: 0.8rem; color: #64748b; }
.sl-summary-nums { display: flex; gap: 18px; align-items: center; }
.sl-summary-nums > div { display: flex; flex-direction: column; gap: 2px; text-align: right; }
.sl-summary-nums span { font-size: 0.74rem; color: #64748b; }
.sl-summary-nums strong { font-size: 1rem; color: #0f172a; }
.sl-summary-nums .bad strong { color: #b91c1c; font-size: 1.15rem; }

.sl-step { position: relative; display: grid; grid-template-columns: 32px minmax(0, 1fr); gap: 12px; }
.sl-step:not(.sl-step-last)::before { content: ''; position: absolute; left: 15px; top: 34px; bottom: -14px; width: 2px; background: #e2e8f0; }
.sl-step-mark { width: 32px; height: 32px; border-radius: 9999px; display: inline-flex; align-items: center; justify-content: center; background: #f1f5f9; color: #94a3b8; border: 2px solid #e2e8f0; z-index: 1; }
.sl-step[data-state='done'] .sl-step-mark { background: #dcfce7; color: #15803d; border-color: #86efac; }
.sl-step[data-state='current'] .sl-step-mark { background: #fef3c7; color: #b45309; border-color: #fcd34d; }
.sl-step-body { display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border-radius: 12px; border: 1px solid #e2e8f0; background: #fff; min-width: 0; }
.sl-step[data-state='current'] .sl-step-body { border-color: #fcd34d; box-shadow: 0 0 0 3px rgba(252, 211, 77, 0.15); }
.sl-step-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
.sl-step-head h4 { margin: 0; font-size: 0.92rem; color: #0b2144; }
.sl-by { font-size: 0.76rem; color: #64748b; }
.sl-wait { font-size: 0.72rem; font-weight: 650; padding: 2px 8px; border-radius: 9999px; background: #fef3c7; color: #92400e; }
.sl-result { font-size: 0.72rem; font-weight: 650; padding: 2px 8px; border-radius: 9999px; }
.sl-result.ok { background: #dcfce7; color: #166534; }
.sl-result.bad { background: #fee2e2; color: #b91c1c; }
.sl-quote { padding: 8px 12px; border-left: 3px solid #034693; background: #f8fafc; border-radius: 0 8px 8px 0; font-size: 0.86rem; color: #0f172a; white-space: pre-wrap; }
.sl-reasons { padding: 10px 12px; border-radius: 10px; background: #fef2f2; border: 1px solid #fecaca; }
.sl-reasons-title { display: flex; align-items: center; gap: 6px; font-size: 0.78rem; font-weight: 700; color: #b91c1c; margin-bottom: 4px; }
.sl-reasons ul { margin: 0; padding-left: 18px; color: #991b1b; font-size: 0.82rem; }
.sl-chips { display: flex; gap: 6px; flex-wrap: wrap; }
.sl-chip { font-size: 0.72rem; font-weight: 650; padding: 2px 8px; border-radius: 9999px; }
.chip-amber { background: #fef3c7; color: #92400e; }
.chip-blue { background: #dbeafe; color: #1d4ed8; }
.sl-form { display: flex; flex-direction: column; gap: 8px; }
.sl-label { font-size: 0.78rem; font-weight: 600; color: #334155; }
.sl-textarea { width: 100%; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 10px; font: inherit; font-size: 0.86rem; resize: vertical; outline: none; }
.sl-textarea:focus { border-color: #034693; box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.14); }
.sl-check-card { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border-radius: 10px; border: 1px solid #e2e8f0; background: #f8fafc; cursor: pointer; }
.sl-check-card input { margin-top: 3px; accent-color: #034693; }
.sl-check-card span { display: flex; flex-direction: column; gap: 2px; font-size: 0.84rem; color: #0f172a; }
.sl-check-card small { color: #64748b; font-size: 0.76rem; }
.sl-hint { margin: 0; font-size: 0.78rem; color: #64748b; }
.sl-form-foot { display: flex; justify-content: flex-end; }
.sl-btn-navy, .sl-btn-danger, .sl-btn-soft { height: 36px; padding: 0 16px; border-radius: 8px; font-size: 0.84rem; font-weight: 600; cursor: pointer; }
.sl-btn-navy { border: none; background: #034693; color: #fff; }
.sl-btn-navy:hover:not(:disabled) { background: #02386f; }
.sl-btn-danger { border: none; background: #b91c1c; color: #fff; }
.sl-btn-danger:hover:not(:disabled) { background: #991b1b; }
.sl-btn-soft { border: 1px solid #e5e7eb; background: #fff; color: #111827; }
.sl-btn-navy:disabled, .sl-btn-danger:disabled { opacity: 0.55; cursor: not-allowed; }
.sl-modal-foot { display: flex; justify-content: flex-end; padding-top: 4px; border-top: 1px solid #f1f5f9; }
@media (max-width: 640px) { .sl-summary-nums { width: 100%; justify-content: space-between; } }
</style>
