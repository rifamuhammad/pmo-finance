<script setup lang="ts">
/**
 * Verifikasi Pendapatan (workspace Penerimaan): verifikasi tiga sumber untuk Buku Harian
 * yang sudah sampai di Bendahara. Upload mutasi ada di Mutasi Bank, dan pantau hasil pencocokan
 * per mutasi bank ada di Rekonsiliasi Pendapatan.
 */
import RekonsiliasiTigaSumberPanel from '../components/RekonsiliasiTigaSumberPanel.vue';
</script>

<template>
  <div class="rekon-page">
    <header class="rekon-head">
      <div>
        <h1>Verifikasi Pendapatan</h1>
        <p>
          Pendapatan harian yang sudah sampai di Bendahara (invoice sudah dilengkapi) dicocokkan ke mutasi rekening koran, invoice, dan faktur pajak.
          Nominal harus sama persis. Tunai diperiksa dari bukti yang diunggah.
        </p>
      </div>
    </header>
    <RekonsiliasiTigaSumberPanel />
  </div>
</template>

<style scoped>
.rekon-page { display: flex; flex-direction: column; gap: 16px; }
.rekon-head h1 { margin: 0; font-size: 1.5rem; font-weight: 700; color: #0b2144; }
.rekon-head p { margin: 4px 0 0; color: #64748b; font-size: 0.9rem; max-width: 820px; }
</style>
