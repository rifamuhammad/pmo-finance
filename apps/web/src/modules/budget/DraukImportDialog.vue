<script setup lang="ts">
/**
 * FIN-24 Impor DRAUK. Bendahara mengisi pagu tiap unit dari file Excel DRAUK.
 * File diunggah lewat tarik-lepas atau pilih file, lalu diperiksa server (pratinjau) sebelum disimpan.
 * Template berformat RKATU (40 kolom e-Budgeting, ditambah Unit PMO dan Prognosis Januari sampai Desember) bisa diunduh
 * dari dialog ini. File RKATU dari e-Budgeting dan format Tabel Semula-Menjadi lama tetap diterima.
 * Pagu adalah rencana setahun, bukan uang yang dibagi ke unit (itu Alokasi Dana).
 */
import { ref, computed, watch } from 'vue';
import { api, ApiClientError, downloadApiBlob } from '../../services/api';
import { formatRupiah } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';
import AlertBanner from '../../components/AlertBanner.vue';

const props = defineProps<{ open: boolean; master: { businessUnits: { id: string; code: string; name: string }[] }; year?: number }>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'imported', message: string, year: number): void }>();

/** Sama dengan batas di server (DRAUK_MAX_FILE_BYTES). */
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const TW = ['TW I', 'TW II', 'TW III', 'TW IV'];

interface PreviewUnit {
  businessUnitId: string;
  code: string;
  name: string;
  lineCount: number;
  pagu: number;
  triwulan: number[] | null;
  zeroPaguLines: number;
  missingCoaLines: number;
  existingDocNumber: string | null;
  existingInUse: boolean;
  lines: { rowNumber: number; kodeSubKegiatan: string; subActivity: string; description: string; accountCode: string; accountName: string; pagu: number }[];
}
interface Preview {
  fileName: string | null;
  fiscalYear: number;
  /** Tahun yang tertulis di nama file, kalau ada. */
  fileYear: number | null;
  sheetName: string;
  format: 'TEMPLATE' | 'SEMULA_MENJADI';
  hasUnitColumn: boolean;
  /** Ekspor RKATU mentah: unit dibaca dari Sub Kegiatan "PMO UTama ...", baris unit UT lain dilewati. */
  unitFromSubKegiatan: boolean;
  skippedRows: number;
  hasTriwulan: boolean;
  periodReady: boolean;
  totalLines: number;
  totalPagu: number;
  totalTriwulan: number[] | null;
  units: PreviewUnit[];
  errors: { rowNumber: number; column: string | null; message: string }[];
  errorCount: number;
}
const importOpen = ref(false);
const importYear = ref(new Date().getFullYear());
const importUnitId = ref('');
const importFile = ref<{ name: string; size: number; base64: string } | null>(null);
const preview = ref<Preview | null>(null);
const importError = ref('');
const importBusy = ref(false);
const templateBusy = ref(false);
const dragOver = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);

const expanded = ref<Set<string>>(new Set());
function toggleUnit(id: string) {
  const next = new Set(expanded.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expanded.value = next;
}
/** Sub kegiatan berurutan, tiap sub kegiatan dengan pos-posnya. */
function groupBySub(lines: PreviewUnit['lines']) {
  const groups: { key: string; kode: string; name: string; total: number; lines: PreviewUnit['lines'] }[] = [];
  for (const l of lines) {
    const key = `${l.kodeSubKegiatan}|${l.subActivity}`;
    let g = groups.find((x) => x.key === key);
    if (!g) groups.push((g = { key, kode: l.kodeSubKegiatan, name: l.subActivity || 'Tanpa sub kegiatan', total: 0, lines: [] }));
    g.lines.push(l);
    g.total += l.pagu;
  }
  return groups;
}
/** Tahun di nama file, misalnya "RKATU 2027". Sama dengan aturan di server. */
function yearFromName(name: string): number | null {
  const m = name.match(/(?:^|[^0-9])(20[2-9][0-9])(?![0-9])/g);
  if (!m) return null;
  const years = [...new Set(m.map((x) => Number(x.replace(/[^0-9]/g, ''))))];
  return years.length === 1 ? years[0] : null;
}
const yearMismatch = computed(() => Boolean(preview.value?.fileYear && preview.value.fileYear !== preview.value.fiscalYear));

const needsUnit = computed(() => Boolean(preview.value && !preview.value.hasUnitColumn && !preview.value.unitFromSubKegiatan));
const blockedUnits = computed(() => (preview.value?.units ?? []).filter((u) => u.existingInUse));
const canImport = computed(
  () =>
    preview.value &&
    preview.value.errorCount === 0 &&
    preview.value.periodReady &&
    preview.value.units.length > 0 &&
    blockedUnits.value.length === 0
);
const fileSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function openImport(year?: number) {
  importYear.value = year ?? new Date().getFullYear();
  importUnitId.value = '';
  importFile.value = null;
  preview.value = null;
  importError.value = '';
  dragOver.value = false;
  importOpen.value = true;
}

function takeFile(f: File | undefined | null) {
  preview.value = null;
  importError.value = '';
  if (!f) return;
  if (!/\.xlsx$/i.test(f.name)) {
    importError.value = `"${f.name}" bukan file Excel .xlsx. Simpan ulang file sebagai Excel Workbook (.xlsx).`;
    return;
  }
  if (f.size > MAX_FILE_BYTES) {
    importError.value = `Ukuran file ${fileSize(f.size)}. Maksimal ${fileSize(MAX_FILE_BYTES)}.`;
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    importFile.value = { name: f.name, size: f.size, base64: String(reader.result) };
    // Tahun anggaran ikut tahun di nama file, supaya RKATU 2027 tidak tersimpan sebagai DRAUK tahun berjalan.
    const y = yearFromName(f.name);
    if (y) importYear.value = y;
    expanded.value = new Set();
    runPreview();
  };
  reader.onerror = () => {
    importError.value = 'File tidak bisa dibaca dari komputer. Coba pilih ulang.';
  };
  reader.readAsDataURL(f);
}
function onPick(e: Event) {
  const input = e.target as HTMLInputElement;
  takeFile(input.files?.[0]);
  input.value = '';
}
function onDrop(e: DragEvent) {
  dragOver.value = false;
  const files = e.dataTransfer?.files;
  if (files && files.length > 1) {
    importError.value = 'Tarik satu file saja.';
    return;
  }
  takeFile(files?.[0]);
}
function clearFile() {
  importFile.value = null;
  preview.value = null;
  importError.value = '';
}

async function downloadTemplate() {
  templateBusy.value = true;
  importError.value = '';
  try {
    await downloadApiBlob(`/budgets/drauk/template?fiscalYear=${Number(importYear.value)}`, `Template DRAUK ${importYear.value}.xlsx`);
  } catch (err) {
    importError.value = err instanceof Error ? err.message : 'Gagal mengunduh template.';
  } finally {
    templateBusy.value = false;
  }
}

const importBody = () => ({
  fileBase64: importFile.value!.base64,
  fileName: importFile.value!.name,
  fiscalYear: Number(importYear.value),
  businessUnitId: importUnitId.value || undefined,
});

async function runPreview() {
  if (!importFile.value) return;
  importBusy.value = true;
  importError.value = '';
  try {
    const res = await api.post<Preview>('/budgets/drauk/preview', importBody());
    preview.value = res.data ?? null;
  } catch (err) {
    preview.value = null;
    importError.value = err instanceof ApiClientError ? err.message : 'File tidak bisa dibaca.';
  } finally {
    importBusy.value = false;
  }
}

async function runImport() {
  importBusy.value = true;
  importError.value = '';
  try {
    const res = await api.post<{ documents: { docNumber: string }[] }>('/budgets/drauk/import', importBody());
    importOpen.value = false;
    emit('close');
    emit('imported', `DRAUK ${importYear.value} tersimpan: ${(res.data?.documents ?? []).map((d) => d.docNumber).join(', ')}.`, Number(importYear.value));
  } catch (err) {
    importError.value = err instanceof ApiClientError ? err.message : 'Gagal mengimpor DRAUK.';
  } finally {
    importBusy.value = false;
  }
}

function close() {
  importOpen.value = false;
  emit('close');
}

watch(
  () => props.open,
  (v) => {
    if (v) openImport(props.year);
    else importOpen.value = false;
  },
  { immediate: true }
);
</script>

<template>
    <ModalDialog :open="importOpen" title="Impor DRAUK" maxWidth="1280px" @close="close">
      <div class="modal-body">
        <AlertBanner v-if="importError" variant="danger" title="Gagal" :message="importError" @dismiss="importError = ''" />

        <div class="tpl-bar">
          <p class="hint-text">
            Template memakai kolom yang sama dengan ekspor RKATU e-Budgeting, ditambah kolom Unit PMO dan Prognosis Januari sampai
            Desember dalam rupiah. Prognosis TW dihitung otomatis dari bulannya. File RKATU langsung dari e-Budgeting juga bisa diunggah.
          </p>
          <button type="button" class="pill-btn-soft tpl-btn" :disabled="templateBusy" @click="downloadTemplate">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            {{ templateBusy ? 'Mengunduh...' : `Unduh Template ${importYear}` }}
          </button>
        </div>

        <div class="form-row-2">
          <div class="field">
            <label class="form-label" for="drauk-year">Tahun Anggaran</label>
            <input id="drauk-year" v-model.number="importYear" class="form-input" type="number" min="2020" max="2100" @change="runPreview" />
          </div>
          <div v-if="needsUnit" class="field">
            <label class="form-label" for="drauk-unit">Unit untuk file ini</label>
            <select id="drauk-unit" v-model="importUnitId" class="form-input" @change="runPreview">
              <option value="" disabled>Pilih unit</option>
              <option v-for="u in master.businessUnits" :key="u.id" :value="u.id">{{ u.name }}</option>
            </select>
            <span class="cell-sub">File ini tidak punya kolom Unit PMO, jadi semua posnya masuk ke unit yang dipilih.</span>
          </div>
        </div>

        <input ref="fileInput" class="sr-only" type="file" tabindex="-1" aria-hidden="true" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" @change="onPick" />
        <div
          v-if="!importFile"
          class="dropzone"
          :class="{ over: dragOver }"
          role="button"
          tabindex="0"
          aria-label="Tarik file Excel DRAUK ke sini atau klik untuk memilih file"
          @click="fileInput?.click()"
          @keydown.enter.prevent="fileInput?.click()"
          @keydown.space.prevent="fileInput?.click()"
          @dragenter.prevent="dragOver = true"
          @dragover.prevent="dragOver = true"
          @dragleave.prevent="dragOver = false"
          @drop.prevent="onDrop"
        >
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M12 18v-6"/><path d="M9 15l3-3 3 3"/></svg>
          <strong>{{ dragOver ? 'Lepaskan file di sini' : 'Tarik file Excel ke sini' }}</strong>
          <span>atau <u>klik untuk memilih file</u> · .xlsx, maksimal 3 MB</span>
        </div>
        <div v-else class="file-chip">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#047857" stroke-width="1.8" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M8 13l3 4"/><path d="M11 13l-3 4"/></svg>
          <div class="file-chip-text">
            <strong>{{ importFile.name }}</strong>
            <span class="cell-sub">{{ fileSize(importFile.size) }}<template v-if="preview"> · sheet {{ preview.sheetName }}</template></span>
          </div>
          <button type="button" class="link-btn" :disabled="importBusy" @click="clearFile">Ganti file</button>
        </div>

        <div v-if="importBusy" class="cell-sub">Memeriksa file...</div>
        <template v-if="preview && !importBusy">
          <div class="check-summary" :class="preview.errorCount ? 'bad' : 'ok'">
            <strong v-if="preview.errorCount">{{ preview.errorCount }} masalah ditemukan. Perbaiki di Excel lalu upload ulang.</strong>
            <strong v-else>File lolos pemeriksaan.</strong>
            <span>{{ preview.totalLines }} detil · total pagu {{ formatRupiah(preview.totalPagu) }}</span>
          </div>
          <p v-if="preview.unitFromSubKegiatan" class="cell-sub">
            File ekspor RKATU: unit dibaca dari Sub Kegiatan "PMO UTama ...".<template v-if="preview.skippedRows">
              {{ preview.skippedRows }} baris unit UT lain dilewati.</template>
          </p>

          <div v-if="preview.errorCount" class="err-box">
            <table class="clean-table compact">
              <thead>
                <tr>
                  <th class="col-row">Baris</th>
                  <th class="col-col">Kolom</th>
                  <th>Masalah</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(e, i) in preview.errors" :key="`${e.rowNumber}-${i}`">
                  <td class="col-row">{{ e.rowNumber }}</td>
                  <td class="col-col">{{ e.column ?? '-' }}</td>
                  <td>{{ e.message }}</td>
                </tr>
              </tbody>
            </table>
            <p v-if="preview.errorCount > preview.errors.length" class="cell-sub">
              Ditampilkan {{ preview.errors.length }} dari {{ preview.errorCount }} masalah.
            </p>
          </div>

          <p v-if="yearMismatch" class="alk-over-text">
            Nama file menyebut tahun {{ preview.fileYear }}, tetapi Tahun Anggaran yang dipilih {{ preview.fiscalYear }}. Pastikan tahunnya benar,
            karena block grant hanya bisa dibagi ke DRAUK tahun yang sama.
          </p>
          <p v-if="preview.units.length" class="cell-sub">Klik nama unit untuk melihat rincian pos, sub kegiatan, dan COA-nya.</p>
          <div class="table-scroll">
            <table v-if="preview.units.length" class="clean-table compact">
              <thead>
                <tr>
                  <th>Unit</th>
                  <th class="col-num">Detil</th>
                  <th class="col-num">Pagu</th>
                  <th v-for="t in TW" :key="t" class="col-num">{{ t }}</th>
                  <th>Perlu dicek</th>
                  <th>Dokumen</th>
                </tr>
              </thead>
              <tbody>
                <template v-for="u in preview.units" :key="u.businessUnitId">
                <tr class="unit-row" :class="{ open: expanded.has(u.businessUnitId) }">
                  <td>
                    <button type="button" class="unit-toggle" :aria-expanded="expanded.has(u.businessUnitId)" @click="toggleUnit(u.businessUnitId)">
                      <i class="pi" :class="expanded.has(u.businessUnitId) ? 'pi-chevron-down' : 'pi-chevron-right'"></i>
                      {{ u.name }}
                    </button>
                  </td>
                  <td class="col-num">{{ u.lineCount }}</td>
                  <td class="col-num">{{ formatRupiah(u.pagu) }}</td>
                  <td v-for="(t, i) in TW" :key="t" class="col-num">{{ u.triwulan ? formatRupiah(u.triwulan[i]) : '-' }}</td>
                  <td>
                    <span v-if="u.zeroPaguLines" class="warn-text">{{ u.zeroPaguLines }} pos tanpa harga</span>
                    <span v-if="u.zeroPaguLines && u.missingCoaLines"> · </span>
                    <span v-if="u.missingCoaLines" class="warn-text">{{ u.missingCoaLines }} pos tanpa COA</span>
                    <span v-if="!u.zeroPaguLines && !u.missingCoaLines" class="cell-sub">Lengkap</span>
                  </td>
                  <td>
                    <span v-if="u.existingInUse" class="warn-text">Sudah dipakai, ubah lewat Revisi</span>
                    <span v-else-if="u.existingDocNumber" class="cell-sub">Mengganti {{ u.existingDocNumber }}</span>
                    <span v-else class="cell-sub">Baru</span>
                  </td>
                </tr>
                <tr v-if="expanded.has(u.businessUnitId)" class="detail-row">
                  <td :colspan="5 + TW.length">
                    <table class="clean-table compact detail-table">
                      <thead>
                        <tr>
                          <th class="col-row">Baris</th>
                          <th>Detil</th>
                          <th>COA</th>
                          <th class="col-num">Pagu</th>
                        </tr>
                      </thead>
                      <tbody>
                        <template v-for="g in groupBySub(u.lines)" :key="g.key">
                          <tr class="sub-row">
                            <td colspan="3"><span v-if="g.kode" class="sub-code">{{ g.kode }}</span>{{ g.name }}</td>
                            <td class="col-num">{{ formatRupiah(g.total) }}</td>
                          </tr>
                          <tr v-for="l in g.lines" :key="l.rowNumber">
                            <td class="col-row">{{ l.rowNumber }}</td>
                            <td>{{ l.description }}</td>
                            <td>
                              <template v-if="l.accountCode"><span class="coa-code">{{ l.accountCode }}</span><span class="cell-sub">{{ l.accountName }}</span></template>
                              <span v-else class="warn-text">Belum ada COA</span>
                            </td>
                            <td class="col-num" :class="{ 'warn-text': !l.pagu }">{{ formatRupiah(l.pagu) }}</td>
                          </tr>
                        </template>
                      </tbody>
                    </table>
                  </td>
                </tr>
                </template>
                <tr v-if="preview.units.length > 1" class="total-row">
                  <td>Total</td>
                  <td class="col-num">{{ preview.totalLines }}</td>
                  <td class="col-num">{{ formatRupiah(preview.totalPagu) }}</td>
                  <td v-for="(t, i) in TW" :key="t" class="col-num">{{ preview.totalTriwulan ? formatRupiah(preview.totalTriwulan[i]) : '-' }}</td>
                  <td colspan="2"></td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="!preview.hasTriwulan" class="warn-text">
            File ini belum punya prognosis (kolom Prognosis Januari sampai Desember atau Prognosis TW I sampai IV). Pagu tetap bisa
            diimpor, tetapi rencana per triwulan kosong. Pakai template supaya prognosis ikut terisi.
          </p>
          <p v-if="!preview.periodReady" class="alk-over-text">Tahun buku FY-{{ preview.fiscalYear }} belum ada atau sudah ditutup.</p>
          <p v-if="blockedUnits.length" class="alk-over-text">
            DRAUK {{ blockedUnits.map((u) => u.name).join(', ') }} sudah dipakai untuk alokasi atau pengajuan, jadi tidak bisa diganti lewat impor.
          </p>
        </template>

        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" :disabled="importBusy" @click="close">Batal</button>
          <button type="button" class="pill-btn-navy" :disabled="importBusy || !canImport" @click="runImport">Impor DRAUK</button>
        </div>
      </div>
    </ModalDialog>
</template>

<style scoped>
.alk-card {
  background: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
.alk-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.alk-title { margin: 0; font-size: 16px; font-weight: 600; color: #111827; }
.alk-sub { margin: 2px 0 0; font-size: 13px; color: #6b7280; max-width: 680px; line-height: 1.45; }
.alk-empty { padding: 14px 0; font-size: 13.5px; color: #6b7280; }
.alk-empty a { color: #034693; font-weight: 500; }
.alk-list { display: flex; flex-direction: column; gap: 12px; }
.alk-item { border: 1px solid #eef0f3; border-radius: 10px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.alk-item-head { display: flex; align-items: center; gap: 20px; flex-wrap: wrap; }
.alk-id { min-width: 150px; }
.alk-figures { display: flex; gap: 28px; flex: 1; flex-wrap: wrap; }
.alk-figures > div, .alk-summary > div { display: flex; flex-direction: column; gap: 2px; }
.alk-figures strong, .alk-summary strong { font-size: 14px; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.text-done { color: #059669 !important; }
.alk-bar { height: 6px; border-radius: 999px; background: #eef2f7; overflow: hidden; }
.alk-bar span { display: block; height: 100%; background: #034693; border-radius: 999px; transition: width 200ms ease; }
.alk-none { margin: 0; }
.alk-warn { margin: 0; padding: 10px 12px; border-radius: 8px; background: #fffbeb; color: #92400e; font-size: 13px; }
.alk-toggle { align-self: flex-start; background: none; border: none; color: #034693; font-size: 13px; font-weight: 500; cursor: pointer; padding: 0; }

.clean-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.clean-table th { text-align: left; font-weight: 500; color: #6b7280; font-size: 12px; padding: 8px 10px; border-bottom: 1px solid #eef0f3; background: #fafbfc; }
.clean-table td { padding: 9px 10px; border-bottom: 1px solid #f3f4f6; color: #111827; vertical-align: middle; }
.clean-table .col-num { text-align: right; font-variant-numeric: tabular-nums; }
.alk-input-col { width: 200px; }
.mono-code { font-variant-numeric: tabular-nums; font-size: 13px; font-weight: 500; color: #034693; }
.cell-sub { font-size: 12px; color: #6b7280; }
.warn-text { font-size: 12px; color: #b45309; }
.hint-text { margin: 0; font-size: 13px; color: #4b5563; line-height: 1.5; }

.modal-body { display: flex; flex-direction: column; gap: 14px; }
.modal-footer { display: flex; justify-content: flex-end; gap: 8px; padding-top: 4px; }
.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.form-row-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.form-label { font-size: 13px; font-weight: 500; color: #374151; }
.form-input {
  height: 38px;
  padding: 0 10px;
  border: 1px solid #d1d5db;
  border-radius: 8px;
  font-size: 13.5px;
  color: #111827;
  background: #ffffff;
  outline: none;
  width: 100%;
}
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.file-input { padding: 6px 10px; }
.alk-notes { height: auto; padding: 8px 10px; resize: vertical; font-family: inherit; }
.alk-check { min-width: 170px; }
.alk-actions { display: flex; gap: 6px; margin-top: 6px; }
.tag { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 500; white-space: nowrap; }
.tone-warn { background: #fef3c7; color: #92400e; }
.tone-ok { background: #d1fae5; color: #065f46; }
.tone-bad { background: #fee2e2; color: #991b1b; }
.pill-btn-navy.small, .pill-btn-soft.small { height: 30px; padding: 0 12px; font-size: 12.5px; }
.link-btn { align-self: flex-start; background: none; border: none; color: #034693; font-size: 13px; font-weight: 500; cursor: pointer; padding: 0; }
.alk-summary { display: flex; gap: 28px; flex-wrap: wrap; padding: 12px 14px; border-radius: 10px; background: #f3f6fb; }
.alk-summary.over { background: #fef2f2; }
.alk-summary.over > div:last-child strong { color: #b91c1c; }
.alk-over-text { margin: 2px 0 0; font-size: 12px; color: #b91c1c; }
.alk-errors { padding: 10px 12px; border-radius: 8px; background: #fef2f2; font-size: 13px; color: #991b1b; }
.alk-errors ul { margin: 6px 0 0; padding-left: 18px; }

.pill-btn-navy,
.pill-btn-soft { height: 36px; border-radius: 8px; font-size: 13.5px; font-weight: 500; cursor: pointer; white-space: nowrap; }
.pill-btn-navy { padding: 0 16px; border: 1px solid #034693; background: #034693; color: #ffffff; }
.pill-btn-navy:hover:not(:disabled) { background: #023470; }
.pill-btn-soft { padding: 0 14px; border: 1px solid #e5e7eb; background: #ffffff; color: #111827; }
.pill-btn-soft:hover:not(:disabled) { background: #f3f4f6; }
.pill-btn-navy:disabled,
.pill-btn-soft:disabled { opacity: 0.55; cursor: not-allowed; }

.tpl-bar { display: flex; gap: 16px; align-items: flex-start; justify-content: space-between; }
.tpl-btn { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; }
.dropzone {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 28px 16px;
  border: 2px dashed #c7d2e3;
  border-radius: 12px;
  background: #f8fafc;
  color: #475569;
  font-size: 13px;
  text-align: center;
  cursor: pointer;
  transition: border-color 150ms ease, background 150ms ease;
}
.dropzone strong { font-size: 14.5px; color: #111827; font-weight: 600; }
.dropzone svg { color: #034693; }
.dropzone:hover, .dropzone:focus-visible { border-color: #034693; background: #f1f5fb; outline: none; }
.dropzone.over { border-color: #034693; background: #e8eef8; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); border: 0; }
.file-chip { display: flex; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid #d1fae5; border-radius: 10px; background: #f0fdf4; }
.file-chip-text { display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0; }
.file-chip-text strong { font-size: 13.5px; color: #111827; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.check-summary { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 10px 14px; border-radius: 10px; font-size: 13px; }
.check-summary.ok { background: #ecfdf5; color: #065f46; }
.check-summary.bad { background: #fef2f2; color: #991b1b; }
.err-box { max-height: 260px; overflow: auto; border: 1px solid #fecaca; border-radius: 10px; }
.err-box .clean-table th { position: sticky; top: 0; background: #fef2f2; color: #991b1b; }
.err-box .clean-table td { color: #7f1d1d; }
.unit-toggle { display: inline-flex; align-items: center; gap: 8px; border: 0; background: none; padding: 0; font: inherit; font-weight: 600; color: #034693; cursor: pointer; }
.unit-toggle .pi { font-size: 11px; }
.unit-row.open td { background: #f5f9ff; }
.detail-row > td { padding: 0 0 12px 20px; background: #fafbfc; }
.detail-table { margin-top: 4px; }
.detail-table td { vertical-align: top; }
.sub-row td { background: #eef2f7; font-weight: 600; }
.sub-code { display: inline-block; margin-right: 8px; font-weight: 500; color: #6b7280; font-variant-numeric: tabular-nums; }
.coa-code { display: block; font-variant-numeric: tabular-nums; }
.col-row { width: 60px; text-align: right; font-variant-numeric: tabular-nums; }
.col-col { width: 130px; white-space: nowrap; font-weight: 500; }
.table-scroll { overflow-x: auto; }
.total-row td { font-weight: 600; background: #fafbfc; }
.compact td, .compact th { padding: 7px 9px; }

@media (max-width: 760px) {
  .tpl-bar { flex-direction: column; }
  .form-row-2 { grid-template-columns: 1fr; }
}
</style>
