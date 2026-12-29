<script setup lang="ts">
/**
 * Popup pratinjau dokumen perjalanan dinas (pola UTFood: tab per dokumen, pratinjau, lalu unduh).
 * Tiap dokumen berdiri sendiri: Surat Tugas dan Rincian Biaya (lampiran surat tugas).
 * PDF dibuat di browser dari data yang sudah tampil di layar. Pustaka PDF baru dimuat saat popup dibuka.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import ModalDialog from '../../components/ModalDialog.vue';
import kopUrl from '../../assets/kop-pmo-utama.png';
import footerUrl from '../../assets/footer-pmo-utama.png';
import { namaBerkas, type BagianSurat, type GambarSurat, type SuratTugasData } from './suratTugasIsi';

const props = withDefaults(
  defineProps<{
    open: boolean;
    /** Perjalanan dinas yang dipratinjau. null saat popup tertutup. */
    data: SuratTugasData | null;
    /** Tab awal yang dibuka saat popup muncul. */
    initialTab?: BagianSurat;
  }>(),
  { initialTab: 'SURAT_TUGAS' }
);
const emit = defineEmits<{ (e: 'close'): void }>();

const FASE_SPJ = ['BERJALAN', 'SPJ_MENUNGGU_KEUANGAN', 'SPJ_MENUNGGU_GM', 'SPJ_DIAJUKAN', 'SPJ_DIKEMBALIKAN', 'SELESAI'];
const faseSpj = computed(() => Boolean(props.data && FASE_SPJ.includes(props.data.status)));

const TAB = computed<{ key: BagianSurat; label: string; ikon: string; keterangan: string }[]>(() =>
  faseSpj.value
    ? [
        { key: 'SURAT_TUGAS', label: 'Surat Tugas', ikon: 'pi-verified', keterangan: 'Dokumen pengusulan — ditandatangani General Manager PMO UTama.' },
        { key: 'SPP', label: 'SPP & SPTB', ikon: 'pi-wallet', keterangan: 'Dokumen pengusulan — Surat Permintaan Pembayaran & posisi pagu DRAUK.' },
        { key: 'RINCIAN', label: 'Perhitungan Rampung', ikon: 'pi-calculator', keterangan: 'Rincian biaya, tanda terima, dan perhitungan rampung realisasi SPJ.' },
      ]
    : [
        { key: 'SURAT_TUGAS', label: 'Surat Tugas', ikon: 'pi-verified', keterangan: 'Ditandatangani General Manager PMO UTama.' },
        { key: 'SPP', label: 'SPP & SPTB', ikon: 'pi-wallet', keterangan: 'Surat Permintaan Pembayaran (dengan posisi pagu DRAUK) dan SPTB.' },
        { key: 'RINCIAN', label: 'Rincian Biaya', ikon: 'pi-calculator', keterangan: 'Lampiran surat tugas: rincian estimasi biaya dan tanda terima.' },
      ]
);

const pilihan = ref<BagianSurat>('SURAT_TUGAS');
const pdfUrl = ref('');
const memuat = ref(false);
const gagal = ref('');
const sibuk = ref(false);
const aktif = computed(() => TAB.value.find((t) => t.key === pilihan.value) ?? TAB.value[0]);
/** Satu dokumen per berkas. */
const bagian = computed<BagianSurat[]>(() => [pilihan.value]);
const berkas = computed(() => (props.data ? namaBerkas(props.data.docNumber, bagian.value) : ''));

// Gambar kop dan kaki cukup diambil sekali.
let gambar: Promise<GambarSurat> | null = null;
async function ambil(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Gambar ${url} tidak bisa dimuat.`);
  return new Uint8Array(await res.arrayBuffer());
}
function gambarSurat() {
  gambar ??= Promise.all([ambil(kopUrl), ambil(footerUrl)]).then(([kop, footer]) => ({ kop, footer }));
  // Kalau gagal (misalnya jaringan putus), percobaan berikutnya mengambil ulang.
  gambar.catch(() => (gambar = null));
  return gambar;
}

async function buatPdf(d: SuratTugasData, b: BagianSurat[]) {
  const [{ susunSuratTugas }, g] = await Promise.all([import('./suratTugasPdf'), gambarSurat()]);
  return susunSuratTugas(d, g, b).output('blob');
}

function lepasPratinjau() {
  if (pdfUrl.value) URL.revokeObjectURL(pdfUrl.value);
  pdfUrl.value = '';
}

/** Nomor urut permintaan: hasil pratinjau lama yang selesai belakangan tidak menimpa yang baru. */
let urutan = 0;
async function muatPratinjau() {
  const d = props.data;
  if (!props.open || !d) return;
  const ke = ++urutan;
  memuat.value = true;
  gagal.value = '';
  try {
    const blob = await buatPdf(d, bagian.value);
    if (ke !== urutan) return;
    lepasPratinjau();
    pdfUrl.value = URL.createObjectURL(blob);
  } catch {
    if (ke === urutan) gagal.value = 'Pratinjau gagal dibuat. Coba lagi.';
  } finally {
    if (ke === urutan) memuat.value = false;
  }
}

watch(
  () => [props.open, props.initialTab] as const,
  ([open, tab]) => {
    if (open) pilihan.value = tab ?? 'SURAT_TUGAS';
  },
  { immediate: true }
);

watch(
  () => [props.open, props.data, pilihan.value] as const,
  ([open]) => {
    if (open) return void muatPratinjau();
    // Popup ditutup: batalkan pratinjau yang sedang dibuat dan bebaskan memori.
    urutan++;
    lepasPratinjau();
    memuat.value = false;
    gagal.value = '';
    pilihan.value = props.initialTab ?? 'SURAT_TUGAS';
  },
  { immediate: true }
);
onBeforeUnmount(() => {
  urutan++;
  lepasPratinjau();
});

function simpan(blob: Blob, nama: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nama;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function unduh() {
  const d = props.data;
  if (!d || sibuk.value) return;
  sibuk.value = true;
  gagal.value = '';
  try {
    simpan(await buatPdf(d, bagian.value), `${berkas.value}.pdf`);
  } catch {
    gagal.value = 'PDF gagal dibuat. Coba lagi.';
  } finally {
    sibuk.value = false;
  }
}

</script>

<template>
  <ModalDialog :open="open" title="Dokumen Perjalanan Dinas" maxWidth="1040px" @close="emit('close')">
    <div v-if="data" class="dok-modal">
      <p class="dok-sub">
        <strong>{{ data.docNumber }}</strong> · {{ data.kotaTujuan }} · Nomor surat {{ data.nomorSurat || 'belum diisi, ditulis tangan' }}
      </p>

      <div class="range-pills" role="tablist" aria-label="Pilih dokumen">
        <button
          v-for="t in TAB"
          :key="t.key"
          type="button"
          role="tab"
          class="range-btn"
          :class="{ active: pilihan === t.key }"
          :aria-selected="pilihan === t.key"
          @click="pilihan = t.key"
        >
          <i class="pi" :class="t.ikon"></i> {{ t.label }}
        </button>
      </div>

      <div class="dok-preview">
        <iframe v-if="pdfUrl" :key="pdfUrl" :src="pdfUrl" :title="`Pratinjau ${berkas}`" class="dok-frame"></iframe>
        <div v-if="memuat" class="dok-state" :class="{ overlay: pdfUrl }"><i class="pi pi-spin pi-spinner"></i> Menyiapkan pratinjau...</div>
        <div v-else-if="!pdfUrl" class="dok-state"><i class="pi pi-file"></i> Pratinjau belum tersedia.</div>
      </div>

      <p v-if="gagal" class="field-error dok-error" role="alert">{{ gagal }}</p>

      <div class="modal-foot dok-foot">
        <span class="foot-note"><i class="pi pi-info-circle"></i> {{ aktif.keterangan }}</span>
        <div class="dok-actions">
          <button type="button" class="btn-drawer-action btn-drawer-ghost" @click="emit('close')">Tutup</button>
          <a v-if="pdfUrl" class="btn-drawer-action btn-drawer-ghost" :href="pdfUrl" target="_blank" rel="noopener"><i class="pi pi-external-link"></i> Tab Baru</a>
          <button v-else type="button" class="btn-drawer-action btn-drawer-ghost" disabled><i class="pi pi-external-link"></i> Tab Baru</button>
          <button type="button" class="btn-drawer-action btn-drawer-primary" :disabled="sibuk" @click="unduh">
            <i class="pi pi-file-pdf"></i> {{ sibuk ? 'Menyiapkan...' : 'Unduh PDF' }}
          </button>
        </div>
      </div>
    </div>
  </ModalDialog>
</template>

<style scoped>
.dok-modal { display: flex; flex-direction: column; gap: 14px; }
.dok-sub { margin: 0; font-size: 13px; color: #475569; }
.dok-sub strong { color: #034693; font-weight: 600; }
.range-pills { display: inline-flex; flex-wrap: wrap; gap: 2px; align-self: flex-start; padding: 3px; border-radius: 8px; background: #f3f4f6; border: 1px solid #e5e7eb; }
.range-btn { display: inline-flex; align-items: center; gap: 6px; border: none; background: transparent; color: #6b7280; font-size: 12.5px; font-weight: 500; padding: 5px 10px; border-radius: 6px; cursor: pointer; transition: background 140ms ease, color 140ms ease; }
.range-btn .pi { font-size: 0.72rem; }
.range-btn:hover { color: #111827; }
.range-btn.active { background: #0b2144; color: #fff; }
.dok-preview { position: relative; height: min(64vh, 760px); min-height: 360px; border: 1px solid #e2e8f0; border-radius: 12px; background: #f1f5f9; overflow: hidden; }
.dok-frame { display: block; width: 100%; height: 100%; border: 0; background: #fff; }
.dok-state { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: 8px; font-size: 13px; color: #64748b; }
.dok-state.overlay { background: rgba(241, 245, 249, 0.75); }
.dok-error { margin: -4px 0 0; }
.field-error { font-size: 0.74rem; line-height: 1.35; color: #dc2626; }
/* Isi popup punya padding bawah 24px: footer ditarik ke tepi bawah supaya isian tidak kelihatan di bawahnya. */
.modal-foot { position: sticky; bottom: -24px; z-index: 2; margin-bottom: -24px; padding-bottom: 24px; background: #fff; border-top: 1px solid #e2e8f0; padding-top: 12px; }
.dok-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.dok-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-left: auto; }
.foot-note { display: inline-flex; align-items: center; gap: 6px; max-width: 440px; font-size: 0.76rem; color: #64748b; }
.btn-drawer-action { display: inline-flex; align-items: center; gap: 6px; padding: 9px 16px; border-radius: 10px; font-size: 0.82rem; font-weight: 700; border: 1px solid transparent; cursor: pointer; transition: all 140ms ease; white-space: nowrap; }
.btn-drawer-action .pi { font-size: 0.78rem; }
a.btn-drawer-action { text-decoration: none; }
.btn-drawer-primary { background: #034693; color: #fff; }
.btn-drawer-primary:hover:not(:disabled) { background: #023470; }
.btn-drawer-ghost { background: #f8fafc; color: #1e293b; border-color: #e2e8f0; }
.btn-drawer-ghost:hover:not(:disabled) { background: #fff; border-color: #cbd5e1; }
.btn-drawer-action:disabled { opacity: 0.5; cursor: not-allowed; }
@media (max-width: 768px) {
  .dok-preview { height: 60vh; }
  .dok-actions { margin-left: 0; }
}
</style>
