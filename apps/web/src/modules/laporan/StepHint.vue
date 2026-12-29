<script setup lang="ts">
import { computed } from 'vue';
import { useAuthStore } from '../../stores/auth';

const auth = useAuthStore();
const steps = computed(() => [
  { label: 'Daftar Jurnal', to: '/laporan/jurnal', permission: 'accounting:view' },
  { label: 'Buku Besar', to: '/laporan/buku-besar', permission: 'accounting:view' },
  { label: 'Tutup Buku', to: '/laporan/siklus-akuntansi', permission: 'accounting:view' },
  { label: 'Laporan Keuangan', to: '/laporan/keuangan', permission: 'report:view' },
].filter(item => auth.hasPermission(item.permission)));
</script>

<template>
  <nav v-if="steps.length > 1" class="cycle" aria-label="Siklus akuntansi">
    <router-link v-for="item in steps" :key="item.to" :to="item.to">
      {{ item.label }}
    </router-link>
  </nav>
</template>

<style scoped>
.cycle {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 20px;
  border-bottom: 1px solid var(--line);
}
.cycle a {
  padding: 9px 2px;
  color: var(--muted);
  font-size: 13px;
  font-weight: 600;
  text-decoration: none;
  border-bottom: 3px solid transparent;
}
.cycle a:hover { color: #034693; }
.cycle a[aria-current="page"] {
  color: #034693;
  border-color: currentColor;
}
@media (max-width: 600px) {
  .cycle { display: grid; grid-template-columns: repeat(2, 1fr); gap: 4px; }
  .cycle a { text-align: center; }
}
</style>
