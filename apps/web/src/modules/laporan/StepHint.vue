<script setup lang="ts">
/**
 * FIN-58: penunjuk langkah siklus akuntansi bulanan, supaya pengguna tahu posisi halaman ini.
 */
defineProps<{ step: 1 | 2 | 3 | 4 }>();
const STEPS = [
  { label: 'Daftar Jurnal', to: '/laporan/jurnal', hint: 'Jurnal tercatat otomatis dari setiap transaksi.' },
  { label: 'Buku Besar', to: '/laporan/buku-besar', hint: 'Cek saldo setiap akun dan pastikan neraca saldo seimbang.' },
  { label: 'Tutup Buku', to: '/laporan/siklus-akuntansi', hint: 'Akhir bulan, Manager Keuangan menutup bulan setelah daftar cek hijau.' },
  { label: 'Laporan Keuangan', to: '/laporan/keuangan', hint: 'Laporan Aktivitas, Posisi Keuangan, dan Arus Kas. Final setelah bulan ditutup.' },
];
</script>

<template>
  <nav class="sh" aria-label="Langkah siklus akuntansi">
    <ol>
      <li v-for="(s, i) in STEPS" :key="s.to" :class="{ active: i + 1 === step, done: i + 1 < step }">
        <router-link :to="s.to"><span class="n">{{ i + 1 }}</span>{{ s.label }}</router-link>
      </li>
    </ol>
    <p>Langkah {{ step }} dari 4: {{ STEPS[step - 1].hint }}</p>
  </nav>
</template>

<style scoped>
.sh { background: #f5f8fc; border: 1px solid #e3eaf5; border-radius: 10px; padding: 10px 14px; display: flex; flex-direction: column; gap: 6px; }
.sh ol { list-style: none; margin: 0; padding: 0; display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.sh li { display: flex; align-items: center; gap: 6px; }
.sh li + li::before { content: ''; width: 18px; height: 1px; background: #c7d2e3; }
.sh a { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: #6b7280; text-decoration: none; padding: 3px 8px 3px 4px; border-radius: 999px; }
.sh a:hover { background: #fff; }
.sh .n { width: 18px; height: 18px; border-radius: 50%; display: grid; place-items: center; font-size: 11px; font-weight: 600; background: #e5e7eb; color: #4b5563; }
.sh li.done .n { background: #d1fae5; color: #047857; }
.sh li.active a { color: #034693; font-weight: 600; background: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06); }
.sh li.active .n { background: #034693; color: #fff; }
.sh p { margin: 0; font-size: 12.5px; color: #4b5563; }
</style>
