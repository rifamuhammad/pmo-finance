<script setup lang="ts">
/**
 * Rekonsiliasi Bank dipakai dua modul dengan alur berbeda:
 * - Penerimaan: Mutasi Bank rekening Penerimaan (pencocokan Buku Harian ada di Rekonsiliasi Pendapatan).
 * - Pengeluaran: Rekonsiliasi Bulanan rekening Pengeluaran (Block Grant, pembayaran vendor, Catatan Khusus).
 * Tiap modul memakai halamannya sendiri supaya perubahan satu modul tidak mengubah alur modul lain.
 */
import { computed } from 'vue';
import { useAuthStore } from '../stores/auth';
import ReconciliationPenerimaanView from './ReconciliationPenerimaanView.vue';
import ReconciliationPengeluaranView from './ReconciliationPengeluaranView.vue';

const auth = useAuthStore();
const isPenerimaan = computed(() => auth.activeWorkspace === 'PENERIMAAN');
</script>

<template>
  <ReconciliationPenerimaanView v-if="isPenerimaan" />
  <ReconciliationPengeluaranView v-else />
</template>
