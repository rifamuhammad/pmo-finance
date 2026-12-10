<script setup lang="ts">
/**
 * FIN-52: penanda pengajuan khusus beserta geseran pos DRAUK-nya.
 * Tampil untuk pengaju dan semua penyetuju sampai GM PMO.
 */
import { formatRupiah } from '../../utils/format';

export interface Shift {
  id: string;
  fromLine: string;
  toLine: string;
  amount: number;
  appliedAt: string | null;
}

defineProps<{ reason: string | null; shifts: Shift[] }>();
</script>

<template>
  <div class="special-note" role="note">
    <strong>Pengajuan khusus.</strong> {{ reason }}
    <ul v-if="shifts.length">
      <li v-for="s in shifts" :key="s.id">
        Geser <span class="amt">{{ formatRupiah(s.amount) }}</span> dari pos <em>{{ s.fromLine }}</em> ke pos <em>{{ s.toLine }}</em>
        <span class="state" :class="{ done: s.appliedAt }">{{ s.appliedAt ? 'sudah dipindah ke pagu' : 'dipindah saat GM mengesahkan' }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.special-note { margin: 0; padding: 12px 14px; border-radius: 12px; background: #eef4fb; color: #1e3a5f; border: 1px solid #c7d8ee; font-size: 13px; line-height: 1.5; }
.special-note ul { margin: 6px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; }
.special-note em { font-style: normal; font-weight: 600; }
.amt { font-weight: 600; font-variant-numeric: tabular-nums; }
.state { margin-left: 6px; font-size: 12px; color: #6b7280; }
.state.done { color: #047857; }
</style>
