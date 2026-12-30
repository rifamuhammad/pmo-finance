<script setup lang="ts">
import ModuleIllustration from '../components/ModuleIllustration.vue';
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '../stores/auth';

const router = useRouter();
const auth = useAuthStore();

const displayName = computed(() => {
  const full = auth.user?.fullName || 'Pengguna';
  return full.split(',')[0].trim();
});

const MODULES = {
  PENERIMAAN: { allowed: () => auth.canAccessPenerimaan, name: 'Modul Penerimaan', description: 'Catat pendapatan, kelola invoice, dan cocokkan mutasi bank.', home: '/dashboard' },
  PENGELUARAN: { allowed: () => auth.canAccessPengeluaran, name: 'Modul Pengeluaran', description: 'Pantau anggaran, pengadaan, dan pembayaran setiap unit.', home: '/pengeluaran/ringkasan' },
  // FIN-48
  LAPORAN: {
    allowed: () => auth.canAccessLaporan,
    name: 'Modul Akuntansi', description: 'Periksa jurnal, buku besar, dan laporan keuangan bulanan.',
    get home() { return auth.accountingHome; },
  },
} as const;

const modules = computed(() =>
  (Object.keys(MODULES) as Array<keyof typeof MODULES>)
    .filter(key => key !== 'LAPORAN' || auth.canAccessLaporan)
    .map(key => ({ key, label: MODULES[key].name.replace('Modul ', ''), description: MODULES[key].description, allowed: MODULES[key].allowed() }))
);

function enterModule(domain: keyof typeof MODULES) {
  const m = MODULES[domain];
  if (!m.allowed()) {
    auth.triggerAccessDenied(m.name);
    return;
  }
  auth.setWorkspace(domain);
  router.push(m.home);
}
</script>

<template>
  <div class="gateway">
    <header>
      <div class="welcome">
        <h1>Selamat datang,<br><em>{{ displayName }}.</em></h1>
      </div>
      <img src="../assets/campus.webp" width="2172" height="724" alt="Ilustrasi Wisma Universitas Terbuka di Pondok Cabe">
    </header>
    <section aria-labelledby="module-title">
      <h2 id="module-title">Pilih modul keuangan</h2>
      <div class="modules">
        <button v-for="m in modules" :key="m.key" type="button" :class="{ locked: !m.allowed }"
          :aria-label="m.allowed ? 'Masuk ' + m.label : m.label + ' terkunci'" @click="enterModule(m.key)">
          <ModuleIllustration :domain="m.key" class="art"/>
          <span class="module-name">{{ m.label }}</span>
          <span class="description">{{ m.description }}</span>
          <span class="open">{{ m.allowed ? 'Buka modul' : 'Akses dibatasi' }}
            <i :class="m.allowed ? 'pi pi-arrow-right' : 'pi pi-lock'" aria-hidden="true"></i>
          </span>
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.gateway { max-width: 1120px; margin:auto; padding:clamp(24px,5vh,68px) 40px 36px; color:#132f4c }
header { display:grid; grid-template-columns: 43% 57%; align-items:center; min-height:225px; padding-bottom:20px }
h1 { font: normal clamp(38px,4.1vw,60px)/1.06 Georgia,serif; letter-spacing:-.048em; margin:0 0 6px; text-wrap:balance; overflow-wrap:anywhere }
em { color:#24568b }
img { display:block; width:100%; height:auto; mix-blend-mode:multiply }
h2 { font-size:16px; letter-spacing:-.02em; font-weight:600; margin:0 }
section h2 { display:flex; gap:18px; align-items:center; margin:12px 0 18px }
section h2::after { content:''; background:#dce2e8; flex:1; height:1px }
.modules { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(250px,100%),1fr)); gap:20px }
button { font:inherit; color:inherit; padding:26px; display:flex; align-items:start; flex-direction:column; text-align:left; border-radius:16px; background:white; border:1px solid #d9e0e6; box-shadow:0 2px 4px #152d4810; cursor:pointer; transition:box-shadow .2s,border-color .2s,transform .2s }
.art { width:88px; margin:0 0 19px -4px }
.module-name { font-size:22px; line-height:1.25; font-weight:640; letter-spacing:-.035em }
.description { color:#526479; font-size:14px; line-height:1.55; margin:8px 0 25px; max-width:32ch }
.open { margin-top:auto; padding-top:17px; border-top:1px solid #e8ebef; width:100%; display:flex; justify-content:space-between; align-items:center; font-weight:600; font-size:13px; color:#104f94 }
.open i { transition:transform .23s }
button:is(:hover,:focus-visible):not(.locked) { transform:translateY(-4px); box-shadow:0 12px 28px #243d5412; border-color:#96b0c9 }
button:is(:hover,:focus-visible) .open i { transform:translateX(4px) }
.locked { filter:grayscale(1); color:#667281; box-shadow:none }
@media (max-width:870px) {
  .gateway { padding:24px }
  .modules { gap:12px; grid-template-columns:repeat(auto-fit,minmax(min(195px,100%),1fr)) }
  button { padding:18px }
  .module-name { font-size:19px }
}
@media (max-width:660px) {
  .gateway { padding:24px 18px }
  header { display:block; min-height:0; padding:0 }
  h1 { font-size:34px; margin:0 }
  img { width:85%; max-width:330px; margin:-6px 0 16px auto }
  section h2 { margin-bottom:12px; font-size:14px }
  .modules { grid-template-columns:1fr }
  button { display:grid; grid-template-columns:58px 1fr 18px; align-items:center; column-gap:14px; padding:16px 14px }
  .art { grid-row:1/3; width:100%; margin:0 }
  .description { margin:4px 0 0; font-size:12.5px; max-width:none }
  .open { grid-area:1/3/3/4; border:0; font-size:0; margin:auto; padding:0 }
}
</style>
