<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { api } from '../../services/api';
import { useAuthStore } from '../../stores/auth';
import { formatRupiah } from '../../utils/format';

interface Period {
  month: string;
  period: string;
  inspected: boolean;
  version: number | null;
  inspectionChanged: boolean;
}
interface Funds {
  pagu: number;
  received: number;
  committed: number;
  actual: number;
  availableFunds: number;
}
interface Budget {
  totals: Funds;
  units: (Funds & { budgetId: string; businessUnit: { name: string }; realisasiTriwulan: number[] })[];
}

const props = defineProps<{ month: string }>();
const year = computed(() => props.month.slice(0, 4));
const auth = useAuthStore();
const canViewBudget = computed(() => auth.hasPermission('budget:view') || auth.hasPermission('allocation:view'));
const periods = ref<Period[]>([]);
const budget = ref<Budget>();
const error = ref('');
const months = ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'];
const labels: Record<string, string> = { OPEN: 'Terbuka', LOCKED: 'Dikunci', CLOSED: 'Ditutup', MISSING: 'Belum dibuat' };
const indicators = [
  ['pagu', 'Pagu tahunan'], ['received', 'Dana dirilis'], ['actual', 'Realisasi'],
  ['committed', 'Komitmen'], ['availableFunds', 'Dana tersedia'],
] as const;

function absorption({ actual, pagu }: Funds) {
  if (pagu <= 0) return '—';
  const ratio = actual / pagu;
  if (ratio > 0 && ratio < 0.0001) return '<0,01%';
  return ratio.toLocaleString('id-ID', { style: 'percent', maximumFractionDigits: 2 });
}

let sequence = 0;
async function load() {
  const request = ++sequence;
  periods.value = [];
  budget.value = undefined;
  error.value = '';
  if (!/^20\d{2}$/.test(year.value)) return;
  const [lpj, funds] = await Promise.allSettled([
    api.get<Period[]>('/accounting/lpj/year?year=' + year.value),
    canViewBudget.value ? api.get<Budget>('/budgets/drauk-summary?fiscalYear=' + year.value) : undefined,
  ]);
  if (request !== sequence) return;
  if (lpj.status === 'fulfilled') periods.value = lpj.value.data;
  else error.value = 'Status LPJ gagal dimuat. ';
  if (funds.status === 'fulfilled') budget.value = funds.value?.data;
  else error.value += 'Anggaran gagal dimuat.';
}
watch(year, load, { immediate: true });
</script>

<template>
  <section class="annual">
    <h2>Pembukuan dan arsip LPJ · {{ year }}</h2>
    <p v-if="error" role="alert">{{ error }} <button @click="load">Coba lagi</button></p>
    <nav aria-label="LPJ per bulan">
      <RouterLink v-for="(item, i) in periods" :key="item.month"
        :to="{path:'/laporan/lpj', query:{month:item.month}}" :class="{current:item.month === month}">
        <strong>{{ months[i] }}</strong>
        <span>{{ labels[item.period] ?? item.period }}</span>
        <span v-if="item.version">Arsip v{{ item.version }}{{ item.inspectionChanged ? ' · Kas berubah' : '' }}</span>
        <span v-else-if="item.period !== 'MISSING'">{{ item.inspected ? 'Kas diperiksa' : 'Kas belum diperiksa' }}</span>
      </RouterLink>
    </nav>
  </section>
  <section v-if="budget" class="annual">
    <h2>Penyerapan DRAUK · {{ year }}</h2>
    <p v-if="!budget.units.length">Belum ada DRAUK untuk tahun ini.</p>
    <template v-else>
      <dl>
        <div v-for="[key,label] in indicators" :key="key">
          <dt>{{ label }}</dt><dd>{{ formatRupiah(budget.totals[key]) }}</dd>
        </div>
      </dl>
      <details>
        <summary>Realisasi per unit dan triwulan</summary>
        <div class="scroll">
          <table>
            <thead><tr><th>Unit</th><th>Pagu</th><th v-for="n in 4" :key="n">TW {{ n }}</th><th>Realisasi</th><th>Serapan</th></tr></thead>
            <tbody>
              <tr v-for="unit in budget.units" :key="unit.budgetId">
                <td>{{ unit.businessUnit.name }}</td><td>{{ formatRupiah(unit.pagu) }}</td>
                <td v-for="n in 4" :key="n">{{ formatRupiah(unit.realisasiTriwulan[n - 1] ?? 0) }}</td>
                <td>{{ formatRupiah(unit.actual) }}</td>
                <td>{{ absorption(unit) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </details>
    </template>
  </section>
</template>

<style scoped>
.annual { background: white; padding: 20px; border-radius: 16px; border: 1px solid var(--line); font-size: 13px; color: var(--ink); }
h2 { font-size: 16px; margin: 0 0 16px; }
nav, dl { display: grid; gap: 10px; grid-template-columns: repeat(6, minmax(0, 1fr)); }
nav a { border-radius: 10px; border: 1px solid var(--line); padding: 12px; text-decoration: none; color: inherit; }
nav a:hover, nav a.current { background: #eef5ff; border-color: #5684c1; }
span, dt { color: var(--muted); font-size: 12px; display: block; margin-top: 4px; }
dl { grid-template-columns: repeat(auto-fit, minmax(min(155px,100%),1fr)); }
dd { font-size: 15px; font-weight: 600; margin: 6px 0; overflow-wrap: anywhere; }
summary { cursor: pointer; color: #104f94; }
.scroll { overflow: auto; }
table { width: 100%; border-collapse: collapse; margin-top: 12px; }
th, td { padding: 10px; text-align: right; white-space: nowrap; border-bottom: 1px solid var(--line); }
th:first-child, td:first-child { text-align: left; }
@media(max-width:1100px) { nav { grid-template-columns: repeat(3, 1fr); } }
@media(max-width:540px) { nav { grid-template-columns: 1fr 1fr; } }
</style>
