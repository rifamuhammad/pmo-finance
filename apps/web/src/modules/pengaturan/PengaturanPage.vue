<script setup lang="ts">
/**
 * Pengaturan Pengeluaran: angka acuan yang jarang berubah, dikelompokkan per bagian.
 * Tiap bagian jadi sub menu Pengaturan di sidebar. Sekarang baru Aturan Hitung Honorarium.
 * Hanya Manager Keuangan yang mengubah. Server tetap memeriksa.
 */
import { ref, computed, watch, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah } from '../../utils/format';
import AlertBanner from '../../components/AlertBanner.vue';
import StateBanner from '../../components/StateBanner.vue';

interface Param {
  minHadir: number;
  pembagiHari: number;
  pajakPersen: string;
  bpjsKesPmo: string;
  bpjsKesKaryawan: string;
  jhtPmo: string;
  jhtKaryawan: string;
  jpPmo: string;
  jpKaryawan: string;
  jkkJkmPmo: string;
  batasUpahKes: string;
  batasUpahJp: string;
  upahMinKes: string;
  updatedByName?: string | null;
  updatedAt?: string;
  canManage?: boolean;
}

const SECTIONS = {
  honorarium: { title: 'Aturan Hitung Honorarium', sub: 'Minimal hadir, pembagi hari, PPh 21, dan iuran BPJS untuk menghitung honorarium bulanan.' },
} as const;
type Section = keyof typeof SECTIONS;

const route = useRoute();
const section = computed<Section>(() => (String(route.params.section) in SECTIONS ? (String(route.params.section) as Section) : 'honorarium'));
const head = computed(() => SECTIONS[section.value]);

const loading = ref(true);
const errorMsg = ref('');
const notice = ref('');
const errMsg = (err: unknown, fallback: string) => (err instanceof ApiClientError ? err.message : fallback);

// ---------------- Honorarium ----------------
const param = ref<Param | null>(null);
const paramForm = ref<Param | null>(null);
const paramBusy = ref(false);
const pct = (v: string) => Number(v || 0);
const bpjsKaryawan = computed(() => (paramForm.value ? pct(paramForm.value.bpjsKesKaryawan) + pct(paramForm.value.jhtKaryawan) + pct(paramForm.value.jpKaryawan) : 0));
const bpjsPmo = computed(() => (paramForm.value ? pct(paramForm.value.bpjsKesPmo) + pct(paramForm.value.jhtPmo) + pct(paramForm.value.jpPmo) + pct(paramForm.value.jkkJkmPmo) : 0));
const contoh = computed(() => {
  const p = paramForm.value;
  if (!p || !p.pembagiHari) return null;
  const gaji = 6000000;
  const hadir = Math.max(p.minHadir - 1, 0);
  const potongan = Math.round((gaji * (p.minHadir - hadir)) / p.pembagiHari);
  const bruto = gaji - potongan;
  const pajak = Math.round((bruto * pct(p.pajakPersen)) / 100);
  const cap = (b: string) => (Number(b) > 0 ? Math.min(gaji, Number(b)) : gaji);
  const dasarKes = Math.max(cap(p.batasUpahKes), Number(p.upahMinKes) || 0);
  const bpjs =
    Math.round((dasarKes * pct(p.bpjsKesKaryawan)) / 100) +
    Math.round((gaji * pct(p.jhtKaryawan)) / 100) +
    Math.round((cap(p.batasUpahJp) * pct(p.jpKaryawan)) / 100);
  return { gaji, hadir, potongan, bruto, pajak, bpjs, bersih: bruto - pajak - bpjs };
});
const dirty = computed(() => {
  if (!param.value || !paramForm.value) return false;
  const keys = Object.keys(paramForm.value).filter((k) => !['updatedByName', 'updatedAt', 'canManage'].includes(k)) as (keyof Param)[];
  return keys.some((k) => String(paramForm.value![k]) !== String(param.value![k]));
});

async function loadHonorarium() {
  const res = await api.get<Param>('/honorarium/parameter');
  param.value = res.data;
  paramForm.value = { ...res.data };
}
function resetHonorarium() {
  if (param.value) paramForm.value = { ...param.value };
}
const umkErr = computed(() => {
  const p = paramForm.value;
  if (!p) return '';
  const batas = Number(p.batasUpahKes || 0);
  return batas > 0 && Number(p.upahMinKes || 0) > batas ? 'UMK tidak boleh lebih besar dari batas upah BPJS Kesehatan.' : '';
});
async function saveHonorarium() {
  const p = paramForm.value;
  if (!p) return;
  if (umkErr.value) {
    document.getElementById('p-umk-kes')?.focus();
    return;
  }
  paramBusy.value = true;
  errorMsg.value = '';
  try {
    const keys = ['pajakPersen', 'bpjsKesPmo', 'bpjsKesKaryawan', 'jhtPmo', 'jhtKaryawan', 'jpPmo', 'jpKaryawan', 'jkkJkmPmo'] as const;
    const body = {
      minHadir: Number(p.minHadir),
      pembagiHari: Number(p.pembagiHari),
      ...Object.fromEntries(keys.map((k) => [k, String(p[k]).trim()])),
      batasUpahKes: Number(p.batasUpahKes || 0).toFixed(2),
      batasUpahJp: Number(p.batasUpahJp || 0).toFixed(2),
      upahMinKes: Number(p.upahMinKes || 0).toFixed(2),
    };
    const res = await api.put<Param>('/honorarium/parameter', body);
    param.value = res.data;
    paramForm.value = { ...res.data };
    notice.value = 'Aturan hitung honorarium tersimpan. Berlaku untuk pengajuan yang dihitung sesudah ini.';
  } catch (err) {
    errorMsg.value = errMsg(err, 'Gagal menyimpan pengaturan.');
  } finally {
    paramBusy.value = false;
  }
}

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    if (section.value === 'honorarium') await loadHonorarium();
  } catch (err) {
    errorMsg.value = errMsg(err, 'Gagal memuat pengaturan.');
  } finally {
    loading.value = false;
  }
}
watch(section, load);
onMounted(load);
</script>

<template>
  <div class="pgd-page">
    <section class="overview-header">
      <div>
        <h1 class="page-title">{{ head.title }}</h1>
        <p class="page-subtitle">{{ head.sub }} Perubahan hanya berlaku untuk hitungan sesudahnya, data lama tidak ikut berubah.</p>
      </div>
      <div class="header-actions">
        <button type="button" class="ghost-btn" :disabled="loading" @click="load"><i class="pi pi-refresh" :class="{ 'pi-spin': loading }"></i> Muat Ulang</button>
      </div>
    </section>

    <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />
    <StateBanner v-if="loading" state="loading" title="Memuat" message="Mengambil pengaturan..." />

    <!-- Honorarium -->
    <article v-else-if="section === 'honorarium' && paramForm" class="poital-card">
      <div class="card-header-bar">
        <div>
          <h2 class="card-title">Parameter hitung</h2>
          <p class="card-sub">Minimal hadir, pembagi hari, PPh 21, dan iuran BPJS.</p>
        </div>
        <span v-if="param?.updatedByName" class="cell-sub">Terakhir diubah {{ param.updatedByName }}</span>
      </div>
      <p v-if="!param?.canManage" class="hint-text"><i class="pi pi-lock"></i> Hanya Manager Keuangan yang bisa mengubah pengaturan ini.</p>

      <fieldset class="param-block" :disabled="!param?.canManage || paramBusy">
        <legend>Kehadiran dan pajak</legend>
        <div class="param-grid">
          <div class="field"><label class="form-label" for="p-min">Minimal hadir (hari)</label><input id="p-min" v-model.number="paramForm.minHadir" type="number" min="0" max="31" class="form-input" /></div>
          <div class="field"><label class="form-label" for="p-bagi">Sebulan dihitung (hari)</label><input id="p-bagi" v-model.number="paramForm.pembagiHari" type="number" min="1" max="31" class="form-input" /></div>
          <div class="field"><label class="form-label" for="p-pajak">PPh 21 (% dari bruto)</label><input id="p-pajak" v-model="paramForm.pajakPersen" class="form-input" inputmode="decimal" /></div>
        </div>
      </fieldset>

      <fieldset class="param-block" :disabled="!param?.canManage || paramBusy">
        <legend>Iuran BPJS (% dari gaji)</legend>
        <div class="param-grid">
          <div class="field"><label class="form-label" for="p-kes-k">Kesehatan, karyawan</label><input id="p-kes-k" v-model="paramForm.bpjsKesKaryawan" class="form-input" inputmode="decimal" /></div>
          <div class="field"><label class="form-label" for="p-jht-k">JHT, karyawan</label><input id="p-jht-k" v-model="paramForm.jhtKaryawan" class="form-input" inputmode="decimal" /></div>
          <div class="field"><label class="form-label" for="p-jp-k">JP, karyawan</label><input id="p-jp-k" v-model="paramForm.jpKaryawan" class="form-input" inputmode="decimal" /></div>
          <div class="field"><span class="form-label">Total karyawan</span><div class="locked-amount">{{ bpjsKaryawan.toFixed(2) }}%</div></div>
          <div class="field"><label class="form-label" for="p-kes-p">Kesehatan, PMO</label><input id="p-kes-p" v-model="paramForm.bpjsKesPmo" class="form-input" inputmode="decimal" /></div>
          <div class="field"><label class="form-label" for="p-jht-p">JHT, PMO</label><input id="p-jht-p" v-model="paramForm.jhtPmo" class="form-input" inputmode="decimal" /></div>
          <div class="field"><label class="form-label" for="p-jp-p">JP, PMO</label><input id="p-jp-p" v-model="paramForm.jpPmo" class="form-input" inputmode="decimal" /></div>
          <div class="field"><label class="form-label" for="p-jkk">JKK dan JKM, PMO</label><input id="p-jkk" v-model="paramForm.jkkJkmPmo" class="form-input" inputmode="decimal" /></div>
          <div class="field"><span class="form-label">Total PMO</span><div class="locked-amount">{{ bpjsPmo.toFixed(2) }}%</div></div>
        </div>
        <div class="param-grid cap-row">
          <div class="field span-2"><label class="form-label" for="p-umk-kes">UMK Tangerang Selatan (Rp)</label><input id="p-umk-kes" v-model="paramForm.upahMinKes" type="number" min="0" step="1" class="form-input" :class="{ 'is-invalid': umkErr }" /><small v-if="umkErr" class="field-error">{{ umkErr }}</small><small v-else class="field-hint">Gaji di bawah UMK, iuran Kesehatan dihitung dari UMK.</small></div>
          <div class="field span-2"><label class="form-label" for="p-cap-kes">Batas upah BPJS Kesehatan (Rp)</label><input id="p-cap-kes" v-model="paramForm.batasUpahKes" type="number" min="0" step="1" class="form-input" /><small class="field-hint">Gaji di atas batas ini, iuran Kesehatan dihitung dari batas. Isi 0 kalau tanpa batas.</small></div>
          <div class="field span-2"><label class="form-label" for="p-cap-jp">Batas upah JP (Rp)</label><input id="p-cap-jp" v-model="paramForm.batasUpahJp" type="number" min="0" step="1" class="form-input" /><small class="field-hint">JHT, JKK, dan JKM tetap dari gaji penuh.</small></div>
        </div>
      </fieldset>


      <div v-if="contoh" class="note-box info">
        <strong>Contoh:</strong> gaji {{ formatRupiah(contoh.gaji) }}, hadir {{ contoh.hadir }} hari. Potongan {{ formatRupiah(contoh.potongan) }}, bruto {{ formatRupiah(contoh.bruto) }},
        PPh 21 {{ formatRupiah(contoh.pajak) }}, BPJS karyawan {{ formatRupiah(contoh.bpjs) }}, dibayar {{ formatRupiah(contoh.bersih) }}.
      </div>

      <div v-if="param?.canManage" class="drawer-actions-bar">
        <span class="spacer"></span>
        <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="paramBusy || !dirty" @click="resetHonorarium">Batalkan Perubahan</button>
        <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="paramBusy || !dirty" @click="saveHonorarium"><i class="pi pi-save"></i> Simpan</button>
      </div>
    </article>

  </div>
</template>

<style scoped>
.pgd-page { width: 100%; max-width: 1440px; margin: 0 auto; padding-bottom: 24px; display: flex; flex-direction: column; gap: 18px; }
.overview-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.page-title { font-size: 20px; line-height: 28px; font-weight: 600; letter-spacing: -0.025em; color: #111827; margin: 0; }
.page-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; max-width: 820px; }
.header-actions { display: flex; gap: 10px; align-items: center; }
.ghost-btn { display: inline-flex; align-items: center; gap: 8px; height: 36px; padding: 0 14px; background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; font-size: 13.5px; font-weight: 500; color: #111827; cursor: pointer; box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05); }
.ghost-btn:hover:not(:disabled) { background: #f9fafb; }

.poital-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 20px; box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05); min-width: 0; display: flex; flex-direction: column; gap: 16px; max-width: 960px; }
.card-header-bar { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.card-title { margin: 0; font-size: 14.5px; font-weight: 600; letter-spacing: -0.015em; color: #111827; }
.card-sub { margin: 2px 0 0; font-size: 12.5px; color: #6b7280; }
.cell-sub { font-size: 12px; color: #6b7280; }
.hint-text { margin: 0; font-size: 0.84rem; color: #475569; }
.hint-text .pi { font-size: 0.8rem; margin-right: 4px; color: #94a3b8; }

.param-block { border: 1px solid #e5e7eb; border-radius: 10px; padding: 12px 16px 16px; margin: 0; min-width: 0; }
.param-block legend { padding: 0 6px; font-size: 12.5px; font-weight: 600; color: #334155; }
.param-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px 16px; }
.cap-row { margin-top: 12px; grid-template-columns: repeat(3, minmax(0, 1fr)); }
.cap-row .span-2 { grid-column: auto; }
.span-2 { grid-column: span 2; }
.field-hint { font-size: 0.74rem; color: #6b7280; }
.field-error { font-size: 0.74rem; color: #dc2626; display: block; }
.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.form-label { font-size: 0.8rem; font-weight: 600; color: #334155; }
.form-input { height: 36px; padding: 0 10px; border: 1px solid #e2e8f0; border-radius: 10px; font-size: 0.82rem; color: #0f172a; background: #fff; outline: none; width: 100%; min-width: 0; transition: all 140ms ease; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.15); }
.form-input:disabled { background: #f8fafc; color: #475569; }
.form-input.is-invalid { border-color: #ef4444; }
.form-input.is-invalid:focus { border-color: #dc2626; box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.15); }
.locked-amount { display: flex; align-items: center; height: 36px; padding: 0 12px; border-radius: 10px; background: #f8fafc; border: 1px solid #e2e8f0; font-size: 0.9rem; font-weight: 700; color: #0f172a; font-variant-numeric: tabular-nums; }

.note-box { margin: 0; padding: 12px 14px; border-radius: 14px; font-size: 0.84rem; line-height: 1.5; }
.note-box.info { background: #eff6ff; color: #1e3a8a; border: 1px solid #dbeafe; }

.drawer-actions-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.spacer { flex: 1; }
.btn-drawer-action { display: inline-flex; align-items: center; gap: 6px; padding: 9px 16px; border-radius: 10px; font-size: 0.82rem; font-weight: 700; border: 1px solid transparent; cursor: pointer; transition: all 140ms ease; white-space: nowrap; }
.btn-drawer-action .pi { font-size: 0.78rem; }
.btn-drawer-action:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-drawer-success { background: #10b981; color: #fff; }
.btn-drawer-success:hover:not(:disabled) { background: #059669; }
.btn-drawer-ghost { background: #fff; color: #334155; border-color: #e2e8f0; }
.btn-drawer-ghost:hover:not(:disabled) { background: #f8fafc; }

@media (max-width: 900px) {
  .param-grid { grid-template-columns: 1fr 1fr; }
}
</style>
