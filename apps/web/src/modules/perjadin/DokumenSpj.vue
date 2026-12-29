<script setup lang="ts">
/**
 * Dokumen Pertanggungjawaban (SPJ) perjalanan dinas: daftar per baris yang bersih dalam satu kartu putih.
 * Sesuai notulen 23 Des 2026: Laporan perjalanan, Kuitansi uang muka (khusus Uang Muka), Perhitungan rampung,
 * Bukti perjalanan, ditambah Bukti pengembalian dana yang otomatis tampil jika Uang Muka memiliki sisa > Rp 0.
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { api } from '../../services/api';
import { formatRupiah } from '../../utils/format';
import { ACCEPT, MIME, bukaBerkas, bukaLampiran, dataUrl, periksaBerkas, pesanGalat, type Ekstensi, type Lampiran } from './berkas';

const props = withDefaults(
  defineProps<{
    perjadinId: string;
    caraBayar: string;
    bisaUbah?: boolean;
    bisaCetak?: boolean;
    disabled?: boolean;
    /** Sisa uang muka yang harus dikembalikan pelaksana (uangMuka - realisasi). Jika <= 0, bukti pengembalian tidak wajib. */
    sisaPengembalian?: number;
    bankPengembalian?: { bankName: string; accountNumberMasked: string; accountHolder?: string } | null;
  }>(),
  { bisaUbah: false, bisaCetak: false, disabled: false, sisaPengembalian: 0, bankPengembalian: null }
);

const emit = defineEmits<{
  (e: 'cetak', tab: 'RINCIAN'): void;
}>();

const MAKS_SPJ = 20;
const SEMUA = [
  {
    jenis: 'SPJ_LAPORAN',
    judul: 'Laporan perjalanan',
    ket: 'Ringkasan pelaksanaan dan hasil kegiatan perjalanan dinas',
    cetakTab: null,
    cetakLabel: '',
  },
  {
    jenis: 'SPJ_KUITANSI',
    judul: 'Kuitansi uang muka',
    ket: 'Tanda terima pencairan uang muka perjalanan dinas',
    cetakTab: null,
    cetakLabel: '',
  },
  {
    jenis: 'SPJ_RAMPUNG',
    judul: 'Perhitungan rampung',
    ket: 'Lembar rampung realisasi biaya yang sudah ditandatangani',
    cetakTab: 'RINCIAN' as const,
    cetakLabel: 'Cetak PDF Rampung',
  },
  {
    jenis: 'SPJ_DOC',
    judul: 'Bukti perjalanan',
    ket: 'Tiket, boarding pass, kuitansi hotel, transport, atau dokumentasi',
    cetakTab: null,
    cetakLabel: '',
  },
  {
    jenis: 'SPJ_PENGEMBALIAN',
    judul: 'Bukti pengembalian dana',
    ket: 'Bukti transfer pengembalian sisa uang muka ke rekening PMO',
    cetakTab: null,
    cetakLabel: '',
  },
] as const;
type Jenis = (typeof SEMUA)[number]['jenis'];
interface Baru { key: number; file: File; ext: Ekstensi }

const adaPengembalian = computed(() => props.caraBayar === 'UANG_MUKA' && (props.sisaPengembalian ?? 0) > 0);
const perJenis = <T,>(isi: () => T) => Object.fromEntries(SEMUA.map((d) => [d.jenis, isi()])) as Record<Jenis, T>;
const tersimpan = reactive(perJenis<Lampiran[]>(() => []));
const baru = reactive(perJenis<Baru[]>(() => []));
const pesan = reactive(perJenis(() => ''));
const daftar = computed(() =>
  SEMUA.filter((d) => {
    if (d.jenis === 'SPJ_KUITANSI') return props.caraBayar === 'UANG_MUKA';
    if (d.jenis === 'SPJ_PENGEMBALIAN') return adaPengembalian.value || tersimpan.SPJ_PENGEMBALIAN.length > 0 || baru.SPJ_PENGEMBALIAN.length > 0;
    return true;
  })
);
const seret = ref<Jenis | null>(null);
const memuat = ref(true);
const galatMuat = ref('');
const sibuk = ref(false);
const dicoba = ref(false);
let seq = 0;

const jumlah = (j: Jenis) => tersimpan[j].length + baru[j].length;
const kosong = (j: Jenis) => dicoba.value && jumlah(j) === 0;
const lengkapCount = computed(() => daftar.value.filter((d) => jumlah(d.jenis) > 0).length);
const semuaLengkap = computed(() => daftar.value.length > 0 && lengkapCount.value === daftar.value.length);
const tipe = (mime: string) => (mime === MIME.pdf ? 'PDF' : 'IMG');
const ukuran = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const kunci = computed(() => props.disabled || sibuk.value || memuat.value);

function keteranganUntuk(d: (typeof SEMUA)[number]) {
  if (d.jenis === 'SPJ_PENGEMBALIAN' && adaPengembalian.value) {
    const rek = props.bankPengembalian ? ` ke ${props.bankPengembalian.bankName} ${props.bankPengembalian.accountNumberMasked}` : '';
    return `Transfer pengembalian sisa uang muka ${formatRupiah(props.sisaPengembalian)}${rek}`;
  }
  return d.ket;
}

onMounted(async () => {
  try {
    const qs = new URLSearchParams({ module: 'PERJADIN', entityId: props.perjadinId });
    const res = await api.get<Lampiran[]>(`/reports/attachments?${qs}`);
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

function cek(): boolean {
  dicoba.value = true;
  const salah = daftar.value.find((d) => jumlah(d.jenis) === 0);
  if (!salah) return true;
  const el = document.getElementById(`pj-spj-dok-${salah.jenis}`);
  el?.closest('.sd-row')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el?.focus({ preventScroll: true });
  return false;
}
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
  <section class="sd-card">
    <header class="sd-head">
      <h3>Dokumen Pertanggungjawaban (SPJ)</h3>
      <span v-if="!memuat && !galatMuat" class="sd-count" :class="{ ok: semuaLengkap }">
        {{ lengkapCount }} dari {{ daftar.length }} lengkap
      </span>
    </header>

    <p v-if="galatMuat" class="sd-galat sd-pad" role="alert">{{ galatMuat }}</p>
    <template v-else>
      <div v-if="caraBayar === 'UANG_MUKA' && adaPengembalian" class="sd-banner" role="status">
        <strong>Pengembalian dana {{ formatRupiah(sisaPengembalian) }}</strong> — unggah bukti transfer pada baris Bukti pengembalian dana
        <template v-if="bankPengembalian"> ({{ bankPengembalian.bankName }} {{ bankPengembalian.accountNumberMasked }})</template>.
      </div>

      <ul class="sd-list">
        <li
          v-for="d in daftar"
          :key="d.jenis"
          class="sd-row"
          :class="{ salah: bisaUbah && kosong(d.jenis), seret: seret === d.jenis }"
          @dragover.prevent="seret = bisaUbah && !kunci ? d.jenis : null"
          @dragleave="seret = null"
          @drop.prevent="bisaUbah && lepas(d.jenis, $event)"
        >
          <div class="sd-row-left">
            <span class="sd-mark" :class="{ ok: jumlah(d.jenis) > 0, err: bisaUbah && kosong(d.jenis) }" aria-hidden="true">
              <i v-if="jumlah(d.jenis) > 0" class="pi pi-check"></i>
            </span>

            <div class="sd-meta">
              <div class="sd-title-line">
                <span class="sd-title">{{ d.judul }}</span>
                <button
                  v-if="bisaCetak && d.cetakTab"
                  type="button"
                  class="sd-cetak"
                  @click="emit('cetak', d.cetakTab)"
                >
                  {{ d.cetakLabel }}
                </button>
              </div>
              <span class="sd-desc">{{ keteranganUntuk(d) }}</span>
              <p v-if="bisaUbah && kosong(d.jenis)" class="sd-galat">Wajib diunggah sebelum SPJ dikirim.</p>
              <p v-if="pesan[d.jenis]" class="sd-galat" role="alert">{{ pesan[d.jenis] }}</p>
            </div>
          </div>

          <div class="sd-row-right">
            <div v-if="jumlah(d.jenis)" class="sd-files">
              <div v-for="f in tersimpan[d.jenis]" :key="f.id" class="sd-file">
                <button type="button" class="sd-file-open" :title="f.displayName" @click="buka(d.jenis, f.id)">
                  <span class="sd-ext" :class="tipe(f.mimeType)">{{ tipe(f.mimeType) }}</span>
                  <span class="sd-fname">{{ f.displayName }}</span>
                  <span class="sd-fsize">{{ ukuran(f.sizeBytes) }}</span>
                </button>
                <button v-if="bisaUbah" type="button" class="sd-file-del" :disabled="kunci" :aria-label="`Hapus ${f.displayName}`" @click="hapus(d.jenis, f)">
                  <i class="pi pi-times"></i>
                </button>
              </div>
              <div v-for="f in baru[d.jenis]" :key="f.key" class="sd-file pending">
                <button type="button" class="sd-file-open" :title="f.file.name" @click="bukaBerkas(f.file)">
                  <span class="sd-ext" :class="tipe(MIME[f.ext])">{{ tipe(MIME[f.ext]) }}</span>
                  <span class="sd-fname">{{ f.file.name }}</span>
                  <span class="sd-fsize">{{ ukuran(f.file.size) }}</span>
                </button>
                <button type="button" class="sd-file-del" :disabled="kunci" :aria-label="`Batal ${f.file.name}`" @click="baru[d.jenis] = baru[d.jenis].filter((x) => x.key !== f.key)">
                  <i class="pi pi-times"></i>
                </button>
              </div>
            </div>
            <span v-else-if="!bisaUbah" class="sd-empty">{{ memuat ? 'Memuat...' : 'Belum diunggah' }}</span>

            <label v-if="bisaUbah && jumlah(d.jenis) < MAKS_SPJ" class="sd-upload" :class="{ secondary: jumlah(d.jenis) > 0 }">
              <span>{{ jumlah(d.jenis) ? 'Tambah' : 'Unggah' }}</span>
              <input :id="`pj-spj-dok-${d.jenis}`" type="file" multiple :accept="ACCEPT" :disabled="kunci" :aria-label="`Unggah ${d.judul}`" @change="pilih(d.jenis, $event)" />
            </label>
          </div>
        </li>
      </ul>

      <footer v-if="caraBayar === 'UANG_MUKA' && !adaPengembalian" class="sd-foot">
        Pengembalian dana Rp 0 — tidak perlu mengunggah bukti pengembalian dana.
      </footer>
    </template>
  </section>
</template>

<style scoped>
.sd-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.sd-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 15px 20px; border-bottom: 1px solid #f3f4f6; }
.sd-head h3 { margin: 0; font-size: 14.5px; font-weight: 600; letter-spacing: -0.015em; color: #111827; }
.sd-count { font-size: 12.5px; font-weight: 500; color: #6b7280; }
.sd-count.ok { color: #059669; }
.sd-pad { padding: 14px 20px; }

.sd-banner { padding: 10px 20px; border-bottom: 1px solid #fecaca; background: #fef2f2; color: #991b1b; font-size: 12.5px; line-height: 1.45; }

.sd-list { list-style: none; margin: 0; padding: 0; }
.sd-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 20px; transition: background 120ms ease; }
.sd-row + .sd-row { border-top: 1px solid #f3f4f6; }
.sd-row:hover { background: #fafafa; }
.sd-row.seret { background: #f0f6ff; outline: 1px dashed #034693; outline-offset: -2px; }
.sd-row.salah { background: #fffafa; }

.sd-row-left { display: flex; align-items: flex-start; gap: 12px; flex: 1; min-width: 0; }
.sd-mark { flex-shrink: 0; width: 18px; height: 18px; margin-top: 2px; border-radius: 999px; border: 1.5px solid #d1d5db; display: inline-flex; align-items: center; justify-content: center; background: #fff; color: #fff; }
.sd-mark .pi { font-size: 9px; font-weight: 700; }
.sd-mark.ok { border-color: #10b981; background: #10b981; }
.sd-mark.err { border-color: #ef4444; background: #fef2f2; }

.sd-meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.sd-title-line { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.sd-title { font-size: 13.5px; font-weight: 500; color: #111827; line-height: 1.35; }
.sd-desc { font-size: 12px; color: #6b7280; line-height: 1.4; }
.sd-cetak { padding: 0; border: none; background: none; color: #034693; font-size: 12px; font-weight: 500; cursor: pointer; }
.sd-cetak:hover { text-decoration: underline; }

.sd-row-right { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; flex-shrink: 0; max-width: 52%; }
.sd-files { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
.sd-file { display: inline-flex; align-items: center; max-width: 260px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; overflow: hidden; transition: border-color 120ms ease; }
.sd-file:hover { border-color: #9ca3af; }
.sd-file.pending { border-color: #93c5fd; background: #f8fbff; }
.sd-file-open { display: inline-flex; align-items: center; gap: 7px; min-width: 0; padding: 5px 9px; border: none; background: none; font: inherit; cursor: pointer; text-align: left; }
.sd-ext { flex-shrink: 0; font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 10px; font-weight: 600; color: #b91c1c; }
.sd-ext.IMG { color: #0f766e; }
.sd-fname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; font-weight: 500; color: #111827; max-width: 155px; }
.sd-fsize { flex-shrink: 0; font-size: 11px; color: #9ca3af; }
.sd-file-del { flex-shrink: 0; width: 26px; align-self: stretch; display: inline-flex; align-items: center; justify-content: center; border: none; border-left: 1px solid #f3f4f6; background: none; color: #9ca3af; cursor: pointer; }
.sd-file-del .pi { font-size: 10px; }
.sd-file-del:hover:not(:disabled) { background: #fee2e2; color: #b91c1c; }

.sd-empty { font-size: 12.5px; color: #9ca3af; }
.sd-upload { position: relative; display: inline-flex; align-items: center; height: 30px; padding: 0 12px; border: 1px solid #d1d5db; border-radius: 7px; background: #fff; color: #111827; font-size: 12.5px; font-weight: 500; cursor: pointer; white-space: nowrap; transition: border-color 120ms ease, color 120ms ease, background 120ms ease; }
.sd-upload:hover { border-color: #034693; color: #034693; background: #f8fafc; }
.sd-upload.secondary { color: #4b5563; border-color: #e5e7eb; }
.sd-upload input { position: absolute; width: 1px; height: 1px; opacity: 0; overflow: hidden; }
.sd-upload:has(input:focus-visible) { outline: 2px solid #034693; outline-offset: 1px; }

.sd-foot { padding: 10px 20px; border-top: 1px solid #f3f4f6; background: #fafafa; font-size: 12px; color: #6b7280; }
.sd-galat { margin: 2px 0 0; font-size: 12px; color: #dc2626; }

@media (max-width: 720px) {
  .sd-row { flex-direction: column; align-items: flex-start; gap: 10px; }
  .sd-row-right { max-width: 100%; justify-content: flex-start; padding-left: 30px; }
  .sd-files { justify-content: flex-start; }
}
</style>
