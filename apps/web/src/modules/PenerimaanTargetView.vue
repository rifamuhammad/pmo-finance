<script setup lang="ts">
/**
 * Target Pendapatan (FIN-29, lanjutan upload RAB).
 * GM PMO mengisi target lewat upload Excel: satu baris per rincian, terikat ke layanan dan akun COA.
 * Target Eksternal unit per bulan = jumlah rincian. Bulan berjalan dan bulan lalu terkunci.
 * Data: GET /revenue/targets?year= (ringkasan per unit), GET /revenue/targets/details?year= (rincian per Akun COA),
 * POST /revenue/targets/upload/preview lalu /upload, GET /revenue/targets/template.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { apiFetch, downloadApiBlob } from '../services/api';
import { useAuthStore } from '../stores/auth';
import { formatRupiah } from '../utils/format';
import TargetCoaTree, { type TreeUnit } from '../components/TargetCoaTree.vue';

interface MonthTarget { month: number; eksternal: number; internalUt: number; total: number; locked: boolean }
interface UnitTarget {
  id: string; code: string; name: string; months: MonthTarget[];
  totalEksternal: number; totalInternalUt: number; total: number; updatedAt: string | null;
}
interface TargetYear { year: number; currentPeriod: string; units: UnitTarget[]; totals: { eksternal: number; internalUt: number; total: number } }
interface Details { year: number; units: TreeUnit[]; totals: { annualTarget: number; months: number[] } }
interface Issue { row: number | null; message: string }
interface Preview {
  year: number; lockedMonths: number[]; rowCount: number; validCount: number; errors: Issue[]; warnings: Issue[]; canSave: boolean;
  totals: { annualTarget: number; months: number[] }; units: TreeUnit[]; fileName: string | null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

const auth = useAuthStore();
const canUpload = computed(() => auth.hasPermission('revenuetarget:create'));

const thisYear = new Date().getFullYear();
const year = ref(thisYear + (new Date().getMonth() === 11 ? 1 : 0));
const yearOptions = computed(() => Array.from({ length: 5 }, (_, i) => thisYear - 1 + i));

const data = ref<TargetYear | null>(null);
const details = ref<Details | null>(null);
const loading = ref(false);
const errorMsg = ref('');
const okMsg = ref('');

const fileInput = ref<HTMLInputElement | null>(null);
const fileName = ref('');
const fileBase64 = ref('');
const preview = ref<Preview | null>(null);
const checking = ref(false);
const saving = ref(false);
const downloading = ref(false);

const showInternal = computed(() => (data.value?.totals.internalUt ?? 0) > 0);
const detailByUnit = computed(() => new Map((details.value?.units ?? []).map((u) => [u.id, u])));
const lockedCount = computed(() => data.value?.units[0]?.months.filter((m) => m.locked).length ?? 0);

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const [t, d] = await Promise.all([
      apiFetch<TargetYear>(`/revenue/targets?year=${year.value}`),
      apiFetch<Details>(`/revenue/targets/details?year=${year.value}`),
    ]);
    data.value = t.data;
    details.value = d.data;
  } catch (err: any) {
    data.value = null;
    details.value = null;
    errorMsg.value = err.message || 'Gagal memuat target pendapatan.';
  } finally {
    loading.value = false;
  }
}

async function downloadTemplate() {
  downloading.value = true;
  errorMsg.value = '';
  try {
    await downloadApiBlob(`/revenue/targets/template?year=${year.value}`, `Template Target Pendapatan ${year.value}.xlsx`);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengunduh template.';
  } finally {
    downloading.value = false;
  }
}

function pickFile() {
  fileInput.value?.click();
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('File tidak bisa dibaca.'));
    reader.readAsDataURL(file);
  });
}

async function onFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  errorMsg.value = '';
  okMsg.value = '';
  preview.value = null;
  if (!/\.xlsx$/i.test(file.name)) {
    errorMsg.value = 'Gunakan file Excel .xlsx dari template Target Pendapatan.';
    return;
  }
  if (file.size > 3 * 1024 * 1024) {
    errorMsg.value = 'File terlalu besar, maksimal 3 MB.';
    return;
  }
  checking.value = true;
  try {
    fileName.value = file.name;
    fileBase64.value = await readAsBase64(file);
    const res = await apiFetch<Preview>('/revenue/targets/upload/preview', {
      method: 'POST',
      body: JSON.stringify({ fileBase64: fileBase64.value, fileName: file.name, year: year.value }),
    });
    preview.value = res.data;
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal membaca file.';
  } finally {
    checking.value = false;
  }
}

function cancelPreview() {
  preview.value = null;
  fileBase64.value = '';
  fileName.value = '';
}

async function saveUpload() {
  if (!preview.value?.canSave) return;
  saving.value = true;
  errorMsg.value = '';
  try {
    const res = await apiFetch<{ year: number; units: Array<{ code: string; itemCount: number; annualTarget: number }> }>('/revenue/targets/upload', {
      method: 'POST',
      body: JSON.stringify({ fileBase64: fileBase64.value, fileName: fileName.value, year: year.value }),
    });
    const savedYear = res.data.year;
    okMsg.value = `Target ${savedYear} tersimpan dari ${fileName.value}: ${res.data.units.map((u) => `${u.code.replace(/^BU-/, 'PMO-')} ${u.itemCount} rincian`).join(', ')}.`;
    cancelPreview();
    if (year.value !== savedYear) year.value = savedYear;
    else await load();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal menyimpan target.';
  } finally {
    saving.value = false;
  }
}

const money = (n: number) => (n ? formatRupiah(n) : '-');
const short = (n: number) => (n ? n.toLocaleString('id-ID') : '-');
const fmtDate = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '');

watch(year, load);
onMounted(load);
</script>

<template>
  <div class="tg-page">
    <header class="tg-head">
      <div>
        <h1 class="tg-title">Target Pendapatan</h1>
        <p class="tg-sub">
          Target diisi GM PMO lewat upload Excel RAB, satu baris per rincian layanan. Akun COA mengikuti master Tarif Layanan.
          Target bulan yang sudah berjalan tidak bisa diubah.
        </p>
      </div>
      <div class="tg-tools">
        <label class="tg-field">
          <span>Tahun</span>
          <select v-model.number="year" class="input">
            <option v-for="y in yearOptions" :key="y" :value="y">{{ y }}</option>
          </select>
        </label>
        <template v-if="canUpload">
          <button type="button" class="btn" :disabled="downloading" @click="downloadTemplate">
            {{ downloading ? 'Mengunduh...' : 'Unduh Template' }}
          </button>
          <button type="button" class="btn btn-primary" :disabled="checking || saving" @click="pickFile">
            {{ checking ? 'Membaca file...' : 'Upload Excel' }}
          </button>
          <input ref="fileInput" type="file" accept=".xlsx" hidden @change="onFile" />
        </template>
      </div>
    </header>

    <div v-if="errorMsg" class="tg-alert" role="alert">{{ errorMsg }}</div>
    <div v-if="okMsg" class="tg-ok" role="status">{{ okMsg }}</div>

    <!-- Pratinjau upload -->
    <section v-if="preview" class="tg-preview">
      <div class="tg-preview-head">
        <div>
          <h2 class="tg-h2">Pratinjau upload · {{ preview.fileName }}</h2>
          <p class="tg-muted">
            Tahun {{ preview.year }} · {{ preview.rowCount }} baris dibaca · {{ preview.validCount }} rincian valid ·
            total <strong>{{ money(preview.totals.annualTarget) }}</strong>
            <template v-if="preview.lockedMonths.length && preview.lockedMonths.length < 12">
              · bulan {{ preview.lockedMonths.map((m) => MONTHS[m - 1]).join(', ') }} terkunci
            </template>
          </p>
        </div>
        <div class="tg-actions">
          <button type="button" class="btn" :disabled="saving" @click="cancelPreview">Batal</button>
          <button type="button" class="btn btn-primary" :disabled="saving || !preview.canSave" @click="saveUpload">
            {{ saving ? 'Menyimpan...' : 'Simpan Target' }}
          </button>
        </div>
      </div>

      <div v-if="preview.errors.length" class="tg-issues tg-issues-err">
        <strong>{{ preview.errors.length }} kesalahan, perbaiki di Excel lalu upload lagi:</strong>
        <ul>
          <li v-for="(e, i) in preview.errors" :key="i"><span v-if="e.row" class="tg-rowtag">Baris {{ e.row }}</span> {{ e.message }}</li>
        </ul>
      </div>
      <div v-if="preview.warnings.length" class="tg-issues tg-issues-warn">
        <strong>Perhatian:</strong>
        <ul>
          <li v-for="(w, i) in preview.warnings" :key="i"><span v-if="w.row" class="tg-rowtag">Baris {{ w.row }}</span> {{ w.message }}</li>
        </ul>
      </div>

      <TargetCoaTree v-if="preview.units.length" :units="preview.units" :totals="preview.totals" show-row-number />
    </section>

    <div v-if="loading" class="tg-muted">Memuat target...</div>
    <template v-else-if="data">
      <h2 class="tg-h2">Ringkasan tahun {{ data.year }}</h2>
      <p v-if="lockedCount === 12" class="tg-muted">Semua bulan di tahun {{ data.year }} sudah berjalan. Target tidak bisa diubah lagi.</p>
      <div class="tg-table-wrap">
        <table class="tg-table">
          <thead>
            <tr>
              <th>Unit</th>
              <th class="tg-num">Target Eksternal</th>
              <th v-if="showInternal" class="tg-num">Internal UT</th>
              <th class="tg-num">Rincian</th>
              <th>Upload terakhir</th>
              <th v-for="m in MONTHS" :key="m" class="tg-num tg-m">{{ m }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="u in data.units" :key="u.id">
              <td>{{ u.code.replace(/^BU-/, 'PMO-') }} · {{ u.name }}</td>
              <td class="tg-num"><strong>{{ money(u.totalEksternal) }}</strong></td>
              <td v-if="showInternal" class="tg-num">{{ money(u.totalInternalUt) }}</td>
              <td class="tg-num">{{ detailByUnit.get(u.id)?.itemCount ?? 0 }}</td>
              <td class="tg-muted">
                <template v-if="detailByUnit.get(u.id)?.lastUpload">
                  {{ fmtDate(detailByUnit.get(u.id)!.lastUpload!.at) }}
                  <div class="tg-file">{{ detailByUnit.get(u.id)!.lastUpload!.fileName }}</div>
                </template>
                <template v-else>{{ u.total ? 'Diisi manual' : 'Belum ada' }}</template>
              </td>
              <td v-for="m in u.months" :key="m.month" class="tg-num tg-m" :class="{ 'tg-locked': m.locked }" :title="m.locked ? 'Terkunci' : ''">
                {{ short(m.eksternal) }}
              </td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <th>Total</th>
              <th class="tg-num">{{ money(data.totals.eksternal) }}</th>
              <th v-if="showInternal" class="tg-num">{{ money(data.totals.internalUt) }}</th>
              <th></th>
              <th></th>
              <th v-for="(_, i) in MONTHS" :key="i" class="tg-num tg-m">{{ short(data.units.reduce((s, u) => s + u.months[i].eksternal, 0)) }}</th>
            </tr>
          </tfoot>
        </table>
      </div>
      <p class="tg-legend"><span class="tg-swatch"></span> Bulan terkunci (sudah berjalan atau lewat)</p>

      <h2 class="tg-h2">Rincian per Akun COA</h2>
      <TargetCoaTree v-if="details && details.units.length" :units="details.units" :totals="details.totals" />
      <div v-else class="tg-empty">
        Belum ada rincian target tahun {{ year }}.
        <template v-if="canUpload"> Unduh template, isi rincian per layanan, lalu upload.</template>
      </div>
    </template>
  </div>
</template>

<style scoped>
.tg-page { display: flex; flex-direction: column; gap: 14px; padding: 4px 0 24px; }
.tg-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; }
.tg-title { margin: 0; font-size: 1.35rem; }
.tg-sub { margin: 4px 0 0; color: #64748b; font-size: 0.9rem; max-width: 760px; }
.tg-tools { display: flex; align-items: flex-end; gap: 8px; flex-wrap: wrap; }
.tg-field { display: flex; flex-direction: column; gap: 4px; font-size: 0.8rem; color: #475569; min-width: 110px; }
.tg-alert { padding: 10px 12px; border-radius: 8px; background: #fdecec; color: #9b1c1c; font-size: 0.88rem; }
.tg-ok { padding: 10px 12px; border-radius: 8px; background: #e8f6ee; color: #14532d; font-size: 0.88rem; }
.tg-h2 { margin: 8px 0 0; font-size: 1rem; }
.tg-actions { display: flex; gap: 8px; }
.tg-preview { display: flex; flex-direction: column; gap: 10px; padding: 14px; border: 1px solid #c7d7f5; border-radius: 12px; background: #f8fbff; }
.tg-preview-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
.tg-preview-head .tg-h2 { margin: 0; }
.tg-issues { padding: 10px 12px; border-radius: 8px; font-size: 0.85rem; }
.tg-issues ul { margin: 6px 0 0; padding-left: 18px; max-height: 220px; overflow-y: auto; }
.tg-issues li { margin: 2px 0; }
.tg-issues-err { background: #fdecec; color: #9b1c1c; }
.tg-issues-warn { background: #fff7e6; color: #8a5a00; }
.tg-rowtag { display: inline-block; font-size: 0.75rem; font-weight: 600; padding: 0 6px; border-radius: 4px; background: rgba(0, 0, 0, 0.06); }
.tg-table-wrap { overflow-x: auto; border: 1px solid #e2e8f0; border-radius: 10px; background: #fff; }
.tg-table { width: 100%; border-collapse: collapse; font-size: 0.84rem; }
.tg-table th, .tg-table td { padding: 8px 10px; border-bottom: 1px solid #f1f5f9; text-align: left; white-space: nowrap; }
.tg-table thead th { background: #f8fafc; color: #475569; font-weight: 600; }
.tg-table tfoot th { background: #f8fafc; }
.tg-num { text-align: right !important; font-variant-numeric: tabular-nums; }
.tg-m { min-width: 90px; }
.tg-locked { background: #f1f5f9; color: #64748b; }
.tg-file { font-size: 0.74rem; color: #94a3b8; max-width: 220px; overflow: hidden; text-overflow: ellipsis; }
.tg-legend { margin: -6px 0 0; font-size: 0.76rem; color: #64748b; display: flex; align-items: center; gap: 6px; }
.tg-swatch { width: 12px; height: 12px; border-radius: 3px; background: #f1f5f9; border: 1px solid #e2e8f0; }
.tg-muted { color: #64748b; font-size: 0.86rem; margin: 2px 0 0; }
.tg-empty { padding: 18px; border: 1px dashed #cbd5e1; border-radius: 10px; color: #64748b; font-size: 0.88rem; text-align: center; background: #fff; }
</style>
