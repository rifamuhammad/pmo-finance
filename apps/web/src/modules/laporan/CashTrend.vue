<script setup lang="ts">
import { computed } from 'vue';
import { formatRupiah, formatRupiahCompact } from '../../utils/format';

const props = defineProps<{ rows: { date: string; cashIn: string; cashOut: string }[]; month: string }>();
const weeks = computed(() => {
  const last = new Date(Number(props.month.slice(0,4)), Number(props.month.slice(5)), 0).getDate();
  const groups = Array.from({length: Math.ceil(last / 7)}, (_, i) => ({
    label: (i * 7 + 1) + '–' + Math.min(last, i * 7 + 7), masuk: 0, keluar: 0,
  }));
  for (const row of props.rows) {
    const group = groups[Math.floor((Number(row.date.slice(8,10)) - 1) / 7)];
    if (!group) continue;
    group.masuk += Number(row.cashIn);
    group.keluar += Number(row.cashOut);
  }
  return groups;
});
const max = computed(() => Math.max(1, ...weeks.value.flatMap(w => [w.masuk, w.keluar])));
// Round the upper bound so one interval is 1, 2, 2.5, 5 or 10 times a power of ten.
const step = computed(() => {
  const base = 10 ** Math.floor(Math.log10(max.value / 4));
  return Math.max(1, ([1, 2, 2.5, 5, 10].find(n => n * base * 4 >= max.value) ?? 10) * base);
});
const series = ['masuk', 'keluar'] as const;
</script>
<template>
  <section class="trend">
    <header><h2>Arus kas mingguan</h2><span>Masuk</span><span>Keluar</span></header>
    <p v-if="!rows.length">Belum ada mutasi kas bulan ini.</p>
    <div v-else class="plot">
      <div class="axis" aria-hidden="true">
        <span v-for="tick in [4,3,2,1,0]" :key="tick">{{ tick ? formatRupiahCompact(step * tick) : 'Rp 0' }}</span>
      </div>
      <div v-for="week in weeks" :key="week.label" class="week" tabindex="0"
        :aria-label="`Tanggal ${week.label}, masuk ${formatRupiah(week.masuk)}, keluar ${formatRupiah(week.keluar)}`">
        <div class="bars">
          <div v-for="key in series" :key="key" :style="{ height: week[key] / (4 * step) * 100 + '%' }"></div>
        </div>
        {{ week.label }}
        <div class="values">
          <div v-for="key in series" :key="key">Kas {{ key }} · {{ formatRupiah(week[key]) }}</div>
        </div>
      </div>
    </div>
    <details v-if="rows.length">
      <summary>Rincian per minggu</summary>
      <table>
        <thead><tr><th>Tanggal</th><th>Masuk</th><th>Keluar</th></tr></thead>
        <tbody><tr v-for="week in weeks" :key="week.label"><td>{{ week.label }}</td><td>{{ formatRupiah(week.masuk) }}</td><td>{{ formatRupiah(week.keluar) }}</td></tr></tbody>
      </table>
    </details>
  </section>
</template>
<style scoped>
.trend { padding: 20px; border: 1px solid var(--line); border-radius: 16px; background: white; font-size: 12px; color: var(--muted); min-width: 0; }
header { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
h2 { font-size: 16px; color: var(--ink); margin: 0 auto 0 0; }
header span::before { content: ''; display: inline-block; width: 9px; height: 9px; margin-right: 5px; border-radius: 3px; background: #288479; }
header span:last-child::before, .bars div:last-child { background: #285888; }
.plot { display: flex; margin: 22px 0 14px; position: relative; }
.axis { display:flex; flex-direction:column; justify-content:space-between; height:149px; margin:-7px 10px 0 0; line-height:14px; font-size:11px; text-align:right; white-space:nowrap }
.week { flex: 1; text-align: center; border-radius:5px; cursor:help }
.week:is(:hover,:focus-visible) { background:#f1f5fa }
@media (prefers-reduced-motion:no-preference) {
  .bars div { transition:height .32s ease-out; animation:draw .4s ease-out; transform-origin:bottom }
  @keyframes draw { from { transform:scaleY(0) } }
}
@media(max-width:500px) {
  .trend { padding:16px 12px }
  header h2 { flex-basis:100% }
  .plot { font-size:11px }
  .axis { margin-right:5px; font-size:10px }
}
.bars { height: 135px; display: flex; gap: 4px; align-items: end; justify-content: center; background: repeating-linear-gradient(#e6edf6 0 1px, transparent 1px 33.75px); border-bottom: 1px solid var(--line); margin-bottom: 8px; }
.bars div { width: min(28%, 30px); background: #288479; border-radius: 5px 5px 0 0; }
.values { position: absolute; top: 0; left: 50%; transform: translateX(-50%); width: max-content; max-width: 100%; background: var(--ink); color: white; padding: 10px; border-radius: 8px; display: none; pointer-events: none; }
.week:is(:hover,:focus) .values { display: block; }
details { overflow: auto; }
summary { cursor: pointer; color: #124d95; }
table { width: 100%; margin-top: 10px; text-align: right; }
td, th { padding: 6px; white-space: nowrap; }
</style>
