<script setup lang="ts">
/**
 * FIN-58: Daftar Jurnal di modul Akuntansi (hanya melihat).
 * Jurnal tercatat otomatis dari transaksi: pembayaran, setor pajak, penerimaan, penyusutan.
 * Salah catat diperbaiki lewat jurnal koreksi oleh Manager Keuangan di halaman Tutup Buku.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah } from '../../utils/format';
import AlertBanner from '../../components/AlertBanner.vue';
import StepHint from './StepHint.vue';
import { acc, fmtDate, sourceLabel } from './ledger';

interface Unit { id: string; code: string; name: string }
interface Period { id: string; code: string; name: string; startDate?: string }
interface Line { id: string; accountCode: string; account?: { name: string }; description: string; debit: number; credit: number }
interface Journal {
  id: string;
  journalNumber: string;
  entryDate: string;
  sourceType: string;
  sourceDocNumber: string | null;
  entryKind?: string;
  description: string;
  status: string;
  totalDebit: number;
  createdByName: string;
  businessUnit?: { code: string };
  lines: Line[];
}

const auth = useAuthStore();
const units = ref<Unit[]>([]);
const periods = ref<Period[]>([]);
const unitId = ref('');
const periodId = ref('');
const source = ref('');
const search = ref('');
const journals = ref<Journal[]>([]);
const loading = ref(true);
const errorMsg = ref('');
const openId = ref('');
const limit = ref(50);
const isCloser = computed(() => ['FINANCE_MANAGER', 'SUPER_ADMIN'].includes(auth.user?.roleCode ?? ''));

const monthOptions = computed(() => periods.value.filter((p) => p.code.startsWith('FP-')).sort((a, b) => b.code.localeCompare(a.code)));
const monthLabel = (p: Period) => (p.startDate ? new Date(p.startDate).toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : p.name);
const sources = computed(() => [...new Set(journals.value.map((j) => j.sourceType))].sort((a, b) => sourceLabel(a).localeCompare(sourceLabel(b))));
const filtered = computed(() => (source.value ? journals.value.filter((j) => j.sourceType === source.value) : journals.value));
const shown = computed(() => filtered.value.slice(0, limit.value));
const total = computed(() => filtered.value.reduce((s, j) => s + j.totalDebit, 0));

const STATUS: Record<string, { label: string; cls: string }> = {
  POSTED: { label: 'Tercatat', cls: 'ok' },
  REVERSED: { label: 'Dibalik', cls: 'muted' },
  DRAFT: { label: 'Draf', cls: 'warn' },
};

let timer: ReturnType<typeof setTimeout> | undefined;
async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const q = new URLSearchParams();
    if (unitId.value) q.set('businessUnitId', unitId.value);
    if (periodId.value) q.set('fiscalPeriodId', periodId.value);
    if (search.value.trim()) q.set('search', search.value.trim());
    journals.value = (await api.get<Journal[]>(`/accounting/journals?${q}`)).data ?? [];
    limit.value = 50;
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat jurnal.';
  } finally {
    loading.value = false;
  }
}

watch([unitId, periodId], load);
watch(search, () => {
  clearTimeout(timer);
  timer = setTimeout(load, 350);
});

onMounted(async () => {
  try {
    const res = await api.get<any>('/master/overview');
    units.value = res.data?.businessUnits ?? [];
    periods.value = res.data?.fiscalPeriods ?? [];
    const now = new Date();
    periodId.value = periods.value.find((p) => p.code === `FP-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`)?.id ?? '';
  } catch {
    // Tanpa filter, semua jurnal tetap dimuat.
  }
  if (!periodId.value) await load();
});
</script>

<template>
  <div class="dj-page dx-fade-in">
    <div class="dj-top">
      <div>
        <h1 class="dj-title">Daftar Jurnal</h1>
        <p class="dj-subtitle">Semua jurnal yang tercatat otomatis dari transaksi. Tidak perlu diisi manual.</p>
      </div>
      <router-link v-if="isCloser" to="/laporan/siklus-akuntansi" class="pill-btn-soft">Buat jurnal koreksi</router-link>
    </div>

    <StepHint :step="1" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <section class="dj-card">
      <div class="dj-filters">
        <select v-model="periodId" class="form-input" aria-label="Bulan">
          <option value="">Semua bulan</option>
          <option v-for="p in monthOptions" :key="p.id" :value="p.id">{{ monthLabel(p) }}</option>
        </select>
        <select v-model="unitId" class="form-input" aria-label="Unit">
          <option value="">Semua unit</option>
          <option v-for="u in units" :key="u.id" :value="u.id">{{ $unit(u) }}</option>
        </select>
        <select v-model="source" class="form-input" aria-label="Sumber">
          <option value="">Semua sumber</option>
          <option v-for="s in sources" :key="s" :value="s">{{ sourceLabel(s) }}</option>
        </select>
        <input v-model="search" class="form-input dj-search" placeholder="Cari nomor jurnal, dokumen, atau keterangan" aria-label="Cari" />
      </div>

      <p v-if="!loading" class="dj-count">{{ filtered.length }} jurnal · total {{ formatRupiah(total) }}</p>

      <div v-if="loading" class="dx-skel" style="height: 220px; border-radius: 10px"></div>
      <div v-else-if="!filtered.length" class="dj-empty">
        Belum ada jurnal di bulan ini. Jurnal muncul sendiri saat Bendahara membayar vendor, menyetor pajak, atau saat penerimaan dicatat.
      </div>
      <div v-else class="dj-table-wrap">
        <table class="dj-table">
          <thead>
            <tr>
              <th class="date">Tanggal</th>
              <th>Sumber</th>
              <th>Keterangan</th>
              <th>Unit</th>
              <th class="num">Jumlah</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="j in shown" :key="j.id">
              <tr class="row" :class="{ open: openId === j.id }" @click="openId = openId === j.id ? '' : j.id">
                <td class="date">{{ fmtDate(j.entryDate) }}</td>
                <td>
                  <strong>{{ sourceLabel(j.sourceType) }}</strong>
                  <span class="sub">{{ j.sourceDocNumber || j.journalNumber }}</span>
                </td>
                <td class="desc">{{ j.description }}</td>
                <td>{{ j.businessUnit ? $unit(j.businessUnit) : '-' }}</td>
                <td class="num">{{ acc(j.totalDebit) }}</td>
                <td><span class="chip" :class="STATUS[j.status]?.cls">{{ STATUS[j.status]?.label ?? j.status }}</span></td>
              </tr>
              <tr v-if="openId === j.id" class="lines">
                <td></td>
                <td colspan="5">
                  <div class="lines-meta">{{ j.journalNumber }} · dicatat oleh {{ j.createdByName }}</div>
                  <table class="inner">
                    <thead><tr><th>Akun</th><th class="num">Debit</th><th class="num">Kredit</th></tr></thead>
                    <tbody>
                      <tr v-for="l in j.lines" :key="l.id">
                        <td :class="{ indent: l.credit > 0 }">{{ l.accountCode }} · {{ l.account?.name ?? l.description }}</td>
                        <td class="num">{{ acc(l.debit) }}</td>
                        <td class="num">{{ acc(l.credit) }}</td>
                      </tr>
                    </tbody>
                  </table>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
        <button v-if="filtered.length > shown.length" type="button" class="pill-btn-soft dj-more" @click="limit += 50">Tampilkan {{ Math.min(50, filtered.length - shown.length) }} lagi</button>
      </div>
    </section>
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.dj-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; padding-bottom: 28px; }
.dj-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.dj-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; color: #111827; letter-spacing: -0.025em; }
.dj-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; }
.dj-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px 20px; display: flex; flex-direction: column; gap: 12px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.dj-filters { display: flex; gap: 8px; flex-wrap: wrap; }
.form-input { height: 36px; padding: 0 10px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 13.5px; color: #111827; background: #fff; outline: none; width: 200px; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.dj-search { flex: 1; min-width: 240px; }
.dj-count { margin: 0; font-size: 12.5px; color: #6b7280; }
.dj-empty { padding: 32px; text-align: center; font-size: 13.5px; color: #6b7280; max-width: 620px; margin: 0 auto; line-height: 1.5; }
.dj-table-wrap { overflow-x: auto; }
.dj-table { width: 100%; border-collapse: collapse; font-size: 13.5px; color: #111827; }
.dj-table th { padding: 8px 12px; font-size: 12px; font-weight: 500; color: #6b7280; text-align: left; border-bottom: 1px solid #e5e7eb; background: #f9fafb; white-space: nowrap; }
.dj-table td { padding: 9px 12px; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
.dj-table .date { width: 110px; white-space: nowrap; }
.dj-table .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.dj-table .desc { color: #374151; min-width: 260px; }
.dj-table strong { display: block; font-weight: 500; }
.dj-table .sub { font-size: 12px; color: #6b7280; }
.row { cursor: pointer; }
.row:hover td, .row.open td { background: #f5f8fc; }
.chip { font-size: 12px; padding: 2px 8px; border-radius: 999px; white-space: nowrap; }
.chip.ok { background: #ecfdf5; color: #047857; }
.chip.muted { background: #f3f4f6; color: #6b7280; }
.chip.warn { background: #fffbeb; color: #b45309; }
.lines td { background: #fafcff; }
.lines-meta { font-size: 12px; color: #6b7280; margin-bottom: 6px; }
.inner { width: 100%; max-width: 720px; border-collapse: collapse; font-size: 13px; }
.inner th { background: none; border-bottom: 1px solid #e5e7eb; padding: 4px 0; }
.inner td { padding: 4px 0; border-bottom: 1px dashed #eef0f3; background: none; }
.inner .num { width: 140px; }
.inner .indent { padding-left: 24px; }
.dj-more { margin: 12px auto 0; display: block; }
</style>
