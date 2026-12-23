<script setup lang="ts">
/**
 * Dokumen pendukung pengajuan perjalanan dinas (undangan, TOR, surat permohonan) di form pengajuan.
 * Banyak berkas bisa dipilih sekaligus, masing-masing diberi nama dokumen. Berkas baru ditahan di layar sampai
 * pemanggil menjalankan unggah(), karena unggahan butuh id pengajuan yang sudah tersimpan. Dokumen yang sudah
 * tersimpan bisa dibuka atau dihapus. Server tetap memeriksa siapa yang boleh mengunggah, kapan, jenis dan ukuran
 * berkas, serta batas jumlahnya. Dokumen SPJ punya kartunya sendiri (DokumenSpj.vue).
 */
import { computed, onMounted, ref } from 'vue';
import { api } from '../../services/api';
import { ACCEPT, bukaBerkas, bukaLampiran, dataUrl, periksaBerkas, pesanGalat, type Ekstensi, type Lampiran } from './berkas';

interface DokumenBaru {
  key: string;
  file: File;
  nama: string;
  ext: Ekstensi;
  disentuh: boolean;
}

const props = withDefaults(
  defineProps<{
    /** Id perjalanan dinas. null untuk pengajuan baru yang belum tersimpan. */
    perjadinId: string | null;
    disabled?: boolean;
  }>(),
  { disabled: false },
);

const JENIS = 'PENDUKUNG';
/** Sama dengan MAKS_PENDUKUNG di API. */
const MAKS = 10;
const MAKS_NAMA = 100;

const tersimpan = ref<Lampiran[]>([]);
const baru = ref<DokumenBaru[]>([]);
const memuat = ref(false);
const sibuk = ref(false);
/** Berkas yang ditolak saat dipilih, atau gagal memuat, membuka, dan menghapus. */
const pesan = ref('');
const dicoba = ref(false);
const seret = ref(false);
let seq = 0;

const jumlah = computed(() => tersimpan.value.length + baru.value.length);
const penuh = computed(() => jumlah.value >= MAKS);

onMounted(async () => {
  if (!props.perjadinId) return;
  memuat.value = true;
  try {
    const qs = new URLSearchParams({ module: 'PERJADIN', entityId: props.perjadinId });
    const res = await api.get<Lampiran[]>(`/reports/attachments?${qs}`);
    // API mengurutkan dari yang terbaru; di form ditampilkan sesuai urutan unggah.
    tersimpan.value = (res.data ?? []).filter((d) => d.documentType === JENIS).reverse();
  } catch (err) {
    pesan.value = pesanGalat(err, 'Gagal memuat dokumen pendukung.');
  } finally {
    memuat.value = false;
  }
});

/** "Undangan_Rapat_2027.pdf" jadi "Undangan Rapat 2027", sebagai nama awal yang bisa diubah. */
const namaAwal = (nama: string) => nama.replace(/\.[^.]+$/, '').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAKS_NAMA);

function tambah(files: FileList | null | undefined) {
  if (!files?.length) return;
  const tolak: string[] = [];
  for (const f of Array.from(files)) {
    if (jumlah.value >= MAKS) {
      tolak.push(`Paling banyak ${MAKS} dokumen.`);
      break;
    }
    const hasil = periksaBerkas(f);
    if ('tolak' in hasil) tolak.push(hasil.tolak);
    else baru.value.push({ key: `d${++seq}`, file: f, nama: namaAwal(f.name), ext: hasil.ext, disentuh: false });
  }
  pesan.value = tolak.join(' ');
}
function pilih(e: Event) {
  const el = e.target as HTMLInputElement;
  tambah(el.files);
  el.value = '';
}
function lepas(e: DragEvent) {
  seret.value = false;
  if (!props.disabled && !penuh.value) tambah(e.dataTransfer?.files);
}
function buang(key: string) {
  baru.value = baru.value.filter((d) => d.key !== key);
}

const galat = (d: DokumenBaru) => {
  const n = d.nama.trim();
  if (!n) return 'Isi nama dokumen.';
  if (n.length > MAKS_NAMA) return `Nama dokumen maksimal ${MAKS_NAMA} karakter.`;
  if (!/[\p{L}\p{N}]/u.test(n)) return 'Nama dokumen harus memuat huruf atau angka.';
  return '';
};
const galatTampil = (d: DokumenBaru) => (dicoba.value || d.disentuh ? galat(d) : '');

/**
 * Periksa nama dokumen baru. Kalau ada yang salah, pesan tampil di bawah isiannya dan isian pertama difokuskan.
 * fokus=false: pesan tetap tampil, tapi kursor dibiarkan di isian lain yang salah lebih dulu.
 */
function cek(fokus = true): boolean {
  dicoba.value = true;
  const salah = baru.value.find((d) => galat(d));
  if (salah && fokus) {
    const el = document.getElementById(`pj-dok-${salah.key}`);
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el?.focus();
  }
  return !salah;
}

/**
 * Unggah dokumen baru satu per satu ke perjalanan dinas yang sudah tersimpan. Yang berhasil pindah ke daftar
 * tersimpan, jadi kalau ada yang gagal, simpan berikutnya hanya mengulang sisanya.
 */
async function unggah(perjadinId: string) {
  sibuk.value = true;
  try {
    while (baru.value.length) {
      const d = baru.value[0];
      const nama = d.nama.trim().replace(/[\\/]+/g, '-');
      try {
        const res = await api.post<Lampiran>('/reports/attachments', {
          module: 'PERJADIN',
          entityId: perjadinId,
          documentType: JENIS,
          fileName: `${nama}.${d.ext}`,
          dataUrl: await dataUrl(d.file, d.ext),
        });
        tersimpan.value.push(res.data!);
        baru.value.shift();
      } catch (err) {
        throw new Error(`dokumen "${nama}" gagal diunggah. ${pesanGalat(err, 'Coba lagi.')}`);
      }
    }
  } finally {
    sibuk.value = false;
  }
}

async function bukaTersimpan(d: Lampiran) {
  pesan.value = '';
  try {
    await bukaLampiran(d.id);
  } catch (err) {
    pesan.value = pesanGalat(err, 'Gagal membuka dokumen.');
  }
}
async function hapusTersimpan(d: Lampiran) {
  if (!window.confirm(`Hapus dokumen "${d.displayName}"?`)) return;
  sibuk.value = true;
  pesan.value = '';
  try {
    await api.delete(`/reports/attachments/${d.id}`);
    tersimpan.value = tersimpan.value.filter((x) => x.id !== d.id);
  } catch (err) {
    pesan.value = pesanGalat(err, 'Gagal menghapus dokumen.');
  } finally {
    sibuk.value = false;
  }
}

const ukuran = (bytes: number) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

defineExpose({ cek, unggah, jumlah });
</script>

<template>
  <div class="dok">
    <label class="dok-drop" :class="{ seret, penuh: penuh || disabled }" @dragover.prevent="seret = !penuh && !disabled" @dragleave="seret = false" @drop.prevent="lepas">
      <i class="pi pi-cloud-upload dok-drop-ikon"></i>
      <span v-if="penuh" class="dok-drop-teks">Sudah {{ MAKS }} dokumen. Hapus salah satu untuk menambah.</span>
      <template v-else>
        <span class="dok-drop-teks"><strong>Pilih berkas</strong> atau seret ke sini</span>
        <span class="dok-drop-hint">PDF atau gambar · maks 4 MB · hingga {{ MAKS }} berkas</span>
      </template>
      <input type="file" multiple :accept="ACCEPT" class="dok-file" :disabled="penuh || disabled" aria-label="Pilih dokumen pendukung" @change="pilih" />
    </label>

    <p v-if="pesan" class="field-error" role="alert">{{ pesan }}</p>
    <p v-if="memuat" class="dok-kosong">Memuat dokumen...</p>
    <ul v-else-if="jumlah" class="dok-list">
      <li v-for="d in tersimpan" :key="d.id" class="dok-item">
        <i class="pi dok-ikon" :class="d.mimeType === 'application/pdf' ? 'pi-file-pdf' : 'pi-image'"></i>
        <div class="dok-info">
          <button type="button" class="dok-nama" :title="`Buka ${d.displayName}`" @click="bukaTersimpan(d)">{{ d.displayName }}</button>
          <span class="dok-meta">Tersimpan · {{ ukuran(d.sizeBytes) }}</span>
        </div>
        <button type="button" class="dok-aksi" :disabled="sibuk || disabled" :aria-label="`Hapus ${d.displayName}`" @click="hapusTersimpan(d)"><i class="pi pi-trash"></i></button>
      </li>
      <li v-for="d in baru" :key="d.key" class="dok-item">
        <i class="pi dok-ikon" :class="d.ext === 'pdf' ? 'pi-file-pdf' : 'pi-image'"></i>
        <div class="dok-info">
          <label class="form-label" :for="`pj-dok-${d.key}`">Nama dokumen <span class="req">*</span></label>
          <input
            :id="`pj-dok-${d.key}`"
            v-model="d.nama"
            class="form-input"
            :class="{ 'is-invalid': galatTampil(d) }"
            :maxlength="MAKS_NAMA"
            :disabled="disabled"
            placeholder="Contoh: Undangan rapat koordinasi"
            @blur="d.disentuh = true"
          />
          <small v-if="galatTampil(d)" class="field-error">{{ galatTampil(d) }}</small>
          <span class="dok-meta">
            <button type="button" class="dok-berkas" :title="`Lihat ${d.file.name}`" @click="bukaBerkas(d.file)">{{ d.file.name }}</button> · {{ ukuran(d.file.size) }} · diunggah saat disimpan
          </span>
        </div>
        <button type="button" class="dok-aksi" :disabled="sibuk || disabled" :aria-label="`Batal lampirkan ${d.file.name}`" @click="buang(d.key)"><i class="pi pi-times"></i></button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.dok { display: flex; flex-direction: column; gap: 12px; }
.dok-drop { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; min-height: 120px; padding: 18px; border: 1.5px dashed #cbd5e1; border-radius: 14px; background: #f8fafc; text-align: center; cursor: pointer; transition: all 140ms ease; }
.dok-drop:hover, .dok-drop.seret { border-color: #034693; background: #eff6ff; }
.dok-drop:focus-within { border-color: #034693; box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.15); }
.dok-drop.penuh { cursor: not-allowed; border-color: #e2e8f0; background: #f8fafc; }
.dok-drop-ikon { font-size: 1.5rem; color: #034693; }
.dok-drop.penuh .dok-drop-ikon { color: #94a3b8; }
.dok-drop-teks { font-size: 0.86rem; color: #334155; }
.dok-drop-teks strong { color: #034693; }
.dok-drop-hint { font-size: 0.76rem; color: #64748b; }
/* Tetap bisa dicapai dengan Tab, tapi tidak terlihat: seluruh kotak menjadi tombol pilih berkas. */
.dok-file { position: absolute; width: 1px; height: 1px; opacity: 0; overflow: hidden; }
.dok-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.dok-item { display: flex; align-items: flex-start; gap: 12px; padding: 12px 14px; border: 1px solid #e2e8f0; border-radius: 12px; background: #fff; }
.dok-ikon { flex-shrink: 0; margin-top: 2px; font-size: 1.1rem; color: #dc2626; }
.dok-ikon.pi-image { color: #0369a1; }
.dok-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
.dok-nama, .dok-berkas { all: unset; cursor: pointer; color: #1d4ed8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.dok-nama { font-size: 0.86rem; font-weight: 600; }
.dok-nama:hover, .dok-berkas:hover { text-decoration: underline; }
.dok-nama:focus-visible, .dok-berkas:focus-visible { outline: 2px solid #1d4ed8; outline-offset: 2px; border-radius: 4px; }
.dok-meta { font-size: 0.74rem; color: #64748b; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dok-berkas { display: inline; font-size: 0.74rem; }
.dok-aksi { flex-shrink: 0; width: 32px; height: 32px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; color: #64748b; cursor: pointer; transition: all 140ms ease; }
.dok-aksi:hover:not(:disabled) { background: #fef2f2; border-color: #fecaca; color: #b91c1c; }
.dok-aksi:disabled { opacity: 0.5; cursor: not-allowed; }
.dok-kosong { margin: 0; font-size: 0.82rem; color: #64748b; }
/* Gaya isian sama dengan form pengajuan (scoped di halaman, jadi disalin). */
.form-label { font-size: 0.8rem; font-weight: 600; color: #334155; }
.req { color: #dc2626; }
.form-input { height: 36px; padding: 0 10px; border: 1px solid #e2e8f0; border-radius: 10px; font-size: 0.82rem; color: #0f172a; background: #fff; outline: none; width: 100%; min-width: 0; transition: all 140ms ease; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.15); }
.form-input:disabled { background: #f8fafc; color: #64748b; }
.form-input.is-invalid { border-color: #ef4444; }
.form-input.is-invalid:focus { border-color: #dc2626; box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.15); }
.field-error { margin: 0; font-size: 0.74rem; line-height: 1.35; color: #dc2626; }
</style>
