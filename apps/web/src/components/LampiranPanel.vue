<script setup lang="ts">
/**
 * FIN-41 komponen lampiran bersama: daftar, unggah, buka, dan hapus lampiran sebuah dokumen.
 * Memakai endpoint /reports/attachments. Server tetap mengecek permission dan unit; prop canUpload hanya tampilan.
 */
import { ref, watch, computed } from 'vue';
import { apiFetch, fetchApiBlob } from '../services/api';

const props = withDefaults(
  defineProps<{
    module: string;
    entityId: string;
    documentTypes?: Array<{ value: string; label: string }>;
    canUpload?: boolean;
    // Hanya tampilkan lampiran yang jenisnya ada di documentTypes (satu dokumen dengan beberapa panel per pihak).
    onlyListedTypes?: boolean;
    // Tampilan satu baris setinggi input, untuk dipakai sebagai isian di dalam form.
    compact?: boolean;
  }>(),
  {
    compact: false,
    onlyListedTypes: false,
    documentTypes: () => [{ value: 'SUPPORTING_DOC', label: 'Dokumen pendukung' }],
    canUpload: false,
  }
);

// Jumlah lampiran yang tampil, dikirim setiap daftar berubah (misalnya untuk syarat simpan di form induk).
const emit = defineEmits<{ (e: 'change', count: number): void }>();

interface Attachment {
  id: string;
  documentType: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedByName: string;
  createdAt: string;
}

const MAX_BYTES = 4 * 1024 * 1024;
const ACCEPT = 'image/jpeg,image/png,image/webp,application/pdf';

const items = ref<Attachment[]>([]);
const loading = ref(false);
const busy = ref(false);
const errorMsg = ref('');
const docType = ref(props.documentTypes[0]?.value || 'SUPPORTING_DOC');
const fileInput = ref<HTMLInputElement | null>(null);

watch(() => items.value.length, (n) => emit('change', n), { immediate: true });

const typeLabel = computed(() => Object.fromEntries(props.documentTypes.map((t) => [t.value, t.label])));

async function load() {
  if (!props.entityId) return;
  loading.value = true;
  errorMsg.value = '';
  try {
    const qs = new URLSearchParams({ module: props.module, entityId: props.entityId });
    const all = (await apiFetch<Attachment[]>(`/reports/attachments?${qs.toString()}`)).data;
    const listed = new Set(props.documentTypes.map((t) => t.value));
    items.value = props.onlyListedTypes ? all.filter((a) => listed.has(a.documentType)) : all;
  } catch (err: any) {
    items.value = [];
    errorMsg.value = err.message || 'Gagal memuat lampiran.';
  } finally {
    loading.value = false;
  }
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Gagal membaca file.'));
    reader.readAsDataURL(file);
  });
}

async function onPick(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  errorMsg.value = '';
  if (file.size > MAX_BYTES) {
    errorMsg.value = 'Ukuran file maksimal 4 MB.';
    return;
  }
  busy.value = true;
  try {
    const dataUrl = await readAsDataUrl(file);
    await apiFetch('/reports/attachments', {
      method: 'POST',
      body: JSON.stringify({ module: props.module, entityId: props.entityId, documentType: docType.value, fileName: file.name, dataUrl }),
    });
    await load();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal mengunggah lampiran.';
  } finally {
    busy.value = false;
  }
}

async function openFile(att: Attachment) {
  errorMsg.value = '';
  try {
    const { blob } = await fetchApiBlob(`/reports/attachments/${att.id}/file`);
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal membuka lampiran.';
  }
}

async function remove(att: Attachment) {
  if (!window.confirm(`Hapus lampiran "${att.displayName}"?`)) return;
  busy.value = true;
  errorMsg.value = '';
  try {
    await apiFetch(`/reports/attachments/${att.id}`, { method: 'DELETE' });
    await load();
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal menghapus lampiran.';
  } finally {
    busy.value = false;
  }
}

function size(bytes: number): string {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

watch(() => [props.module, props.entityId], load, { immediate: true });
</script>

<template>
  <div v-if="compact" class="lp-c-wrap">
    <div class="lp-c" :class="{ empty: !items.length }">
      <svg class="lp-c-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" /></svg>
      <div class="lp-c-files">
        <span v-if="loading" class="lp-c-placeholder">Memuat...</span>
        <span v-else-if="!items.length" class="lp-c-placeholder">Belum ada file · JPG, PNG, WebP, atau PDF, maks 4 MB</span>
        <span v-for="att in items" v-else :key="att.id" class="lp-c-chip">
          <button type="button" class="lp-c-name" :title="att.displayName" @click="openFile(att)">{{ att.displayName }}</button>
          <span class="lp-c-size">{{ size(att.sizeBytes) }}</span>
          <button v-if="canUpload" type="button" class="lp-c-x" :disabled="busy" :aria-label="`Hapus ${att.displayName}`" @click="remove(att)">×</button>
        </span>
      </div>
      <button v-if="canUpload" type="button" class="lp-c-btn" :disabled="busy" @click="fileInput?.click()">
        {{ busy ? 'Mengunggah...' : items.length ? 'Tambah' : 'Unggah' }}
      </button>
      <input ref="fileInput" type="file" :accept="ACCEPT" class="lp-hidden" @change="onPick" />
    </div>
    <span v-if="errorMsg" class="lp-c-err" role="alert">{{ errorMsg }}</span>
  </div>
  <div v-else class="lp">
    <div v-if="errorMsg" class="lp-alert" role="alert">{{ errorMsg }}</div>

    <div v-if="canUpload" class="lp-upload">
      <select v-if="documentTypes.length > 1" v-model="docType" class="input lp-type" aria-label="Jenis lampiran">
        <option v-for="t in documentTypes" :key="t.value" :value="t.value">{{ t.label }}</option>
      </select>
      <button type="button" class="btn btn-sm" :disabled="busy" @click="fileInput?.click()">
        {{ busy ? 'Mengunggah...' : '+ Unggah Lampiran' }}
      </button>
      <span class="lp-hint">JPG, PNG, WebP, atau PDF. Maks 4 MB.</span>
      <input ref="fileInput" type="file" :accept="ACCEPT" class="lp-hidden" @change="onPick" />
    </div>

    <div v-if="loading" class="lp-muted">Memuat lampiran...</div>
    <p v-else-if="!items.length" class="lp-muted">Belum ada lampiran.</p>
    <ul v-else class="lp-list">
      <li v-for="att in items" :key="att.id" class="lp-item">
        <div class="lp-info">
          <button type="button" class="lp-name" :title="att.displayName" @click="openFile(att)">{{ att.displayName }}</button>
          <span class="lp-meta">
            {{ typeLabel[att.documentType] || att.documentType }} · {{ size(att.sizeBytes) }} · {{ att.uploadedByName }}
          </span>
        </div>
        <button v-if="canUpload" type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="remove(att)">Hapus</button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.lp { display: flex; flex-direction: column; gap: 10px; }
.lp-alert { padding: 8px 10px; border-radius: 8px; background: #fdecec; color: #9b1c1c; font-size: 0.85rem; }
.lp-upload { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.lp-type { max-width: 220px; }
.lp-hint { font-size: 0.78rem; color: #64748b; }
.lp-hidden { display: none; }
.lp-muted { margin: 0; color: #64748b; font-size: 0.86rem; }
.lp-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.lp-item { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid #e2e8f0; border-radius: 8px; }
.lp-info { display: flex; flex-direction: column; min-width: 0; }
.lp-name { all: unset; cursor: pointer; color: #1d4ed8; font-weight: 600; font-size: 0.88rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lp-name:hover { text-decoration: underline; }
.lp-name:focus-visible { outline: 2px solid #1d4ed8; outline-offset: 2px; }
.lp-meta { font-size: 0.76rem; color: #64748b; }
.lp-c-wrap { display: flex; flex-direction: column; gap: 4px; }
.lp-c { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 5px 6px 5px 12px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; }
.lp-c.empty { border-style: dashed; }
.lp-c-icon { flex: none; color: #94a3b8; }
.lp-c-files { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.lp-c-placeholder { font-size: 0.82rem; color: #94a3b8; }
.lp-c-chip { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; padding: 3px 4px 3px 10px; border-radius: 999px; background: #eff6ff; border: 1px solid #dbeafe; }
.lp-c-name { all: unset; cursor: pointer; color: #1d4ed8; font-size: 0.82rem; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 260px; }
.lp-c-name:hover { text-decoration: underline; }
.lp-c-name:focus-visible { outline: 2px solid #1d4ed8; outline-offset: 2px; border-radius: 4px; }
.lp-c-size { font-size: 0.72rem; color: #64748b; white-space: nowrap; }
.lp-c-x { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border: none; border-radius: 999px; background: transparent; color: #64748b; font-size: 15px; line-height: 1; cursor: pointer; }
.lp-c-x:hover:not(:disabled) { background: #fee2e2; color: #b91c1c; }
.lp-c-btn { flex: none; height: 32px; padding: 0 12px; border: 1px solid #e5e7eb; border-radius: 6px; background: #f8fafc; color: #0b2144; font-size: 0.8rem; font-weight: 500; cursor: pointer; }
.lp-c-btn:hover:not(:disabled) { background: #eef2f7; }
.lp-c-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.lp-c-err { font-size: 0.74rem; color: #b91c1c; }
</style>
