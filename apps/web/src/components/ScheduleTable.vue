<script setup lang="ts">
/**
 * Jadwal pembayaran invoice (DP / Termin ke-n / Pelunasan) beserta status tiap item:
 * Lunas (Buku Harian Final), Diproses (Buku Harian belum Final), Belum.
 */
export interface ScheduleItem {
  id: string | null;
  seq: number;
  stage: string;
  terminNo: number | null;
  label: string;
  amount: string | number;
  dueDate: string;
  state: 'LUNAS' | 'DIPROSES' | 'BELUM';
  receiptNumber?: string | null;
}

defineProps<{ items: ScheduleItem[] | null | undefined; highlightKey?: string }>();

const STATE_LABEL: Record<string, string> = { LUNAS: 'Lunas', DIPROSES: 'Diproses', BELUM: 'Belum dibayar' };
const keyOf = (it: ScheduleItem) => it.id || `seq-${it.seq}`;
const rupiah = (v: string | number) => `Rp ${Number(v || 0).toLocaleString('id-ID')}`;
const tanggal = (iso: string) => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' }) : '-');
</script>

<template>
  <table class="sch-table">
    <thead>
      <tr>
        <th>Tahap</th>
        <th>Jatuh tempo</th>
        <th class="num">Nominal</th>
        <th>Status</th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="it in items || []" :key="keyOf(it)" :class="{ 'sch-hl': highlightKey && keyOf(it) === highlightKey }">
        <td>{{ it.label }}</td>
        <td>{{ tanggal(it.dueDate) }}</td>
        <td class="num">{{ rupiah(it.amount) }}</td>
        <td>
          <span class="sch-pill" :class="`sch-${it.state.toLowerCase()}`">{{ STATE_LABEL[it.state] || it.state }}</span>
          <small v-if="it.receiptNumber" class="sch-ref">{{ it.receiptNumber }}</small>
        </td>
      </tr>
    </tbody>
  </table>
</template>

<style scoped>
.sch-table { width: 100%; border-collapse: collapse; font-size: 0.82rem; margin-top: 4px; }
.sch-table th { text-align: left; font-weight: 600; color: #64748b; font-size: 0.74rem; padding: 6px 8px; border-bottom: 1px solid #e5e7eb; }
.sch-table td { padding: 6px 8px; border-bottom: 1px solid #f1f5f9; color: #0f172a; }
.sch-table .num { text-align: right; white-space: nowrap; }
.sch-hl td { background: #eff6ff; font-weight: 600; }
.sch-pill { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 0.72rem; font-weight: 600; }
.sch-lunas { background: #dcfce7; color: #166534; }
.sch-diproses { background: #fef3c7; color: #92400e; }
.sch-belum { background: #f1f5f9; color: #475569; }
.sch-ref { display: block; color: #94a3b8; font-size: 0.7rem; }
</style>
