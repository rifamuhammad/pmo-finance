<script setup lang="ts">
/**
 * Pengaturan Pengeluaran: angka acuan yang jarang berubah, dikelompokkan per bagian.
 * Tiap bagian jadi sub menu Pengaturan di sidebar: Aturan Hitung Honorarium dan Tarif Perjalanan Dinas.
 * Hanya Manager Keuangan yang mengubah. Server tetap memeriksa.
 */
import { ref, computed, watch, onMounted, nextTick } from 'vue';
import { useRoute } from 'vue-router';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah } from '../../utils/format';
import AlertBanner from '../../components/AlertBanner.vue';
import StateBanner from '../../components/StateBanner.vue';
import CurrencyInput from '../../components/CurrencyInput.vue';
import TablePagination from '../../components/TablePagination.vue';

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

interface PjSetting {
  tahun: number[];
  kategori: { value: string; label: string }[];
  provinsi: string[];
  canManage: boolean;
}
interface Tarif {
  id: string;
  tahun: number;
  kategori: string;
  kategoriLabel: string;
  provinsi: string | null;
  asal: string | null;
  tujuan: string | null;
  kelas: string | null;
  satuan: string;
  besaran: string;
  sifat: string;
  sumber: string;
  dipakai: number;
}

const SECTIONS = {
  honorarium: { title: 'Aturan Hitung Honorarium', sub: 'Minimal hadir, pembagi hari, PPh 21, dan iuran BPJS untuk menghitung honorarium bulanan.' },
  perjadin: { title: 'Tarif Perjalanan Dinas', sub: 'Tarif SBM Peraturan Rektor UT 62/2026 yang dipakai Susun Rincian.' },
} as const;
type Section = keyof typeof SECTIONS;

const route = useRoute();
const section = computed<Section>(() => (String(route.params.section) === 'perjadin' ? 'perjadin' : 'honorarium'));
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

// ---------------- Perjalanan dinas ----------------
const pj = ref<PjSetting | null>(null);
const filter = ref<{ tahun: number | null; kategori: string; provinsi: string; q: string }>({ tahun: null, kategori: 'UANG_HARIAN_LUAR_KOTA', provinsi: '', q: '' });
const tarif = ref<Tarif[]>([]);
const tarifLoading = ref(false);
/** Nilai baru per id tarif. Tetap tersimpan walau filter diganti, sampai disimpan atau dibatalkan. */
const edits = ref<Record<string, number>>({});
const tarifErr = ref<Record<string, string>>({});
const tarifBusy = ref(false);
const KELAS_LABEL: Record<string, string> = {
  IA: 'Kelas I.a',
  IB: 'Kelas I.b',
  IC: 'Kelas I.c',
  IIA: 'Kelas II.a',
  IIB: 'Kelas II.b',
  IIC: 'Kelas II.c',
  III: 'Kelas III',
  IV: 'Kelas IV',
  BISNIS: 'Bisnis',
  EKONOMI: 'Ekonomi',
};

const lama = (t: Tarif) => Number(t.besaran);
const nilai = (t: Tarif) => edits.value[t.id] ?? lama(t);
const berubah = (t: Tarif) => t.id in edits.value && edits.value[t.id] !== lama(t);
const jumlahUbah = computed(() => Object.keys(edits.value).length);
const tarifTampil = computed(() => {
  const q = filter.value.q.trim().toLowerCase();
  if (!q) return tarif.value;
  return tarif.value.filter((t) => [t.provinsi, t.asal, t.tujuan, t.kelas, t.kategoriLabel].some((x) => x?.toLowerCase().includes(q)));
});
const tarifPage = ref(1);
const tarifPageSize = ref(25);
const tarifPaged = computed(() => tarifTampil.value.slice((tarifPage.value - 1) * tarifPageSize.value, tarifPage.value * tarifPageSize.value));
watch(() => [filter.value.tahun, filter.value.kategori, filter.value.provinsi, filter.value.q], () => (tarifPage.value = 1));
const rute = (t: Tarif) => (t.asal && t.tujuan ? `${t.asal} → ${t.tujuan}` : t.tujuan || t.asal || '-');

function setNilai(t: Tarif, v: number) {
  const next = { ...edits.value };
  if (v === lama(t)) delete next[t.id];
  else next[t.id] = v;
  edits.value = next;
  if (tarifErr.value[t.id] && v > 0) {
    const e = { ...tarifErr.value };
    delete e[t.id];
    tarifErr.value = e;
  }
}
function resetTarif() {
  edits.value = {};
  tarifErr.value = {};
}

async function loadPerjadin() {
  const res = await api.get<PjSetting>('/perjadin/pengaturan');
  pj.value = res.data;
  if (!filter.value.tahun || !res.data.tahun.includes(filter.value.tahun)) filter.value.tahun = res.data.tahun[0] ?? null;
  await loadTarif();
}
async function loadTarif() {
  tarifLoading.value = true;
  try {
    const qs = new URLSearchParams();
    if (filter.value.tahun) qs.set('tahun', String(filter.value.tahun));
    if (filter.value.kategori) qs.set('kategori', filter.value.kategori);
    if (filter.value.provinsi) qs.set('provinsi', filter.value.provinsi);
    const res = await api.get<Tarif[]>(`/perjadin/pengaturan/tarif?${qs}`);
    tarif.value = res.data;
  } catch (err) {
    errorMsg.value = errMsg(err, 'Gagal memuat tarif.');
  } finally {
    tarifLoading.value = false;
  }
}
watch(() => [filter.value.tahun, filter.value.kategori, filter.value.provinsi], () => {
  if (section.value === 'perjadin' && pj.value) loadTarif();
});

async function saveTarif() {
  const bad: Record<string, string> = {};
  for (const [id, v] of Object.entries(edits.value)) if (!(v > 0)) bad[id] = 'Nominal harus lebih dari 0.';
  tarifErr.value = bad;
  const firstBad = Object.keys(bad)[0];
  if (firstBad) {
    const idx = tarifTampil.value.findIndex((t) => t.id === firstBad);
    if (idx >= 0) tarifPage.value = Math.floor(idx / tarifPageSize.value) + 1;
    await nextTick();
    const el = document.getElementById(`tarif-${firstBad}`);
    if (el) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      el.querySelector('input')?.focus();
    } else {
      errorMsg.value = 'Ada tarif bernilai 0 di filter lain. Ganti filter untuk memperbaikinya, atau Batalkan Perubahan.';
    }
    return;
  }
  tarifBusy.value = true;
  errorMsg.value = '';
  try {
    const items = Object.entries(edits.value).map(([id, v]) => ({ id, besaran: v.toFixed(2) }));
    const res = await api.put<{ count: number }>('/perjadin/pengaturan/tarif', { items });
    edits.value = {};
    notice.value = `${res.data.count} tarif tersimpan. Berlaku untuk rincian yang disusun atau direvisi sesudah ini.`;
    await loadTarif();
  } catch (err) {
    errorMsg.value = errMsg(err, 'Gagal menyimpan tarif.');
  } finally {
    tarifBusy.value = false;
  }
}

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    if (section.value === 'honorarium') await loadHonorarium();
    else await loadPerjadin();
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

    <!-- Perjalanan dinas -->
    <template v-else-if="section === 'perjadin' && pj">
      <article class="poital-card wide">
        <div class="card-header-bar">
          <div>
            <h2 class="card-title">Tarif SBM</h2>
            <p class="card-sub">Batas tertinggi tiap komponen. Susun Rincian mengisi nilai dari sini, dan nilai di atasnya wajib diberi alasan.</p>
          </div>
          <span class="cell-sub">{{ tarifTampil.length }} tarif</span>
        </div>

        <div class="filter-row">
          <div class="field">
            <label class="form-label" for="f-tahun">Tahun</label>
            <select id="f-tahun" v-model.number="filter.tahun" class="form-input">
              <option v-for="t in pj.tahun" :key="t" :value="t">{{ t }}</option>
            </select>
          </div>
          <div class="field grow">
            <label class="form-label" for="f-kat">Kategori</label>
            <select id="f-kat" v-model="filter.kategori" class="form-input">
              <option value="">Semua kategori</option>
              <option v-for="k in pj.kategori" :key="k.value" :value="k.value">{{ k.label }}</option>
            </select>
          </div>
          <div class="field grow">
            <label class="form-label" for="f-prov">Provinsi</label>
            <select id="f-prov" v-model="filter.provinsi" class="form-input">
              <option value="">Semua provinsi</option>
              <option v-for="p in pj.provinsi" :key="p" :value="p">{{ p }}</option>
            </select>
          </div>
          <div class="field grow">
            <label class="form-label" for="f-q">Cari</label>
            <input id="f-q" v-model="filter.q" class="form-input" placeholder="Kota, bandara, kelas..." />
          </div>
        </div>

        <div class="table-wrap">
          <table class="tarif-table">
            <thead>
              <tr>
                <th v-if="!filter.kategori">Kategori</th>
                <th>Provinsi</th>
                <th>Rute / tujuan</th>
                <th>Kelas</th>
                <th>Satuan</th>
                <th>Sifat</th>
                <th class="end">Besaran (Rp)</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="tarifLoading"><td :colspan="filter.kategori ? 6 : 7" class="empty">Memuat tarif...</td></tr>
              <tr v-else-if="!tarifTampil.length"><td :colspan="filter.kategori ? 6 : 7" class="empty">Tidak ada tarif yang cocok.</td></tr>
              <tr v-for="t in tarifPaged" v-else :key="t.id" :class="{ changed: berubah(t) }">
                <td v-if="!filter.kategori">{{ t.kategoriLabel }}</td>
                <td>{{ t.provinsi || '-' }}</td>
                <td>{{ rute(t) }}</td>
                <td>{{ t.kelas ? KELAS_LABEL[t.kelas] ?? t.kelas : '-' }}</td>
                <td>{{ t.satuan }}</td>
                <td><span class="sifat" :class="t.sifat === 'LUMSUM' ? 'lumsum' : 'atcost'">{{ t.sifat === 'LUMSUM' ? 'Lumsum' : 'At cost' }}</span></td>
                <td class="end">
                  <div :id="`tarif-${t.id}`" class="money-cell" :class="{ invalid: tarifErr[t.id] }">
                    <CurrencyInput :model-value="nilai(t)" :min="0" :disabled="tarifBusy" @update:model-value="(v: number) => setNilai(t, v)" />
                  </div>
                  <small v-if="tarifErr[t.id]" class="field-error">{{ tarifErr[t.id] }}</small>
                  <small v-else-if="berubah(t)" class="field-hint">Sebelumnya {{ formatRupiah(lama(t)) }}</small>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <TablePagination v-model:page="tarifPage" v-model:page-size="tarifPageSize" :total-items="tarifTampil.length" :page-sizes="[25, 50, 100]" item-label="tarif" />

        <div class="drawer-actions-bar">
          <span class="cell-sub">{{ jumlahUbah ? `${jumlahUbah} tarif diubah, belum disimpan` : 'Ubah nilai di kolom Besaran, lalu simpan.' }}</span>
          <span class="spacer"></span>
          <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="tarifBusy || !jumlahUbah" @click="resetTarif">Batalkan Perubahan</button>
          <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="tarifBusy || !jumlahUbah" @click="saveTarif"><i class="pi pi-save"></i> Simpan Tarif</button>
        </div>
      </article>
    </template>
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

.poital-card.wide { max-width: none; }
.filter-row { display: flex; gap: 12px; flex-wrap: wrap; }
.filter-row .field { width: 120px; }
.filter-row .field.grow { flex: 1 1 200px; width: auto; }
.table-wrap { overflow: auto; border: 1px solid #e5e7eb; border-radius: 10px; }
.tarif-table { width: 100%; border-collapse: collapse; font-size: 0.82rem; }
.tarif-table th { position: sticky; top: 0; z-index: 1; background: #f8fafc; text-align: left; font-weight: 600; color: #475569; padding: 9px 12px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.tarif-table td { padding: 7px 12px; border-bottom: 1px solid #f1f5f9; color: #0f172a; vertical-align: top; }
.tarif-table td:not(.end) { padding-top: 15px; }
.tarif-table .end { text-align: right; width: 200px; }
.tarif-table tr.changed td { background: #fffbeb; }
.tarif-table .empty { text-align: center; color: #6b7280; padding: 24px; }
.money-cell { border-radius: 10px; }
.money-cell.invalid :deep(input) { border-color: #dc2626; }
.form-input.invalid { border-color: #dc2626; }
.field-error { font-size: 0.74rem; color: #dc2626; display: block; }
.tarif-table .field-hint, .tarif-table .field-error { margin-top: 3px; }
.sifat { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.72rem; font-weight: 600; }
.sifat.lumsum { background: #ecfdf5; color: #047857; }
.sifat.atcost { background: #eff6ff; color: #1d4ed8; }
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
