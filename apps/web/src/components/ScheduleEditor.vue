<script setup lang="ts">
/**
 * Editor jadwal pembayaran invoice: DP (opsional), Termin 1..n, lalu Pelunasan (sisa total, dihitung otomatis).
 * `requiredStage` (dari Buku Harian): DP atau minimal satu Termin wajib ada. Baris terkunci (sudah dibayar
 * atau sedang diproses) tidak bisa diubah atau dihapus.
 */
import { computed } from 'vue';
import { schedulePaidAmount, type ScheduleForm } from '../utils/invoiceSchedule';

const props = defineProps<{ modelValue: ScheduleForm; total: number; requiredStage?: string; bhAmount?: number }>();
const emit = defineEmits<{ (e: 'update:modelValue', v: ScheduleForm): void }>();

const form = computed(() => props.modelValue);
const remainder = computed(() => Math.round(props.total) - schedulePaidAmount(form.value));
const MAX_TERMIN = 12;

function update(mut: (f: ScheduleForm) => void) {
  const next: ScheduleForm = JSON.parse(JSON.stringify(form.value));
  mut(next);
  emit('update:modelValue', next);
}
function toggleDp(on: boolean) {
  update((f) => (f.dp = on ? { amount: 0, dueDate: f.termins[0]?.dueDate || f.pelunasan.dueDate } : null));
}
function addTermin() {
  update((f) => {
    if (f.termins.length < MAX_TERMIN) f.termins.push({ amount: 0, dueDate: '' });
  });
}
function removeTermin(i: number) {
  update((f) => f.termins.splice(i, 1));
}
function setRow(kind: 'dp' | 'termin' | 'pelunasan', i: number, key: 'amount' | 'dueDate', value: string) {
  update((f) => {
    const v = key === 'amount' ? Math.max(0, Math.round(Number(value || 0))) : value;
    if (kind === 'dp' && f.dp) (f.dp as any)[key] = v;
    if (kind === 'termin' && f.termins[i]) (f.termins[i] as any)[key] = v;
    if (kind === 'pelunasan' && key === 'dueDate') f.pelunasan.dueDate = String(v);
  });
}
const dpLocked = computed(() => props.requiredStage === 'UANG_MUKA' || Boolean(form.value.dp?.locked));
const canRemoveTermin = (i: number) => !form.value.termins[i]?.locked && !(props.requiredStage === 'TERMIN' && form.value.termins.length <= 1);
const rupiah = (v: number) => `Rp ${Math.round(v || 0).toLocaleString('id-ID')}`;
const bhMismatch = computed(() => {
  if (!props.bhAmount) return '';
  if (props.requiredStage === 'UANG_MUKA' && form.value.dp && Number(form.value.dp.amount) !== props.bhAmount) return 'DP';
  if (props.requiredStage === 'TERMIN' && form.value.termins[0] && Number(form.value.termins[0].amount) !== props.bhAmount) return 'Termin 1';
  return '';
});
</script>

<template>
  <div class="se-box">
    <div class="se-head">
      <strong>Jadwal Pembayaran</strong>
      <span class="se-total">Total invoice {{ rupiah(total) }}</span>
    </div>

    <label class="se-check">
      <input type="checkbox" :checked="Boolean(form.dp)" :disabled="dpLocked" @change="toggleDp(($event.target as HTMLInputElement).checked)" />
      Ada DP (uang muka)
    </label>

    <div class="se-rows">
      <div v-if="form.dp" class="se-row">
        <span class="se-label">DP</span>
        <input
          type="number"
          min="0"
          step="1"
          class="input"
          :value="form.dp.amount || ''"
          :disabled="form.dp.locked"
          placeholder="Nominal DP"
          @input="setRow('dp', 0, 'amount', ($event.target as HTMLInputElement).value)"
        />
        <input type="date" class="input" :value="form.dp.dueDate" :disabled="form.dp.locked" @input="setRow('dp', 0, 'dueDate', ($event.target as HTMLInputElement).value)" />
        <span class="se-x" />
      </div>

      <div v-for="(t, i) in form.termins" :key="i" class="se-row">
        <span class="se-label">Termin {{ i + 1 }}</span>
        <input
          type="number"
          min="0"
          step="1"
          class="input"
          :value="t.amount || ''"
          :disabled="t.locked"
          placeholder="Nominal termin"
          @input="setRow('termin', i, 'amount', ($event.target as HTMLInputElement).value)"
        />
        <input type="date" class="input" :value="t.dueDate" :disabled="t.locked" @input="setRow('termin', i, 'dueDate', ($event.target as HTMLInputElement).value)" />
        <button v-if="canRemoveTermin(i)" type="button" class="se-x se-del" title="Hapus termin" @click="removeTermin(i)">&times;</button>
        <span v-else class="se-x" />
      </div>

      <div class="se-row se-pel">
        <span class="se-label">Pelunasan</span>
        <div class="se-auto" :class="{ 'se-neg': remainder < 0 }">
          {{ remainder > 0 ? rupiah(remainder) : remainder === 0 ? 'Tidak ada (lunas di termin terakhir)' : `Lebih ${rupiah(-remainder)}` }}
          <small>sisa otomatis</small>
        </div>
        <input
          type="date"
          class="input"
          :value="form.pelunasan.dueDate"
          :disabled="remainder <= 0 || form.pelunasan.locked"
          @input="setRow('pelunasan', 0, 'dueDate', ($event.target as HTMLInputElement).value)"
        />
        <span class="se-x" />
      </div>
    </div>

    <button v-if="form.termins.length < MAX_TERMIN" type="button" class="se-add" @click="addTermin">+ Tambah termin</button>
    <div v-if="remainder < 0" class="se-warn">Jumlah DP dan termin melebihi total invoice.</div>
    <div v-else-if="bhMismatch" class="se-warn">
      Nominal Buku Harian {{ rupiah(bhAmount || 0) }} berbeda dengan {{ bhMismatch }}: rekon akan Selisih.
    </div>
  </div>
</template>

<style scoped>
.se-box { border: 1px solid #e5e7eb; border-radius: 12px; padding: 12px 14px; background: #fafbfc; display: flex; flex-direction: column; gap: 8px; }
.se-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.se-head strong { font-size: 0.92rem; color: #0b2144; }
.se-total { font-size: 0.8rem; color: #64748b; }
.se-check { display: inline-flex; align-items: center; gap: 6px; font-size: 0.84rem; color: #334155; }
.se-rows { display: flex; flex-direction: column; gap: 6px; }
.se-row { display: grid; grid-template-columns: 90px minmax(0, 1fr) 160px 28px; gap: 8px; align-items: center; }
.se-label { font-size: 0.84rem; font-weight: 600; color: #334155; }
.se-auto { height: 40px; display: flex; flex-direction: column; justify-content: center; padding: 0 12px; border-radius: 10px; background: #eef2f7; font-weight: 600; font-size: 0.88rem; color: #0f172a; }
.se-auto small { font-weight: 400; font-size: 0.7rem; color: #64748b; }
.se-neg { background: #fee2e2; color: #991b1b; }
.se-x { width: 28px; height: 28px; }
.se-del { border: none; background: #fee2e2; color: #b91c1c; border-radius: 8px; cursor: pointer; font-size: 1rem; line-height: 1; }
.se-add {
  align-self: flex-start; display: inline-flex; align-items: center; gap: 6px;
  border: 1px solid #cbd5e1; border-radius: 8px; padding: 6px 12px;
  background: #ffffff; color: #0b2144; font-size: 0.8rem; font-weight: 600; cursor: pointer;
  white-space: nowrap; transition: background 140ms ease, border-color 140ms ease;
}
.se-add:hover { background: #eff6ff; border-color: #93c5fd; color: #034693; }
.se-warn { font-size: 0.8rem; color: #b45309; }
</style>
