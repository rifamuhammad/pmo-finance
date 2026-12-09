<script setup lang="ts">
/**
 * Menu Dana Block Grant (FIN-22, FIN-23).
 * Dana UT turun per triwulan: Bendahara mencatat, mencocokkan dengan mutasi rekening koran, lalu GM PMO mengonfirmasi.
 * Dipisah dari Rekonsiliasi Bulanan supaya dua pekerjaan dengan ritme berbeda tidak saling mengganggu.
 * Rekening koran tetap diupload di Rekonsiliasi Bulanan, satu kali per bulan, dan dipakai keduanya.
 */
import { ref, computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import AlertBanner from '../../components/AlertBanner.vue';
import BlockGrantReconciliationPanel from './BlockGrantReconciliationPanel.vue';

type BankAccount = { id: string; code: string; bankName: string; accountNumberMasked: string; domain?: string };

const auth = useAuthStore();
const route = useRoute();
const router = useRouter();

const loading = ref(true);
const errorMsg = ref('');
const account = ref<BankAccount | null>(null);
const uploadedNotice = ref(typeof route.query.uploaded === 'string' ? route.query.uploaded : '');

const canUpload = computed(() => auth.hasPermission('reconciliation:manage'));
const accountLabel = computed(() => (account.value ? `${account.value.bankName} (${account.value.accountNumberMasked})` : ''));

async function loadAccount() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.get<BankAccount[]>('/reconciliation/bank-accounts');
    account.value = (res.data ?? []).find((a) => a.domain === 'PENGELUARAN') ?? null;
    if (!account.value) errorMsg.value = 'Rekening pengeluaran belum tersedia. Hubungi admin untuk menambahkannya.';
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat rekening. Coba lagi beberapa saat.';
  } finally {
    loading.value = false;
  }
}

function goUpload() {
  router.push({ path: '/reconciliation', query: { upload: '1', from: 'block-grant' } });
}

function dismissUploaded() {
  uploadedNotice.value = '';
  router.replace({ path: route.path });
}

onMounted(loadAccount);
</script>

<template>
  <div class="bg-page">
    <div class="bg-top-bar">
      <div>
        <h1 class="bg-title">Dana Block Grant</h1>
        <p class="bg-subtitle">
          Dana dari UT yang turun tiap triwulan. Catat saat dana masuk, cocokkan dengan rekening koran, lalu kirim ke GM PMO
          untuk dikonfirmasi. Setelah dikonfirmasi, dana bisa dialokasikan ke unit.
        </p>
      </div>
      <button v-if="canUpload" type="button" class="pill-btn-soft" @click="goUpload">Upload Rekening Koran</button>
    </div>

    <AlertBanner
      v-if="uploadedNotice"
      variant="success"
      title="Rekening koran sudah diupload"
      :message="`${uploadedNotice} tersimpan. Sekarang klik Cocokkan pada block grant yang menunggu.`"
      @dismiss="dismissUploaded"
    />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <div v-if="loading" class="bg-loading">Memuat rekening...</div>
    <BlockGrantReconciliationPanel
      v-else-if="account"
      :bank-account-id="account.id"
      :account-label="accountLabel"
      :can-upload="canUpload"
      @upload="goUpload"
    />
  </div>
</template>

<style scoped>
.bg-page {
  width: 100%;
  max-width: 1440px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding-bottom: 28px;
}
.bg-top-bar { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 16px; }
.bg-top-bar > div:first-child { flex: 1; min-width: 240px; }
.bg-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; color: #111827; letter-spacing: -0.025em; }
.bg-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; line-height: 1.45; max-width: 680px; }
.bg-loading { padding: 24px; font-size: 13.5px; color: #6b7280; }
.pill-btn-soft {
  height: 36px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #111827;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
.pill-btn-soft:hover { background: #f3f4f6; }
</style>
