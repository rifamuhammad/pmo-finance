<script setup lang="ts">
/**
 * Target Pendapatan (FIN-29, lanjutan upload RAB).
 * GM PMO mengisi target lewat upload Excel: satu baris per rincian, terikat ke layanan dan akun COA.
 * Target unit per bulan = jumlah rincian, satu angka (tidak dipisah Eksternal dan Internal UT). Bulan berjalan dan bulan lalu terkunci.
 * Data: GET /revenue/targets?year= (ringkasan per unit), GET /revenue/targets/details?year= (rincian per Akun COA),
 * POST /revenue/targets/upload/preview lalu /upload, GET /revenue/targets/template.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { apiFetch, downloadApiBlob } from '../services/api';
import { useAuthStore } from '../stores/auth';
import { formatRupiah, formatRupiahCompact } from '../utils/format';
import TargetCoaTree, { type TreeUnit } from '../components/TargetCoaTree.vue';
import DxIcon from '../components/DxIcon.vue';
import { unitLook, QUARTERS } from '../utils/revenueUnits';
import { unitName } from '../utils/unitName';

interface MonthTarget { month: number; total: number; locked: boolean }
interface UnitTarget {
  id: string; code: string; name: string; months: MonthTarget[];
  total: number; updatedAt: string | null;
}
interface TargetYear { year: number; currentPeriod: string; units: UnitTarget[]; totals: { total: number } }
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
    okMsg.value = `Target ${savedYear} tersimpan dari ${fileName.value}: ${res.data.units.map((u) => `${unitName(u.code)} ${u.itemCount} rincian`).join(', ')}.`;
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
/** Filter triwulan ringkasan: tahun berjalan mulai dari triwulan sekarang, tahun lain dari Tw I. */
const quarter = ref(1);
watch(year, (y) => { quarter.value = y === thisYear ? Math.floor(new Date().getMonth() / 3) + 1 : 1; }, { immediate: true });
const qMonths = computed(() => QUARTERS[quarter.value - 1].months);
const unitsWithTarget = computed(() => (data.value?.units ?? []).filter((u) => u.total > 0).length);
const totalItems = computed(() => details.value?.units.reduce((s, u) => s + u.itemCount, 0) ?? 0);
const quarterTotal = (u: UnitTarget) => qMonths.value.reduce((s, m) => s + (u.months[m - 1]?.total ?? 0), 0);
const grandQuarter = computed(() => (data.value?.units ?? []).reduce((s, u) => s + quarterTotal(u), 0));
const monthCol = (m: number) => (data.value?.units ?? []).reduce((s, u) => s + (u.months[m - 1]?.total ?? 0), 0);

const fmtDate = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '');

watch(year, load);
onMounted(load);
</script>

<template>
  <div class="tg-page dx-fade-in">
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
      <section class="kpi-metric-row dx-stagger" aria-label="Ringkasan target">
        <article class="dropx-kpi-card kpi-grad-navy">
          <div class="kpi-top-row"><span class="kpi-label">Target Setahun {{ data.year }}</span><span class="kpi-icon-box"><DxIcon name="target" /></span></div>
          <strong class="kpi-value" :title="formatRupiah(data.totals.total)">{{ formatRupiahCompact(data.totals.total) }}</strong>
          <span class="kpi-foot">{{ money(data.totals.total) }}</span>
        </article>
        <article class="dropx-kpi-card kpi-grad-ocean">
          <div class="kpi-top-row"><span class="kpi-label">Target {{ QUARTERS[quarter - 1].label }}</span><span class="kpi-icon-box"><DxIcon name="calendar" /></span></div>
          <strong class="kpi-value" :title="formatRupiah(grandQuarter)">{{ formatRupiahCompact(grandQuarter) }}</strong>
          <span class="kpi-foot">{{ qMonths.map((m) => MONTHS[m - 1]).join(', ') }} {{ data.year }}</span>
        </article>
        <article class="dropx-kpi-card kpi-grad-emerald">
          <div class="kpi-top-row"><span class="kpi-label">Unit Sudah Ada Target</span><span class="kpi-icon-box"><DxIcon name="check" /></span></div>
          <strong class="kpi-value">{{ unitsWithTarget }} / {{ data.units.length }}</strong>
          <span class="kpi-foot"><strong>{{ totalItems }}</strong> rincian layanan dari upload RAB</span>
        </article>
        <article class="dropx-kpi-card kpi-grad-amber">
          <div class="kpi-top-row"><span class="kpi-label">Bulan Terkunci</span><span class="kpi-icon-box"><DxIcon name="lock" /></span></div>
          <strong class="kpi-value">{{ lockedCount }} / 12</strong>
          <span class="kpi-foot">{{ lockedCount === 12 ? 'Semua bulan sudah berjalan' : 'Bulan berjalan dan yang lewat tidak bisa diubah' }}</span>
        </article>
      </section>

      <section class="dx-card">
        <div class="dx-card-head">
          <h2 class="dx-card-title"><DxIcon name="chart" /> Ringkasan per Unit · {{ data.year }}</h2>
          <div class="tg-seg" role="group" aria-label="Triwulan">
            <button v-for="q in QUARTERS" :key="q.q" type="button" :class="{ on: quarter === q.q }" @click="quarter = q.q">{{ q.label }}</button>
          </div>
        </div>
        <p class="dx-card-sub">Pilih triwulan untuk melihat target per bulannya. Ikon gembok = bulan sudah terkunci.</p>
        <div class="dx-card-body">
          <table class="tg-table">
            <colgroup><col class="c-unit" /><col /><col v-for="m in qMonths" :key="m" /><col /><col class="c-up" /></colgroup>
            <thead>
              <tr>
                <th>Unit</th>
                <th class="tg-num">Target Setahun</th>
                <th v-for="m in qMonths" :key="m" class="tg-num">{{ MONTHS[m - 1] }}</th>
                <th class="tg-num">Total {{ QUARTERS[quarter - 1].label }}</th>
                <th>Upload terakhir</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="u in data.units" :key="u.id">
                <td>
                  <div class="tg-unit">
                    <span class="tg-unit-ico" :style="{ background: unitLook(u.code).bg, color: unitLook(u.code).color }"><DxIcon :name="unitLook(u.code).icon" :size="17" /></span>
                    <div class="tg-unit-txt">
                      <strong>{{ $unit(u) }}</strong>
                      <small>{{ u.name }}</small>
                    </div>
                  </div>
                </td>
                <td class="tg-num">
                  <strong :title="formatRupiah(u.total)">{{ formatRupiahCompact(u.total) }}</strong>
                </td>
                <td v-for="m in qMonths" :key="m" class="tg-num" :class="{ 'tg-locked': u.months[m - 1].locked }" :title="(u.months[m - 1].locked ? 'Terkunci · ' : '') + formatRupiah(u.months[m - 1].total)">
                  <DxIcon v-if="u.months[m - 1].locked" name="lock" :size="11" class="tg-lock-ico" />{{ formatRupiahCompact(u.months[m - 1].total) }}
                </td>
                <td class="tg-num"><strong :title="formatRupiah(quarterTotal(u))">{{ formatRupiahCompact(quarterTotal(u)) }}</strong></td>
                <td class="tg-up">
                  <template v-if="detailByUnit.get(u.id)?.lastUpload">
                    {{ fmtDate(detailByUnit.get(u.id)!.lastUpload!.at) }}
                    <div class="tg-file" :title="detailByUnit.get(u.id)!.lastUpload!.fileName || ''">{{ detailByUnit.get(u.id)!.lastUpload!.fileName }}</div>
                  </template>
                  <span v-else class="tg-badge" :class="u.total ? 'blue' : 'gray'">{{ u.total ? 'Diisi manual' : 'Belum ada' }}</span>
                </td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <th>Total</th>
                <th class="tg-num" :title="formatRupiah(data.totals.total)">{{ formatRupiahCompact(data.totals.total) }}</th>
                <th v-for="m in qMonths" :key="m" class="tg-num" :title="formatRupiah(monthCol(m))">{{ formatRupiahCompact(monthCol(m)) }}</th>
                <th class="tg-num" :title="formatRupiah(grandQuarter)">{{ formatRupiahCompact(grandQuarter) }}</th>
                <th></th>
              </tr>
            </tfoot>
          </table>
        </div>
      </section>

      <section class="dx-card">
        <div class="dx-card-head">
          <h2 class="dx-card-title"><DxIcon name="layers" /> Rincian per Akun COA</h2>
        </div>
        <p class="dx-card-sub">Pilih unit dan triwulan. Klik akun atau layanan untuk membuka rincian, harga satuan, dan target per bulannya.</p>
        <div class="dx-card-body">
          <TargetCoaTree v-if="details && details.units.length" :units="details.units" :totals="details.totals" :quarter="quarter" />
          <div v-else class="tg-empty">
            Belum ada rincian target tahun {{ year }}.
            <template v-if="canUpload"> Unduh template, isi rincian per layanan, lalu upload.</template>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped src="../assets/dropx-kit.css"></style>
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
.tg-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 13px; }
.tg-table .c-unit { width: 26%; }
.tg-table .c-up { width: 17%; }
.tg-table th, .tg-table td { padding: 10px 10px; border-bottom: 1px solid #f3f4f6; text-align: left; vertical-align: middle; overflow-wrap: anywhere; }
.tg-table thead th { background: #fafafa; color: #6b7280; font-weight: 500; font-size: 12px; }
.tg-table tfoot th { background: #f8fafc; color: #111827; font-weight: 600; border-top: 1px solid #e5e7eb; }
.tg-num { text-align: right !important; font-variant-numeric: tabular-nums; }
.tg-locked { color: #9ca3af; }
.tg-lock-ico { margin-right: 4px; vertical-align: -1px; }
.tg-seg { display: inline-flex; gap: 4px; padding: 4px; background: #f3f4f6; border-radius: 9px; }
.tg-seg button { height: 28px; padding: 0 12px; border: none; border-radius: 7px; background: transparent; color: #4b5563; font: 500 12.5px inherit; cursor: pointer; }
.tg-seg button.on { background: #fff; color: #0b2144; font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }
.tg-unit { display: flex; align-items: center; gap: 10px; min-width: 0; }
.tg-unit-ico { width: 34px; height: 34px; border-radius: 9px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
.tg-unit-txt { display: flex; flex-direction: column; min-width: 0; line-height: 1.25; }
.tg-unit-txt strong { font-size: 13px; font-weight: 600; }
.tg-unit-txt small { font-size: 11.5px; color: #6b7280; }
.tg-up { font-size: 12px; color: #4b5563; }
.tg-badge { display: inline-flex; padding: 2px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 500; }
.tg-badge.blue { background: #eff6ff; color: #034693; }
.tg-badge.gray { background: #f3f4f6; color: #6b7280; }
.tg-file { font-size: 0.74rem; color: #94a3b8; max-width: 220px; overflow: hidden; text-overflow: ellipsis; }
.tg-muted { color: #64748b; font-size: 0.86rem; margin: 2px 0 0; }
.tg-empty { padding: 18px; border: 1px dashed #cbd5e1; border-radius: 10px; color: #64748b; font-size: 0.88rem; text-align: center; background: #fff; }
</style>
