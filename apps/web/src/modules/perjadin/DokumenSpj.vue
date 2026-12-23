<script setup lang="ts">
/**
 * Dokumen SPJ perjalanan dinas (23 Des 2026, seperti SPJ di E-Expenditure UT): satu kartu per dokumen, semua wajib,
 * tanpa isian nama. Kuitansi uang muka hanya untuk perjalanan dengan uang muka. Daftarnya sama dengan DOKUMEN_SPJ dan
 * dokumenSpjWajib di API. bisaUbah=false untuk melihat saja: klik nama berkas untuk membukanya.
 * Berkas baru ditahan di layar sampai pemanggil menjalankan unggah(), yaitu saat SPJ dikirim.
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { api } from '../../services/api';
import { ACCEPT, MIME, bukaBerkas, bukaLampiran, dataUrl, periksaBerkas, pesanGalat, type Ekstensi, type Lampiran } from './berkas';

const props = withDefaults(defineProps<{ perjadinId: string; caraBayar: string; bisaUbah?: boolean; disabled?: boolean }>(), { bisaUbah: false, disabled: false });

/** Sama dengan MAKS_SPJ di API: batas berkas per dokumen. */
const MAKS_SPJ = 20;
const SEMUA = [
  { jenis: 'SPJ_LAPORAN', judul: 'Laporan perjalanan', ikon: 'pi-file-edit' },
  { jenis: 'SPJ_KUITANSI', judul: 'Kuitansi uang muka', ikon: 'pi-receipt' },
  { jenis: 'SPJ_RAMPUNG', judul: 'Rampung', ikon: 'pi-calculator' },
  { jenis: 'SPJ_DOC', judul: 'Bukti perjalanan', ikon: 'pi-ticket' },
] as const;
type Jenis = (typeof SEMUA)[number]['jenis'];
interface Baru { key: number; file: File; ext: Ekstensi }

const daftar = computed(() => SEMUA.filter((d) => d.jenis !== 'SPJ_KUITANSI' || props.caraBayar === 'UANG_MUKA'));
const perJenis = <T,>(isi: () => T) => Object.fromEntries(SEMUA.map((d) => [d.jenis, isi()])) as Record<Jenis, T>;
const tersimpan = reactive(perJenis<Lampiran[]>(() => []));
const baru = reactive(perJenis<Baru[]>(() => []));
const pesan = reactive(perJenis(() => ''));
const seret = ref<Jenis | null>(null);
const memuat = ref(true);
const galatMuat = ref('');
const sibuk = ref(false);
const dicoba = ref(false);
let seq = 0;

const jumlah = (j: Jenis) => tersimpan[j].length + baru[j].length;
const kosong = (j: Jenis) => dicoba.value && jumlah(j) === 0;
/** Label dan ukuran kecil di baris berkas. */
const tipe = (mime: string) => (mime === MIME.pdf ? 'PDF' : 'IMG');
const ukuran = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const kunci = computed(() => props.disabled || sibuk.value || memuat.value);

onMounted(async () => {
  try {
    const qs = new URLSearchParams({ module: 'PERJADIN', entityId: props.perjadinId });
    const res = await api.get<Lampiran[]>(`/reports/attachments?${qs}`);
    // API mengurutkan dari yang terbaru; di kartu ditampilkan sesuai urutan unggah.
    for (const d of [...(res.data ?? [])].reverse()) if (d.documentType in tersimpan) tersimpan[d.documentType as Jenis].push(d);
  } catch (err) {
    galatMuat.value = pesanGalat(err, 'Gagal memuat dokumen SPJ.');
  } finally {
    memuat.value = false;
  }
});

function tambah(j: Jenis, files: FileList | null | undefined) {
  if (kunci.value || !files?.length) return;
  const tolak: string[] = [];
  for (const file of Array.from(files)) {
    if (jumlah(j) >= MAKS_SPJ) {
      tolak.push(`Paling banyak ${MAKS_SPJ} berkas.`);
      break;
    }
    const hasil = periksaBerkas(file);
    if ('tolak' in hasil) tolak.push(hasil.tolak);
    else baru[j].push({ key: ++seq, file, ext: hasil.ext });
  }
  pesan[j] = tolak.join(' ');
}
function pilih(j: Jenis, e: Event) {
  const el = e.target as HTMLInputElement;
  tambah(j, el.files);
  el.value = '';
}
function lepas(j: Jenis, e: DragEvent) {
  seret.value = null;
  tambah(j, e.dataTransfer?.files);
}
async function buka(j: Jenis, id: string) {
  pesan[j] = '';
  try {
    await bukaLampiran(id);
  } catch (err) {
    pesan[j] = pesanGalat(err, 'Gagal membuka berkas.');
  }
}
async function hapus(j: Jenis, d: Lampiran) {
  if (!window.confirm(`Hapus "${d.displayName}"?`)) return;
  sibuk.value = true;
  pesan[j] = '';
  try {
    await api.delete(`/reports/attachments/${d.id}`);
    tersimpan[j] = tersimpan[j].filter((x) => x.id !== d.id);
  } catch (err) {
    pesan[j] = pesanGalat(err, 'Gagal menghapus berkas.');
  } finally {
    sibuk.value = false;
  }
}

/** Semua kartu wajib berisi. Yang kosong ditandai, kursor ke kartu kosong pertama. */
function cek(): boolean {
  dicoba.value = true;
  const salah = daftar.value.find((d) => jumlah(d.jenis) === 0);
  if (!salah) return true;
  const el = document.getElementById(`pj-spj-dok-${salah.jenis}`);
  el?.closest('.sd-kartu')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el?.focus({ preventScroll: true });
  return false;
}
/** Unggah satu per satu. Yang berhasil pindah ke tersimpan, jadi kirim ulang hanya mengulang sisanya. */
async function unggah(perjadinId: string) {
  sibuk.value = true;
  try {
    for (const { jenis, judul } of daftar.value) {
      while (baru[jenis].length) {
        const d = baru[jenis][0];
        try {
          const res = await api.post<Lampiran>('/reports/attachments', {
            module: 'PERJADIN',
            entityId: perjadinId,
            documentType: jenis,
            fileName: d.file.name.slice(0, 200),
            dataUrl: await dataUrl(d.file, d.ext),
          });
          tersimpan[jenis].push(res.data!);
          baru[jenis].shift();
        } catch (err) {
          throw new Error(`${judul} gagal diunggah. ${pesanGalat(err, 'Coba lagi.')}`);
        }
      }
    }
  } finally {
    sibuk.value = false;
  }
}
defineExpose({ cek, unggah });
</script>

<template>
  <p v-if="galatMuat" class="sd-galat" role="alert">{{ galatMuat }}</p>
  <div v-else class="sd">
    <div class="sd-grid">
      <article
        v-for="d in daftar"
        :key="d.jenis"
        class="sd-kartu"
        :class="{ kosong: bisaUbah && jumlah(d.jenis) === 0, salah: bisaUbah && kosong(d.jenis), seret: seret === d.jenis }"
        @dragover.prevent="seret = bisaUbah && !kunci ? d.jenis : null"
        @dragleave="seret = null"
        @drop.prevent="bisaUbah && lepas(d.jenis, $event)"
      >
        <header class="sd-kepala">
          <span class="sd-ikon"><i class="pi" :class="d.ikon"></i></span>
          <h4>{{ d.judul }}</h4>
          <i v-if="jumlah(d.jenis)" class="pi pi-check-circle sd-ok" role="img" aria-label="Sudah ada"></i>
        </header>

        <ul v-if="jumlah(d.jenis)" class="sd-list">
          <li v-for="f in tersimpan[d.jenis]" :key="f.id">
            <button type="button" class="sd-berkas" :title="f.displayName" @click="buka(d.jenis, f.id)">
              <span class="sd-tipe" :class="tipe(f.mimeType)">{{ tipe(f.mimeType) }}</span>
              <span class="sd-teks"><span class="sd-nama">{{ f.displayName }}</span><small>{{ ukuran(f.sizeBytes) }}</small></span>
            </button>
            <button v-if="bisaUbah" type="button" class="sd-hapus" :disabled="kunci" :aria-label="`Hapus ${f.displayName}`" @click="hapus(d.jenis, f)"><i class="pi pi-trash"></i></button>
          </li>
          <li v-for="f in baru[d.jenis]" :key="f.key">
            <button type="button" class="sd-berkas" :title="f.file.name" @click="bukaBerkas(f.file)">
              <span class="sd-tipe" :class="tipe(MIME[f.ext])">{{ tipe(MIME[f.ext]) }}</span>
              <span class="sd-teks"><span class="sd-nama">{{ f.file.name }}</span><small>{{ ukuran(f.file.size) }}</small></span>
            </button>
            <button type="button" class="sd-hapus" :disabled="kunci" :aria-label="`Batal ${f.file.name}`" @click="baru[d.jenis] = baru[d.jenis].filter((x) => x.key !== f.key)"><i class="pi pi-trash"></i></button>
          </li>
        </ul>
        <p v-else-if="!bisaUbah" class="sd-redup">{{ memuat ? 'Memuat...' : 'Belum ada' }}</p>

        <label v-if="bisaUbah && jumlah(d.jenis) < MAKS_SPJ" class="sd-pilih" :class="{ penuh: jumlah(d.jenis) === 0 }">
          <i class="pi" :class="jumlah(d.jenis) ? 'pi-plus' : 'pi-cloud-upload'"></i>
          <span>{{ jumlah(d.jenis) ? 'Tambah berkas' : 'Pilih berkas' }}</span>
          <input :id="`pj-spj-dok-${d.jenis}`" type="file" multiple :accept="ACCEPT" :disabled="kunci" :aria-label="`Unggah ${d.judul}`" @change="pilih(d.jenis, $event)" />
        </label>
        <p v-if="bisaUbah && kosong(d.jenis)" class="sd-galat">Wajib diunggah.</p>
        <p v-if="pesan[d.jenis]" class="sd-galat" role="alert">{{ pesan[d.jenis] }}</p>
      </article>
    </div>
  </div>
</template>

<style scoped>
.sd { container-type: inline-size; }
.sd-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
@container (min-width: 520px) { .sd-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@container (min-width: 1000px) { .sd-grid { grid-template-columns: none; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); } }
.sd-kartu { display: flex; flex-direction: column; gap: 14px; min-width: 0; padding: 16px; border: 1px solid #e6ebf2; border-radius: 16px; background: #fff; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 10px 24px -20px rgba(15, 23, 42, 0.35); transition: border-color 140ms ease; }
.sd-kepala { display: flex; align-items: center; gap: 9px; }
.sd-kepala h4 { flex: 1; min-width: 0; margin: 0; font-size: 0.86rem; font-weight: 700; line-height: 1.3; color: #0f172a; }
.sd-ikon { flex-shrink: 0; width: 38px; height: 38px; display: inline-flex; align-items: center; justify-content: center; border-radius: 11px; background: #034693; color: #fff; font-size: 1rem; }
.sd-kartu.kosong .sd-ikon { background: #eef4ff; color: #034693; }
.sd-ok { flex-shrink: 0; font-size: 1.1rem; color: #16a34a; }
.sd-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.sd-list li { display: flex; align-items: center; min-width: 0; border-radius: 12px; background: #f5f8fc; transition: background 140ms ease; }
.sd-list li:hover { background: #eaf1fb; }
.sd-berkas { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; padding: 10px; border: none; border-radius: 12px; background: none; font: inherit; text-align: left; cursor: pointer; }
.sd-berkas:focus-visible, .sd-hapus:focus-visible { outline: 2px solid #034693; outline-offset: -2px; }
.sd-tipe { flex-shrink: 0; width: 34px; height: 38px; display: inline-flex; align-items: center; justify-content: center; border-radius: 7px; background: #dc2626; color: #fff; font-size: 0.64rem; font-weight: 800; letter-spacing: 0.02em; }
.sd-tipe.IMG { background: #0f766e; }
.sd-teks { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.sd-nama { overflow: hidden; font-size: 0.82rem; font-weight: 600; color: #1e293b; text-overflow: ellipsis; white-space: nowrap; }
.sd-teks small { font-size: 0.72rem; color: #64748b; }
.sd-hapus { flex-shrink: 0; width: 32px; height: 32px; margin-right: 6px; display: inline-flex; align-items: center; justify-content: center; border: none; border-radius: 8px; background: none; color: #64748b; cursor: pointer; }
.sd-hapus .pi { font-size: 0.82rem; }
.sd-hapus:hover:not(:disabled) { background: #fee2e2; color: #b91c1c; }
.sd-pilih { position: relative; margin-top: auto; min-height: 38px; display: flex; align-items: center; justify-content: center; gap: 8px; border: 1px solid #d5deea; border-radius: 10px; font-size: 0.8rem; font-weight: 600; color: #034693; cursor: pointer; transition: border-color 140ms ease, background 140ms ease; }
.sd-pilih:hover, .sd-kartu.seret .sd-pilih { border-color: #034693; background: #f3f8ff; }
.sd-pilih.penuh { min-height: 110px; flex-direction: column; border: 1.5px dashed #b9c8dc; border-radius: 12px; background: #f8fafc; }
.sd-pilih.penuh .pi { font-size: 1.35rem; }
.sd-kartu.salah .sd-pilih { border-color: #ef4444; background: #fff7f7; }
.sd-pilih input { position: absolute; width: 1px; height: 1px; opacity: 0; overflow: hidden; }
.sd-pilih:has(input:focus-visible) { border-color: #034693; box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.15); }
.sd-redup { margin: 0; font-size: 0.8rem; color: #64748b; }
.sd-galat { margin: 0; font-size: 0.76rem; line-height: 1.35; color: #dc2626; }
</style>
