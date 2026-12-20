<script setup lang="ts">
/**
 * FIN-35 Piutang (Manajer Keuangan): status pelunasan invoice dan pengingat penagihan.
 * Pelunasan tercatat otomatis saat pendapatan harian yang ditautkan ke invoice difinalisasi Bendahara.
 */
import { computed, ref, watch, onMounted } from 'vue';
import { apiFetch } from '../services/api';
import { useAuthStore } from '../stores/auth';

const props = defineProps<{ businessUnitId?: string; jenis?: 'EKSTERNAL' | 'INTERNAL_UT' }>();
// Piutang Internal UT tidak ditagih: tanpa tombol pengingat.
const isInternal = computed(() => props.jenis === 'INTERNAL_UT');
const auth = useAuthStore();

interface Receivable {
  id: string;
  docNumber: string;
  customerName: string | null;
  businessUnitCode: string | null;
  dueDate: string;
  daysOverdue: number;
  totalAmount: string;
  paidAmount: string;
  balanceDue: string;
  status: string;
  statusLabel: string;
  paidAt: string | null;
  settlements: Array<{ receiptNumber: string; amount: string; finalizedAt: string | null }>;
  collectionReminderCount: number;
  lastCollectionRemindedAt: string | null;
}

const status = ref<'OPEN' | 'PAID' | 'ALL'>('OPEN');
const rows = ref<Receivable[]>([]);
const loading = ref(false);
const busyId = ref('');
const errorMsg = ref('');
const infoMsg = ref('');

const idr = (v: string | number) =>
  new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(Number(v || 0));
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('id-ID', { dateStyle: 'medium' }) : '-');

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const qs = new URLSearchParams({ status: status.value, jenis: props.jenis || 'EKSTERNAL' });
    if (props.businessUnitId) qs.set('businessUnitId', props.businessUnitId);
    rows.value = (await apiFetch<Receivable[]>(`/revenue/receivables?${qs.toString()}`)).data;
  } catch (err: any) {
    rows.value = [];
    errorMsg.value = err.message || 'Gagal memuat piutang.';
  } finally {
    loading.value = false;
  }
}

async function remind(r: Receivable) {
  const note = window.prompt(`Catatan pengingat untuk ${r.docNumber} (boleh kosong):`, '');
  if (note === null) return;
  busyId.value = r.id;
  errorMsg.value = '';
  infoMsg.value = '';
  try {
    const res = await apiFetch<{ recipients: number }>(`/revenue/receivables/${r.id}/remind`, {
      method: 'POST',
      body: JSON.stringify(note.trim() ? { note: note.trim() } : {}),
    });
    infoMsg.value = `Pengingat ${r.docNumber} dikirim ke ${res.data.recipients} pengguna unit ${(r.businessUnitCode || '').replace(/^BU-/, '')}.`;
    await load();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengirim pengingat.';
  } finally {
    busyId.value = '';
  }
}

watch([status, () => props.businessUnitId, () => props.jenis], load);
onMounted(load);
</script>

<template>
  <section class="poital-card pp">
    <div class="pp-head">
      <div>
        <h2 class="card-title">{{ isInternal ? 'Status Pelunasan Piutang Internal UT' : 'Status Pelunasan Piutang' }}</h2>
        <span class="card-sub">Lunas tercatat saat pendapatan harian yang ditautkan ke invoice difinalisasi Bendahara.</span>
      </div>
      <div class="pp-tabs" role="tablist">
        <button v-for="s in [{ v: 'OPEN', l: 'Belum Lunas' }, { v: 'PAID', l: 'Lunas' }, { v: 'ALL', l: 'Semua' }]" :key="s.v" type="button" role="tab" class="pp-tab" :aria-selected="status === s.v" :class="{ active: status === s.v }" @click="status = s.v as any">
          {{ s.l }}
        </button>
      </div>
    </div>
    <div v-if="errorMsg" class="pp-alert" role="alert">{{ errorMsg }}</div>
    <div v-if="infoMsg" class="pp-info" role="status">{{ infoMsg }}</div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Invoice</th>
            <th>Pelanggan</th>
            <th>Unit</th>
            <th>Jatuh tempo</th>
            <th class="col-num">Total</th>
            <th class="col-num">Sisa</th>
            <th>Status</th>
            <th>Pelunasan</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="loading"><td colspan="9" class="pp-muted">Memuat...</td></tr>
          <tr v-else-if="!rows.length"><td colspan="9" class="pp-muted">Tidak ada data.</td></tr>
          <tr v-for="r in rows" v-else :key="r.id">
            <td><span class="doc-code">{{ r.docNumber }}</span></td>
            <td>{{ r.customerName }}</td>
            <td>{{ (r.businessUnitCode || '').replace(/^BU-/, '') }}</td>
            <td>{{ r.dueDate }}<div v-if="r.daysOverdue > 0" class="pp-late">lewat {{ r.daysOverdue }} hari</div></td>
            <td class="col-num">{{ idr(r.totalAmount) }}</td>
            <td class="col-num"><strong>{{ idr(r.balanceDue) }}</strong></td>
            <td><span class="pp-status" :data-s="r.status">{{ r.statusLabel }}</span></td>
            <td>
              <div v-for="s in r.settlements" :key="s.receiptNumber" class="pp-muted">{{ s.receiptNumber }} · {{ idr(s.amount) }} · {{ day(s.finalizedAt) }}</div>
              <span v-if="!r.settlements.length" class="pp-muted">-</span>
            </td>
            <td>
              <span v-if="isInternal" class="pp-muted">Tidak ditagih</span>
              <template v-else-if="r.status !== 'PAID'">
                <button v-if="auth.hasPermission('receivable:remind')" type="button" class="btn btn-sm" :disabled="busyId === r.id" @click="remind(r)">Ingatkan unit</button>
                <div v-if="r.collectionReminderCount" class="pp-muted">{{ r.collectionReminderCount }}x · terakhir {{ day(r.lastCollectionRemindedAt) }}</div>
              </template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
.pp-head { display: flex; justify-content: space-between; align-items: end; gap: 12px; margin-bottom: 10px; }
.pp-tabs { display: flex; gap: 4px; }
.pp-tab { border: 1px solid #cbd5e1; background: #fff; border-radius: 999px; padding: 4px 12px; font-size: 0.8rem; cursor: pointer; }
.pp-tab.active { background: #034693; color: #fff; border-color: #034693; }
.pp-alert { padding: 8px 10px; border-radius: 8px; background: #fdecec; color: #9b1c1c; font-size: 0.85rem; margin-bottom: 8px; }
.pp-info { padding: 8px 10px; border-radius: 8px; background: #ecfdf5; color: #065f46; font-size: 0.85rem; margin-bottom: 8px; }
.pp-muted { color: #64748b; font-size: 0.78rem; }
.pp-late { color: #b91c1c; font-size: 0.75rem; }
.pp-status { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; font-weight: 600; background: #fee2e2; color: #991b1b; }
.pp-status[data-s='PARTIALLY_PAID'] { background: #fef3c7; color: #92400e; }
.pp-status[data-s='PAID'] { background: #d1fae5; color: #065f46; }
</style>
