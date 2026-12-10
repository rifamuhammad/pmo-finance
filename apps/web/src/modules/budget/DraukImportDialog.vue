<script setup lang="ts">
/**
 * FIN-24 Impor DRAUK. Bendahara mengisi pagu tiap unit dari file Excel DRAUK (format Tabel Semula-Menjadi).
 * Dipakai di halaman Ringkasan DRAUK. Pagu adalah rencana setahun, bukan uang yang dibagi ke unit (itu Alokasi Dana).
 */
import { ref, computed, watch } from 'vue';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';
import AlertBanner from '../../components/AlertBanner.vue';

const props = defineProps<{ open: boolean; master: { businessUnits: { id: string; code: string; name: string }[] }; year?: number }>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'imported', message: string, year: number): void }>();

interface PreviewUnit {
  businessUnitId: string;
  code: string;
  name: string;
  lineCount: number;
  pagu: number;
  zeroPaguLines: number;
  missingCoaLines: number;
  existingDocNumber: string | null;
  existingInUse: boolean;
}
interface Preview {
  fileName: string | null;
  fiscalYear: number;
  sheetName: string;
  hasUnitColumn: boolean;
  periodReady: boolean;
  totalLines: number;
  totalPagu: number;
  units: PreviewUnit[];
  errors: { rowNumber: number; message: string }[];
  errorCount: number;
}
const importOpen = ref(false);
const importYear = ref(new Date().getFullYear());
const importUnitId = ref('');
const importFile = ref<{ name: string; base64: string } | null>(null);
const preview = ref<Preview | null>(null);
const importError = ref('');
const importBusy = ref(false);

const needsUnit = computed(() => Boolean(preview.value && !preview.value.hasUnitColumn));
const blockedUnits = computed(() => (preview.value?.units ?? []).filter((u) => u.existingInUse));
const canImport = computed(
  () =>
    preview.value &&
    preview.value.errorCount === 0 &&
    preview.value.periodReady &&
    preview.value.units.length > 0 &&
    blockedUnits.value.length === 0
);

function openImport(year?: number) {
  importYear.value = year ?? new Date().getFullYear();
  importUnitId.value = '';
  importFile.value = null;
  preview.value = null;
  importError.value = '';
  importOpen.value = true;
}

function onFile(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0];
  preview.value = null;
  importError.value = '';
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    importFile.value = { name: f.name, base64: String(reader.result) };
    runPreview();
  };
  reader.readAsDataURL(f);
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
    <ModalDialog :open="importOpen" title="Impor DRAUK" maxWidth="820px" @close="close">
      <div class="modal-body">
        <AlertBanner v-if="importError" variant="danger" title="Gagal" :message="importError" @dismiss="importError = ''" />
        <p class="hint-text">
          Pakai file Excel DRAUK format Tabel Semula-Menjadi. Pagu tiap pos dihitung dari volume dikali harga satuan.
          Kalau file berisi beberapa unit, unit dibaca dari kolom PMO.
        </p>
        <div class="form-row-2">
          <div class="field">
            <label class="form-label" for="drauk-year">Tahun Anggaran</label>
            <input id="drauk-year" v-model.number="importYear" class="form-input" type="number" min="2020" max="2100" @change="runPreview" />
          </div>
          <div class="field">
            <label class="form-label" for="drauk-file">File DRAUK (.xlsx)</label>
            <input id="drauk-file" class="form-input file-input" type="file" accept=".xlsx" @change="onFile" />
          </div>
        </div>
        <div v-if="needsUnit" class="field">
          <label class="form-label" for="drauk-unit">Unit untuk file ini</label>
          <select id="drauk-unit" v-model="importUnitId" class="form-input" @change="runPreview">
            <option value="" disabled>Pilih unit</option>
            <option v-for="u in master.businessUnits" :key="u.id" :value="u.id">{{ u.name }}</option>
          </select>
          <span class="cell-sub">File ini tidak punya kolom unit, jadi semua posnya masuk ke unit yang dipilih.</span>
        </div>

        <div v-if="importBusy" class="cell-sub">Membaca file...</div>
        <template v-if="preview && !importBusy">
          <div class="cell-sub">Sheet {{ preview.sheetName }} · {{ preview.totalLines }} pos · total pagu {{ formatRupiah(preview.totalPagu) }}</div>
          <table v-if="preview.units.length" class="clean-table compact">
            <thead>
              <tr>
                <th>Unit</th>
                <th class="col-num">Pos</th>
                <th class="col-num">Pagu</th>
                <th>Perlu dicek</th>
                <th>Dokumen</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="u in preview.units" :key="u.businessUnitId">
                <td>{{ u.name }}</td>
                <td class="col-num">{{ u.lineCount }}</td>
                <td class="col-num">{{ formatRupiah(u.pagu) }}</td>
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
            </tbody>
          </table>
          <p v-if="!preview.periodReady" class="alk-over-text">Tahun buku FY-{{ preview.fiscalYear }} belum ada atau sudah ditutup.</p>
          <div v-if="preview.errorCount" class="alk-errors">
            <strong>{{ preview.errorCount }} baris belum bisa dibaca</strong>
            <ul>
              <li v-for="e in preview.errors.slice(0, 8)" :key="e.rowNumber">Baris {{ e.rowNumber }}: {{ e.message }}</li>
            </ul>
          </div>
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

@media (max-width: 760px) {
  .form-row-2 { grid-template-columns: 1fr; }
}
</style>
