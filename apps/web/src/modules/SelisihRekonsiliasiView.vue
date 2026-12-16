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
  SELISIH: 'Selisih',
  DIKONFIRMASI_MU: 'Dikonfirmasi Manajer Unit',
  DIKOREKSI: 'Dikoreksi',
  BELUM_TERVERIFIKASI: 'Belum Terverifikasi',
};

const auth = useAuthStore();
const route = useRoute();
const isTreasurer = computed(() => auth.hasPermission('revenue:reconcile'));
const isUnitManager = computed(() => auth.hasPermission('revenue:verify'));

const statusFilter = ref('ALL');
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
    const qs = new URLSearchParams({ status: statusFilter.value });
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

watch(statusFilter, load);
onMounted(async () => {
  await load();
  if (typeof route.query.id === 'string') await openDetail(route.query.id);
});
</script>

<template>
  <div class="page">
    <header class="sl-head">
      <div>
        <h1 class="page-title">Selisih Rekonsiliasi</h1>
        <p class="page-subtitle">
          Selisih hasil rekonsiliasi tiga sumber. Bendahara mencatat selisih, Manajer Unit memberi penjelasan, bukti, dan
          koreksi lewat Staf Unit. Selisih yang tidak bisa diselesaikan diterima Bendahara sebagai Belum Terverifikasi.
        </p>
      </div>
      <label class="sl-filter">
        Status
        <select v-model="statusFilter" class="input">
          <option value="ALL">Semua</option>
          <option v-for="(label, key) in STATUS_LABEL" :key="key" :value="key">{{ label }}</option>
        </select>
      </label>
    </header>

    <div v-if="errorMsg && !detail" class="sl-alert" role="alert">{{ errorMsg }}</div>
    <div v-if="infoMsg && !detail" class="sl-info" role="status">{{ infoMsg }}</div>

    <section class="poital-card">
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>No. Selisih</th>
              <th>Pendapatan</th>
              <th>Unit</th>
              <th class="money-col">Nominal selisih</th>
              <th>Penyebab</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="loading"><td colspan="7" class="sl-muted">Memuat...</td></tr>
            <tr v-else-if="!items.length"><td colspan="7" class="sl-muted">Belum ada selisih.</td></tr>
            <tr v-for="d in items" v-else :key="d.id">
              <td><span class="doc-code">{{ d.docNumber }}</span></td>
              <td>{{ d.payment.receiptNumber }}<div class="sl-muted">{{ d.payment.paymentDate }} · {{ d.payment.payerName }}</div></td>
              <td>{{ (d.payment.businessUnitCode || '').replace(/^BU-/, '') }}</td>
              <td class="money-col">{{ idr(d.amount) }}</td>
              <td class="sl-cause">{{ d.cause }}</td>
              <td><span class="sl-status" :data-s="d.status">{{ STATUS_LABEL[d.status] || d.status }}</span></td>
              <td><button type="button" class="btn btn-sm" @click="openDetail(d.id)">Buka</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <ModalDialog :open="Boolean(detail)" :title="detail ? `Selisih ${detail.docNumber}` : 'Selisih'" maxWidth="820px" @close="detail = null">
      <div v-if="detail" class="sl-detail">
        <div v-if="errorMsg" class="sl-alert" role="alert">{{ errorMsg }}</div>
        <div v-if="infoMsg" class="sl-info" role="status">{{ infoMsg }}</div>
        <div class="sl-row">
          <span>
            {{ detail.payment.receiptNumber }} · {{ detail.payment.activityTitle }} · <strong>{{ idr(detail.payment.grossAmount) }}</strong>
          </span>
          <span class="sl-status" :data-s="detail.status">{{ STATUS_LABEL[detail.status] || detail.status }}</span>
        </div>

        <h4>Dicatat Bendahara</h4>
        <div class="sl-block">
          <div><strong>{{ idr(detail.amount) }}</strong> · {{ detail.cause }}</div>
          <div class="sl-muted">{{ detail.createdByName }} · {{ when(detail.createdAt) }}</div>
          <ul v-if="detail.reasons.length" class="sl-reasons">
            <li v-for="(r, i) in detail.reasons" :key="i">{{ r }}</li>
          </ul>
          <LampiranPanel
            module="REVENUE_DISCREPANCY"
            :entity-id="detail.id"
            :document-types="[{ value: 'BUKTI_BENDAHARA', label: 'Bukti Bendahara' }]"
            :can-upload="isTreasurer && detail.status === 'SELISIH'"
          />
        </div>

        <h4>Penjelasan Manajer Unit</h4>
        <div class="sl-block">
          <template v-if="detail.unitExplanation">
            <div>{{ detail.unitExplanation }}</div>
            <div class="sl-muted">
              {{ detail.unitRespondedByName }} · {{ when(detail.unitRespondedAt) }}
              <span v-if="detail.returnedForCorrection"> · Dikembalikan ke Staf Unit untuk koreksi</span>
              <span v-if="detail.correctedAt"> · Dikoreksi {{ when(detail.correctedAt) }}</span>
            </div>
          </template>
          <p v-else class="sl-muted">Belum ada penjelasan.</p>
          <form v-if="canRespond" class="sl-form" @submit.prevent="respond">
            <textarea v-model="respondForm.explanation" class="input" rows="3" maxlength="1000" placeholder="Penjelasan penyebab selisih" required />
            <label class="sl-check">
              <input v-model="respondForm.returnForCorrection" type="checkbox" />
              Kembalikan pendapatan ke Staf Unit untuk dikoreksi
            </label>
            <button type="submit" class="btn btn-sm btn-primary" :disabled="busy || respondForm.explanation.trim().length < 5">Kirim penjelasan</button>
          </form>
          <LampiranPanel
            module="REVENUE_DISCREPANCY"
            :entity-id="detail.id"
            :document-types="[{ value: 'BUKTI_UNIT', label: 'Bukti Manajer Unit' }]"
            :can-upload="isUnitManager && detail.status === 'SELISIH'"
          />
        </div>

        <h4>Penyelesaian</h4>
        <div class="sl-block">
          <p v-if="detail.currentResult" class="sl-muted">
            Hasil rekonsiliasi saat ini: <strong>{{ detail.currentResult === 'COCOK' ? 'Cocok' : 'Selisih' }}</strong>
          </p>
          <template v-if="detail.resolvedAt">
            <div>{{ detail.resolutionNote }}</div>
            <div class="sl-muted">Diterima {{ detail.resolvedByName }} · {{ when(detail.resolvedAt) }}</div>
          </template>
          <form v-else-if="canAccept" class="sl-form" @submit.prevent="accept">
            <textarea v-model="acceptNote" class="input" rows="2" maxlength="1000" placeholder="Alasan menerima selisih" required />
            <button type="submit" class="btn btn-sm btn-danger" :disabled="busy || acceptNote.trim().length < 5">
              Terima selisih (Belum Terverifikasi)
            </button>
            <span class="sl-muted">Pendapatan boleh difinalisasi; selisih nominal mutasi dijurnal ke beban admin bank atau pendapatan lainnya.</span>
          </form>
          <p v-else class="sl-muted">Belum ada penyelesaian.</p>
        </div>
      </div>
    </ModalDialog>
  </div>
</template>

<style scoped>
.sl-head { display: flex; justify-content: space-between; align-items: end; gap: 16px; margin-bottom: 12px; }
.sl-filter { display: flex; flex-direction: column; font-size: 0.8rem; gap: 4px; }
.sl-alert { padding: 8px 10px; border-radius: 8px; background: #fdecec; color: #9b1c1c; font-size: 0.85rem; margin-bottom: 8px; }
.sl-info { padding: 8px 10px; border-radius: 8px; background: #ecfdf5; color: #065f46; font-size: 0.85rem; margin-bottom: 8px; }
.sl-muted { color: #64748b; font-size: 0.82rem; margin: 0; }
.sl-cause { max-width: 280px; }
.sl-status { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; font-weight: 600; background: #f1f5f9; color: #475569; }
.sl-status[data-s='SELISIH'] { background: #fee2e2; color: #991b1b; }
.sl-status[data-s='DIKONFIRMASI_MU'] { background: #fef3c7; color: #92400e; }
.sl-status[data-s='DIKOREKSI'] { background: #dbeafe; color: #1e40af; }
.sl-status[data-s='BELUM_TERVERIFIKASI'] { background: #ede9fe; color: #5b21b6; }
.sl-detail { display: flex; flex-direction: column; gap: 10px; }
.sl-detail h4 { margin: 6px 0 0; font-size: 0.9rem; }
.sl-row { display: flex; justify-content: space-between; gap: 10px; }
.sl-block { border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
.sl-reasons { margin: 0; padding-left: 18px; color: #991b1b; font-size: 0.84rem; }
.sl-form { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
.sl-form textarea { width: 100%; }
.sl-check { display: flex; gap: 6px; align-items: center; font-size: 0.85rem; }
</style>
