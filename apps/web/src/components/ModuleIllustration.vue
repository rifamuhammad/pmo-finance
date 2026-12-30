<script setup lang="ts">
defineProps<{ domain: 'PENERIMAAN' | 'PENGELUARAN' | 'LAPORAN' }>();
</script>

<template>
  <svg viewBox="0 0 114 86" fill="none" stroke="#183f65" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
    <ellipse cx="56" cy="73" rx="47" ry="5" fill="#e6edf2" stroke="none"/>
    <g v-if="domain === 'LAPORAN'">
      <path d="M8 24 44 14 93 27 103 62 58 74 14 66Z" fill="#244e79"/>
      <path d="M10 20Q34 13 54 23Q71 8 95 16L101 57Q77 54 58 69Q38 58 15 61Z" fill="#d8e7f3"/>
      <path d="M9 15Q33 8 54 19Q71 5 94 11L100 53Q76 50 58 65Q38 54 14 57Z" fill="white"/>
      <path d="m54 19 4 46M19 25l24 1M20 32l24 1M21 39l24 2M22 46l13 1M66 47l25-5"/>
      <path d="m66 40-1-8 4-1 1 8zm9-2-1-14 4-1 1 14zm9-2-2-19 4-1 2 19z" fill="#accbe9"/>
      <path d="m36 55 3 16 4-5 5 4-3-13z" fill="#ffcf50"/>
    </g>
    <g v-else-if="domain === 'PENERIMAAN'">
      <path d="M11 48 26 18h61l14 30v20H11Z" fill="#c5d9ed"/>
      <g class="paper">
        <path d="m30 16 9-1-1-6 43-5 5 52-46 5z" fill="#e1edf8"/>
        <path d="m30 12 45-4 4 49-45 4z" fill="white"/>
        <path d="m38 21 16-1m-15 8 26-2m-26 9 30-3m-29 9 20-2"/>
      </g>
      <path d="M11 48h29l6 9h20l6-9h29v21H11Z" fill="#82afd8"/>
      <path d="M11 48h29l6 9h20l6-9h29v15H11Z" fill="#dfecf7"/>
      <path d="M80 10h10v16h8L85 41 72 26h8Z" fill="#ffcf50"/>
    </g>
    <g v-else>
      <path d="M12 34V21l24-4 9 6 41-6 6 44-76 10Z" fill="#82afd8"/>
      <g class="paper">
        <path d="m26 12 53-5 5 44-53 6z" fill="#e1edf8"/>
        <path d="m25 8 49 5-5 48-49-6z" fill="white"/>
        <path d="m33 18 16 2m-17 5 31 4m-32 4 22 2"/>
      </g>
      <path d="m16 71 10-30 75-8-9 30Z" fill="#deecf8"/>
      <path d="m33 49 20-2m-22 7 13-1"/>
      <path d="M70 24 84 8l14 16h-9v17H79V24Z" fill="#ffcf50"/>
    </g>
  </svg>
</template>

<style scoped>
@media (prefers-reduced-motion:no-preference) {
  .paper { transition:transform .28s ease; }
  button:enabled:is(:hover,:focus-visible) .paper { transform: translateY(-4px); }
}
</style>
