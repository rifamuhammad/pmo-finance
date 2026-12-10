<script setup lang="ts">
/**
 * FIN-50: peringatan pengajuan serupa dari unit yang sama dalam 30 hari.
 * Hanya peringatan. Pengaju dan pemeriksa tetap bisa melanjutkan kalau memang pembelian rutin.
 */
import { ref, watch } from 'vue';
import { api } from '../../services/api';
import { formatRupiah, formatDate } from '../../utils/format';

interface Similar {
  id: string;
  docNumber: string;
  title: string;
  status: string;
  createdByName: string;
  createdAt: string;
  submittedAt: string | null;
  totalAmount: number;
  reasons: string[];
}

const props = defineProps<{ costRequestId: string }>();
const rows = ref<Similar[]>([]);

async function load(id: string) {
  rows.value = [];
  try {
    const res = await api.get<Similar[]>(`/cost-requests/${id}/serupa`);
    if (props.costRequestId === id) rows.value = res.data ?? [];
  } catch {
    // Peringatan tambahan saja. Kalau gagal dimuat, rincian pengajuan tetap tampil.
  }
}
watch(() => props.costRequestId, (id) => id && load(id), { immediate: true });
</script>

<template>
  <div v-if="rows.length" class="similar-note" role="note">
    <strong>Ada {{ rows.length }} pengajuan serupa dari unit ini dalam 30 hari.</strong>
    Pastikan ini bukan pengeluaran yang terulang.
    <ul>
      <li v-for="r in rows" :key="r.id">
        <span class="doc">{{ r.docNumber }}</span> {{ r.title }}, {{ formatRupiah(r.totalAmount) }},
        {{ formatDate(r.submittedAt ?? r.createdAt) }} oleh {{ r.createdByName }}
        <div class="why">{{ r.reasons.join(' · ') }}</div>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.similar-note { margin: 0; padding: 12px 14px; border-radius: 12px; background: #fffbeb; color: #92400e; border: 1px solid #fde68a; font-size: 13px; line-height: 1.5; }
.similar-note ul { margin: 6px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; }
.doc { font-weight: 600; font-variant-numeric: tabular-nums; }
.why { font-size: 12px; color: #a16207; }
</style>
