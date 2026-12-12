<script setup lang="ts">
/**
 * Rekonsiliasi Pendapatan (workspace Penerimaan): hanya rekonsiliasi tiga sumber untuk Buku Harian
 * yang sudah sampai di Bendahara. Upload dan daftar mutasi rekening koran ada di Transaksi > Mutasi Bank.
 */
import RekonsiliasiTigaSumberPanel from '../components/RekonsiliasiTigaSumberPanel.vue';
</script>

<template>
  <div class="rekon-page">
    <header class="rekon-head">
      <div>
        <h1>Rekonsiliasi Pendapatan</h1>
        <p>
          Upload mutasi rekening koran dulu di menu <RouterLink to="/penerimaan/mutasi-bank">Rekonsiliasi Bank &gt; Mutasi Bank</RouterLink>, lalu cocokkan di tabel ini.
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
.rekon-head a { color: #1d4ed8; font-weight: 600; }
</style>
